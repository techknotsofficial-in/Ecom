-- ==============================================================================
-- BATCH 3.2C-1: ADDITIVE PAYMENT RECOVERY SCHEMA & PAYMENTS PRIVILEGE HARDENING
-- ==============================================================================
-- Target Environment: Staging Supabase (xhvvhgixuzyukqzmagpo) ONLY
-- Production (bcynbivxbunlbpmxumjq): STRICTLY DO NOT EXECUTE
--
-- Scope (Additive Schema Only — Zero RPCs, Zero Historical Backfill):
--   1. Add payment-recovery and idempotency columns to public.orders.
--   2. Add temporary rolling-deployment compatibility CHECK constraint
--      (chk_orders_status_payment_state_compat) so old backend instances and
--      unchanged public.process_order_payment continue working until Batch 3.2C-6.
--   3. Create five internal recovery/audit tables with FORCE ROW LEVEL SECURITY:
--      - public.payment_attempts
--      - public.webhook_events
--      - public.payment_refunds
--      - public.payment_admin_audit_log
--      - public.order_stock_movements
--   4. Add narrowly scoped immutability and approval-transition guard triggers
--      (non-RPC internal trigger functions) on audit/movement/refund tables.
--   5. Remediate public.payments privileges by revoking broad table-level grants
--      from PUBLIC, anon, and authenticated, and re-granting explicit safe
--      column-level SELECT (excluding gateway_response) to authenticated only.
--
-- Preserved Unchanged:
--   - public.payments schema, idx_payments_order_id_unique, and
--     payments.order_id ON DELETE CASCADE FK (FK change deferred post-3.2C-1)
--   - public.orders and public.order_tracking grants (deferred to 3.2C-5)
--   - public.process_order_payment, public.decrement_stock, public.manage_user_role
--   - public.update_updated_at_column() (shared trigger helper; SET search_path = public)
--   - public.inventory_audit_log (manual admin adjustments only)
--   - Existing coupon behavior (coupons remain disabled in checkout)
--
-- NOTE: Do NOT alter ownership or execute SET ROLE in this migration.
--       Do NOT globally modify schema-wide ALTER DEFAULT PRIVILEGES.
--       Rollback warning: restoring pre-migration broad grants on public.payments
--       re-exposes gateway_response to anon/authenticated; pg_default_acl is
--       untouched and needs no rollback; DROP TABLE automatically removes
--       attached triggers (drop the three new trigger functions afterward only).
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_has_bypass boolean;
  v_missing_cols integer;
  v_has_payments_order_unique boolean;
  v_has_payments_cascade_fk boolean;
  v_existing_new_tables integer;
  v_existing_new_order_cols integer;
  v_existing_new_order_constraints integer;
  v_invalid_order_status_rows bigint;
BEGIN
  -- 1a. Verify current executing role or postgres role can write to FORCE RLS tables
  SELECT (r.rolsuper OR r.rolbypassrls)
  INTO v_has_bypass
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF NOT COALESCE(v_has_bypass, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Executing role % lacks rolsuper/rolbypassrls required for FORCE ROW LEVEL SECURITY internal writes.',
      current_user;
  END IF;

  -- 1b. Verify required base tables exist
  IF pg_catalog.to_regclass('public.orders') IS NULL
     OR pg_catalog.to_regclass('public.payments') IS NULL
     OR pg_catalog.to_regclass('public.products') IS NULL
     OR pg_catalog.to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: One or more required base tables (orders, payments, products, auth.users) are missing.';
  END IF;

  -- 1c. Verify existing update_updated_at_column() trigger helper exists
  IF pg_catalog.to_regprocedure('public.update_updated_at_column()') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Required trigger function public.update_updated_at_column() not found.';
  END IF;

  -- 1d. Verify all required columns exist on public.orders and public.payments
  SELECT pg_catalog.count(*) INTO v_missing_cols
  FROM (VALUES
    ('orders', 'id'), ('orders', 'user_id'), ('orders', 'order_number'),
    ('orders', 'status'), ('orders', 'total'), ('orders', 'updated_at'),
    ('payments', 'id'), ('payments', 'order_id'), ('payments', 'method'),
    ('payments', 'status'), ('payments', 'transaction_id'), ('payments', 'amount'),
    ('payments', 'gateway_response'), ('payments', 'created_at')
  ) AS req(tbl, col)
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = req.tbl
      AND c.column_name = req.col
  );

  IF v_missing_cols > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Missing % required column(s) on public.orders or public.payments.', v_missing_cols;
  END IF;

  -- 1e. Verify live idx_payments_order_id_unique exists uniquely on public.payments(order_id)
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE ns.nspname = 'public'
      AND idx.relname = 'idx_payments_order_id_unique'
      AND i.indrelid = 'public.payments'::regclass
      AND i.indisunique
      AND i.indisvalid
      AND i.indnatts = 1
      AND i.indpred IS NULL
      AND a.attname = 'order_id'
  ) INTO v_has_payments_order_unique;

  IF NOT COALESCE(v_has_payments_order_unique, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected valid unique index public.idx_payments_order_id_unique on public.payments(order_id) was not found.';
  END IF;

  -- 1f. Verify existing payments.order_id -> orders.id ON DELETE CASCADE FK is present
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src ON src.attrelid = con.conrelid AND src.attnum = con.conkey[1]
    JOIN pg_catalog.pg_attribute dst ON dst.attrelid = con.confrelid AND dst.attnum = con.confkey[1]
    WHERE con.conrelid = 'public.payments'::regclass
      AND con.confrelid = 'public.orders'::regclass
      AND con.contype = 'f'
      AND con.confdeltype = 'c'
      AND pg_catalog.array_length(con.conkey, 1) = 1
      AND pg_catalog.array_length(con.confkey, 1) = 1
      AND src.attname = 'order_id'
      AND dst.attname = 'id'
  ) INTO v_has_payments_cascade_fk;

  IF NOT COALESCE(v_has_payments_cascade_fk, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected public.payments(order_id) -> public.orders(id) ON DELETE CASCADE foreign key was not found.';
  END IF;

  -- 1g. Verify none of the target new tables or trigger functions already exist (fail closed on drift)
  SELECT pg_catalog.count(*) INTO v_existing_new_tables
  FROM (VALUES
    ('public.payment_attempts'),
    ('public.webhook_events'),
    ('public.payment_refunds'),
    ('public.payment_admin_audit_log'),
    ('public.order_stock_movements')
  ) AS t(relname)
  WHERE pg_catalog.to_regclass(t.relname) IS NOT NULL;

  IF v_existing_new_tables > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % unexpected pre-existing payment recovery table(s). Inspect schema drift before proceeding.',
      v_existing_new_tables;
  END IF;

  IF pg_catalog.to_regprocedure('public.prevent_payment_audit_mutation()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.guard_payment_refunds_mutation()') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.touch_payment_refunds_updated_at()') IS NOT NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: One or more target guard trigger functions already exist. Inspect schema drift before proceeding.';
  END IF;

  -- 1h. Verify none of the additive public.orders columns already exist
  SELECT pg_catalog.count(*) INTO v_existing_new_order_cols
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'orders'
    AND c.column_name IN (
      'idempotency_key',
      'request_fingerprint',
      'razorpay_order_id',
      'payment_state',
      'review_reason',
      'captured_at'
    );

  IF v_existing_new_order_cols > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % unexpected pre-existing additive column(s) on public.orders. Inspect schema drift before proceeding.',
      v_existing_new_order_cols;
  END IF;

  -- 1i. Verify none of the new public.orders CHECK constraint names already exist
  SELECT pg_catalog.count(*) INTO v_existing_new_order_constraints
  FROM pg_catalog.pg_constraint con
  WHERE con.conrelid = 'public.orders'::regclass
    AND con.conname IN (
      'chk_orders_idempotency_key_format',
      'chk_orders_request_fingerprint_hex',
      'chk_orders_idempotency_pair',
      'chk_orders_razorpay_order_id_format',
      'chk_orders_status',
      'chk_orders_payment_state',
      'chk_orders_review_reason',
      'chk_orders_status_payment_state_compat'
    );

  IF v_existing_new_order_constraints > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % unexpected pre-existing constraint(s) on public.orders.',
      v_existing_new_order_constraints;
  END IF;

  -- 1j. Verify no existing public.orders rows contain an unexpected status
  SELECT pg_catalog.count(*) INTO v_invalid_order_status_rows
  FROM public.orders o
  WHERE o.status IS NULL
     OR o.status NOT IN (
       'pending',
       'payment_review',
       'processing',
       'confirmed',
       'shipped',
       'delivered',
       'cancelled',
       'failed_stock',
       'failed_coupon',
       'failed_order_items'
     );

  IF v_invalid_order_status_rows > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % row(s) in public.orders with unrecognized status values.',
      v_invalid_order_status_rows;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. ADDITIVE COLUMNS, CONSTRAINTS & INDEXES ON public.orders
-- ------------------------------------------------------------------------------
-- Existing orders and order_tracking grants are intentionally preserved in C-1.
-- Existing rows receive payment_state = 'unpaid' via column default so legacy
-- backend /create-order and unchanged process_order_payment remain compatible.

ALTER TABLE public.orders
  ADD COLUMN idempotency_key text NULL,
  ADD COLUMN request_fingerprint text NULL,
  ADD COLUMN razorpay_order_id text NULL,
  ADD COLUMN payment_state text NOT NULL DEFAULT 'unpaid',
  ADD COLUMN review_reason text NULL,
  ADD COLUMN captured_at timestamptz NULL;

ALTER TABLE public.orders
  ADD CONSTRAINT chk_orders_idempotency_key_format CHECK (
    idempotency_key IS NULL
    OR (
      pg_catalog.length(idempotency_key) BETWEEN 16 AND 128
      AND idempotency_key ~ '^[A-Za-z0-9:_-]+$'
    )
  ),
  ADD CONSTRAINT chk_orders_request_fingerprint_hex CHECK (
    request_fingerprint IS NULL
    OR (
      pg_catalog.length(request_fingerprint) = 64
      AND request_fingerprint ~ '^[0-9a-f]{64}$'
    )
  ),
  -- Pair idempotency_key and request_fingerprint: legacy rows keep both NULL;
  -- new idempotent drafts must populate both atomically.
  ADD CONSTRAINT chk_orders_idempotency_pair CHECK (
    (idempotency_key IS NULL) = (request_fingerprint IS NULL)
  ),
  ADD CONSTRAINT chk_orders_razorpay_order_id_format CHECK (
    razorpay_order_id IS NULL
    OR razorpay_order_id ~ '^order_[A-Za-z0-9]+$'
  ),
  ADD CONSTRAINT chk_orders_status CHECK (
    status IN (
      'pending',
      'payment_review',
      'processing',
      'confirmed',
      'shipped',
      'delivered',
      'cancelled',
      'failed_stock',
      'failed_coupon',
      'failed_order_items' -- Legacy value retained for existing backend/test compatibility
    )
  ),
  ADD CONSTRAINT chk_orders_payment_state CHECK (
    payment_state IN (
      'unpaid',
      'cod_pending',
      'cod_collected',
      'captured',
      'refund_required',
      'refund_initiated',
      'refund_completed',
      'refund_failed',
      'voided',
      'unverified_historical'
    )
  ),
  ADD CONSTRAINT chk_orders_review_reason CHECK (
    review_reason IS NULL
    OR review_reason IN (
      'insufficient_stock',
      'coupon_exhausted',
      'amount_mismatch',
      'currency_mismatch',
      'duplicate_capture',
      'late_capture',
      'payment_conflict',
      'unverified_legacy_payment',
      'fulfillment_error',
      'gateway_create_timeout',
      'manual_flag'
    )
  ),
  -- TEMPORARY ROLLING-DEPLOYMENT COMPATIBILITY CONSTRAINT (Batch 3.2C-1 -> 3.2C-6):
  -- Allows payment_state = 'unpaid' on processing/confirmed/shipped/delivered so
  -- currently deployed backend instances, unchanged process_order_payment, and
  -- current OrdersManagement.tsx continue functioning until Batch 3.2C-6 drains
  -- old backend instances, reconciles overlap rows, cuts over direct admin UPDATEs,
  -- and replaces this with strict chk_orders_status_payment_state.
  -- payment_review is strictly protected from day one (never 'unpaid'/'cod_pending').
  -- Explicit decision (P2-1): delivered allows refund_* states so DOA/post-delivery
  -- full refunds (per ReturnPolicy.tsx) preserve the delivery milestone instead of
  -- overwriting status to 'cancelled'. Pre-delivery full refunds cancel the order
  -- first, so processing/confirmed/shipped intentionally exclude refund_* states.
  ADD CONSTRAINT chk_orders_status_payment_state_compat CHECK (
    (status = 'pending' AND payment_state IN ('unpaid', 'cod_pending'))
    OR (status = 'payment_review' AND payment_state IN ('captured', 'refund_required', 'refund_initiated', 'refund_completed', 'refund_failed'))
    OR (status IN ('processing', 'confirmed', 'shipped') AND payment_state IN ('unpaid', 'captured', 'cod_pending', 'unverified_historical'))
    OR (status = 'delivered' AND payment_state IN ('unpaid', 'captured', 'cod_pending', 'cod_collected', 'refund_required', 'refund_initiated', 'refund_completed', 'refund_failed', 'unverified_historical'))
    OR (status IN ('cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') AND payment_state IN ('unpaid', 'voided', 'refund_required', 'refund_initiated', 'refund_completed', 'refund_failed', 'unverified_historical'))
  );

-- Authenticated ownership + non-null idempotency key uniqueness.
-- Guest checkout is NOT supported (rejected server-side with HTTP 401).
-- user_id IS NOT NULL also protects historical orders whose user_id became NULL
-- via auth.users ON DELETE SET NULL after account deletion.
CREATE UNIQUE INDEX idx_orders_user_idempotency_key
  ON public.orders (user_id, idempotency_key)
  WHERE user_id IS NOT NULL AND idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX idx_orders_razorpay_order_id
  ON public.orders (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

CREATE INDEX idx_orders_payment_state_review
  ON public.orders (status, payment_state, created_at DESC)
  WHERE status = 'payment_review'
     OR payment_state IN ('refund_required', 'refund_initiated', 'refund_failed');

COMMENT ON COLUMN public.orders.payment_state IS
  'Orthogonal financial state paired with orders.status. Starts unpaid (default) for rolling-deployment compatibility with legacy backend and unchanged process_order_payment.';
COMMENT ON CONSTRAINT chk_orders_status_payment_state_compat ON public.orders IS
  'TEMPORARY compatibility constraint (3.2C-1..3.2C-5): permits unpaid on processing/confirmed/shipped/delivered for old backend overlap. Replace with strict constraint in 3.2C-6 after draining old instances and reconciling overlap rows.';

-- ------------------------------------------------------------------------------
-- 3. INTERNAL TABLE: public.payment_attempts
-- ------------------------------------------------------------------------------
CREATE TABLE public.payment_attempts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider IN ('razorpay', 'cod')),
  razorpay_order_id text NULL CHECK (
    razorpay_order_id IS NULL
    OR razorpay_order_id ~ '^order_[A-Za-z0-9]+$'
  ),
  razorpay_payment_id text NULL CHECK (
    razorpay_payment_id IS NULL
    OR razorpay_payment_id ~ '^pay_[A-Za-z0-9]+$'
  ),
  provider_status text NULL CHECK (
    provider_status IS NULL
    OR pg_catalog.length(pg_catalog.btrim(provider_status)) BETWEEN 1 AND 64
  ),
  method text NULL CHECK (
    method IS NULL
    OR (
      pg_catalog.length(pg_catalog.btrim(method)) BETWEEN 1 AND 32
      AND method ~ '^[a-z0-9_]+$'
    )
  ),
  expected_amount_paise bigint NOT NULL CHECK (expected_amount_paise >= 0),
  expected_currency text NOT NULL DEFAULT 'INR' CHECK (expected_currency = 'INR'),
  actual_amount_paise bigint NULL CHECK (
    actual_amount_paise IS NULL
    OR actual_amount_paise >= 0
  ),
  -- No equality check to INR on actual_currency so mismatched-currency
  -- provider-confirmed captures are durably persisted for review/refund.
  actual_currency text NULL CHECK (
    actual_currency IS NULL
    OR actual_currency ~ '^[A-Z]{3}$'
  ),
  is_amount_mismatch boolean NOT NULL DEFAULT false,
  is_currency_mismatch boolean NOT NULL DEFAULT false,
  status text NOT NULL CHECK (
    status IN (
      'order_creating',
      'gateway_create_unknown',
      'gateway_order_created',
      'captured_unfulfilled',
      'fulfilled',
      'manual_review_required',
      'refund_required',
      'refund_initiated',
      'refund_completed',
      'refund_failed',
      'failed',
      'expired',
      'historical_cod',
      'historical_recorded',
      'historical_unverified'
    )
  ),
  verification_source text NULL CHECK (
    verification_source IS NULL
    OR verification_source IN ('verify_api', 'webhook', 'admin_reconcile', 'historical_backfill')
  ),
  verification_method text NULL CHECK (
    verification_method IS NULL
    OR verification_method IN ('checkout_hmac', 'webhook_hmac', 'provider_api_reconcile', 'historical_backfill')
  ),
  -- Source-independent authoritative provider verification timestamp (required for TX2).
  provider_verified_at timestamptz NULL,
  -- Optional provenance timestamps (never required by TX2; never fabricated for backfill).
  checkout_signature_verified_at timestamptz NULL,
  webhook_signature_verified_at timestamptz NULL,
  gateway_captured_at timestamptz NULL,
  is_primary_capture boolean NOT NULL DEFAULT false,
  is_duplicate_capture boolean NOT NULL DEFAULT false,
  is_late_capture boolean NOT NULL DEFAULT false,
  review_reason text NULL CHECK (
    review_reason IS NULL
    OR review_reason IN (
      'insufficient_stock',
      'coupon_exhausted',
      'amount_mismatch',
      'currency_mismatch',
      'duplicate_capture',
      'late_capture',
      'payment_conflict',
      'unverified_legacy_payment',
      'fulfillment_error',
      'gateway_create_timeout',
      'manual_flag'
    )
  ),
  fulfillment_retry_count integer NOT NULL DEFAULT 0 CHECK (fulfillment_retry_count >= 0),
  next_fulfillment_retry_at timestamptz NULL,
  last_error_code text NULL CHECK (
    last_error_code IS NULL
    OR pg_catalog.length(last_error_code) <= 64
  ),
  last_error_summary text NULL CHECK (
    last_error_summary IS NULL
    OR pg_catalog.length(last_error_summary) <= 300
  ),
  gateway_snapshot pg_catalog.jsonb NULL,
  fulfilled_payment_id uuid NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  is_historical_backfill boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_payment_attempts_amount_mismatch_consistent CHECK (
    (actual_amount_paise IS NULL AND NOT is_amount_mismatch)
    OR (actual_amount_paise IS NOT NULL AND is_amount_mismatch = (actual_amount_paise <> expected_amount_paise))
  ),
  CONSTRAINT chk_payment_attempts_currency_mismatch_consistent CHECK (
    (actual_currency IS NULL AND NOT is_currency_mismatch)
    OR (actual_currency IS NOT NULL AND is_currency_mismatch = (actual_currency <> expected_currency))
  ),
  CONSTRAINT chk_payment_attempts_mutually_exclusive_flags CHECK (
    NOT (is_duplicate_capture AND is_late_capture)
  ),
  CONSTRAINT chk_payment_attempts_primary_capture_eligible CHECK (
    NOT is_primary_capture
    OR (
      NOT is_amount_mismatch
      AND NOT is_currency_mismatch
      AND NOT is_duplicate_capture
      AND NOT is_late_capture
      AND actual_amount_paise IS NOT NULL
      AND actual_amount_paise = expected_amount_paise
      AND actual_currency IS NOT NULL
      AND actual_currency = expected_currency
    )
  ),
  CONSTRAINT chk_payment_attempts_no_fabricated_historical_verify CHECK (
    NOT is_historical_backfill
    OR (
      provider_verified_at IS NULL
      AND checkout_signature_verified_at IS NULL
      AND webhook_signature_verified_at IS NULL
      AND gateway_captured_at IS NULL
    )
  ),
  CONSTRAINT chk_payment_attempts_fulfilled_requirements CHECK (
    status <> 'fulfilled'
    OR (
      is_primary_capture
      AND fulfilled_payment_id IS NOT NULL
      AND provider_verified_at IS NOT NULL
      AND provider_status = 'captured'
      AND verification_source IS NOT NULL
      AND verification_method IS NOT NULL
      AND (provider <> 'razorpay' OR razorpay_payment_id IS NOT NULL)
    )
  )
);

CREATE INDEX idx_payment_attempts_order_created
  ON public.payment_attempts (order_id, created_at DESC);

CREATE UNIQUE INDEX idx_payment_attempts_active_order_slot
  ON public.payment_attempts (order_id)
  WHERE status IN ('order_creating', 'gateway_create_unknown', 'gateway_order_created');

CREATE UNIQUE INDEX idx_payment_attempts_primary_capture
  ON public.payment_attempts (order_id)
  WHERE is_primary_capture = true;

CREATE UNIQUE INDEX idx_payment_attempts_razorpay_payment_id
  ON public.payment_attempts (razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL;

CREATE INDEX idx_payment_attempts_razorpay_order_id
  ON public.payment_attempts (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

CREATE UNIQUE INDEX idx_payment_attempts_fulfilled_payment_id
  ON public.payment_attempts (fulfilled_payment_id)
  WHERE fulfilled_payment_id IS NOT NULL;

CREATE INDEX idx_payment_attempts_retry_queue
  ON public.payment_attempts (status, next_fulfillment_retry_at)
  WHERE status = 'captured_unfulfilled' AND next_fulfillment_retry_at IS NOT NULL;

CREATE INDEX idx_payment_attempts_review_queue
  ON public.payment_attempts (status, created_at DESC)
  WHERE status IN ('manual_review_required', 'refund_required', 'refund_initiated', 'refund_failed');

-- Reuses existing public.update_updated_at_column() (defined with SET search_path = public
-- in 20260209064905). Shared helper is intentionally left unmodified in C-1.
CREATE TRIGGER update_payment_attempts_updated_at
  BEFORE UPDATE ON public.payment_attempts
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

COMMENT ON TABLE public.payment_attempts IS
  'Canonical internal payment-attempt and durable capture-evidence ledger. Not directly accessible to anon or authenticated roles.';

-- ------------------------------------------------------------------------------
-- 4. INTERNAL TABLE: public.webhook_events
-- ------------------------------------------------------------------------------
CREATE TABLE public.webhook_events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  provider text NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  event_id text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(event_id)) BETWEEN 1 AND 255),
  event_type text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(event_type)) BETWEEN 1 AND 128),
  payload_sha256 text NOT NULL CHECK (
    pg_catalog.length(payload_sha256) = 64
    AND payload_sha256 ~ '^[0-9a-f]{64}$'
  ),
  payload_summary pg_catalog.jsonb NULL,
  razorpay_order_id text NULL,
  razorpay_payment_id text NULL,
  razorpay_refund_id text NULL,
  -- Delivery processing state strictly separated from order/payment domain_outcome.
  status text NOT NULL DEFAULT 'received' CHECK (
    status IN ('received', 'processing', 'processed', 'ignored', 'retry_pending', 'dead_letter')
  ),
  domain_outcome text NULL CHECK (
    domain_outcome IS NULL
    OR domain_outcome IN (
      'fulfilled',
      'legacy_fulfillment_reconciled',
      'payment_review',
      'mismatch_review',
      'duplicate_capture_review',
      'late_capture_review',
      'payment_conflict_review',
      'refund_updated',
      'payment_failed_recorded',
      'no_op'
    )
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_retry_at timestamptz NULL,
  claimed_at timestamptz NULL,
  last_error text NULL CHECK (
    last_error IS NULL
    OR pg_catalog.length(last_error) <= 300
  ),
  received_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  processed_at timestamptz NULL,
  CONSTRAINT chk_webhook_events_processed_at CHECK (
    status <> 'processed'
    OR processed_at IS NOT NULL
  ),
  CONSTRAINT chk_webhook_events_dead_letter_reason CHECK (
    status <> 'dead_letter'
    OR (last_error IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(last_error)) >= 5)
  )
);

CREATE UNIQUE INDEX idx_webhook_events_provider_event_id
  ON public.webhook_events (provider, event_id);

CREATE INDEX idx_webhook_events_type_status_received
  ON public.webhook_events (event_type, status, received_at DESC);

CREATE INDEX idx_webhook_events_retry_queue
  ON public.webhook_events (status, next_retry_at)
  WHERE status = 'retry_pending';

CREATE INDEX idx_webhook_events_razorpay_order_id
  ON public.webhook_events (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

CREATE INDEX idx_webhook_events_razorpay_payment_id
  ON public.webhook_events (razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL;

CREATE INDEX idx_webhook_events_razorpay_refund_id
  ON public.webhook_events (razorpay_refund_id)
  WHERE razorpay_refund_id IS NOT NULL;

COMMENT ON TABLE public.webhook_events IS
  'Durable webhook deduplication and inbox processing table. status tracks delivery ingestion only; domain_outcome records payment/order outcome separately.';

-- ------------------------------------------------------------------------------
-- 5. INTERNAL TABLE: public.payment_refunds
-- ------------------------------------------------------------------------------
CREATE TABLE public.payment_refunds (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  payment_attempt_id uuid NOT NULL REFERENCES public.payment_attempts(id) ON DELETE RESTRICT,
  razorpay_payment_id text NOT NULL CHECK (razorpay_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  razorpay_refund_id text NULL CHECK (
    razorpay_refund_id IS NULL
    OR razorpay_refund_id ~ '^rfnd_[A-Za-z0-9]+$'
  ),
  idempotency_key text NOT NULL CHECK (
    pg_catalog.length(idempotency_key) BETWEEN 10 AND 128
    AND idempotency_key ~ '^[A-Za-z0-9_-]+$'
  ),
  receipt text NOT NULL CHECK (pg_catalog.length(receipt) BETWEEN 1 AND 40),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  -- Supports mismatched-currency captures without blocking obligation persistence.
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason text NOT NULL CHECK (
    reason IN (
      'stock_shortage',
      'coupon_exhausted',
      'duplicate_capture',
      'late_capture',
      'amount_mismatch',
      'currency_mismatch',
      'customer_cancellation',
      'admin_manual'
    )
  ),
  status text NOT NULL DEFAULT 'requested' CHECK (
    status IN (
      'requested',
      'approved',
      'processing',
      'completed',
      'failed',
      'unknown_outcome',
      'cancelled'
    )
  ),
  initiation_payload_hash text NULL CHECK (
    initiation_payload_hash IS NULL
    OR (
      pg_catalog.length(initiation_payload_hash) = 64
      AND initiation_payload_hash ~ '^[0-9a-f]{64}$'
    )
  ),
  initiation_started_at timestamptz NULL,
  requested_by_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  -- ON DELETE SET NULL preserved so deleting an admin auth user never fails.
  -- approved_by_actor_ref (no FK), approved_by_role, and approved_at remain as
  -- immutable historical evidence only (never substitutes for live auth checks).
  approved_by_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_by_actor_ref uuid NULL,
  approved_by_role text NULL CHECK (
    approved_by_role IS NULL
    OR approved_by_role IN ('admin', 'super_admin')
  ),
  approved_at timestamptz NULL,
  cancelled_by_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  cancelled_at timestamptz NULL,
  cancellation_reason text NULL CHECK (
    cancellation_reason IS NULL
    OR cancellation_reason IN ('restocked_and_fulfilled', 'admin_cancelled')
  ),
  reconciliation_completeness text NULL CHECK (
    reconciliation_completeness IS NULL
    OR reconciliation_completeness IN (
      'complete',
      'incomplete_page_limit',
      'incomplete_provider_error',
      'incomplete_malformed_response'
    )
  ),
  last_reconciled_at timestamptz NULL,
  last_error_code text NULL CHECK (
    last_error_code IS NULL
    OR pg_catalog.length(last_error_code) <= 64
  ),
  last_error_summary text NULL CHECK (
    last_error_summary IS NULL
    OR pg_catalog.length(last_error_summary) <= 300
  ),
  reconciliation_notes text NULL,
  completed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  -- Requires durable non-FK approval evidence (approved_by_actor_ref,
  -- approved_by_role, approved_at) so deleting the approving auth.users row
  -- (ON DELETE SET NULL) never triggers 23514 and never loses exact actor identity.
  -- Transition-time equality approved_by_actor_ref = approved_by_user_id is
  -- enforced by trg_payment_refunds_guard.
  CONSTRAINT chk_payment_refunds_approval CHECK (
    status NOT IN ('approved', 'processing', 'completed', 'unknown_outcome')
    OR (
      approved_by_actor_ref IS NOT NULL
      AND approved_by_role IS NOT NULL
      AND approved_at IS NOT NULL
    )
  ),
  CONSTRAINT chk_payment_refunds_initiation CHECK (
    status NOT IN ('processing', 'unknown_outcome')
    OR (initiation_payload_hash IS NOT NULL AND initiation_started_at IS NOT NULL)
  ),
  CONSTRAINT chk_payment_refunds_cancellation CHECK (
    status <> 'cancelled'
    OR (cancelled_at IS NOT NULL AND cancellation_reason IS NOT NULL)
  ),
  -- Completed refunds require completed_at plus either a gateway refund ID or
  -- documented manual settlement evidence (e.g. NEFT/IMPS UTR reference).
  CONSTRAINT chk_payment_refunds_completed CHECK (
    status <> 'completed'
    OR (
      completed_at IS NOT NULL
      AND (
        razorpay_refund_id IS NOT NULL
        OR (reconciliation_notes IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(reconciliation_notes)) >= 5)
      )
    )
  ),
  CONSTRAINT chk_payment_refunds_failed_reason CHECK (
    status <> 'failed'
    OR (
      (last_error_code IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(last_error_code)) > 0)
      OR (last_error_summary IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(last_error_summary)) >= 5)
    )
  )
);

CREATE INDEX idx_payment_refunds_order_id
  ON public.payment_refunds (order_id, created_at DESC);

-- Full refunds only for soft launch: at most one active/completed full refund per attempt.
-- failed and cancelled rows remain immutable while allowing a fresh retry/reissue row.
CREATE UNIQUE INDEX idx_payment_refunds_attempt_active
  ON public.payment_refunds (payment_attempt_id)
  WHERE status NOT IN ('failed', 'cancelled');

CREATE INDEX idx_payment_refunds_razorpay_payment_id
  ON public.payment_refunds (razorpay_payment_id);

CREATE UNIQUE INDEX idx_payment_refunds_razorpay_refund_id
  ON public.payment_refunds (razorpay_refund_id)
  WHERE razorpay_refund_id IS NOT NULL;

CREATE UNIQUE INDEX idx_payment_refunds_idempotency_key
  ON public.payment_refunds (idempotency_key);

CREATE UNIQUE INDEX idx_payment_refunds_receipt
  ON public.payment_refunds (receipt);

CREATE INDEX idx_payment_refunds_review_queue
  ON public.payment_refunds (status, created_at DESC)
  WHERE status IN ('requested', 'approved', 'processing', 'unknown_outcome', 'failed');

-- update_payment_refunds_updated_at is defined in Section 8b using dedicated
-- public.touch_payment_refunds_updated_at() (leaves shared helper unchanged).

COMMENT ON TABLE public.payment_refunds IS
  'Authoritative full-refund obligation and reconciliation ledger. Failed, cancelled, and completed rows are protected against business-column UPDATE and all DELETE by trg_payment_refunds_guard (excluding ON DELETE SET NULL on user FKs); unknown_outcome locks retries until complete provider reconciliation. Trigger guards do not prevent deliberate owner/superuser DDL.';

-- ------------------------------------------------------------------------------
-- 6. INTERNAL APPEND-ONLY TABLE: public.payment_admin_audit_log
-- ------------------------------------------------------------------------------
CREATE TABLE public.payment_admin_audit_log (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  actor_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('admin', 'service_role', 'webhook', 'system')),
  action text NOT NULL CHECK (
    action IN (
      'capture_recorded',
      'fulfillment_succeeded',
      'fulfillment_failed',
      'fulfillment_transient_error',
      'legacy_fulfillment_reconciled',
      'payment_conflict_detected',
      'refund_requested',
      'refund_approved',
      'refund_cancelled',
      'refund_superseded_by_fulfillment',
      'refund_initiation_claimed',
      'refund_outcome_unknown',
      'refund_outcome_recorded',
      'refund_reissued',
      'refund_failed_recovery_reconciled',
      'order_status_changed',
      'manual_reconcile'
    )
  ),
  order_id uuid NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  payment_attempt_id uuid NULL REFERENCES public.payment_attempts(id) ON DELETE RESTRICT,
  refund_id uuid NULL REFERENCES public.payment_refunds(id) ON DELETE RESTRICT,
  previous_state pg_catalog.jsonb NULL,
  new_state pg_catalog.jsonb NULL,
  reason text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(reason)) BETWEEN 3 AND 500),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX idx_payment_admin_audit_order_created
  ON public.payment_admin_audit_log (order_id, created_at DESC)
  WHERE order_id IS NOT NULL;

CREATE INDEX idx_payment_admin_audit_attempt_created
  ON public.payment_admin_audit_log (payment_attempt_id, created_at DESC)
  WHERE payment_attempt_id IS NOT NULL;

CREATE INDEX idx_payment_admin_audit_refund_created
  ON public.payment_admin_audit_log (refund_id, created_at DESC)
  WHERE refund_id IS NOT NULL;

CREATE INDEX idx_payment_admin_audit_created
  ON public.payment_admin_audit_log (created_at DESC);

COMMENT ON TABLE public.payment_admin_audit_log IS
  'Immutable append-only audit log for payment recovery, fulfillment retry, refund approval/reconciliation, and guarded order status transitions. order_id, payment_attempt_id, and refund_id are intentionally all nullable (decision P3-7) to allow global reconciliation sweep and orphan-event audit entries that cannot yet resolve an internal order.';

-- ------------------------------------------------------------------------------
-- 7. INTERNAL APPEND-ONLY TABLE: public.order_stock_movements
-- ------------------------------------------------------------------------------
-- Dedicated table because public.inventory_audit_log is strictly scoped to manual
-- Admin/Super Admin adjustments ('relative'/'absolute') and excludes NULL actor_id
-- from its uniqueness index.
CREATE TABLE public.order_stock_movements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  payment_attempt_id uuid NULL REFERENCES public.payment_attempts(id) ON DELETE RESTRICT,
  product_id uuid NULL REFERENCES public.products(id) ON DELETE SET NULL,
  product_slug text NOT NULL,
  product_name text NOT NULL,
  movement_type text NOT NULL CHECK (
    movement_type IN ('order_fulfillment_deduction', 'order_cancel_restock')
  ),
  delta integer NOT NULL CHECK (delta <> 0),
  previous_stock integer NOT NULL CHECK (previous_stock >= 0),
  new_stock integer NOT NULL CHECK (new_stock >= 0),
  actor_user_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('admin', 'service_role', 'webhook', 'system')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_order_stock_movements_math CHECK (new_stock = previous_stock + delta),
  CONSTRAINT chk_order_stock_movements_direction CHECK (
    (movement_type = 'order_fulfillment_deduction' AND delta < 0)
    OR (movement_type = 'order_cancel_restock' AND delta > 0)
  )
);

CREATE UNIQUE INDEX idx_order_stock_movements_deduction_unique
  ON public.order_stock_movements (order_id, product_id, movement_type)
  WHERE movement_type = 'order_fulfillment_deduction' AND product_id IS NOT NULL;

CREATE INDEX idx_order_stock_movements_order_created
  ON public.order_stock_movements (order_id, created_at DESC);

CREATE INDEX idx_order_stock_movements_product_created
  ON public.order_stock_movements (product_id, created_at DESC)
  WHERE product_id IS NOT NULL;

COMMENT ON TABLE public.order_stock_movements IS
  'Immutable append-only ledger for automated prepaid order stock deductions (TX2) and future guarded cancellation restocks. Does not modify public.inventory_audit_log.';

-- ------------------------------------------------------------------------------
-- 8. RLS & FORCE ROW LEVEL SECURITY ON ALL FIVE INTERNAL TABLES
-- ------------------------------------------------------------------------------
-- Zero policies for PUBLIC, anon, or authenticated -> default deny even if granted.
ALTER TABLE public.payment_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_attempts FORCE ROW LEVEL SECURITY;

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.webhook_events FORCE ROW LEVEL SECURITY;

ALTER TABLE public.payment_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_refunds FORCE ROW LEVEL SECURITY;

ALTER TABLE public.payment_admin_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_admin_audit_log FORCE ROW LEVEL SECURITY;

ALTER TABLE public.order_stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_stock_movements FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 8b. DATABASE-LEVEL IMMUTABILITY & APPROVAL-TRANSITION GUARD TRIGGERS (P1-1, P1-2)
-- ------------------------------------------------------------------------------
-- Note: These triggers guard against accidental application, service_role, and
-- SECURITY DEFINER RPC mutations. They do NOT protect against deliberate
-- table-owner or superuser DDL intervention (e.g. DISABLE TRIGGER / DROP TRIGGER).

CREATE FUNCTION public.prevent_payment_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_AUDIT_TABLE: % on %.% is forbidden. Table is append-only.',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER trg_payment_admin_audit_log_immutable
  BEFORE UPDATE OR DELETE ON public.payment_admin_audit_log
  FOR EACH ROW EXECUTE FUNCTION public.prevent_payment_audit_mutation();

CREATE TRIGGER trg_order_stock_movements_immutable
  BEFORE UPDATE OR DELETE ON public.order_stock_movements
  FOR EACH ROW EXECUTE FUNCTION public.prevent_payment_audit_mutation();

CREATE FUNCTION public.guard_payment_refunds_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE_REFUND_ROW: DELETE on public.payment_refunds is forbidden.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IN ('approved', 'processing', 'completed', 'unknown_outcome')
       AND (
         NEW.approved_by_user_id IS NULL
         OR NEW.approved_by_actor_ref IS NULL
         OR NEW.approved_by_actor_ref <> NEW.approved_by_user_id
         OR NEW.approved_by_role IS NULL
         OR NEW.approved_at IS NULL
       ) THEN
      RAISE EXCEPTION 'APPROVAL_EVIDENCE_REQUIRED: Refund cannot enter status % without matching approved_by_user_id, approved_by_actor_ref, approved_by_role, and approved_at.',
        NEW.status;
    END IF;

    IF NEW.approved_by_actor_ref IS NOT NULL
       AND (NEW.approved_by_user_id IS NULL OR NEW.approved_by_actor_ref <> NEW.approved_by_user_id) THEN
      RAISE EXCEPTION 'APPROVAL_EVIDENCE_MISMATCH: approved_by_actor_ref must match approved_by_user_id on INSERT.';
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  -- Terminal states (failed, cancelled, completed) are immutable except for
  -- PostgreSQL ON DELETE SET NULL cascades clearing user FK columns to NULL.
  -- approved_by_actor_ref is NOT excluded and remains permanently immutable.
  -- Trigger name sorts before update_payment_refunds_updated_at ('t' < 'u'),
  -- so NEW.updated_at still matches OLD.updated_at during this check.
  IF OLD.status IN ('failed', 'cancelled', 'completed') THEN
    IF (pg_catalog.to_jsonb(NEW) OPERATOR(pg_catalog.-) ARRAY['requested_by_user_id', 'approved_by_user_id', 'cancelled_by_user_id'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(OLD) OPERATOR(pg_catalog.-) ARRAY['requested_by_user_id', 'approved_by_user_id', 'cancelled_by_user_id'])
       OR (NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id AND NEW.requested_by_user_id IS NOT NULL)
       OR (NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id AND NEW.approved_by_user_id IS NOT NULL)
       OR (NEW.cancelled_by_user_id IS DISTINCT FROM OLD.cancelled_by_user_id AND NEW.cancelled_by_user_id IS NOT NULL) THEN
      RAISE EXCEPTION 'IMMUTABLE_REFUND_ROW: Cannot modify terminal refund row in status %.', OLD.status;
    END IF;
    RETURN NEW;
  END IF;

  -- Explicit refund state-regression protection (P2).
  IF (OLD.status IN ('approved', 'processing', 'unknown_outcome') AND NEW.status = 'requested')
     OR (OLD.status IN ('processing', 'unknown_outcome') AND NEW.status IN ('approved', 'cancelled')) THEN
    RAISE EXCEPTION 'INVALID_REFUND_TRANSITION: Refund transition % -> % is forbidden.',
      OLD.status, NEW.status;
  END IF;

  -- Transition into approved/processing/completed/unknown_outcome requires
  -- live non-null approver identity matching approved_by_actor_ref, role, and timestamp.
  IF OLD.status NOT IN ('approved', 'processing', 'completed', 'unknown_outcome')
     AND NEW.status IN ('approved', 'processing', 'completed', 'unknown_outcome') THEN
    IF NEW.approved_by_user_id IS NULL
       OR NEW.approved_by_actor_ref IS NULL
       OR NEW.approved_by_actor_ref <> NEW.approved_by_user_id
       OR NEW.approved_by_role IS NULL
       OR NEW.approved_at IS NULL THEN
      RAISE EXCEPTION 'APPROVAL_EVIDENCE_REQUIRED: Refund transition % -> % requires matching approved_by_user_id, approved_by_actor_ref, approved_by_role, and approved_at.',
        OLD.status, NEW.status;
    END IF;
  END IF;

  -- Once approval evidence is recorded on a non-terminal row, approved_at,
  -- approved_by_role, and approved_by_actor_ref cannot be altered or cleared
  -- (only approved_by_user_id may transition to NULL via ON DELETE SET NULL).
  IF OLD.approved_at IS NOT NULL OR OLD.approved_by_actor_ref IS NOT NULL THEN
    IF NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.approved_by_role IS DISTINCT FROM OLD.approved_by_role
       OR NEW.approved_by_actor_ref IS DISTINCT FROM OLD.approved_by_actor_ref
       OR (NEW.approved_by_user_id IS DISTINCT FROM OLD.approved_by_user_id AND NEW.approved_by_user_id IS NOT NULL) THEN
      RAISE EXCEPTION 'IMMUTABLE_APPROVAL_EVIDENCE: Existing refund approval evidence cannot be modified or replaced.';
    END IF;
  END IF;

  -- Protect requester and canceller attribution against non-null reassignment
  -- while preserving legitimate auth.users ON DELETE SET NULL behavior.
  IF OLD.requested_by_user_id IS NOT NULL
     AND NEW.requested_by_user_id IS DISTINCT FROM OLD.requested_by_user_id
     AND NEW.requested_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'IMMUTABLE_ATTRIBUTION_EVIDENCE: requested_by_user_id cannot be reassigned.';
  END IF;

  IF OLD.cancelled_by_user_id IS NOT NULL
     AND NEW.cancelled_by_user_id IS DISTINCT FROM OLD.cancelled_by_user_id
     AND NEW.cancelled_by_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'IMMUTABLE_ATTRIBUTION_EVIDENCE: cancelled_by_user_id cannot be reassigned.';
  END IF;

  RETURN NEW;
END;
$$;

-- Trigger name sorts before update_payment_refunds_updated_at ('t' < 'u').
CREATE TRIGGER trg_payment_refunds_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.payment_refunds
  FOR EACH ROW EXECUTE FUNCTION public.guard_payment_refunds_mutation();

-- Dedicated updated_at trigger for public.payment_refunds (P3 terminal hygiene):
-- Leaves shared public.update_updated_at_column() untouched and avoids
-- pg_trigger_depth(). Terminal rows allowed past trg_payment_refunds_guard
-- (user FK -> NULL only) retain their original updated_at timestamp.
CREATE FUNCTION public.touch_payment_refunds_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.status IN ('failed', 'cancelled', 'completed') THEN
    NEW.updated_at := OLD.updated_at;
  ELSE
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER update_payment_refunds_updated_at
  BEFORE UPDATE ON public.payment_refunds
  FOR EACH ROW EXECUTE FUNCTION public.touch_payment_refunds_updated_at();

-- Trigger functions fire internally via trigger execution; revoke direct EXECUTE.
REVOKE ALL ON FUNCTION public.prevent_payment_audit_mutation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_payment_refunds_mutation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.touch_payment_refunds_updated_at() FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 9. EXPLICIT PRIVILEGE HARDENING (ACCOUNTS FOR postgres & supabase_admin DEFAULTS)
-- ------------------------------------------------------------------------------
-- Clear any grants inherited from postgres or supabase_admin default privileges
-- on every newly created internal table, then grant strictly minimal service_role access.

REVOKE ALL ON TABLE public.payment_attempts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.payment_attempts TO service_role;

REVOKE ALL ON TABLE public.webhook_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.webhook_events TO service_role;

REVOKE ALL ON TABLE public.payment_refunds FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.payment_refunds TO service_role;

-- Append-only: service_role may SELECT and INSERT only (no UPDATE, DELETE, or TRUNCATE).
REVOKE ALL ON TABLE public.payment_admin_audit_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.payment_admin_audit_log TO service_role;

REVOKE ALL ON TABLE public.order_stock_movements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.order_stock_movements TO service_role;

-- Remediate public.payments:
-- Step 9a: Revoke table-level grants from PUBLIC, anon, and authenticated.
--          (Column-level REVOKE alone does NOT override table-level SELECT.)
--          service_role and table owner privileges are preserved intact.
REVOKE ALL ON TABLE public.payments FROM PUBLIC, anon, authenticated;

-- Step 9b: Explicitly revoke any column-level grants on public.payments for safety.
DO $$
DECLARE
  v_col record;
BEGIN
  FOR v_col IN
    SELECT a.attname
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.payments'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE SELECT (%I), INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.payments FROM PUBLIC, anon, authenticated',
      v_col.attname,
      v_col.attname,
      v_col.attname,
      v_col.attname
    );
  END LOOP;
END $$;

-- Step 9c: Re-grant explicit safe customer/admin SELECT columns to authenticated only.
--          gateway_response is deliberately excluded from all client roles.
GRANT SELECT (
  id,
  order_id,
  method,
  status,
  transaction_id,
  amount,
  created_at
) ON TABLE public.payments TO authenticated;

-- ------------------------------------------------------------------------------
-- 10. POST-MIGRATION FAIL-CLOSED ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl text;
  v_priv text;
  v_col text;
  v_safe_cols text[] := ARRAY['id', 'order_id', 'method', 'status', 'transaction_id', 'amount', 'created_at'];
  v_all_tbl_privs text[] := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  v_all_col_privs text[] := ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];
  v_is_append_only boolean;
  v_rls boolean;
  v_force_rls boolean;
  v_policy_count integer;
  v_has_unique boolean;
  v_has_cascade boolean;
  v_bad_grants boolean;
  v_bad_col_grants boolean;
  v_trg_ok boolean;
  v_fn_ok boolean;
  v_fn_oid oid;
BEGIN
  -- 10a. Preserve idx_payments_order_id_unique and exact single-column
  --      payments(order_id) -> orders(id) ON DELETE CASCADE foreign key (P3-5)
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE ns.nspname = 'public'
      AND idx.relname = 'idx_payments_order_id_unique'
      AND i.indrelid = 'public.payments'::regclass
      AND i.indisunique
      AND i.indisvalid
      AND i.indnatts = 1
      AND i.indpred IS NULL
      AND a.attname = 'order_id'
  ) INTO v_has_unique;

  IF NOT COALESCE(v_has_unique, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: idx_payments_order_id_unique missing or invalid.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src ON src.attrelid = con.conrelid AND src.attnum = con.conkey[1]
    JOIN pg_catalog.pg_attribute dst ON dst.attrelid = con.confrelid AND dst.attnum = con.confkey[1]
    WHERE con.conrelid = 'public.payments'::regclass
      AND con.confrelid = 'public.orders'::regclass
      AND con.contype = 'f'
      AND con.confdeltype = 'c'
      AND pg_catalog.array_length(con.conkey, 1) = 1
      AND pg_catalog.array_length(con.confkey, 1) = 1
      AND src.attname = 'order_id'
      AND dst.attname = 'id'
  ) INTO v_has_cascade;

  IF NOT COALESCE(v_has_cascade, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Exact payments(order_id) -> orders(id) ON DELETE CASCADE FK missing.';
  END IF;

  -- 10b. Verify RLS + FORCE RLS + zero policies + complete 7-privilege table and
  --      4-privilege column checks on all five internal tables (P2-2)
  FOREACH v_tbl IN ARRAY ARRAY[
    'public.payment_attempts',
    'public.webhook_events',
    'public.payment_refunds',
    'public.payment_admin_audit_log',
    'public.order_stock_movements'
  ] LOOP
    v_is_append_only := v_tbl IN ('public.payment_admin_audit_log', 'public.order_stock_movements');

    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_rls, v_force_rls
    FROM pg_catalog.pg_class c
    WHERE c.oid = v_tbl::regclass;

    IF NOT COALESCE(v_rls, false) OR NOT COALESCE(v_force_rls, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Table % must have RLS and FORCE ROW LEVEL SECURITY enabled.', v_tbl;
    END IF;

    SELECT pg_catalog.count(*) INTO v_policy_count
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'public'
      AND 'public.' || p.tablename = v_tbl;

    IF v_policy_count > 0 THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected RLS policy count (%) on internal table %.', v_policy_count, v_tbl;
    END IF;

    -- Client roles must hold zero table-level privileges across all 7 privilege types.
    FOREACH v_priv IN ARRAY v_all_tbl_privs LOOP
      IF pg_catalog.has_table_privilege('anon', v_tbl, v_priv)
         OR pg_catalog.has_table_privilege('authenticated', v_tbl, v_priv) THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: anon or authenticated retains % table privilege on internal table %.',
          v_priv, v_tbl;
      END IF;
    END LOOP;

    -- Client roles must hold zero effective column-level privileges on every column.
    FOR v_col IN
      SELECT a.attname
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = v_tbl::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
    LOOP
      FOREACH v_priv IN ARRAY v_all_col_privs LOOP
        IF pg_catalog.has_column_privilege('anon', v_tbl, v_col, v_priv)
           OR pg_catalog.has_column_privilege('authenticated', v_tbl, v_col, v_priv) THEN
          RAISE EXCEPTION 'ASSERTION_FAILED: anon or authenticated retains % column privilege on %.%.',
            v_priv, v_tbl, v_col;
        END IF;
      END LOOP;
    END LOOP;

    -- service_role must hold exact intended table-level privileges only.
    IF NOT pg_catalog.has_table_privilege('service_role', v_tbl, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('service_role', v_tbl, 'INSERT') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: service_role missing SELECT/INSERT on %.', v_tbl;
    END IF;

    IF v_is_append_only THEN
      IF pg_catalog.has_table_privilege('service_role', v_tbl, 'UPDATE') THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: service_role must not hold UPDATE on append-only table %.', v_tbl;
      END IF;
    ELSE
      IF NOT pg_catalog.has_table_privilege('service_role', v_tbl, 'UPDATE') THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: service_role missing UPDATE on %.', v_tbl;
      END IF;
    END IF;

    IF pg_catalog.has_table_privilege('service_role', v_tbl, 'DELETE')
       OR pg_catalog.has_table_privilege('service_role', v_tbl, 'TRUNCATE')
       OR pg_catalog.has_table_privilege('service_role', v_tbl, 'REFERENCES')
       OR pg_catalog.has_table_privilege('service_role', v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: service_role holds forbidden DELETE/TRUNCATE/REFERENCES/TRIGGER on %.', v_tbl;
    END IF;
  END LOOP;

  -- 10c. Verify public.payments complete table-level & every-column effective privilege matrix (P2-2)
  FOREACH v_priv IN ARRAY v_all_tbl_privs LOOP
    IF pg_catalog.has_table_privilege('anon', 'public.payments', v_priv)
       OR pg_catalog.has_table_privilege('authenticated', 'public.payments', v_priv) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: anon or authenticated retains table-level % on public.payments.', v_priv;
    END IF;
  END LOOP;

  FOR v_col IN
    SELECT a.attname
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.payments'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    -- anon must hold zero effective column privileges on every column.
    FOREACH v_priv IN ARRAY v_all_col_privs LOOP
      IF pg_catalog.has_column_privilege('anon', 'public.payments', v_col, v_priv) THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: anon retains % column privilege on public.payments.%.', v_priv, v_col;
      END IF;
    END LOOP;

    -- authenticated must hold zero INSERT/UPDATE/REFERENCES on every column.
    FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF pg_catalog.has_column_privilege('authenticated', 'public.payments', v_col, v_priv) THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: authenticated retains % column privilege on public.payments.%.', v_priv, v_col;
      END IF;
    END LOOP;

    -- authenticated must hold SELECT on ONLY the seven approved safe columns.
    IF v_col = ANY(v_safe_cols) THEN
      IF NOT pg_catalog.has_column_privilege('authenticated', 'public.payments', v_col, 'SELECT') THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: authenticated lost SELECT on approved safe public.payments column %.', v_col;
      END IF;
    ELSE
      IF pg_catalog.has_column_privilege('authenticated', 'public.payments', v_col, 'SELECT') THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: authenticated retains forbidden SELECT on public.payments column %.', v_col;
      END IF;
    END IF;
  END LOOP;

  IF NOT (
    pg_catalog.has_table_privilege('service_role', 'public.payments', 'SELECT')
    AND pg_catalog.has_table_privilege('service_role', 'public.payments', 'INSERT')
    AND pg_catalog.has_table_privilege('service_role', 'public.payments', 'UPDATE')
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: service_role missing required privileges on public.payments.';
  END IF;

  -- 10d. Verify zero PUBLIC grantee (0) entries remain in pg_class.relacl AND
  --      pg_attribute.attacl across public.payments and all five internal tables (P2-2)
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c,
         pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN (
      'public.payments'::regclass,
      'public.payment_attempts'::regclass,
      'public.webhook_events'::regclass,
      'public.payment_refunds'::regclass,
      'public.payment_admin_audit_log'::regclass,
      'public.order_stock_movements'::regclass
    )
      AND a.grantee = 0
  ) INTO v_bad_grants;

  IF COALESCE(v_bad_grants, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected PUBLIC table ACL (pg_class.relacl) detected on payments or internal recovery tables.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute att,
         pg_catalog.aclexplode(att.attacl) a
    WHERE att.attrelid IN (
      'public.payments'::regclass,
      'public.payment_attempts'::regclass,
      'public.webhook_events'::regclass,
      'public.payment_refunds'::regclass,
      'public.payment_admin_audit_log'::regclass,
      'public.order_stock_movements'::regclass
    )
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = 0
  ) INTO v_bad_col_grants;

  IF COALESCE(v_bad_col_grants, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected PUBLIC column ACL (pg_attribute.attacl) detected on payments or internal recovery tables.';
  END IF;

  -- 10e. Verify trigger identity (name, table, timing/events tgtype bitmask,
  --      target function tgfoid, enabled state 'O') and guard function
  --      empty search_path + zero client/PUBLIC EXECUTE (P3).
  --      PostgreSQL pg_trigger.tgtype bitmask: ROW=1, BEFORE=2, INSERT=4, DELETE=8, UPDATE=16.
  --        BEFORE UPDATE OR DELETE FOR EACH ROW            = 1|2|8|16   = 27
  --        BEFORE INSERT OR UPDATE OR DELETE FOR EACH ROW  = 1|2|4|8|16 = 31
  --        BEFORE UPDATE FOR EACH ROW                      = 1|2|16     = 19
  SELECT (pg_catalog.count(*) = 4)
  INTO v_trg_ok
  FROM pg_catalog.pg_trigger t
  WHERE NOT t.tgisinternal
    AND t.tgenabled = 'O'
    AND (
      (
        t.tgrelid = 'public.payment_admin_audit_log'::regclass
        AND t.tgname = 'trg_payment_admin_audit_log_immutable'
        AND t.tgtype = 27
        AND t.tgfoid = 'public.prevent_payment_audit_mutation()'::regprocedure::oid
      )
      OR (
        t.tgrelid = 'public.order_stock_movements'::regclass
        AND t.tgname = 'trg_order_stock_movements_immutable'
        AND t.tgtype = 27
        AND t.tgfoid = 'public.prevent_payment_audit_mutation()'::regprocedure::oid
      )
      OR (
        t.tgrelid = 'public.payment_refunds'::regclass
        AND t.tgname = 'trg_payment_refunds_guard'
        AND t.tgtype = 31
        AND t.tgfoid = 'public.guard_payment_refunds_mutation()'::regprocedure::oid
      )
      OR (
        t.tgrelid = 'public.payment_refunds'::regclass
        AND t.tgname = 'update_payment_refunds_updated_at'
        AND t.tgtype = 19
        AND t.tgfoid = 'public.touch_payment_refunds_updated_at()'::regprocedure::oid
      )
    );

  IF NOT COALESCE(v_trg_ok, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: One or more required guard/timestamp triggers failed identity, timing/event, target function, or enabled-state checks.';
  END IF;

  FOREACH v_fn_oid IN ARRAY ARRAY[
    'public.prevent_payment_audit_mutation()'::regprocedure::oid,
    'public.guard_payment_refunds_mutation()'::regprocedure::oid,
    'public.touch_payment_refunds_updated_at()'::regprocedure::oid
  ] LOOP
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_proc p
      WHERE p.oid = v_fn_oid
        AND p.proconfig IS NOT NULL
        AND (
          'search_path=' = ANY(p.proconfig)
          OR 'search_path=""' = ANY(p.proconfig)
        )
        AND p.proacl IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(p.proacl) a
          WHERE a.grantee = 0
        )
    ) INTO v_fn_ok;

    IF NOT COALESCE(v_fn_ok, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Trigger function oid % missing empty search_path or exposes PUBLIC EXECUTE.', v_fn_oid;
    END IF;

    IF pg_catalog.has_function_privilege('anon', v_fn_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_fn_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Trigger function oid % exposes forbidden EXECUTE privilege.', v_fn_oid;
    END IF;
  END LOOP;
END $$;

COMMIT;
