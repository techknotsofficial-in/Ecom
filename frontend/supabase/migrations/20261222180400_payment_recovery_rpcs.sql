-- ==============================================================================
-- BATCH 3.2C-2: PAYMENT RECOVERY RPC LAYER, RECONCILIATION EVIDENCE & GUARDS
-- ==============================================================================
-- Target Environment: Staging Supabase (xhvvhgixuzyukqzmagpo) ONLY
-- Production (bcynbivxbunlbpmxumjq): STRICTLY DO NOT EXECUTE
--
-- Prerequisites:
--   - Batch 3.2C-1 (20261222154700_payment_recovery_schema.sql) applied.
--   - Do NOT modify C-1 or public.process_order_payment / public.adjust_product_stock
--     / public.manage_user_role / public.update_updated_at_column().
--
-- Approved Policies Incorporated:
--   - Both admin and super_admin may approve refunds, recover failed refunds,
--     and resolve manual payment reviews (validated live via public.has_role()
--     under shared public.user_roles.super_admin_mutation_lock).
--   - Self-approval (requested_by_user_id = approver) is prohibited regardless
--     of role. System/webhook requests have requested_by_user_id = NULL.
--   - No RPC accepts a caller-supplied actor role; effective role is derived
--     inside PostgreSQL and persisted in audit new_state (and approved_by_role).
--   - Service-only RPCs require GRANT EXECUTE TO service_role AND
--     auth.role() = 'service_role' (never checking current_user).
--   - COD cancellation preserves payments.status = 'pending' (no DB CHECK
--     constraint confirms 'cancelled' in repository migrations).
--   - Coupons remain disabled (non-null p_coupon_code rejected with COUPONS_DISABLED).
--   - Zero external HTTP calls occur inside PostgreSQL transactions.
--
-- Mandatory State-Machine Invariants:
--   - pending + captured is NEVER created (forbidden by C-1 compat CHECK).
--   - Valid primary capture: pending/unpaid -> payment_review/captured (review_reason NULL).
--   - Fulfillment: payment_review/captured -> processing/captured.
--   - Insufficient stock: payment_review/captured -> payment_review/refund_required.
--   - Mismatches/conflicts stay non-primary manual_review_required (never auto-fulfillable).
--   - admin_cancelled never fulfills; restocked_and_fulfilled is all-or-nothing atomic.
--   - Failed refund rows remain immutable; duplicate/late captures preserve refund obligations.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_has_bypass boolean;
  v_missing integer;
  v_existing integer;
  v_fn_name text;
  v_expected_fns text[] := ARRAY[
    'public.require_service_role_and_read_committed()',
    'public.assert_active_payment_admin(uuid)',
    'public.guard_orders_client_update()',
    'public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,jsonb)',
    'public.create_order_draft_idempotent(uuid,text,text,text,jsonb,jsonb,text,text)',
    'public.attach_razorpay_order(uuid,uuid,text,text,text,text)',
    'public.claim_webhook_event(text,text,text,text,jsonb,text,text,text,integer)',
    'public.finalize_webhook_event(uuid,uuid,text,text,text,timestamptz)',
    'public.record_payment_capture(uuid,text,text,bigint,text,text,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz,jsonb,boolean)',
    'public.fulfill_captured_order(uuid,uuid,uuid)',
    'public.record_fulfillment_transient_error(uuid,uuid,text,text,integer,integer)',
    'public.reconcile_legacy_fulfilled_payment(uuid,text,text,text,bigint,text,text,boolean,timestamptz,timestamptz,jsonb,text,text)',
    'public.record_provider_reconciliation_run(uuid,uuid,uuid,text,text,text,integer,integer,integer,integer,jsonb,timestamptz,uuid)',
    'public.recover_failed_refund_and_fulfill(uuid,uuid,uuid,uuid,uuid,text)',
    'public.admin_request_refund(uuid,uuid,text,text,text,uuid,text)',
    'public.admin_approve_refund(uuid,uuid,text)',
    'public.admin_cancel_refund(uuid,text,uuid,text)',
    'public.claim_refund_initiation(uuid,text,uuid)',
    'public.record_refund_outcome(uuid,text,text,uuid,text,text,text,uuid)',
    'public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean)',
    'public.admin_resolve_manual_review(uuid,uuid,uuid,text)'
  ];
BEGIN
  -- 1a. Verify executing role has rolsuper or rolbypassrls
  SELECT (r.rolsuper OR r.rolbypassrls)
  INTO v_has_bypass
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF NOT COALESCE(v_has_bypass, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Executing role % lacks rolsuper/rolbypassrls.', current_user;
  END IF;

  -- 1b. Verify required base & C-1 tables exist
  SELECT pg_catalog.count(*) INTO v_missing
  FROM (VALUES
    ('public.orders'),
    ('public.order_items'),
    ('public.products'),
    ('public.payments'),
    ('public.order_tracking'),
    ('public.user_roles'),
    ('public.payment_attempts'),
    ('public.webhook_events'),
    ('public.payment_refunds'),
    ('public.payment_admin_audit_log'),
    ('public.order_stock_movements'),
    ('auth.users')
  ) AS req(relname)
  WHERE pg_catalog.to_regclass(req.relname) IS NULL;

  IF v_missing > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Missing % required base/C-1 table(s).', v_missing;
  END IF;

  -- 1c. Verify required existing helper functions
  IF pg_catalog.to_regprocedure('public.has_role(uuid,public.app_role)') IS NULL
     OR pg_catalog.to_regprocedure('public.prevent_payment_audit_mutation()') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Required function has_role or prevent_payment_audit_mutation missing.';
  END IF;

  -- 1d. Verify key C-1 constraints, indexes, and triggers exist
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'chk_orders_status_payment_state_compat'
      AND convalidated
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected validated chk_orders_status_payment_state_compat on public.orders.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'orders_order_number_key'
      AND contype = 'u'
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected unique constraint orders_order_number_key on public.orders.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
    WHERE ns.nspname = 'public'
      AND idx.relname IN (
        'idx_payments_order_id_unique',
        'idx_order_stock_movements_deduction_unique',
        'idx_payment_refunds_attempt_active',
        'idx_payment_attempts_razorpay_payment_id',
        'idx_webhook_events_provider_event_id'
      )
      AND i.indisunique
      AND i.indisvalid
    HAVING pg_catalog.count(*) = 5
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: One or more required C-1/legacy unique indexes are missing or invalid.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgenabled = 'O'
      AND (
        (t.tgrelid = 'public.orders'::regclass AND t.tgname = 'update_orders_updated_at')
        OR (t.tgrelid = 'public.payment_refunds'::regclass AND t.tgname = 'trg_payment_refunds_guard')
        OR (t.tgrelid = 'public.payment_admin_audit_log'::regclass AND t.tgname = 'trg_payment_admin_audit_log_immutable')
        OR (t.tgrelid = 'public.order_stock_movements'::regclass AND t.tgname = 'trg_order_stock_movements_immutable')
      )
    HAVING pg_catalog.count(*) = 4
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: One or more required C-1/orders triggers are missing or disabled.';
  END IF;

  -- 1e. Verify target C-2 objects do not already exist (fail closed on drift)
  IF pg_catalog.to_regclass('public.provider_reconciliation_runs') IS NOT NULL
     OR pg_catalog.to_regclass('public.idx_order_stock_movements_restock_unique') IS NOT NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Target C-2 table or index already exists.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'webhook_events'
      AND column_name = 'claim_token'
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: public.webhook_events.claim_token already exists.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.orders'::regclass
      AND tgname = 'trg_orders_guard_client_update'
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Trigger trg_orders_guard_client_update already exists.';
  END IF;

  v_existing := 0;
  FOREACH v_fn_name IN ARRAY v_expected_fns LOOP
    IF pg_catalog.to_regprocedure(v_fn_name) IS NOT NULL THEN
      v_existing := v_existing + 1;
    END IF;
  END LOOP;

  IF v_existing > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % pre-existing C-2 function signature(s).', v_existing;
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. ADDITIVE C-2 SCHEMA EXTENSIONS
-- ------------------------------------------------------------------------------

-- 2a. Fencing token on public.webhook_events to prevent zombie-worker overwrites
ALTER TABLE public.webhook_events
  ADD COLUMN claim_token uuid NULL;

COMMENT ON COLUMN public.webhook_events.claim_token IS
  'Per-claim UUID fencing token preventing expired workers from overwriting newer claims in finalize_webhook_event.';

-- 2b. Unique partial index preventing duplicate COD/order cancellation restocks
CREATE UNIQUE INDEX idx_order_stock_movements_restock_unique
  ON public.order_stock_movements (order_id, product_id, movement_type)
  WHERE movement_type = 'order_cancel_restock' AND product_id IS NOT NULL;

-- 2c. Append-only provider reconciliation evidence ledger (never trust raw caller JSON)
CREATE TABLE public.provider_reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
  payment_attempt_id uuid NOT NULL REFERENCES public.payment_attempts(id) ON DELETE RESTRICT,
  target_refund_id uuid NULL REFERENCES public.payment_refunds(id) ON DELETE RESTRICT,
  razorpay_payment_id text NOT NULL CHECK (razorpay_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  scan_type text NOT NULL CHECK (scan_type IN ('payment_refunds_full_scan')),
  completeness text NOT NULL CHECK (
    completeness IN (
      'complete',
      'incomplete_page_limit',
      'incomplete_provider_error',
      'incomplete_malformed_response'
    )
  ),
  pages_fetched integer NOT NULL CHECK (pages_fetched >= 0),
  page_size integer NOT NULL CHECK (page_size BETWEEN 1 AND 100),
  items_seen integer NOT NULL CHECK (items_seen >= 0),
  last_page_count integer NOT NULL CHECK (last_page_count >= 0),
  matched_refund_summary pg_catalog.jsonb NOT NULL DEFAULT '[]'::pg_catalog.jsonb,
  has_active_or_processed_refund boolean NOT NULL,
  provider_fetched_at timestamptz NOT NULL,
  -- Non-FK immutable UUID snapshot so deleting an auth.users row never collides
  -- with trg_provider_reconciliation_runs_immutable (historical evidence only;
  -- never substitutes for live authorization checks).
  actor_user_id uuid NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('admin', 'service_role', 'system')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT chk_recon_runs_summary_array CHECK (
    pg_catalog.jsonb_typeof(matched_refund_summary) = 'array'
  ),
  CONSTRAINT chk_recon_runs_complete_pagination CHECK (
    completeness <> 'complete'
    OR (
      pages_fetched >= 1
      AND last_page_count < page_size
      AND items_seen = ((pages_fetched - 1) * page_size) + last_page_count
    )
  ),
  CONSTRAINT chk_recon_runs_incomplete_consistent CHECK (
    completeness = 'complete'
    OR (pages_fetched >= 0 AND last_page_count <= page_size)
  )
);

CREATE INDEX idx_provider_recon_runs_attempt_fetched
  ON public.provider_reconciliation_runs (payment_attempt_id, provider_fetched_at DESC);

CREATE INDEX idx_provider_recon_runs_payment_fetched
  ON public.provider_reconciliation_runs (razorpay_payment_id, provider_fetched_at DESC);

CREATE INDEX idx_provider_recon_runs_target_refund
  ON public.provider_reconciliation_runs (target_refund_id, provider_fetched_at DESC)
  WHERE target_refund_id IS NOT NULL;

ALTER TABLE public.provider_reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.provider_reconciliation_runs FORCE ROW LEVEL SECURITY;

CREATE TRIGGER trg_provider_reconciliation_runs_immutable
  BEFORE UPDATE OR DELETE ON public.provider_reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION public.prevent_payment_audit_mutation();

REVOKE ALL ON TABLE public.provider_reconciliation_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON TABLE public.provider_reconciliation_runs TO service_role;

COMMENT ON TABLE public.provider_reconciliation_runs IS
  'Immutable append-only ledger of Razorpay refund pagination scans. DB enforces pagination arithmetic, freshness, causal ordering, payment binding, and derived active-refund flags. Note: PostgreSQL trusts the service_role backend for outbound HTTP fidelity.';

-- ------------------------------------------------------------------------------
-- 3. INTERNAL PRIVATE HELPER FUNCTIONS (NO EXTERNAL EXECUTE)
-- ------------------------------------------------------------------------------

CREATE FUNCTION public.require_service_role_and_read_committed()
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION 'UNSUPPORTED_ISOLATION: Payment recovery RPCs require READ COMMITTED.'
      USING ERRCODE = '0A000';
  END IF;

  -- Never use current_user inside SECURITY DEFINER; check PostgREST JWT claim role.
  IF COALESCE((SELECT auth.role()), '') IS DISTINCT FROM 'service_role' THEN
    RAISE EXCEPTION 'SERVICE_ROLE_REQUIRED: Direct client execution is forbidden.'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE FUNCTION public.assert_active_payment_admin(p_actor_user_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_admin boolean;
  v_is_super_admin boolean;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'ACTOR_REQUIRED: Verified administrator user ID is required.'
      USING ERRCODE = '22023';
  END IF;

  -- Serialize against concurrent role revocations / Super Admin mutations
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtext('public.user_roles.super_admin_mutation_lock')
  );

  v_is_admin := COALESCE(public.has_role(p_actor_user_id, 'admin'::public.app_role), false);
  v_is_super_admin := COALESCE(public.has_role(p_actor_user_id, 'super_admin'::public.app_role), false);

  IF NOT (v_is_admin OR v_is_super_admin) THEN
    RAISE EXCEPTION 'ACCESS_DENIED: Active admin or super_admin role is required.'
      USING ERRCODE = '42501';
  END IF;

  IF v_is_super_admin THEN
    RETURN 'super_admin';
  END IF;

  RETURN 'admin';
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. DIRECT CLIENT UPDATE GUARD ON public.orders (CLOSES P1-2)
-- ------------------------------------------------------------------------------
-- Trigger name sorts alphabetically before update_orders_updated_at ('t' < 'u').
CREATE FUNCTION public.guard_orders_client_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  -- Backend service_role RPCs/operations bypass client guard (still checked by C-1 CHECKs).
  IF COALESCE((SELECT auth.role()), '') = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Preserve auth.users ON DELETE SET NULL on orders.user_id when no other
  -- business column changes (mirrors C-1 payment_refunds cascade guard).
  IF OLD.user_id IS NOT NULL
     AND NEW.user_id IS NULL
     AND (pg_catalog.to_jsonb(NEW) OPERATOR(pg_catalog.-) ARRAY['user_id', 'updated_at'])
         IS NOT DISTINCT FROM
         (pg_catalog.to_jsonb(OLD) OPERATOR(pg_catalog.-) ARRAY['user_id', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  -- Financial, identity, and all 6 C-1 recovery columns are strictly immutable
  -- for non-service_role callers (even while orders.status remains payment_review).
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.order_number IS DISTINCT FROM OLD.order_number
     OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
     OR NEW.discount IS DISTINCT FROM OLD.discount
     OR NEW.shipping IS DISTINCT FROM OLD.shipping
     OR NEW.total IS DISTINCT FROM OLD.total
     OR NEW.coupon_code IS DISTINCT FROM OLD.coupon_code
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
     OR NEW.razorpay_order_id IS DISTINCT FROM OLD.razorpay_order_id
     OR NEW.payment_state IS DISTINCT FROM OLD.payment_state
     OR NEW.review_reason IS DISTINCT FROM OLD.review_reason
     OR NEW.captured_at IS DISTINCT FROM OLD.captured_at THEN
    RAISE EXCEPTION 'ORDER_PROTECTED_COLUMN: Direct client modification of financial, identity, or payment-recovery columns on public.orders is forbidden.'
      USING ERRCODE = '42501';
  END IF;

  -- Prevent altering shipping_address once shipped or terminal.
  IF NEW.shipping_address IS DISTINCT FROM OLD.shipping_address
     AND OLD.status IN ('shipped', 'delivered', 'cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') THEN
    RAISE EXCEPTION 'ORDER_ADDRESS_LOCKED: Shipping address cannot be modified in status %.', OLD.status
      USING ERRCODE = '42501';
  END IF;

  -- Narrow forward-only fulfillment allowlist for legacy OrdersManagement.tsx
  -- compatibility during Batches 3.2C-2..3.2C-4. All cancellations, pending edits,
  -- payment_review transitions, and failed_* writes must use service_role RPCs.
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.payment_state NOT IN ('unpaid', 'cod_pending', 'captured', 'unverified_historical') THEN
      RAISE EXCEPTION 'ORDER_STATUS_LOCKED: Direct status change is forbidden while payment_state is %.', OLD.payment_state
        USING ERRCODE = '42501';
    END IF;

    IF NOT (
      (OLD.status = 'processing' AND NEW.status IN ('confirmed', 'shipped'))
      OR (OLD.status = 'confirmed' AND NEW.status = 'shipped')
      OR (OLD.status = 'shipped' AND NEW.status = 'delivered')
    ) THEN
      RAISE EXCEPTION 'ORDER_TRANSITION_FORBIDDEN: Direct transition % -> % requires guarded backend RPC.',
        OLD.status, NEW.status
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_orders_guard_client_update
  BEFORE UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.guard_orders_client_update();

-- ------------------------------------------------------------------------------
-- 5. INTERNAL SHARED FULFILLMENT HELPER (CALLED WITH LOCKS ALREADY HELD)
-- ------------------------------------------------------------------------------
-- Caller MUST already hold locks in global order:
--   orders -> payment_attempts -> payment_refunds -> payments
-- Caller MUST verify order/attempt/refund preconditions before invoking.
-- Locks products in deterministic ORDER BY product_id ASC and checks ALL items
-- before performing any mutation so short stock makes zero writes.
CREATE FUNCTION public.internal_fulfill_order_locked(
  p_order_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_effective_role text,
  p_audit_action text,
  p_refund_id uuid DEFAULT NULL,
  p_extra_audit pg_catalog.jsonb DEFAULT '{}'::pg_catalog.jsonb
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_audit_role text;
  v_item_count integer;
  v_invalid_items integer;
  v_locked_products integer := 0;
  v_short_product record;
  v_prod record;
  v_item record;
  v_new_payment_id uuid;
  v_existing_payment_id uuid;
  v_new_stock integer;
  v_distinct_products integer;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = p_attempt_id;

  -- Derive audit provenance strictly from verified DB state (never caller-supplied role)
  v_audit_role := CASE
    WHEN p_actor_user_id IS NOT NULL THEN 'admin'
    WHEN v_attempt.verification_source = 'webhook' THEN 'webhook'
    ELSE 'service_role'
  END;

  SELECT id INTO v_existing_payment_id
  FROM public.payments
  WHERE order_id = p_order_id;

  IF v_existing_payment_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'fulfilled', false,
      'error_code', 'EXISTING_PAYMENT_CONFLICT',
      'existing_payment_id', v_existing_payment_id
    );
  END IF;

  SELECT
    pg_catalog.count(*),
    pg_catalog.count(*) FILTER (WHERE oi.product_id IS NULL OR oi.quantity IS NULL OR oi.quantity <= 0)
  INTO v_item_count, v_invalid_items
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  IF v_item_count = 0 OR v_invalid_items > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'fulfilled', false,
      'error_code', 'ORDER_ITEMS_INVALID',
      'item_count', v_item_count,
      'invalid_items', v_invalid_items
    );
  END IF;

  -- Lock all distinct products strictly in ascending product_id order (deadlock-free)
  SELECT pg_catalog.count(DISTINCT oi.product_id)
  INTO v_distinct_products
  FROM public.order_items oi
  WHERE oi.order_id = p_order_id;

  FOR v_prod IN
    SELECT p.id, p.stock
    FROM public.products p
    WHERE p.id IN (SELECT DISTINCT oi.product_id FROM public.order_items oi WHERE oi.order_id = p_order_id)
    ORDER BY p.id ASC
    FOR UPDATE
  LOOP
    v_locked_products := v_locked_products + 1;
  END LOOP;

  IF v_locked_products <> v_distinct_products THEN
    RETURN pg_catalog.jsonb_build_object(
      'fulfilled', false,
      'error_code', 'ORDER_ITEMS_INVALID',
      'reason', 'One or more ordered products no longer exist.'
    );
  END IF;

  -- Check sufficiency across ALL items BEFORE any UPDATE
  SELECT oi.product_id, pg_catalog.sum(oi.quantity)::integer AS needed, p.stock AS available, p.name AS product_name
  INTO v_short_product
  FROM public.order_items oi
  JOIN public.products p ON p.id = oi.product_id
  WHERE oi.order_id = p_order_id
  GROUP BY oi.product_id, p.stock, p.name
  HAVING pg_catalog.sum(oi.quantity) > p.stock
  ORDER BY oi.product_id ASC
  LIMIT 1;

  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'fulfilled', false,
      'error_code', 'INSUFFICIENT_STOCK',
      'product_id', v_short_product.product_id,
      'product_name', v_short_product.product_name,
      'needed', v_short_product.needed,
      'available', v_short_product.available
    );
  END IF;

  -- Deduct stock and record immutable order_stock_movements
  FOR v_item IN
    SELECT oi.product_id, pg_catalog.sum(oi.quantity)::integer AS qty, p.slug, p.name, p.stock AS prev_stock
    FROM public.order_items oi
    JOIN public.products p ON p.id = oi.product_id
    WHERE oi.order_id = p_order_id
    GROUP BY oi.product_id, p.slug, p.name, p.stock
    ORDER BY oi.product_id ASC
  LOOP
    v_new_stock := v_item.prev_stock - v_item.qty;

    UPDATE public.products
    SET stock = v_new_stock
    WHERE id = v_item.product_id;

    INSERT INTO public.order_stock_movements (
      order_id,
      payment_attempt_id,
      product_id,
      product_slug,
      product_name,
      movement_type,
      delta,
      previous_stock,
      new_stock,
      actor_user_id,
      actor_role
    )
    VALUES (
      p_order_id,
      p_attempt_id,
      v_item.product_id,
      v_item.slug,
      v_item.name,
      'order_fulfillment_deduction',
      -v_item.qty,
      v_item.prev_stock,
      v_new_stock,
      p_actor_user_id,
      v_audit_role
    );
  END LOOP;

  -- Insert canonical payments row (single row guaranteed by idx_payments_order_id_unique)
  INSERT INTO public.payments (
    order_id,
    amount,
    method,
    status,
    transaction_id,
    gateway_response
  )
  VALUES (
    p_order_id,
    v_order.total,
    COALESCE(v_attempt.method, 'prepaid'),
    'completed',
    v_attempt.razorpay_payment_id,
    v_attempt.gateway_snapshot
  )
  RETURNING id INTO v_new_payment_id;

  -- Finalize payment_attempts row
  UPDATE public.payment_attempts
  SET status = 'fulfilled',
      fulfilled_payment_id = v_new_payment_id,
      review_reason = NULL,
      next_fulfillment_retry_at = NULL,
      last_error_code = NULL,
      last_error_summary = NULL
  WHERE id = p_attempt_id;

  -- Transition order: payment_review -> processing (payment_state remains 'captured')
  UPDATE public.orders
  SET status = 'processing',
      payment_state = 'captured',
      review_reason = NULL
  WHERE id = p_order_id;

  INSERT INTO public.order_tracking (order_id, status, description)
  VALUES (p_order_id, 'confirmed', 'Payment verified and order confirmed');

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id,
    actor_role,
    action,
    order_id,
    payment_attempt_id,
    refund_id,
    previous_state,
    new_state,
    reason
  )
  VALUES (
    p_actor_user_id,
    v_audit_role,
    p_audit_action,
    p_order_id,
    p_attempt_id,
    p_refund_id,
    pg_catalog.jsonb_build_object(
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_status', v_attempt.status
    ),
    pg_catalog.jsonb_build_object(
      'order_status', 'processing',
      'payment_state', 'captured',
      'attempt_status', 'fulfilled',
      'payment_id', v_new_payment_id,
      'fulfilled', true,
      'effective_role', p_effective_role
    ) || COALESCE(p_extra_audit, '{}'::pg_catalog.jsonb),
    COALESCE(
      NULLIF(pg_catalog.btrim(p_extra_audit->>'reason'), ''),
      'Captured payment verified and order fulfilled atomically'
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'fulfilled', true,
    'payment_id', v_new_payment_id
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 6. SERVICE-ROLE RPCs
-- ------------------------------------------------------------------------------

-- 6.1 Idempotent order draft creation (rejects coupons while disabled)
CREATE FUNCTION public.create_order_draft_idempotent(
  p_user_id uuid,
  p_idempotency_key text,
  p_request_fingerprint text,
  p_payment_provider text,
  p_items pg_catalog.jsonb,
  p_shipping_address pg_catalog.jsonb,
  p_notes text DEFAULT NULL,
  p_coupon_code text DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean_key text;
  v_clean_fp text;
  v_provider text;
  v_existing public.orders%ROWTYPE;
  v_existing_attempt public.payment_attempts%ROWTYPE;
  v_elem pg_catalog.jsonb;
  v_prod_id uuid;
  v_qty integer;
  v_item_count integer;
  v_agg record;
  v_prod public.products%ROWTYPE;
  v_locked_count integer := 0;
  v_distinct_count integer := 0;
  v_subtotal numeric := 0;
  v_shipping numeric := 0;
  v_total numeric := 0;
  v_total_paise bigint;
  v_order_id uuid;
  v_order_number text;
  v_attempt_id uuid;
  v_payment_state text;
  v_try integer;
  v_con_name text;
  v_items_agg pg_catalog.jsonb := '{}'::pg_catalog.jsonb;
  v_current_qty integer;
  v_pincode text;
  v_phone_digits text;
  v_order_items_buf pg_catalog.jsonb := '[]'::pg_catalog.jsonb;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'AUTH_USER_REQUIRED: Guest checkout is not supported.'
      USING ERRCODE = '22023';
  END IF;

  IF p_coupon_code IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_coupon_code)) > 0 THEN
    RAISE EXCEPTION 'COUPONS_DISABLED: Coupons are temporarily disabled until backend quota enforcement is active.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_key := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_clean_key) NOT BETWEEN 16 AND 128 OR v_clean_key !~ '^[A-Za-z0-9:_-]+$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY: Key must be 16-128 chars matching ^[A-Za-z0-9:_-]+$.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_fp := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_request_fingerprint, '')));
  IF v_clean_fp !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST_FINGERPRINT: Must be 64-character lowercase SHA-256 hex.'
      USING ERRCODE = '22023';
  END IF;

  v_provider := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payment_provider, '')));
  IF v_provider NOT IN ('razorpay', 'cod') THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_PROVIDER: Must be razorpay or cod.'
      USING ERRCODE = '22023';
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_ITEMS: Items must be a non-empty JSON array.'
      USING ERRCODE = '22023';
  END IF;

  v_item_count := pg_catalog.jsonb_array_length(p_items);
  IF v_item_count < 1 OR v_item_count > 50 THEN
    RAISE EXCEPTION 'INVALID_ITEMS: Order must contain 1 to 50 line items.'
      USING ERRCODE = '22023';
  END IF;

  -- Validate shipping address structure
  IF p_shipping_address IS NULL OR pg_catalog.jsonb_typeof(p_shipping_address) <> 'object' THEN
    RAISE EXCEPTION 'INVALID_SHIPPING_ADDRESS: Shipping address object is required.'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.length(pg_catalog.btrim(COALESCE(p_shipping_address->>'full_name', ''))) < 2
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(p_shipping_address->>'address_line', ''))) < 5
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(p_shipping_address->>'city', ''))) < 2
     OR pg_catalog.length(pg_catalog.btrim(COALESCE(p_shipping_address->>'state', ''))) < 2 THEN
    RAISE EXCEPTION 'INVALID_SHIPPING_ADDRESS: Required address fields are missing or too short.'
      USING ERRCODE = '22023';
  END IF;

  v_pincode := pg_catalog.btrim(COALESCE(p_shipping_address->>'pincode', ''));
  v_phone_digits := pg_catalog.regexp_replace(COALESCE(p_shipping_address->>'phone', ''), '\D', '', 'g');
  IF v_pincode !~ '^\d{6}$' OR pg_catalog.length(v_phone_digits) NOT BETWEEN 10 AND 15 THEN
    RAISE EXCEPTION 'INVALID_SHIPPING_ADDRESS: Valid 6-digit pincode and phone number are required.'
      USING ERRCODE = '22023';
  END IF;

  -- Validate & aggregate duplicate product_ids
  FOR v_elem IN SELECT * FROM pg_catalog.jsonb_array_elements(p_items) LOOP
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object'
       OR (v_elem->>'product_id') IS NULL
       OR pg_catalog.jsonb_typeof(v_elem->'quantity') <> 'number'
       OR (v_elem->>'quantity') !~ '^[1-9][0-9]*$' THEN
      RAISE EXCEPTION 'INVALID_ITEMS: Each item requires UUID product_id and positive integer quantity.'
        USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_prod_id := (v_elem->>'product_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'INVALID_ITEMS: Invalid product_id UUID.'
        USING ERRCODE = '22023';
    END;

    v_qty := (v_elem->>'quantity')::integer;
    v_current_qty := COALESCE((v_items_agg->>v_prod_id::text)::integer, 0) + v_qty;
    IF v_current_qty > 100 THEN
      RAISE EXCEPTION 'INVALID_ITEMS: Aggregated quantity for product % exceeds maximum 100.', v_prod_id
        USING ERRCODE = '22023';
    END IF;

    v_items_agg := v_items_agg || pg_catalog.jsonb_build_object(v_prod_id::text, v_current_qty);
  END LOOP;

  -- Serialize idempotent draft creation per (user_id, idempotency_key)
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(p_user_id::text),
    pg_catalog.hashtext(v_clean_key)
  );

  SELECT * INTO v_existing
  FROM public.orders o
  WHERE o.user_id = p_user_id
    AND o.idempotency_key = v_clean_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.request_fingerprint IS DISTINCT FROM v_clean_fp THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_CONFLICT: Idempotency key was already used with different request payload.'
        USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_existing_attempt
    FROM public.payment_attempts pa
    WHERE pa.order_id = v_existing.id
    ORDER BY pa.created_at DESC
    LIMIT 1;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'replayed',
      'idempotent_replay', true,
      'order_id', v_existing.id,
      'order_number', v_existing.order_number,
      'order_status', v_existing.status,
      'payment_state', v_existing.payment_state,
      'total_paise', pg_catalog.round(v_existing.total * 100)::bigint,
      'razorpay_order_id', v_existing.razorpay_order_id,
      'attempt_id', v_existing_attempt.id,
      'attempt_status', v_existing_attempt.status
    );
  END IF;

  SELECT pg_catalog.count(*) INTO v_distinct_count
  FROM pg_catalog.jsonb_object_keys(v_items_agg);

  -- Authoritative product validation in deterministic ascending product_id order
  FOR v_agg IN
    SELECT e.key::uuid AS product_id, e.value::integer AS qty
    FROM pg_catalog.jsonb_each_text(v_items_agg) AS e
    ORDER BY e.key::uuid ASC
  LOOP
    SELECT * INTO v_prod
    FROM public.products p
    WHERE p.id = v_agg.product_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Product % does not exist.', v_agg.product_id
        USING ERRCODE = 'P0002';
    END IF;

    IF NOT COALESCE(v_prod.is_active, false) THEN
      RAISE EXCEPTION 'PRODUCT_INACTIVE: Product % is inactive.', v_prod.id
        USING ERRCODE = '22023';
    END IF;

    IF v_prod.price IS NULL OR v_prod.price < 0 THEN
      RAISE EXCEPTION 'INVALID_PRODUCT_PRICE: Product % has invalid price.', v_prod.id
        USING ERRCODE = '22023';
    END IF;

    IF v_prod.stock < v_agg.qty THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK_SNAPSHOT: Product % has insufficient stock (available %, requested %).',
        v_prod.id, v_prod.stock, v_agg.qty
        USING ERRCODE = '23514';
    END IF;

    v_locked_count := v_locked_count + 1;
    v_subtotal := v_subtotal + pg_catalog.round(v_prod.price * v_agg.qty, 2);
    v_order_items_buf := v_order_items_buf || pg_catalog.jsonb_build_object(
      'product_id', v_prod.id,
      'product_name', v_prod.name,
      'product_image', v_prod.image_url,
      'quantity', v_agg.qty,
      'price', v_prod.price,
      'total', pg_catalog.round(v_prod.price * v_agg.qty, 2)
    );
  END LOOP;

  IF v_locked_count <> v_distinct_count OR v_subtotal <= 0 THEN
    RAISE EXCEPTION 'INVALID_ITEMS: Order subtotal must be positive.'
      USING ERRCODE = '22023';
  END IF;

  v_subtotal := pg_catalog.round(v_subtotal, 2);
  v_shipping := CASE WHEN v_subtotal >= 999 THEN 0 ELSE 79 END;
  v_total := pg_catalog.round(v_subtotal + v_shipping, 2);

  IF (v_total * 100) <> pg_catalog.trunc(v_total * 100) THEN
    RAISE EXCEPTION 'FRACTIONAL_PAISE_TOTAL: Order total % cannot be represented in exact integer paise.', v_total
      USING ERRCODE = '22023';
  END IF;

  v_total_paise := pg_catalog.round(v_total * 100)::bigint;
  v_payment_state := CASE WHEN v_provider = 'cod' THEN 'cod_pending' ELSE 'unpaid' END;

  -- Collision-safe order_number insertion (retries ONLY orders_order_number_key)
  FOR v_try IN 1..10 LOOP
    v_order_number := 'VE-'
      || pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYYMMDD')
      || '-'
      || pg_catalog.lpad((pg_catalog.floor(pg_catalog.random() * 900000)::integer + 100000)::text, 6, '0');
    BEGIN
      INSERT INTO public.orders (
        user_id,
        order_number,
        status,
        payment_state,
        subtotal,
        discount,
        shipping,
        total,
        shipping_address,
        coupon_code,
        notes,
        idempotency_key,
        request_fingerprint
      )
      VALUES (
        p_user_id,
        v_order_number,
        'pending',
        v_payment_state,
        v_subtotal,
        0,
        v_shipping,
        v_total,
        p_shipping_address,
        NULL,
        p_notes,
        v_clean_key,
        v_clean_fp
      )
      RETURNING id INTO v_order_id;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      GET STACKED DIAGNOSTICS v_con_name = CONSTRAINT_NAME;
      IF v_con_name = 'orders_order_number_key' AND v_try < 10 THEN
        CONTINUE;
      END IF;
      RAISE;
    END;
  END LOOP;

  IF v_order_id IS NULL THEN
    RAISE EXCEPTION 'ORDER_NUMBER_EXHAUSTED: Unable to allocate unique order number.'
      USING ERRCODE = '23505';
  END IF;

  -- Atomic order_items insertion inside the same transaction
  INSERT INTO public.order_items (
    order_id,
    product_id,
    product_name,
    product_image,
    quantity,
    price,
    total
  )
  SELECT
    v_order_id,
    (el->>'product_id')::uuid,
    el->>'product_name',
    el->>'product_image',
    (el->>'quantity')::integer,
    (el->>'price')::numeric,
    (el->>'total')::numeric
  FROM pg_catalog.jsonb_array_elements(v_order_items_buf) AS el;

  IF v_provider = 'razorpay' THEN
    INSERT INTO public.payment_attempts (
      order_id,
      provider,
      expected_amount_paise,
      expected_currency,
      status
    )
    VALUES (
      v_order_id,
      'razorpay',
      v_total_paise,
      'INR',
      'order_creating'
    )
    RETURNING id INTO v_attempt_id;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'created',
    'idempotent_replay', false,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'order_status', 'pending',
    'payment_state', v_payment_state,
    'total_paise', v_total_paise,
    'razorpay_order_id', NULL,
    'attempt_id', v_attempt_id,
    'attempt_status', CASE WHEN v_provider = 'razorpay' THEN 'order_creating' ELSE NULL END
  );
END;
$$;

-- 6.2 Attach Razorpay order ID or record creation timeout/failure
CREATE FUNCTION public.attach_razorpay_order(
  p_order_id uuid,
  p_attempt_id uuid,
  p_outcome text,
  p_razorpay_order_id text DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_error_summary text DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_outcome text;
  v_clean_rzp_order_id text;
  v_reject_outcome text;
  v_reject_code text;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  v_outcome := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_outcome, '')));
  IF v_outcome NOT IN ('created', 'timeout_unknown', 'definitive_failed') THEN
    RAISE EXCEPTION 'INVALID_OUTCOME: Must be created, timeout_unknown, or definitive_failed.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_rzp_order_id := NULLIF(pg_catalog.btrim(COALESCE(p_razorpay_order_id, '')), '');
  IF v_outcome = 'created' AND (v_clean_rzp_order_id IS NULL OR v_clean_rzp_order_id !~ '^order_[A-Za-z0-9]+$') THEN
    RAISE EXCEPTION 'INVALID_RAZORPAY_ORDER_ID: Valid Razorpay order ID is required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_attempt
  FROM public.payment_attempts
  WHERE id = p_attempt_id AND order_id = p_order_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found for order %.', p_attempt_id, p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Do not attach Razorpay order IDs or mutate timeout/failure state once order leaves pending.
  -- Return structured JSONB (rather than raising) so the immutable audit evidence row commits.
  IF v_order.status <> 'pending' THEN
    v_reject_outcome := CASE WHEN v_order.status = 'cancelled' THEN 'order_already_cancelled' ELSE 'invalid_order_state' END;
    v_reject_code := CASE WHEN v_order.status = 'cancelled' THEN 'ORDER_ALREADY_CANCELLED' ELSE 'INVALID_ORDER_STATE' END;

    IF v_outcome IN ('created', 'timeout_unknown') THEN
      INSERT INTO public.payment_admin_audit_log (
        actor_role,
        action,
        order_id,
        payment_attempt_id,
        previous_state,
        new_state,
        reason
      )
      VALUES (
        'service_role',
        'manual_reconcile',
        v_order.id,
        v_attempt.id,
        pg_catalog.jsonb_build_object(
          'order_status', v_order.status,
          'payment_state', v_order.payment_state,
          'attempt_status', v_attempt.status
        ),
        pg_catalog.jsonb_build_object(
          'outcome', v_reject_outcome,
          'gateway_outcome', v_outcome,
          'late_razorpay_order_id', v_clean_rzp_order_id,
          'order_attached', false
        ),
        CASE
          WHEN v_outcome = 'created' THEN 'Provider Razorpay order returned after order left pending status; order ID retained in audit only'
          ELSE 'Provider Razorpay order timeout reported after order left pending status; state mutation rejected'
        END
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', v_reject_outcome,
      'error_code', v_reject_code,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_id', v_attempt.id,
      'attempt_status', v_attempt.status,
      'late_razorpay_order_id', v_clean_rzp_order_id
    );
  END IF;

  IF v_outcome = 'created' THEN
    IF v_order.razorpay_order_id IS NOT NULL AND v_order.razorpay_order_id <> v_clean_rzp_order_id THEN
      RAISE EXCEPTION 'RAZORPAY_ORDER_CONFLICT: Order already bound to a different Razorpay order ID.'
        USING ERRCODE = '23505';
    END IF;

    IF v_attempt.status = 'gateway_order_created' AND v_attempt.razorpay_order_id = v_clean_rzp_order_id THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', true,
        'outcome', 'already_attached',
        'idempotent_replay', true,
        'order_id', v_order.id,
        'order_status', v_order.status,
        'payment_state', v_order.payment_state,
        'attempt_id', v_attempt.id,
        'attempt_status', v_attempt.status,
        'razorpay_order_id', v_attempt.razorpay_order_id
      );
    END IF;

    IF v_attempt.status NOT IN ('order_creating', 'gateway_create_unknown') THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'outcome', 'attempt_already_advanced',
        'idempotent_replay', true,
        'error_code', 'INVALID_ATTEMPT_STATE',
        'order_id', v_order.id,
        'order_status', v_order.status,
        'payment_state', v_order.payment_state,
        'attempt_id', v_attempt.id,
        'attempt_status', v_attempt.status
      );
    END IF;

    UPDATE public.orders
    SET razorpay_order_id = v_clean_rzp_order_id,
        review_reason = CASE WHEN review_reason = 'gateway_create_timeout' THEN NULL ELSE review_reason END
    WHERE id = v_order.id;

    UPDATE public.payment_attempts
    SET razorpay_order_id = v_clean_rzp_order_id,
        status = 'gateway_order_created',
        last_error_code = NULL,
        last_error_summary = NULL
    WHERE id = v_attempt.id;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'attached',
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_id', v_attempt.id,
      'attempt_status', 'gateway_order_created',
      'razorpay_order_id', v_clean_rzp_order_id
    );
  END IF;

  IF v_attempt.status NOT IN ('order_creating', 'gateway_create_unknown') THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'attempt_already_advanced',
      'error_code', 'INVALID_ATTEMPT_STATE',
      'attempt_id', v_attempt.id,
      'attempt_status', v_attempt.status
    );
  END IF;

  IF v_outcome = 'timeout_unknown' THEN
    UPDATE public.payment_attempts
    SET status = 'gateway_create_unknown',
        last_error_code = pg_catalog.left(p_error_code, 64),
        last_error_summary = pg_catalog.left(p_error_summary, 300)
    WHERE id = v_attempt.id;

    UPDATE public.orders
    SET review_reason = COALESCE(review_reason, 'gateway_create_timeout')
    WHERE id = v_order.id AND status = 'pending';

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'gateway_create_unknown',
      'attempt_id', v_attempt.id,
      'attempt_status', 'gateway_create_unknown'
    );
  END IF;

  -- definitive_failed releases active order slot
  UPDATE public.payment_attempts
  SET status = 'failed',
      last_error_code = pg_catalog.left(p_error_code, 64),
      last_error_summary = pg_catalog.left(p_error_summary, 300)
  WHERE id = v_attempt.id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'failed',
    'attempt_id', v_attempt.id,
    'attempt_status', 'failed'
  );
END;
$$;

-- 6.3 Atomic webhook claim with lease & claim_token fencing (own short TX)
CREATE FUNCTION public.claim_webhook_event(
  p_provider text,
  p_event_id text,
  p_event_type text,
  p_payload_sha256 text,
  p_payload_summary pg_catalog.jsonb DEFAULT NULL,
  p_razorpay_order_id text DEFAULT NULL,
  p_razorpay_payment_id text DEFAULT NULL,
  p_razorpay_refund_id text DEFAULT NULL,
  p_lease_seconds integer DEFAULT 120
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.webhook_events%ROWTYPE;
  v_token uuid;
  v_provider text;
  v_event_id text;
  v_event_type text;
  v_sha text;
  v_lease integer;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  v_provider := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider, '')));
  v_event_id := pg_catalog.btrim(COALESCE(p_event_id, ''));
  v_event_type := pg_catalog.btrim(COALESCE(p_event_type, ''));
  v_sha := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload_sha256, '')));
  v_lease := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 120), 900));

  IF v_provider <> 'razorpay'
     OR pg_catalog.length(v_event_id) NOT BETWEEN 1 AND 255
     OR pg_catalog.length(v_event_type) NOT BETWEEN 1 AND 128
     OR v_sha !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_WEBHOOK_EVENT: Provider, event_id, event_type, or payload_sha256 is invalid.'
      USING ERRCODE = '22023';
  END IF;

  v_token := pg_catalog.gen_random_uuid();

  INSERT INTO public.webhook_events (
    provider,
    event_id,
    event_type,
    payload_sha256,
    payload_summary,
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_refund_id,
    status,
    attempt_count,
    claimed_at,
    claim_token
  )
  VALUES (
    v_provider,
    v_event_id,
    v_event_type,
    v_sha,
    p_payload_summary,
    p_razorpay_order_id,
    p_razorpay_payment_id,
    p_razorpay_refund_id,
    'processing',
    1,
    pg_catalog.now(),
    v_token
  )
  ON CONFLICT (provider, event_id) DO NOTHING
  RETURNING * INTO v_row;

  IF FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'claimed',
      'webhook_id', v_row.id,
      'claim_token', v_token,
      'attempt_count', v_row.attempt_count
    );
  END IF;

  SELECT * INTO v_row
  FROM public.webhook_events we
  WHERE we.provider = v_provider
    AND we.event_id = v_event_id
  FOR UPDATE;

  IF v_row.payload_sha256 <> v_sha THEN
    INSERT INTO public.payment_admin_audit_log (
      actor_role,
      action,
      new_state,
      reason
    )
    VALUES (
      'webhook',
      'payment_conflict_detected',
      pg_catalog.jsonb_build_object(
        'event_id', v_event_id,
        'webhook_id', v_row.id,
        'expected_sha256', v_row.payload_sha256,
        'received_sha256', v_sha
      ),
      'Webhook event_id reused with mismatched raw payload SHA-256 hash'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'payload_hash_mismatch',
      'error_code', 'WEBHOOK_PAYLOAD_HASH_MISMATCH',
      'webhook_id', v_row.id
    );
  END IF;

  IF v_row.status IN ('processed', 'ignored') THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'duplicate_processed',
      'webhook_id', v_row.id,
      'domain_outcome', v_row.domain_outcome
    );
  END IF;

  IF v_row.status = 'dead_letter' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'dead_letter_existing',
      'webhook_id', v_row.id,
      'last_error', v_row.last_error
    );
  END IF;

  IF v_row.status = 'processing'
     AND v_row.claimed_at IS NOT NULL
     AND v_row.claimed_at > pg_catalog.now() - pg_catalog.make_interval(secs => v_lease) THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'in_flight_duplicate',
      'webhook_id', v_row.id,
      'claimed_at', v_row.claimed_at
    );
  END IF;

  IF v_row.status = 'retry_pending'
     AND v_row.next_retry_at IS NOT NULL
     AND v_row.next_retry_at > pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'retry_not_due',
      'webhook_id', v_row.id,
      'next_retry_at', v_row.next_retry_at
    );
  END IF;

  -- Reclaim received, due retry_pending, or expired processing lease with fresh token
  UPDATE public.webhook_events
  SET status = 'processing',
      attempt_count = v_row.attempt_count + 1,
      claimed_at = pg_catalog.now(),
      claim_token = v_token,
      next_retry_at = NULL
  WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'claimed',
    'webhook_id', v_row.id,
    'claim_token', v_token,
    'attempt_count', v_row.attempt_count
  );
END;
$$;

-- 6.4 Fenced webhook finalization
CREATE FUNCTION public.finalize_webhook_event(
  p_webhook_id uuid,
  p_claim_token uuid,
  p_status text,
  p_domain_outcome text DEFAULT NULL,
  p_last_error text DEFAULT NULL,
  p_next_retry_at timestamptz DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status text;
  v_updated_id uuid;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  IF p_webhook_id IS NULL OR p_claim_token IS NULL THEN
    RAISE EXCEPTION 'INVALID_WEBHOOK_FINALIZE: webhook_id and claim_token are required.'
      USING ERRCODE = '22023';
  END IF;

  v_status := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_status, '')));
  IF v_status NOT IN ('processed', 'ignored', 'retry_pending', 'dead_letter') THEN
    RAISE EXCEPTION 'INVALID_WEBHOOK_STATUS: Status must be processed, ignored, retry_pending, or dead_letter.'
      USING ERRCODE = '22023';
  END IF;

  IF v_status = 'dead_letter'
     AND (p_last_error IS NULL OR pg_catalog.length(pg_catalog.btrim(p_last_error)) < 5) THEN
    RAISE EXCEPTION 'DEAD_LETTER_REASON_REQUIRED: last_error (>=5 chars) required for dead_letter.'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.webhook_events
  SET status = v_status,
      domain_outcome = p_domain_outcome,
      processed_at = CASE WHEN v_status = 'processed' THEN pg_catalog.now() ELSE processed_at END,
      last_error = CASE WHEN v_status IN ('processed', 'ignored') THEN NULL ELSE pg_catalog.left(p_last_error, 300) END,
      next_retry_at = CASE WHEN v_status = 'retry_pending' THEN COALESCE(p_next_retry_at, pg_catalog.now() + interval '60 seconds') ELSE NULL END,
      claim_token = NULL
  WHERE id = p_webhook_id
    AND status = 'processing'
    AND claim_token = p_claim_token
  RETURNING id INTO v_updated_id;

  IF v_updated_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'lease_lost',
      'error_code', 'WEBHOOK_LEASE_LOST',
      'webhook_id', p_webhook_id
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'finalized',
    'webhook_id', v_updated_id,
    'status', v_status,
    'domain_outcome', p_domain_outcome
  );
END;
$$;

-- 6.5 Durable payment capture evidence (TX1)
CREATE FUNCTION public.record_payment_capture(
  p_order_id uuid,
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_actual_amount_paise bigint,
  p_actual_currency text,
  p_provider_status text,
  p_method text,
  p_verification_source text,
  p_verification_method text,
  p_provider_verified_at timestamptz,
  p_checkout_signature_verified_at timestamptz DEFAULT NULL,
  p_webhook_signature_verified_at timestamptz DEFAULT NULL,
  p_gateway_captured_at timestamptz DEFAULT NULL,
  p_gateway_snapshot pg_catalog.jsonb DEFAULT NULL,
  p_receipt_matched boolean DEFAULT false
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_existing_attempt public.payment_attempts%ROWTYPE;
  v_active_attempt public.payment_attempts%ROWTYPE;
  v_primary_attempt public.payment_attempts%ROWTYPE;
  v_existing_payment public.payments%ROWTYPE;
  v_other_order_id uuid;
  v_lock_id uuid;
  v_expected_paise bigint;
  v_is_amt_mismatch boolean;
  v_is_cur_mismatch boolean;
  v_clean_method text;
  v_audit_role text;
  v_attempt_id uuid;
  v_refund_id uuid;
  v_rf_key text;
  v_rf_rcpt text;
  v_review_reason text;
  v_captured_ts timestamptz;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  IF NOT COALESCE(p_receipt_matched, false) THEN
    RAISE EXCEPTION 'RECEIPT_BINDING_FAILED: Provider order receipt must match internal order ID.'
      USING ERRCODE = '22023';
  END IF;

  IF p_order_id IS NULL
     OR p_razorpay_order_id IS NULL OR p_razorpay_order_id !~ '^order_[A-Za-z0-9]+$'
     OR p_razorpay_payment_id IS NULL OR p_razorpay_payment_id !~ '^pay_[A-Za-z0-9]+$' THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_IDENTIFIERS: Valid order_id, razorpay_order_id, and razorpay_payment_id required.'
      USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider_status, ''))) <> 'captured' THEN
    RAISE EXCEPTION 'UNCAPTURED_PAYMENT_STATUS: record_payment_capture accepts captured status only.'
      USING ERRCODE = '22023';
  END IF;

  IF p_actual_amount_paise IS NULL OR p_actual_amount_paise < 0
     OR p_actual_currency IS NULL OR p_actual_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'INVALID_AMOUNT_OR_CURRENCY: Non-negative paise amount and 3-letter ISO currency required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_verification_source NOT IN ('verify_api', 'webhook', 'admin_reconcile')
     OR p_verification_method NOT IN ('checkout_hmac', 'webhook_hmac', 'provider_api_reconcile')
     OR p_provider_verified_at IS NULL THEN
    RAISE EXCEPTION 'INVALID_VERIFICATION_PROVENANCE: Valid source, method, and provider_verified_at required.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_method := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_method, ''))), '');
  IF v_clean_method IS NOT NULL AND (pg_catalog.length(v_clean_method) > 32 OR v_clean_method !~ '^[a-z0-9_]+$') THEN
    v_clean_method := NULL;
  END IF;

  v_audit_role := CASE WHEN p_verification_source = 'webhook' THEN 'webhook' ELSE 'service_role' END;
  v_captured_ts := COALESCE(p_gateway_captured_at, p_provider_verified_at);

  -- Global lock step 2b: serialize concurrent calls for the same razorpay_payment_id
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('payment_capture:' || p_razorpay_payment_id)
  );

  -- Peek any conflicting order referencing this payment ID, then lock orders in ORDER BY id ASC
  SELECT pa.order_id INTO v_other_order_id
  FROM public.payment_attempts pa
  WHERE pa.razorpay_payment_id = p_razorpay_payment_id
    AND pa.order_id <> p_order_id
  LIMIT 1;

  IF v_other_order_id IS NULL THEN
    SELECT p.order_id INTO v_other_order_id
    FROM public.payments p
    WHERE p.transaction_id = p_razorpay_payment_id
      AND p.order_id <> p_order_id
    LIMIT 1;
  END IF;

  FOR v_lock_id IN
    SELECT DISTINCT x.id
    FROM (VALUES (p_order_id), (v_other_order_id)) AS x(id)
    WHERE x.id IS NOT NULL
    ORDER BY x.id ASC
  LOOP
    PERFORM 1 FROM public.orders WHERE id = v_lock_id FOR UPDATE;
  END LOOP;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Lock existing attempts, refunds, and payments for target order in canonical order
  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payments WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;

  -- 1. Cross-order payment conflict check (touches neither order)
  SELECT * INTO v_existing_attempt
  FROM public.payment_attempts pa
  WHERE pa.razorpay_payment_id = p_razorpay_payment_id;

  IF FOUND AND v_existing_attempt.order_id <> p_order_id THEN
    INSERT INTO public.payment_admin_audit_log (
      actor_role, action, order_id, payment_attempt_id, new_state, reason
    )
    VALUES (
      v_audit_role,
      'payment_conflict_detected',
      p_order_id,
      v_existing_attempt.id,
      pg_catalog.jsonb_build_object(
        'razorpay_payment_id', p_razorpay_payment_id,
        'existing_order_id', v_existing_attempt.order_id,
        'requested_order_id', p_order_id
      ),
      'Captured razorpay_payment_id already bound to a different order in payment_attempts'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'cross_order_conflict',
      'error_code', 'CROSS_ORDER_PAYMENT_CONFLICT',
      'order_id', p_order_id,
      'attempt_id', v_existing_attempt.id
    );
  END IF;

  SELECT * INTO v_existing_payment
  FROM public.payments p
  WHERE p.transaction_id = p_razorpay_payment_id;

  IF FOUND AND v_existing_payment.order_id <> p_order_id THEN
    INSERT INTO public.payment_admin_audit_log (
      actor_role, action, order_id, new_state, reason
    )
    VALUES (
      v_audit_role,
      'payment_conflict_detected',
      p_order_id,
      pg_catalog.jsonb_build_object(
        'razorpay_payment_id', p_razorpay_payment_id,
        'existing_order_id', v_existing_payment.order_id,
        'existing_payment_id', v_existing_payment.id,
        'requested_order_id', p_order_id
      ),
      'Captured razorpay_payment_id already bound to a different order in payments'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'cross_order_conflict',
      'error_code', 'CROSS_ORDER_PAYMENT_CONFLICT',
      'order_id', p_order_id
    );
  END IF;

  -- 2. Idempotent replay on same order + same razorpay_payment_id (never overwrites capture evidence)
  IF v_existing_attempt.id IS NOT NULL THEN
    IF v_existing_attempt.checkout_signature_verified_at IS NULL AND p_checkout_signature_verified_at IS NOT NULL THEN
      UPDATE public.payment_attempts
      SET checkout_signature_verified_at = p_checkout_signature_verified_at
      WHERE id = v_existing_attempt.id;
    END IF;
    IF v_existing_attempt.webhook_signature_verified_at IS NULL AND p_webhook_signature_verified_at IS NOT NULL THEN
      UPDATE public.payment_attempts
      SET webhook_signature_verified_at = p_webhook_signature_verified_at
      WHERE id = v_existing_attempt.id;
    END IF;

    SELECT pr.id INTO v_refund_id
    FROM public.payment_refunds pr
    WHERE pr.payment_attempt_id = v_existing_attempt.id
    ORDER BY pr.created_at DESC
    LIMIT 1;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'idempotent_replay',
      'idempotent_replay', true,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_id', v_existing_attempt.id,
      'attempt_status', v_existing_attempt.status,
      'is_primary_capture', v_existing_attempt.is_primary_capture,
      'refund_id', v_refund_id,
      'error_code', NULL
    );
  END IF;

  -- 3. Legacy overlap: payments row already recorded on this order by old backend
  SELECT * INTO v_existing_payment
  FROM public.payments p
  WHERE p.order_id = p_order_id;

  IF FOUND
     AND v_existing_payment.transaction_id = p_razorpay_payment_id
     AND v_order.payment_state = 'unpaid' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'legacy_payment_present',
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'payment_id', v_existing_payment.id,
      'error_code', NULL
    );
  END IF;

  IF (v_order.total * 100) <> pg_catalog.trunc(v_order.total * 100) THEN
    RAISE EXCEPTION 'FRACTIONAL_PAISE_TOTAL: Order total % cannot be represented in exact integer paise.', v_order.total
      USING ERRCODE = '22023';
  END IF;

  v_expected_paise := pg_catalog.round(v_order.total * 100)::bigint;
  v_is_amt_mismatch := (p_actual_amount_paise <> v_expected_paise);
  v_is_cur_mismatch := (p_actual_currency <> 'INR');

  SELECT * INTO v_primary_attempt
  FROM public.payment_attempts pa
  WHERE pa.order_id = p_order_id
    AND pa.is_primary_capture = true
  LIMIT 1;

  -- 4. Late capture on aborted order (preserves aborted status, sets refund_required)
  IF v_order.status IN ('cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') THEN
    INSERT INTO public.payment_attempts (
      order_id, provider, razorpay_order_id, razorpay_payment_id, provider_status, method,
      expected_amount_paise, expected_currency, actual_amount_paise, actual_currency,
      is_amount_mismatch, is_currency_mismatch, status, verification_source, verification_method,
      provider_verified_at, checkout_signature_verified_at, webhook_signature_verified_at,
      gateway_captured_at, is_primary_capture, is_duplicate_capture, is_late_capture,
      review_reason, gateway_snapshot
    )
    VALUES (
      p_order_id, 'razorpay', p_razorpay_order_id, p_razorpay_payment_id, 'captured', v_clean_method,
      v_expected_paise, 'INR', p_actual_amount_paise, p_actual_currency,
      v_is_amt_mismatch, v_is_cur_mismatch, 'refund_required', p_verification_source, p_verification_method,
      p_provider_verified_at, p_checkout_signature_verified_at, p_webhook_signature_verified_at,
      p_gateway_captured_at, false, false, true,
      'late_capture', p_gateway_snapshot
    )
    RETURNING id INTO v_attempt_id;

    IF p_actual_amount_paise > 0 THEN
      v_rf_key := 'rf_late_' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('late:' || p_razorpay_payment_id, 'UTF8')), 'hex'), 1, 30);
      v_rf_rcpt := v_rf_key;

      INSERT INTO public.payment_refunds (
        order_id, payment_attempt_id, razorpay_payment_id, idempotency_key, receipt,
        amount_paise, currency, reason, status
      )
      VALUES (
        p_order_id, v_attempt_id, p_razorpay_payment_id, v_rf_key, v_rf_rcpt,
        p_actual_amount_paise, p_actual_currency, 'late_capture', 'requested'
      )
      RETURNING id INTO v_refund_id;
    END IF;

    UPDATE public.orders
    SET payment_state = 'refund_required',
        review_reason = 'late_capture',
        razorpay_order_id = COALESCE(razorpay_order_id, p_razorpay_order_id),
        captured_at = COALESCE(captured_at, v_captured_ts)
    WHERE id = p_order_id;

    INSERT INTO public.payment_admin_audit_log (
      actor_role, action, order_id, payment_attempt_id, refund_id, new_state, reason
    )
    VALUES (
      v_audit_role,
      'capture_recorded',
      p_order_id,
      v_attempt_id,
      v_refund_id,
      pg_catalog.jsonb_build_object(
        'classification', 'late_capture',
        'razorpay_payment_id', p_razorpay_payment_id,
        'actual_amount_paise', p_actual_amount_paise,
        'actual_currency', p_actual_currency,
        'refund_id', v_refund_id
      ),
      'Late capture recorded on aborted order; refund obligation created'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'late_capture_review',
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', 'refund_required',
      'attempt_id', v_attempt_id,
      'attempt_status', 'refund_required',
      'is_primary_capture', false,
      'refund_id', v_refund_id,
      'error_code', NULL
    );
  END IF;

  -- 5. Duplicate capture on order that already has a primary capture, is in
  --    payment_review (e.g. mismatch/failed-refund attempt), or is fulfilled
  IF v_primary_attempt.id IS NOT NULL
     OR v_existing_payment.id IS NOT NULL
     OR v_order.status IN ('payment_review', 'processing', 'confirmed', 'shipped', 'delivered') THEN
    INSERT INTO public.payment_attempts (
      order_id, provider, razorpay_order_id, razorpay_payment_id, provider_status, method,
      expected_amount_paise, expected_currency, actual_amount_paise, actual_currency,
      is_amount_mismatch, is_currency_mismatch, status, verification_source, verification_method,
      provider_verified_at, checkout_signature_verified_at, webhook_signature_verified_at,
      gateway_captured_at, is_primary_capture, is_duplicate_capture, is_late_capture,
      review_reason, gateway_snapshot
    )
    VALUES (
      p_order_id, 'razorpay', p_razorpay_order_id, p_razorpay_payment_id, 'captured', v_clean_method,
      v_expected_paise, 'INR', p_actual_amount_paise, p_actual_currency,
      v_is_amt_mismatch, v_is_cur_mismatch, 'refund_required', p_verification_source, p_verification_method,
      p_provider_verified_at, p_checkout_signature_verified_at, p_webhook_signature_verified_at,
      p_gateway_captured_at, false, true, false,
      'duplicate_capture', p_gateway_snapshot
    )
    RETURNING id INTO v_attempt_id;

    IF p_actual_amount_paise > 0 THEN
      v_rf_key := 'rf_dup_' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('dup:' || p_razorpay_payment_id, 'UTF8')), 'hex'), 1, 30);
      v_rf_rcpt := v_rf_key;

      INSERT INTO public.payment_refunds (
        order_id, payment_attempt_id, razorpay_payment_id, idempotency_key, receipt,
        amount_paise, currency, reason, status
      )
      VALUES (
        p_order_id, v_attempt_id, p_razorpay_payment_id, v_rf_key, v_rf_rcpt,
        p_actual_amount_paise, p_actual_currency, 'duplicate_capture', 'requested'
      )
      RETURNING id INTO v_refund_id;
    END IF;

    -- CRITICAL: Do NOT set orders.payment_state = 'refund_required' on
    -- processing/confirmed/shipped (forbidden by chk_orders_status_payment_state_compat).
    -- Keep primary fulfillment state intact; duplicate refund lives on attempt + refund row.
    IF v_order.status = 'payment_review' AND v_order.payment_state = 'captured' THEN
      UPDATE public.orders
      SET review_reason = COALESCE(review_reason, 'duplicate_capture')
      WHERE id = p_order_id;
    END IF;

    INSERT INTO public.payment_admin_audit_log (
      actor_role, action, order_id, payment_attempt_id, refund_id, new_state, reason
    )
    VALUES (
      v_audit_role,
      'capture_recorded',
      p_order_id,
      v_attempt_id,
      v_refund_id,
      pg_catalog.jsonb_build_object(
        'classification', 'duplicate_capture',
        'razorpay_payment_id', p_razorpay_payment_id,
        'actual_amount_paise', p_actual_amount_paise,
        'actual_currency', p_actual_currency,
        'refund_id', v_refund_id
      ),
      'Duplicate capture recorded; primary fulfillment preserved and refund obligation created'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'duplicate_capture_review',
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_id', v_attempt_id,
      'attempt_status', 'refund_required',
      'is_primary_capture', false,
      'refund_id', v_refund_id,
      'error_code', NULL
    );
  END IF;

  -- Locate active slot attempt if created by new backend (old-backend orders have none)
  SELECT * INTO v_active_attempt
  FROM public.payment_attempts pa
  WHERE pa.order_id = p_order_id
    AND pa.status IN ('order_creating', 'gateway_create_unknown', 'gateway_order_created')
  LIMIT 1;

  -- 6. Razorpay order ID conflict OR amount/currency mismatch (non-primary manual_review_required)
  IF (v_order.razorpay_order_id IS NOT NULL AND v_order.razorpay_order_id <> p_razorpay_order_id)
     OR v_is_amt_mismatch
     OR v_is_cur_mismatch THEN
    v_review_reason := CASE
      WHEN v_order.razorpay_order_id IS NOT NULL AND v_order.razorpay_order_id <> p_razorpay_order_id THEN 'payment_conflict'
      WHEN v_is_cur_mismatch THEN 'currency_mismatch'
      ELSE 'amount_mismatch'
    END;

    IF v_active_attempt.id IS NOT NULL
       AND (v_active_attempt.razorpay_order_id IS NULL OR v_active_attempt.razorpay_order_id = p_razorpay_order_id) THEN
      UPDATE public.payment_attempts
      SET razorpay_order_id = p_razorpay_order_id,
          razorpay_payment_id = p_razorpay_payment_id,
          provider_status = 'captured',
          method = v_clean_method,
          actual_amount_paise = p_actual_amount_paise,
          actual_currency = p_actual_currency,
          is_amount_mismatch = v_is_amt_mismatch,
          is_currency_mismatch = v_is_cur_mismatch,
          status = 'manual_review_required',
          verification_source = p_verification_source,
          verification_method = p_verification_method,
          provider_verified_at = p_provider_verified_at,
          checkout_signature_verified_at = p_checkout_signature_verified_at,
          webhook_signature_verified_at = p_webhook_signature_verified_at,
          gateway_captured_at = p_gateway_captured_at,
          is_primary_capture = false,
          review_reason = v_review_reason,
          gateway_snapshot = p_gateway_snapshot
      WHERE id = v_active_attempt.id
      RETURNING id INTO v_attempt_id;
    ELSE
      INSERT INTO public.payment_attempts (
        order_id, provider, razorpay_order_id, razorpay_payment_id, provider_status, method,
        expected_amount_paise, expected_currency, actual_amount_paise, actual_currency,
        is_amount_mismatch, is_currency_mismatch, status, verification_source, verification_method,
        provider_verified_at, checkout_signature_verified_at, webhook_signature_verified_at,
        gateway_captured_at, is_primary_capture, review_reason, gateway_snapshot
      )
      VALUES (
        p_order_id, 'razorpay', p_razorpay_order_id, p_razorpay_payment_id, 'captured', v_clean_method,
        v_expected_paise, 'INR', p_actual_amount_paise, p_actual_currency,
        v_is_amt_mismatch, v_is_cur_mismatch, 'manual_review_required', p_verification_source, p_verification_method,
        p_provider_verified_at, p_checkout_signature_verified_at, p_webhook_signature_verified_at,
        p_gateway_captured_at, false, v_review_reason, p_gateway_snapshot
      )
      RETURNING id INTO v_attempt_id;
    END IF;

    UPDATE public.orders
    SET status = 'payment_review',
        payment_state = 'captured',
        review_reason = v_review_reason,
        razorpay_order_id = COALESCE(razorpay_order_id, p_razorpay_order_id),
        captured_at = COALESCE(captured_at, v_captured_ts)
    WHERE id = p_order_id;

    INSERT INTO public.payment_admin_audit_log (
      actor_role, action, order_id, payment_attempt_id, previous_state, new_state, reason
    )
    VALUES (
      v_audit_role,
      CASE WHEN v_review_reason = 'payment_conflict' THEN 'payment_conflict_detected' ELSE 'capture_recorded' END,
      p_order_id,
      v_attempt_id,
      pg_catalog.jsonb_build_object('order_status', v_order.status, 'payment_state', v_order.payment_state),
      pg_catalog.jsonb_build_object(
        'order_status', 'payment_review',
        'payment_state', 'captured',
        'review_reason', v_review_reason,
        'actual_amount_paise', p_actual_amount_paise,
        'expected_amount_paise', v_expected_paise,
        'actual_currency', p_actual_currency
      ),
      'Captured payment durably persisted for manual review (never auto-fulfilled)'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', CASE WHEN v_review_reason = 'payment_conflict' THEN 'payment_conflict_review' ELSE 'mismatch_review' END,
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_status', 'payment_review',
      'payment_state', 'captured',
      'attempt_id', v_attempt_id,
      'attempt_status', 'manual_review_required',
      'is_primary_capture', false,
      'refund_id', NULL,
      'error_code', NULL
    );
  END IF;

  -- 7. Valid primary capture: pending/unpaid -> payment_review/captured (review_reason = NULL)
  IF v_order.status <> 'pending' OR v_order.payment_state <> 'unpaid' THEN
    RAISE EXCEPTION 'INVALID_ORDER_STATE: Expected pending/unpaid order for primary capture, got %/%.',
      v_order.status, v_order.payment_state
      USING ERRCODE = '22023';
  END IF;

  IF v_active_attempt.id IS NOT NULL THEN
    UPDATE public.payment_attempts
    SET razorpay_order_id = p_razorpay_order_id,
        razorpay_payment_id = p_razorpay_payment_id,
        provider_status = 'captured',
        method = v_clean_method,
        actual_amount_paise = p_actual_amount_paise,
        actual_currency = p_actual_currency,
        is_amount_mismatch = false,
        is_currency_mismatch = false,
        status = 'captured_unfulfilled',
        verification_source = p_verification_source,
        verification_method = p_verification_method,
        provider_verified_at = p_provider_verified_at,
        checkout_signature_verified_at = p_checkout_signature_verified_at,
        webhook_signature_verified_at = p_webhook_signature_verified_at,
        gateway_captured_at = p_gateway_captured_at,
        is_primary_capture = true,
        review_reason = NULL,
        gateway_snapshot = p_gateway_snapshot
    WHERE id = v_active_attempt.id
    RETURNING id INTO v_attempt_id;
  ELSE
    INSERT INTO public.payment_attempts (
      order_id, provider, razorpay_order_id, razorpay_payment_id, provider_status, method,
      expected_amount_paise, expected_currency, actual_amount_paise, actual_currency,
      is_amount_mismatch, is_currency_mismatch, status, verification_source, verification_method,
      provider_verified_at, checkout_signature_verified_at, webhook_signature_verified_at,
      gateway_captured_at, is_primary_capture, review_reason, gateway_snapshot
    )
    VALUES (
      p_order_id, 'razorpay', p_razorpay_order_id, p_razorpay_payment_id, 'captured', v_clean_method,
      v_expected_paise, 'INR', p_actual_amount_paise, p_actual_currency,
      false, false, 'captured_unfulfilled', p_verification_source, p_verification_method,
      p_provider_verified_at, p_checkout_signature_verified_at, p_webhook_signature_verified_at,
      p_gateway_captured_at, true, NULL, p_gateway_snapshot
    )
    RETURNING id INTO v_attempt_id;
  END IF;

  -- Strictly uses payment_review + captured (pending + captured is forbidden by C-1 CHECK).
  UPDATE public.orders
  SET status = 'payment_review',
      payment_state = 'captured',
      review_reason = NULL,
      razorpay_order_id = COALESCE(razorpay_order_id, p_razorpay_order_id),
      captured_at = COALESCE(captured_at, v_captured_ts)
  WHERE id = p_order_id;

  INSERT INTO public.payment_admin_audit_log (
    actor_role, action, order_id, payment_attempt_id, previous_state, new_state, reason
  )
  VALUES (
    v_audit_role,
    'capture_recorded',
    p_order_id,
    v_attempt_id,
    pg_catalog.jsonb_build_object('order_status', 'pending', 'payment_state', 'unpaid'),
    pg_catalog.jsonb_build_object(
      'order_status', 'payment_review',
      'payment_state', 'captured',
      'review_reason', NULL,
      'attempt_status', 'captured_unfulfilled',
      'is_primary_capture', true,
      'razorpay_payment_id', p_razorpay_payment_id
    ),
    'Primary verified Razorpay capture durably recorded; awaiting atomic fulfillment (TX2)'
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'captured_pending_fulfillment',
    'idempotent_replay', false,
    'order_id', v_order.id,
    'order_status', 'payment_review',
    'payment_state', 'captured',
    'attempt_id', v_attempt_id,
    'attempt_status', 'captured_unfulfilled',
    'is_primary_capture', true,
    'refund_id', NULL,
    'error_code', NULL
  );
END;
$$;

-- 6.6 Atomic captured-order fulfillment (TX2)
CREATE FUNCTION public.fulfill_captured_order(
  p_order_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_effective_role text := NULL;
  v_audit_role text;
  v_expected_paise bigint;
  v_blocking_refunds integer;
  v_res pg_catalog.jsonb;
  v_refund_id uuid;
  v_rf_key text;
  v_rf_rcpt text;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  -- Audit provenance is derived strictly inside PostgreSQL (never caller-supplied role):
  -- non-null p_actor_user_id is revalidated via has_role() under shared advisory lock;
  -- automated calls derive 'webhook' vs 'service_role' from committed attempt provenance.
  IF p_actor_user_id IS NOT NULL THEN
    v_effective_role := public.assert_active_payment_admin(p_actor_user_id);
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = p_attempt_id AND order_id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found for order %.', p_attempt_id, p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  v_audit_role := CASE
    WHEN p_actor_user_id IS NOT NULL THEN 'admin'
    WHEN v_attempt.verification_source = 'webhook' THEN 'webhook'
    ELSE 'service_role'
  END;

  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payments WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;

  -- Idempotent replay if already fulfilled
  IF v_attempt.status = 'fulfilled'
     AND v_attempt.fulfilled_payment_id IS NOT NULL
     AND v_order.status IN ('processing', 'confirmed', 'shipped', 'delivered') THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'already_fulfilled',
      'idempotent_replay', true,
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_id', v_attempt.id,
      'payment_id', v_attempt.fulfilled_payment_id,
      'refund_id', NULL,
      'error_code', NULL
    );
  END IF;

  IF v_attempt.provider <> 'razorpay'
     OR NOT v_attempt.is_primary_capture
     OR v_attempt.is_amount_mismatch
     OR v_attempt.is_currency_mismatch
     OR v_attempt.is_duplicate_capture
     OR v_attempt.is_late_capture
     OR v_attempt.provider_status IS DISTINCT FROM 'captured'
     OR v_attempt.provider_verified_at IS NULL
     OR v_attempt.verification_source IS NULL
     OR v_attempt.verification_method IS NULL
     OR v_attempt.razorpay_payment_id IS NULL THEN
    RAISE EXCEPTION 'NOT_PRIMARY_CAPTURE: Attempt is not eligible for automated fulfillment.'
      USING ERRCODE = '22023';
  END IF;

  v_expected_paise := pg_catalog.round(v_order.total * 100)::bigint;
  IF v_attempt.actual_amount_paise IS DISTINCT FROM v_expected_paise
     OR v_attempt.expected_amount_paise IS DISTINCT FROM v_expected_paise
     OR v_attempt.actual_currency IS DISTINCT FROM 'INR' THEN
    RAISE EXCEPTION 'AMOUNT_OR_CURRENCY_MISMATCH: Attempt amount/currency does not match expected INR order total.'
      USING ERRCODE = '22023';
  END IF;

  -- Strictly payment_review + captured (pending + captured is invalid in C-1)
  IF v_order.status <> 'payment_review' OR v_order.payment_state <> 'captured' THEN
    RAISE EXCEPTION 'ORDER_STATE_NOT_FULFILLABLE: Expected payment_review/captured, got %/%.',
      v_order.status, v_order.payment_state
      USING ERRCODE = '22023';
  END IF;

  IF v_attempt.status <> 'captured_unfulfilled' THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FULFILLABLE: Expected captured_unfulfilled attempt status, got %.',
      v_attempt.status
      USING ERRCODE = '22023';
  END IF;

  -- Any existing non-cancelled refund blocks automated fulfillment
  SELECT pg_catalog.count(*) INTO v_blocking_refunds
  FROM public.payment_refunds pr
  WHERE pr.payment_attempt_id = v_attempt.id
    AND pr.status <> 'cancelled';

  IF v_blocking_refunds > 0 THEN
    RAISE EXCEPTION 'BLOCKING_REFUND_EXISTS: Cannot fulfill attempt while non-cancelled refund row exists.'
      USING ERRCODE = '23514';
  END IF;

  v_res := public.internal_fulfill_order_locked(
    p_order_id,
    p_attempt_id,
    p_actor_user_id,
    v_effective_role,
    'fulfillment_succeeded',
    NULL,
    pg_catalog.jsonb_build_object('reason', 'Primary verified capture fulfilled atomically')
  );

  IF COALESCE((v_res->>'fulfilled')::boolean, false) THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'fulfilled',
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'order_status', 'processing',
      'payment_state', 'captured',
      'attempt_id', v_attempt.id,
      'payment_id', (v_res->>'payment_id')::uuid,
      'refund_id', NULL,
      'error_code', NULL
    );
  END IF;

  IF v_res->>'error_code' = 'INSUFFICIENT_STOCK' THEN
    v_rf_key := 'rf_stk_' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('stk:' || v_attempt.razorpay_payment_id, 'UTF8')), 'hex'), 1, 30);
    v_rf_rcpt := v_rf_key;

    IF v_attempt.actual_amount_paise > 0 THEN
      INSERT INTO public.payment_refunds (
        order_id, payment_attempt_id, razorpay_payment_id, idempotency_key, receipt,
        amount_paise, currency, reason, status
      )
      VALUES (
        p_order_id, p_attempt_id, v_attempt.razorpay_payment_id, v_rf_key, v_rf_rcpt,
        v_attempt.actual_amount_paise, v_attempt.actual_currency, 'stock_shortage', 'requested'
      )
      RETURNING id INTO v_refund_id;
    END IF;

    UPDATE public.payment_attempts
    SET status = 'refund_required',
        review_reason = 'insufficient_stock',
        last_error_code = 'INSUFFICIENT_STOCK',
        last_error_summary = pg_catalog.left(
          'Insufficient stock for product ' || COALESCE(v_res->>'product_name', v_res->>'product_id'),
          300
        )
    WHERE id = p_attempt_id;

    UPDATE public.orders
    SET status = 'payment_review',
        payment_state = 'refund_required',
        review_reason = 'insufficient_stock'
    WHERE id = p_order_id;

    INSERT INTO public.payment_admin_audit_log (
      actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, previous_state, new_state, reason
    )
    VALUES (
      p_actor_user_id,
      v_audit_role,
      'fulfillment_failed',
      p_order_id,
      p_attempt_id,
      v_refund_id,
      pg_catalog.jsonb_build_object('order_status', 'payment_review', 'payment_state', 'captured'),
      pg_catalog.jsonb_build_object(
        'order_status', 'payment_review',
        'payment_state', 'refund_required',
        'review_reason', 'insufficient_stock',
        'refund_id', v_refund_id,
        'short_product', v_res,
        'effective_role', v_effective_role
      ),
      'Captured order could not fulfill due to insufficient stock; refund obligation created'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'insufficient_stock_refund_required',
      'idempotent_replay', false,
      'order_id', v_order.id,
      'order_number', v_order.order_number,
      'order_status', 'payment_review',
      'payment_state', 'refund_required',
      'attempt_id', v_attempt.id,
      'payment_id', NULL,
      'refund_id', v_refund_id,
      'error_code', 'INSUFFICIENT_STOCK'
    );
  END IF;

  -- Non-stock structural failure (e.g., invalid order_items or existing payment conflict)
  UPDATE public.payment_attempts
  SET status = 'manual_review_required',
      review_reason = 'fulfillment_error',
      last_error_code = pg_catalog.left(v_res->>'error_code', 64),
      last_error_summary = pg_catalog.left(COALESCE(v_res->>'reason', v_res->>'error_code'), 300)
  WHERE id = p_attempt_id;

  UPDATE public.orders
  SET status = 'payment_review',
      payment_state = 'captured',
      review_reason = 'fulfillment_error'
  WHERE id = p_order_id;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    v_audit_role,
    'fulfillment_failed',
    p_order_id,
    p_attempt_id,
    v_res || pg_catalog.jsonb_build_object('effective_role', v_effective_role),
    'Captured order moved to manual review after non-stock fulfillment error'
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', false,
    'outcome', 'manual_review_required',
    'idempotent_replay', false,
    'order_id', v_order.id,
    'order_status', 'payment_review',
    'payment_state', 'captured',
    'attempt_id', v_attempt.id,
    'error_code', v_res->>'error_code'
  );
END;
$$;

-- 6.7 Record transient fulfillment DB error (never creates refund obligation)
CREATE FUNCTION public.record_fulfillment_transient_error(
  p_order_id uuid,
  p_attempt_id uuid,
  p_error_code text,
  p_error_summary text,
  p_retry_after_seconds integer DEFAULT 60,
  p_max_retries integer DEFAULT 5
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_new_count integer;
  v_next_retry timestamptz;
  v_delay integer;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  v_delay := GREATEST(15, LEAST(COALESCE(p_retry_after_seconds, 60), 3600));

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_attempt
  FROM public.payment_attempts
  WHERE id = p_attempt_id AND order_id = p_order_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found.', p_attempt_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_attempt.status <> 'captured_unfulfilled' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'ignored_non_retryable_status',
      'attempt_id', v_attempt.id,
      'attempt_status', v_attempt.status
    );
  END IF;

  v_new_count := v_attempt.fulfillment_retry_count + 1;
  v_next_retry := pg_catalog.now() + pg_catalog.make_interval(secs => v_delay);

  UPDATE public.payment_attempts
  SET fulfillment_retry_count = v_new_count,
      next_fulfillment_retry_at = v_next_retry,
      last_error_code = pg_catalog.left(p_error_code, 64),
      last_error_summary = pg_catalog.left(p_error_summary, 300)
  WHERE id = v_attempt.id;

  IF v_new_count >= GREATEST(1, COALESCE(p_max_retries, 5)) THEN
    UPDATE public.orders
    SET review_reason = COALESCE(review_reason, 'fulfillment_error')
    WHERE id = p_order_id AND status = 'payment_review';
  END IF;

  INSERT INTO public.payment_admin_audit_log (
    actor_role, action, order_id, payment_attempt_id, new_state, reason
  )
  VALUES (
    'service_role',
    'fulfillment_transient_error',
    p_order_id,
    p_attempt_id,
    pg_catalog.jsonb_build_object(
      'retry_count', v_new_count,
      'next_fulfillment_retry_at', v_next_retry,
      'error_code', pg_catalog.left(p_error_code, 64)
    ),
    'Transient fulfillment error recorded without creating refund obligation'
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'retry_scheduled',
    'order_id', v_order.id,
    'order_status', v_order.status,
    'payment_state', v_order.payment_state,
    'attempt_id', v_attempt.id,
    'fulfillment_retry_count', v_new_count,
    'next_fulfillment_retry_at', v_next_retry
  );
END;
$$;

-- 6.8 Legacy fulfilled payment reconciliation (8 fail-closed checks; never fabricates stock movements)
CREATE FUNCTION public.reconcile_legacy_fulfilled_payment(
  p_order_id uuid,
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_provider_status text,
  p_actual_amount_paise bigint,
  p_actual_currency text,
  p_method text,
  p_receipt_matched boolean,
  p_provider_verified_at timestamptz,
  p_gateway_captured_at timestamptz DEFAULT NULL,
  p_gateway_snapshot pg_catalog.jsonb DEFAULT NULL,
  p_verification_source text DEFAULT 'webhook',
  p_verification_method text DEFAULT 'provider_api_reconcile'
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_existing_attempt public.payment_attempts%ROWTYPE;
  v_payment_count integer;
  v_tracking_count integer;
  v_blocking_refund_count integer := 0;
  v_other_primary_exists boolean := false;
  v_expected_paise bigint;
  v_failed_checks text[] := ARRAY[]::text[];
  v_attempt_id uuid;
  v_clean_rzp_order_id text;
  v_clean_rzp_payment_id text;
  v_clean_provider_status text;
  v_clean_currency text;
  v_clean_verif_source text;
  v_clean_verif_method text;
  v_clean_method text;
  v_other_order_id uuid;
  v_audit_role text;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  -- Fail-closed upfront input validation (never leak raw CHECK constraint errors)
  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ORDER_ID: order_id is required.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_rzp_order_id := pg_catalog.btrim(COALESCE(p_razorpay_order_id, ''));
  IF v_clean_rzp_order_id = '' OR v_clean_rzp_order_id !~ '^order_[A-Za-z0-9]+$' THEN
    RAISE EXCEPTION 'INVALID_RAZORPAY_ORDER_ID: Valid nonblank Razorpay order ID matching ^order_[A-Za-z0-9]+$ is required.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_rzp_payment_id := pg_catalog.btrim(COALESCE(p_razorpay_payment_id, ''));
  IF v_clean_rzp_payment_id = '' OR v_clean_rzp_payment_id !~ '^pay_[A-Za-z0-9]+$' THEN
    RAISE EXCEPTION 'INVALID_RAZORPAY_PAYMENT_ID: Valid nonblank Razorpay payment ID matching ^pay_[A-Za-z0-9]+$ is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_provider_verified_at IS NULL
     OR p_provider_verified_at > pg_catalog.now() + interval '1 minute'
     OR p_provider_verified_at < pg_catalog.now() - interval '5 minutes' THEN
    RAISE EXCEPTION 'INVALID_VERIFICATION_TIMESTAMP: provider_verified_at must be non-null and within the 5-minute freshness window (1-minute skew tolerance).'
      USING ERRCODE = '22023';
  END IF;

  v_clean_verif_source := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_verification_source, '')));
  IF v_clean_verif_source NOT IN ('verify_api', 'webhook', 'admin_reconcile') THEN
    RAISE EXCEPTION 'INVALID_VERIFICATION_PROVENANCE: verification_source must be verify_api, webhook, or admin_reconcile.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_verif_method := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_verification_method, '')));
  IF v_clean_verif_method NOT IN ('checkout_hmac', 'webhook_hmac', 'provider_api_reconcile') THEN
    RAISE EXCEPTION 'INVALID_VERIFICATION_PROVENANCE: verification_method must be checkout_hmac, webhook_hmac, or provider_api_reconcile.'
      USING ERRCODE = '22023';
  END IF;

  IF p_actual_amount_paise IS NULL OR p_actual_amount_paise <= 0 THEN
    RAISE EXCEPTION 'INVALID_AMOUNT_OR_CURRENCY: actual_amount_paise must be a positive integer.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_currency := pg_catalog.btrim(COALESCE(p_actual_currency, ''));
  IF v_clean_currency <> 'INR' THEN
    RAISE EXCEPTION 'INVALID_AMOUNT_OR_CURRENCY: actual_currency must be exactly INR.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_provider_status := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_provider_status, '')));
  IF pg_catalog.length(v_clean_provider_status) NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'INVALID_PROVIDER_STATUS: provider_status must be 1-64 nonblank characters.'
      USING ERRCODE = '22023';
  END IF;

  v_audit_role := CASE WHEN v_clean_verif_source = 'webhook' THEN 'webhook' ELSE 'service_role' END;

  -- Global lock step 2b: identical advisory lock key & scope as record_payment_capture (P2-2)
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('payment_capture:' || v_clean_rzp_payment_id)
  );

  -- Canonical row lock hierarchy: orders -> payment_attempts -> payment_refunds -> payments
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payments WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;

  -- Cross-order payment conflicts (check both payment_attempts and payments)
  SELECT pa.order_id INTO v_other_order_id
  FROM public.payment_attempts pa
  WHERE pa.razorpay_payment_id = v_clean_rzp_payment_id
    AND pa.order_id <> p_order_id
  LIMIT 1;

  IF v_other_order_id IS NULL THEN
    SELECT p.order_id INTO v_other_order_id
    FROM public.payments p
    WHERE p.transaction_id = v_clean_rzp_payment_id
      AND p.order_id <> p_order_id
    LIMIT 1;
  END IF;

  IF v_other_order_id IS NOT NULL THEN
    RAISE EXCEPTION 'CROSS_ORDER_PAYMENT_CONFLICT: Payment ID already linked to another order.'
      USING ERRCODE = '23505';
  END IF;

  SELECT * INTO v_existing_attempt
  FROM public.payment_attempts pa
  WHERE pa.razorpay_payment_id = v_clean_rzp_payment_id
    AND pa.order_id = p_order_id;

  IF FOUND
     AND v_existing_attempt.status = 'fulfilled'
     AND v_existing_attempt.is_primary_capture
     AND v_existing_attempt.fulfilled_payment_id IS NOT NULL
     AND v_order.payment_state = 'captured' THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'already_reconciled',
      'idempotent_replay', true,
      'attempt_id', v_existing_attempt.id,
      'payment_id', v_existing_attempt.fulfilled_payment_id,
      'failed_checks', ARRAY[]::text[]
    );
  END IF;

  v_expected_paise := pg_catalog.round(v_order.total * 100)::bigint;

  -- Evaluate all fail-closed conditions (allows constrained retry from unverified_historical)
  IF v_order.status NOT IN ('processing', 'confirmed', 'shipped', 'delivered')
     OR NOT (
       v_order.payment_state IN ('unpaid', 'captured')
       OR (
         v_order.payment_state = 'unverified_historical'
         AND v_order.review_reason = 'unverified_legacy_payment'
       )
     ) THEN
    v_failed_checks := pg_catalog.array_append(v_failed_checks, 'order_status_or_payment_state');
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.payment_attempts pa
    WHERE pa.order_id = p_order_id
      AND pa.is_primary_capture = true
      AND (v_existing_attempt.id IS NULL OR pa.id <> v_existing_attempt.id)
  ) INTO v_other_primary_exists;

  IF v_other_primary_exists THEN
    v_failed_checks := pg_catalog.array_append(v_failed_checks, 'other_primary_capture_exists');
  END IF;

  IF v_existing_attempt.id IS NOT NULL THEN
    -- Any non-cancelled refund (requested, approved, processing, unknown_outcome, completed, failed) blocks promotion
    SELECT pg_catalog.count(*) INTO v_blocking_refund_count
    FROM public.payment_refunds pr
    WHERE pr.payment_attempt_id = v_existing_attempt.id
      AND pr.status <> 'cancelled';

    IF v_blocking_refund_count > 0 THEN
      v_failed_checks := pg_catalog.array_append(v_failed_checks, 'blocking_refund_exists');
    END IF;

    IF v_existing_attempt.provider <> 'razorpay'
       OR v_existing_attempt.is_amount_mismatch
       OR v_existing_attempt.is_currency_mismatch
       OR v_existing_attempt.is_duplicate_capture
       OR v_existing_attempt.is_late_capture
       OR v_existing_attempt.is_historical_backfill
       OR v_existing_attempt.expected_amount_paise IS DISTINCT FROM v_expected_paise
       OR v_existing_attempt.expected_currency IS DISTINCT FROM 'INR'
       OR (v_existing_attempt.actual_amount_paise IS NOT NULL AND v_existing_attempt.actual_amount_paise <> v_expected_paise)
       OR (v_existing_attempt.actual_currency IS NOT NULL AND v_existing_attempt.actual_currency <> 'INR')
       OR (v_existing_attempt.razorpay_order_id IS NOT NULL AND v_existing_attempt.razorpay_order_id <> v_clean_rzp_order_id)
       OR NOT (
         v_existing_attempt.status IN ('order_creating', 'gateway_create_unknown', 'gateway_order_created', 'captured_unfulfilled')
         OR (
           v_existing_attempt.status = 'manual_review_required'
           AND v_existing_attempt.review_reason = 'unverified_legacy_payment'
         )
       ) THEN
      v_failed_checks := pg_catalog.array_append(v_failed_checks, 'existing_attempt_not_promotable');
    END IF;
  END IF;

  SELECT pg_catalog.count(*) INTO v_payment_count
  FROM public.payments p WHERE p.order_id = p_order_id;

  IF v_payment_count <> 1 THEN
    v_failed_checks := pg_catalog.array_append(v_failed_checks, 'single_payment_row');
  ELSE
    SELECT * INTO v_payment FROM public.payments p WHERE p.order_id = p_order_id;

    IF v_payment.transaction_id IS NULL
       OR v_payment.transaction_id = 'COD'
       OR v_payment.transaction_id <> v_clean_rzp_payment_id THEN
      v_failed_checks := pg_catalog.array_append(v_failed_checks, 'transaction_id_match');
    END IF;

    IF pg_catalog.lower(COALESCE(v_payment.method, '')) NOT IN ('prepaid', 'razorpay', 'card', 'upi', 'netbanking', 'wallet') THEN
      v_failed_checks := pg_catalog.array_append(v_failed_checks, 'prepaid_payment_method');
    END IF;

    IF v_payment.status NOT IN ('completed', 'captured') THEN
      v_failed_checks := pg_catalog.array_append(v_failed_checks, 'payment_status_success');
    END IF;

    IF (v_order.total * 100) <> pg_catalog.trunc(v_order.total * 100)
       OR pg_catalog.round(v_payment.amount * 100)::bigint <> v_expected_paise
       OR p_actual_amount_paise IS DISTINCT FROM v_expected_paise
       OR v_clean_currency IS DISTINCT FROM 'INR'
       OR v_clean_provider_status <> 'captured' THEN
      v_failed_checks := pg_catalog.array_append(v_failed_checks, 'amount_currency_capture_match');
    END IF;
  END IF;

  IF NOT COALESCE(p_receipt_matched, false)
     OR (v_order.razorpay_order_id IS NOT NULL AND v_order.razorpay_order_id <> v_clean_rzp_order_id) THEN
    v_failed_checks := pg_catalog.array_append(v_failed_checks, 'razorpay_order_receipt_binding');
  END IF;

  SELECT pg_catalog.count(*) INTO v_tracking_count
  FROM public.order_tracking ot WHERE ot.order_id = p_order_id;

  IF v_tracking_count < 1 THEN
    v_failed_checks := pg_catalog.array_append(v_failed_checks, 'order_tracking_present');
  END IF;

  v_clean_method := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_method, ''))), '');
  IF v_clean_method IS NOT NULL AND (pg_catalog.length(v_clean_method) > 32 OR v_clean_method !~ '^[a-z0-9_]+$') THEN
    v_clean_method := NULL;
  END IF;

  IF pg_catalog.array_length(v_failed_checks, 1) IS NULL THEN
    -- All strict conditions passed: record verified legacy fulfillment (zero fabricated stock movements!)
    IF v_existing_attempt.id IS NOT NULL THEN
      UPDATE public.payment_attempts
      SET razorpay_order_id = v_clean_rzp_order_id,
          provider_status = 'captured',
          method = COALESCE(method, v_clean_method),
          actual_amount_paise = p_actual_amount_paise,
          actual_currency = v_clean_currency,
          is_amount_mismatch = false,
          is_currency_mismatch = false,
          verification_source = v_clean_verif_source,
          verification_method = v_clean_verif_method,
          is_primary_capture = true,
          status = 'fulfilled',
          fulfilled_payment_id = v_payment.id,
          review_reason = NULL,
          provider_verified_at = p_provider_verified_at,
          gateway_captured_at = COALESCE(gateway_captured_at, p_gateway_captured_at),
          gateway_snapshot = COALESCE(gateway_snapshot, p_gateway_snapshot)
      WHERE id = v_existing_attempt.id
      RETURNING id INTO v_attempt_id;
    ELSE
      INSERT INTO public.payment_attempts (
        order_id, provider, razorpay_order_id, razorpay_payment_id, provider_status, method,
        expected_amount_paise, expected_currency, actual_amount_paise, actual_currency,
        is_amount_mismatch, is_currency_mismatch, status, verification_source, verification_method,
        provider_verified_at, gateway_captured_at, is_primary_capture, fulfilled_payment_id,
        is_historical_backfill, gateway_snapshot
      )
      VALUES (
        p_order_id, 'razorpay', v_clean_rzp_order_id, v_clean_rzp_payment_id, 'captured', v_clean_method,
        v_expected_paise, 'INR', p_actual_amount_paise, v_clean_currency,
        false, false, 'fulfilled', v_clean_verif_source, v_clean_verif_method,
        p_provider_verified_at, p_gateway_captured_at, true, v_payment.id,
        false, p_gateway_snapshot
      )
      RETURNING id INTO v_attempt_id;
    END IF;

    UPDATE public.orders
    SET payment_state = 'captured',
        razorpay_order_id = COALESCE(razorpay_order_id, v_clean_rzp_order_id),
        captured_at = COALESCE(captured_at, p_gateway_captured_at, p_provider_verified_at),
        review_reason = CASE WHEN review_reason = 'unverified_legacy_payment' THEN NULL ELSE review_reason END
    WHERE id = p_order_id;

    INSERT INTO public.payment_admin_audit_log (
      actor_role, action, order_id, payment_attempt_id, previous_state, new_state, reason
    )
    VALUES (
      v_audit_role,
      'legacy_fulfillment_reconciled',
      p_order_id,
      v_attempt_id,
      pg_catalog.jsonb_build_object(
        'order_status', v_order.status,
        'payment_state', v_order.payment_state,
        'review_reason', v_order.review_reason
      ),
      pg_catalog.jsonb_build_object(
        'payment_state', 'captured',
        'payment_id', v_payment.id,
        'fabricated_stock_movements', false,
        're_reconciled_from_unverified', (v_order.payment_state = 'unverified_historical')
      ),
      'Verified legacy process_order_payment fulfillment reconciled without refund or fabricated stock movements'
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'legacy_reconciled',
      'idempotent_replay', false,
      'attempt_id', v_attempt_id,
      'payment_id', v_payment.id,
      'failed_checks', ARRAY[]::text[]
    );
  END IF;

  -- Ambiguous legacy fulfillment -> manual_review_required (never auto-refund!)
  IF v_existing_attempt.id IS NULL THEN
    INSERT INTO public.payment_attempts (
      order_id, provider, razorpay_order_id, razorpay_payment_id, provider_status, method,
      expected_amount_paise, expected_currency, actual_amount_paise, actual_currency,
      is_amount_mismatch, is_currency_mismatch, status, verification_source, verification_method,
      provider_verified_at, gateway_captured_at, is_primary_capture, review_reason, gateway_snapshot
    )
    VALUES (
      p_order_id,
      'razorpay',
      v_clean_rzp_order_id,
      v_clean_rzp_payment_id,
      v_clean_provider_status,
      v_clean_method,
      v_expected_paise,
      'INR',
      p_actual_amount_paise,
      v_clean_currency,
      (p_actual_amount_paise <> v_expected_paise),
      false,
      'manual_review_required',
      v_clean_verif_source,
      v_clean_verif_method,
      p_provider_verified_at,
      p_gateway_captured_at,
      false,
      'unverified_legacy_payment',
      p_gateway_snapshot
    )
    RETURNING id INTO v_attempt_id;
  ELSE
    v_attempt_id := v_existing_attempt.id;
  END IF;

  -- Never overwrite captured or refund_* payment states back to unverified_historical.
  IF v_order.status IN ('processing', 'confirmed', 'shipped', 'delivered', 'cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items')
     AND v_order.payment_state IN ('unpaid', 'unverified_historical') THEN
    UPDATE public.orders
    SET payment_state = 'unverified_historical',
        review_reason = 'unverified_legacy_payment'
    WHERE id = p_order_id;
  END IF;

  INSERT INTO public.payment_admin_audit_log (
    actor_role, action, order_id, payment_attempt_id, new_state, reason
  )
  VALUES (
    v_audit_role,
    'manual_reconcile',
    p_order_id,
    v_attempt_id,
    pg_catalog.jsonb_build_object('failed_checks', v_failed_checks),
    'Legacy payment failed strict verification; routed to manual review'
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', false,
    'outcome', 'manual_review_required',
    'attempt_id', v_attempt_id,
    'payment_id', v_payment.id,
    'failed_checks', v_failed_checks
  );
END;
$$;

-- 6.9 Append-only provider reconciliation run recorder (derives active flag in SQL)
CREATE FUNCTION public.record_provider_reconciliation_run(
  p_order_id uuid,
  p_payment_attempt_id uuid,
  p_target_refund_id uuid,
  p_razorpay_payment_id text,
  p_scan_type text,
  p_completeness text,
  p_pages_fetched integer,
  p_page_size integer,
  p_items_seen integer,
  p_last_page_count integer,
  p_matched_refund_summary pg_catalog.jsonb,
  p_provider_fetched_at timestamptz,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_attempt public.payment_attempts%ROWTYPE;
  v_refund public.payment_refunds%ROWTYPE;
  v_elem pg_catalog.jsonb;
  v_has_active boolean := false;
  v_actor_role text := 'service_role';
  v_run_id uuid;
  v_rf_id text;
  v_rf_status text;
  v_rf_currency text;
  v_rf_amount bigint;
  v_rf_receipt text;
  v_seen_refund_ids text[] := ARRAY[]::text[];
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  IF p_actor_user_id IS NOT NULL THEN
    PERFORM public.assert_active_payment_admin(p_actor_user_id);
    v_actor_role := 'admin';
  END IF;

  IF p_provider_fetched_at IS NULL OR p_provider_fetched_at > pg_catalog.now() + interval '1 minute' THEN
    RAISE EXCEPTION 'INVALID_FETCH_TIMESTAMP: provider_fetched_at must be non-null and not in the future.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_attempt
  FROM public.payment_attempts
  WHERE id = p_payment_attempt_id AND order_id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found for order %.', p_payment_attempt_id, p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_attempt.razorpay_payment_id IS DISTINCT FROM p_razorpay_payment_id THEN
    RAISE EXCEPTION 'PAYMENT_BINDING_MISMATCH: Reconciliation payment ID does not match payment_attempt.'
      USING ERRCODE = '22023';
  END IF;

  IF p_target_refund_id IS NOT NULL THEN
    SELECT * INTO v_refund
    FROM public.payment_refunds
    WHERE id = p_target_refund_id
      AND payment_attempt_id = p_payment_attempt_id
      AND order_id = p_order_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'REFUND_NOT_FOUND: Target refund % does not belong to order % / attempt %.',
        p_target_refund_id, p_order_id, p_payment_attempt_id
        USING ERRCODE = 'P0002';
    END IF;
  END IF;

  IF p_matched_refund_summary IS NULL OR pg_catalog.jsonb_typeof(p_matched_refund_summary) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_RECON_SUMMARY: matched_refund_summary must be a JSON array.'
      USING ERRCODE = '22023';
  END IF;

  IF p_completeness = 'complete'
     AND pg_catalog.jsonb_array_length(p_matched_refund_summary) > p_items_seen THEN
    RAISE EXCEPTION 'INVALID_RECON_SUMMARY: matched_refund_summary length exceeds items_seen.'
      USING ERRCODE = '22023';
  END IF;

  -- Strict element-level validation & duplicate prevention; unknown statuses stay blocking
  -- and can never be recorded as a complete scan proving zero active refunds.
  FOR v_elem IN SELECT * FROM pg_catalog.jsonb_array_elements(p_matched_refund_summary) LOOP
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object'
       OR pg_catalog.jsonb_typeof(v_elem->'refund_id') <> 'string'
       OR pg_catalog.jsonb_typeof(v_elem->'amount_paise') <> 'number'
       OR pg_catalog.jsonb_typeof(v_elem->'currency') <> 'string'
       OR pg_catalog.jsonb_typeof(v_elem->'status') <> 'string' THEN
      RAISE EXCEPTION 'INVALID_RECON_SUMMARY: Each refund summary element requires string refund_id/currency/status and numeric amount_paise.'
        USING ERRCODE = '22023';
    END IF;

    v_rf_id := pg_catalog.btrim(v_elem->>'refund_id');
    IF v_rf_id !~ '^rfnd_[A-Za-z0-9]+$' THEN
      RAISE EXCEPTION 'INVALID_RECON_SUMMARY: Invalid Razorpay refund_id format (%).', v_rf_id
        USING ERRCODE = '22023';
    END IF;

    IF v_rf_id = ANY(v_seen_refund_ids) THEN
      RAISE EXCEPTION 'INVALID_RECON_SUMMARY: Duplicate refund_id (%) in matched_refund_summary.', v_rf_id
        USING ERRCODE = '22023';
    END IF;
    v_seen_refund_ids := pg_catalog.array_append(v_seen_refund_ids, v_rf_id);

    IF (v_elem->>'amount_paise') !~ '^(0|[1-9][0-9]{0,17})$' THEN
      RAISE EXCEPTION 'INVALID_RECON_SUMMARY: amount_paise must be a non-negative integer for refund %.', v_rf_id
        USING ERRCODE = '22023';
    END IF;
    v_rf_amount := (v_elem->>'amount_paise')::bigint;

    v_rf_currency := pg_catalog.btrim(v_elem->>'currency');
    IF v_rf_currency !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'INVALID_RECON_SUMMARY: currency must be a 3-letter uppercase ISO code for refund %.', v_rf_id
        USING ERRCODE = '22023';
    END IF;

    v_rf_receipt := NULL;
    IF (v_elem ? 'receipt') AND pg_catalog.jsonb_typeof(v_elem->'receipt') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_elem->'receipt') <> 'string'
         OR pg_catalog.length(pg_catalog.btrim(v_elem->>'receipt')) NOT BETWEEN 1 AND 40 THEN
        RAISE EXCEPTION 'INVALID_RECON_SUMMARY: Supplied receipt must be a 1-40 character string for refund %.', v_rf_id
          USING ERRCODE = '22023';
      END IF;
      v_rf_receipt := pg_catalog.btrim(v_elem->>'receipt');
    END IF;

    v_rf_status := pg_catalog.lower(pg_catalog.btrim(v_elem->>'status'));
    IF v_rf_status NOT IN ('pending', 'processed', 'failed') THEN
      IF p_completeness = 'complete' THEN
        RAISE EXCEPTION 'INVALID_RECON_SUMMARY: Unknown provider refund status (%) cannot support a complete reconciliation scan.',
          v_rf_status
          USING ERRCODE = '22023';
      END IF;
      v_has_active := true;
    ELSIF v_rf_status <> 'failed' THEN
      v_has_active := true;
    END IF;

    -- Verify exact target-refund relationship whenever target_refund_id is supplied
    IF p_target_refund_id IS NOT NULL THEN
      IF (v_refund.razorpay_refund_id IS NOT NULL AND v_rf_id = v_refund.razorpay_refund_id)
         OR (v_rf_receipt IS NOT NULL AND v_rf_receipt = v_refund.receipt) THEN
        IF v_rf_amount <> v_refund.amount_paise
           OR v_rf_currency <> v_refund.currency
           OR (v_refund.razorpay_refund_id IS NOT NULL AND v_rf_id <> v_refund.razorpay_refund_id)
           OR (v_rf_receipt IS NOT NULL AND v_rf_receipt <> v_refund.receipt) THEN
          RAISE EXCEPTION 'INVALID_RECON_SUMMARY: Matched target refund entry disagrees with payment_refunds amount, currency, ID, or receipt.'
            USING ERRCODE = '22023';
        END IF;
      END IF;
    END IF;
  END LOOP;

  INSERT INTO public.provider_reconciliation_runs (
    order_id,
    payment_attempt_id,
    target_refund_id,
    razorpay_payment_id,
    scan_type,
    completeness,
    pages_fetched,
    page_size,
    items_seen,
    last_page_count,
    matched_refund_summary,
    has_active_or_processed_refund,
    provider_fetched_at,
    actor_user_id,
    actor_role
  )
  VALUES (
    p_order_id,
    p_payment_attempt_id,
    p_target_refund_id,
    p_razorpay_payment_id,
    p_scan_type,
    p_completeness,
    p_pages_fetched,
    p_page_size,
    p_items_seen,
    p_last_page_count,
    p_matched_refund_summary,
    v_has_active,
    p_provider_fetched_at,
    p_actor_user_id,
    v_actor_role
  )
  RETURNING id INTO v_run_id;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'reconciliation_run_id', v_run_id,
    'completeness', p_completeness,
    'has_active_or_processed_refund', v_has_active,
    'provider_fetched_at', p_provider_fetched_at
  );
END;
$$;

-- 6.10 Recover failed refund and fulfill (DB-verified reconciliation run required)
CREATE FUNCTION public.recover_failed_refund_and_fulfill(
  p_order_id uuid,
  p_attempt_id uuid,
  p_failed_refund_id uuid,
  p_reconciliation_run_id uuid,
  p_actor_user_id uuid,
  p_reason text
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_failed_refund public.payment_refunds%ROWTYPE;
  v_run public.provider_reconciliation_runs%ROWTYPE;
  v_conflicting_refunds integer;
  v_clean_reason text;
  v_elem pg_catalog.jsonb;
  v_res pg_catalog.jsonb;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  v_clean_reason := pg_catalog.btrim(COALESCE(p_reason, ''));
  IF pg_catalog.length(v_clean_reason) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'INVALID_REASON: Reason must be 10-500 characters.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = p_attempt_id AND order_id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found.', p_attempt_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_failed_refund
  FROM public.payment_refunds
  WHERE id = p_failed_refund_id AND payment_attempt_id = p_attempt_id AND order_id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND: Failed refund % not found.', p_failed_refund_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payments WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;

  -- Idempotent replay
  IF v_attempt.status = 'fulfilled' AND v_attempt.fulfilled_payment_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'already_fulfilled',
      'idempotent_replay', true,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'attempt_id', v_attempt.id,
      'payment_id', v_attempt.fulfilled_payment_id
    );
  END IF;

  IF v_order.status <> 'payment_review' OR v_order.payment_state <> 'refund_failed' THEN
    RAISE EXCEPTION 'ORDER_STATE_NOT_RECOVERABLE: Expected payment_review/refund_failed, got %/%.',
      v_order.status, v_order.payment_state
      USING ERRCODE = '22023';
  END IF;

  IF v_failed_refund.status <> 'failed' THEN
    RAISE EXCEPTION 'REFUND_NOT_FAILED: Expected failed refund row, got %.', v_failed_refund.status
      USING ERRCODE = '22023';
  END IF;

  IF NOT v_attempt.is_primary_capture
     OR v_attempt.status <> 'refund_failed'
     OR v_attempt.is_amount_mismatch
     OR v_attempt.is_currency_mismatch
     OR v_attempt.is_duplicate_capture
     OR v_attempt.is_late_capture
     OR v_attempt.provider_status IS DISTINCT FROM 'captured'
     OR v_attempt.provider_verified_at IS NULL
     OR v_attempt.razorpay_payment_id IS NULL THEN
    RAISE EXCEPTION 'NOT_PRIMARY_CAPTURE: Attempt is not an eligible verified primary capture.'
      USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*) INTO v_conflicting_refunds
  FROM public.payment_refunds pr
  WHERE pr.payment_attempt_id = p_attempt_id
    AND pr.id <> p_failed_refund_id
    AND pr.status NOT IN ('failed', 'cancelled');

  IF v_conflicting_refunds > 0 THEN
    RAISE EXCEPTION 'CONFLICTING_REFUND_EXISTS: Another active, unknown, or completed refund exists.'
      USING ERRCODE = '23514';
  END IF;

  -- Load and verify DB-persisted reconciliation evidence (never trusts caller JSON!)
  SELECT * INTO v_run
  FROM public.provider_reconciliation_runs r
  WHERE r.id = p_reconciliation_run_id;

  IF NOT FOUND
     OR v_run.order_id IS DISTINCT FROM p_order_id
     OR v_run.payment_attempt_id IS DISTINCT FROM p_attempt_id
     OR v_run.razorpay_payment_id IS DISTINCT FROM v_attempt.razorpay_payment_id
     OR v_run.target_refund_id IS DISTINCT FROM p_failed_refund_id
     OR v_run.scan_type IS DISTINCT FROM 'payment_refunds_full_scan'
     OR v_run.completeness IS DISTINCT FROM 'complete'
     OR v_run.has_active_or_processed_refund
     OR v_run.provider_fetched_at < pg_catalog.now() - interval '5 minutes'
     OR v_run.provider_fetched_at < COALESCE(v_failed_refund.initiation_started_at, v_failed_refund.created_at)
     OR v_run.provider_fetched_at < v_failed_refund.updated_at THEN
    RAISE EXCEPTION 'INCOMPLETE_RECONCILIATION: Valid fresh complete reconciliation run bound to target refund and post-dating refund failure is required.'
      USING ERRCODE = '23514';
  END IF;

  FOR v_elem IN SELECT * FROM pg_catalog.jsonb_array_elements(v_run.matched_refund_summary) LOOP
    IF v_failed_refund.razorpay_refund_id IS NOT NULL
       AND (v_elem->>'refund_id') = v_failed_refund.razorpay_refund_id
       AND pg_catalog.lower(v_elem->>'status') <> 'failed' THEN
      RAISE EXCEPTION 'INCOMPLETE_RECONCILIATION: Provider still reports target refund in non-failed status.'
        USING ERRCODE = '23514';
    END IF;
  END LOOP;

  -- Failed refund row remains permanently immutable; fulfill atomically
  v_res := public.internal_fulfill_order_locked(
    p_order_id,
    p_attempt_id,
    p_actor_user_id,
    v_effective_role,
    'refund_failed_recovery_reconciled',
    p_failed_refund_id,
    pg_catalog.jsonb_build_object(
      'reason', v_clean_reason,
      'failed_refund_id', p_failed_refund_id,
      'reconciliation_run_id', p_reconciliation_run_id
    )
  );

  IF NOT COALESCE((v_res->>'fulfilled')::boolean, false) THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', false,
      'outcome', 'recovery_blocked',
      'error_code', v_res->>'error_code',
      'details', v_res,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'recovered_and_fulfilled',
    'idempotent_replay', false,
    'order_id', v_order.id,
    'order_number', v_order.order_number,
    'order_status', 'processing',
    'payment_state', 'captured',
    'attempt_id', v_attempt.id,
    'failed_refund_id', p_failed_refund_id,
    'reconciliation_run_id', p_reconciliation_run_id,
    'payment_id', (v_res->>'payment_id')::uuid
  );
END;
$$;

-- 6.11 Admin refund request (never populates approved_by_*; enforces payment_review/captured)
CREATE FUNCTION public.admin_request_refund(
  p_order_id uuid,
  p_attempt_id uuid,
  p_reason text,
  p_idempotency_key text,
  p_receipt text,
  p_actor_user_id uuid,
  p_notes text
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_clean_notes text;
  v_refund_id uuid;
  v_is_reissue boolean := false;
  v_prior_failed_count integer;
  v_audit_action text;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  v_clean_notes := pg_catalog.btrim(COALESCE(p_notes, ''));
  IF pg_catalog.length(v_clean_notes) NOT BETWEEN 5 AND 500 THEN
    RAISE EXCEPTION 'INVALID_NOTES: Notes must be 5-500 characters.'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL OR pg_catalog.length(p_idempotency_key) NOT BETWEEN 10 AND 128
     OR p_idempotency_key !~ '^[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY: Refund key must be 10-128 chars matching ^[A-Za-z0-9_-]+$ (no colons).'
      USING ERRCODE = '22023';
  END IF;

  IF p_receipt IS NULL OR pg_catalog.length(p_receipt) NOT BETWEEN 1 AND 40 THEN
    RAISE EXCEPTION 'INVALID_RECEIPT: Receipt must be 1-40 characters.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_order.payment_state IN ('cod_pending', 'cod_collected') THEN
    RAISE EXCEPTION 'COD_ORDER_NOT_REFUNDABLE: Cash on Delivery orders cannot enter Razorpay refund workflow.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = p_attempt_id AND order_id = p_order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found.', p_attempt_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_attempt.provider <> 'razorpay' OR v_attempt.razorpay_payment_id IS NULL
     OR v_attempt.actual_amount_paise IS NULL OR v_attempt.actual_amount_paise <= 0
     OR v_attempt.actual_currency IS NULL THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_REFUNDABLE: Attempt lacks positive captured Razorpay amount/currency.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;

  -- Pre-delivery primary refund on processing/confirmed/shipped must cancel order first
  IF v_order.status IN ('processing', 'confirmed', 'shipped') AND NOT v_attempt.is_duplicate_capture THEN
    RAISE EXCEPTION 'CANCEL_ORDER_FIRST: Cancel the order before requesting a pre-delivery primary refund.'
      USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.payment_refunds pr
    WHERE pr.payment_attempt_id = p_attempt_id
      AND pr.status NOT IN ('failed', 'cancelled')
  ) THEN
    RAISE EXCEPTION 'ACTIVE_REFUND_EXISTS: An active, unknown, or completed refund already exists for this attempt.'
      USING ERRCODE = '23505';
  END IF;

  SELECT pg_catalog.count(*) INTO v_prior_failed_count
  FROM public.payment_refunds pr
  WHERE pr.payment_attempt_id = p_attempt_id AND pr.status = 'failed';
  v_is_reissue := (v_prior_failed_count > 0);
  v_audit_action := CASE WHEN v_is_reissue THEN 'refund_reissued' ELSE 'refund_requested' END;

  -- Strictly leave all approved_by_* columns NULL while requested
  INSERT INTO public.payment_refunds (
    order_id,
    payment_attempt_id,
    razorpay_payment_id,
    idempotency_key,
    receipt,
    amount_paise,
    currency,
    reason,
    status,
    requested_by_user_id,
    approved_by_user_id,
    approved_by_actor_ref,
    approved_by_role,
    approved_at,
    reconciliation_notes
  )
  VALUES (
    p_order_id,
    p_attempt_id,
    v_attempt.razorpay_payment_id,
    p_idempotency_key,
    p_receipt,
    v_attempt.actual_amount_paise,
    v_attempt.actual_currency,
    p_reason,
    'requested',
    p_actor_user_id,
    NULL,
    NULL,
    NULL,
    NULL,
    v_clean_notes
  )
  RETURNING id INTO v_refund_id;

  UPDATE public.payment_attempts
  SET status = 'refund_required'
  WHERE id = p_attempt_id;

  -- Update orders.payment_state only for non-duplicate captures when allowed by CHECK
  IF NOT v_attempt.is_duplicate_capture
     AND v_order.status IN ('payment_review', 'delivered', 'cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') THEN
    UPDATE public.orders
    SET payment_state = 'refund_required'
    WHERE id = p_order_id;
  END IF;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    'admin',
    v_audit_action,
    p_order_id,
    p_attempt_id,
    v_refund_id,
    pg_catalog.jsonb_build_object(
      'refund_status', 'requested',
      'refund_reason', p_reason,
      'amount_paise', v_attempt.actual_amount_paise,
      'currency', v_attempt.actual_currency,
      'effective_role', v_effective_role,
      'is_reissue', v_is_reissue
    ),
    v_clean_notes
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', v_audit_action,
    'refund_id', v_refund_id,
    'order_id', v_order.id,
    'attempt_id', v_attempt.id,
    'status', 'requested'
  );
END;
$$;

-- 6.12 Admin refund approval (self-approval strictly prohibited regardless of role)
CREATE FUNCTION public.admin_approve_refund(
  p_refund_id uuid,
  p_actor_user_id uuid,
  p_notes text DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_order_id uuid;
  v_refund public.payment_refunds%ROWTYPE;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  SELECT order_id INTO v_order_id FROM public.payment_refunds WHERE id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND: Refund % not found.', p_refund_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM 1 FROM public.payment_attempts WHERE order_id = v_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_refund FROM public.payment_refunds WHERE id = p_refund_id FOR UPDATE;

  IF v_refund.status <> 'requested' THEN
    RAISE EXCEPTION 'INVALID_REFUND_STATE: Only requested refunds can be approved (got %).', v_refund.status
      USING ERRCODE = '22023';
  END IF;

  -- Approved policy: self-approval is strictly prohibited for ALL roles (admin & super_admin).
  -- System/webhook auto-created refunds have requested_by_user_id IS NULL and may be approved.
  IF v_refund.requested_by_user_id IS NOT NULL AND v_refund.requested_by_user_id = p_actor_user_id THEN
    RAISE EXCEPTION 'SELF_APPROVAL_FORBIDDEN: Administrators cannot approve their own refund requests.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.payment_refunds
  SET status = 'approved',
      approved_by_user_id = p_actor_user_id,
      approved_by_actor_ref = p_actor_user_id,
      approved_by_role = v_effective_role,
      approved_at = pg_catalog.now(),
      reconciliation_notes = COALESCE(NULLIF(pg_catalog.btrim(p_notes), ''), reconciliation_notes)
  WHERE id = p_refund_id;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, previous_state, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    'admin',
    'refund_approved',
    v_refund.order_id,
    v_refund.payment_attempt_id,
    p_refund_id,
    pg_catalog.jsonb_build_object('status', 'requested'),
    pg_catalog.jsonb_build_object(
      'status', 'approved',
      'approved_by_actor_ref', p_actor_user_id,
      'approved_by_role', v_effective_role,
      'effective_role', v_effective_role
    ),
    COALESCE(NULLIF(pg_catalog.btrim(p_notes), ''), 'Refund request approved by administrator')
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'approved',
    'refund_id', p_refund_id,
    'approved_by_role', v_effective_role,
    'status', 'approved'
  );
END;
$$;

-- 6.13 Admin refund cancellation (strictly separates admin_cancelled vs atomic restocked_and_fulfilled)
CREATE FUNCTION public.admin_cancel_refund(
  p_refund_id uuid,
  p_cancellation_reason text,
  p_actor_user_id uuid,
  p_notes text
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_clean_reason text;
  v_clean_notes text;
  v_order_id uuid;
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_refund public.payment_refunds%ROWTYPE;
  v_res pg_catalog.jsonb;
  v_other_active integer;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  v_clean_reason := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_cancellation_reason, '')));
  IF v_clean_reason NOT IN ('admin_cancelled', 'restocked_and_fulfilled') THEN
    RAISE EXCEPTION 'INVALID_CANCELLATION_REASON: Must be admin_cancelled or restocked_and_fulfilled.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_notes := pg_catalog.btrim(COALESCE(p_notes, ''));
  IF pg_catalog.length(v_clean_notes) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'INVALID_NOTES: Notes must be 10-500 characters.'
      USING ERRCODE = '22023';
  END IF;

  SELECT order_id INTO v_order_id FROM public.payment_refunds WHERE id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND: Refund % not found.', p_refund_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM 1 FROM public.payment_attempts WHERE order_id = v_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payment_refunds WHERE order_id = v_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payments WHERE order_id = v_order_id ORDER BY id ASC FOR UPDATE;

  SELECT * INTO v_refund FROM public.payment_refunds WHERE id = p_refund_id;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = v_refund.payment_attempt_id;

  IF v_refund.status NOT IN ('requested', 'approved') THEN
    RAISE EXCEPTION 'INVALID_REFUND_STATE: Only requested or approved refunds can be cancelled (got %).', v_refund.status
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_reason = 'admin_cancelled' THEN
    -- Never drop refund tracking on a late capture of an aborted order (compat CHECK forbids captured on aborted)
    IF v_attempt.is_late_capture
       AND v_order.status IN ('cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') THEN
      RAISE EXCEPTION 'LATE_CAPTURE_REFUND_MANDATORY: Cannot cancel late-capture refund on aborted order without reissuing.'
        USING ERRCODE = '23514';
    END IF;

    UPDATE public.payment_refunds
    SET status = 'cancelled',
        cancelled_by_user_id = p_actor_user_id,
        cancelled_at = pg_catalog.now(),
        cancellation_reason = 'admin_cancelled',
        reconciliation_notes = v_clean_notes
    WHERE id = p_refund_id;

    -- Explicitly keep primary pre-fulfillment capture out of auto-retry queue (fulfilled: false)
    IF v_attempt.is_primary_capture AND v_order.status = 'payment_review' THEN
      UPDATE public.payment_attempts
      SET status = 'manual_review_required',
          review_reason = 'manual_flag'
      WHERE id = v_attempt.id;

      UPDATE public.orders
      SET status = 'payment_review',
          payment_state = 'captured',
          review_reason = 'manual_flag'
      WHERE id = v_order_id;
    ELSIF v_attempt.is_primary_capture AND v_order.status = 'delivered' THEN
      UPDATE public.payment_attempts
      SET status = CASE WHEN fulfilled_payment_id IS NOT NULL THEN 'fulfilled' ELSE 'manual_review_required' END
      WHERE id = v_attempt.id;

      UPDATE public.orders
      SET payment_state = 'captured',
          review_reason = NULL
      WHERE id = v_order_id;
    ELSE
      UPDATE public.payment_attempts
      SET status = 'manual_review_required'
      WHERE id = v_attempt.id;
    END IF;

    INSERT INTO public.payment_admin_audit_log (
      actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, previous_state, new_state, reason
    )
    VALUES (
      p_actor_user_id,
      'admin',
      'refund_cancelled',
      v_order_id,
      v_attempt.id,
      p_refund_id,
      pg_catalog.jsonb_build_object('refund_status', v_refund.status),
      pg_catalog.jsonb_build_object(
        'refund_status', 'cancelled',
        'cancellation_reason', 'admin_cancelled',
        'fulfilled', false,
        'effective_role', v_effective_role
      ),
      v_clean_notes
    );

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'refund_cancelled',
      'fulfilled', false,
      'refund_id', p_refund_id,
      'order_id', v_order_id
    );
  END IF;

  -- restocked_and_fulfilled: all-or-nothing atomic cancellation + stock deduction + fulfillment
  IF v_order.status <> 'payment_review' OR v_order.payment_state <> 'refund_required' THEN
    RAISE EXCEPTION 'ORDER_STATE_NOT_FULFILLABLE: restocked_and_fulfilled requires payment_review/refund_required, got %/%.',
      v_order.status, v_order.payment_state
      USING ERRCODE = '22023';
  END IF;

  IF NOT v_attempt.is_primary_capture
     OR v_attempt.is_amount_mismatch
     OR v_attempt.is_currency_mismatch
     OR v_attempt.is_duplicate_capture
     OR v_attempt.is_late_capture
     OR v_attempt.provider_status IS DISTINCT FROM 'captured'
     OR v_attempt.provider_verified_at IS NULL
     OR v_attempt.razorpay_payment_id IS NULL THEN
    RAISE EXCEPTION 'NOT_PRIMARY_CAPTURE: Only verified primary captures can be fulfilled.'
      USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*) INTO v_other_active
  FROM public.payment_refunds pr
  WHERE pr.payment_attempt_id = v_attempt.id
    AND pr.id <> p_refund_id
    AND pr.status NOT IN ('failed', 'cancelled');

  IF v_other_active > 0 THEN
    RAISE EXCEPTION 'CONFLICTING_REFUND_EXISTS: Another active/unknown/completed refund blocks fulfillment.'
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.payment_refunds
  SET status = 'cancelled',
      cancelled_by_user_id = p_actor_user_id,
      cancelled_at = pg_catalog.now(),
      cancellation_reason = 'restocked_and_fulfilled',
      reconciliation_notes = v_clean_notes
  WHERE id = p_refund_id;

  v_res := public.internal_fulfill_order_locked(
    v_order_id,
    v_attempt.id,
    p_actor_user_id,
    v_effective_role,
    'refund_superseded_by_fulfillment',
    p_refund_id,
    pg_catalog.jsonb_build_object(
      'reason', v_clean_notes,
      'cancellation_reason', 'restocked_and_fulfilled'
    )
  );

  IF NOT COALESCE((v_res->>'fulfilled')::boolean, false) THEN
    -- Abort entire transaction so refund cancellation rolls back atomically with failed fulfillment!
    RAISE EXCEPTION '%: Unable to fulfill order during restocked_and_fulfilled; refund cancellation rolled back.',
      COALESCE(v_res->>'error_code', 'FULFILLMENT_FAILED')
      USING ERRCODE = '23514';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'restocked_and_fulfilled',
    'fulfilled', true,
    'refund_id', p_refund_id,
    'order_id', v_order_id,
    'order_status', 'processing',
    'payment_state', 'captured',
    'payment_id', (v_res->>'payment_id')::uuid
  );
END;
$$;

-- 6.14 Claim refund initiation before external Razorpay HTTPS refund call
CREATE FUNCTION public.claim_refund_initiation(
  p_refund_id uuid,
  p_initiation_payload_hash text,
  p_actor_user_id uuid
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_order_id uuid;
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_refund public.payment_refunds%ROWTYPE;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  IF p_initiation_payload_hash IS NULL OR p_initiation_payload_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'INVALID_PAYLOAD_HASH: 64-character lowercase hex SHA-256 hash required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT order_id INTO v_order_id FROM public.payment_refunds WHERE id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND: Refund % not found.', p_refund_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM 1 FROM public.payment_attempts WHERE order_id = v_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_refund FROM public.payment_refunds WHERE id = p_refund_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = v_refund.payment_attempt_id;

  IF v_refund.status = 'processing' AND v_refund.initiation_payload_hash = p_initiation_payload_hash THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'already_claimed',
      'idempotent_replay', true,
      'refund_id', p_refund_id,
      'idempotency_key', v_refund.idempotency_key,
      'receipt', v_refund.receipt
    );
  END IF;

  IF v_refund.status <> 'approved' THEN
    RAISE EXCEPTION 'INVALID_REFUND_STATE: Only approved refunds can be initiated (got %).', v_refund.status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.payment_refunds
  SET status = 'processing',
      initiation_payload_hash = p_initiation_payload_hash,
      initiation_started_at = pg_catalog.now()
  WHERE id = p_refund_id;

  UPDATE public.payment_attempts
  SET status = 'refund_initiated'
  WHERE id = v_attempt.id;

  IF NOT v_attempt.is_duplicate_capture
     AND v_order.status IN ('payment_review', 'delivered', 'cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') THEN
    UPDATE public.orders
    SET payment_state = 'refund_initiated'
    WHERE id = v_order_id;
  END IF;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, previous_state, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    'admin',
    'refund_initiation_claimed',
    v_order_id,
    v_attempt.id,
    p_refund_id,
    pg_catalog.jsonb_build_object('status', 'approved'),
    pg_catalog.jsonb_build_object(
      'status', 'processing',
      'initiation_payload_hash', p_initiation_payload_hash,
      'effective_role', v_effective_role
    ),
    'Refund initiation claimed prior to external Razorpay refund call'
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'claimed',
    'idempotent_replay', false,
    'refund_id', p_refund_id,
    'razorpay_payment_id', v_refund.razorpay_payment_id,
    'amount_paise', v_refund.amount_paise,
    'currency', v_refund.currency,
    'idempotency_key', v_refund.idempotency_key,
    'receipt', v_refund.receipt
  );
END;
$$;

-- 6.15 Record refund outcome (webhook, direct response, or DB-verified reconciliation run)
CREATE FUNCTION public.record_refund_outcome(
  p_refund_id uuid,
  p_outcome text,
  p_razorpay_refund_id text DEFAULT NULL,
  p_reconciliation_run_id uuid DEFAULT NULL,
  p_error_code text DEFAULT NULL,
  p_error_summary text DEFAULT NULL,
  p_reconciliation_notes text DEFAULT NULL,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text := NULL;
  v_audit_role text := 'service_role';
  v_outcome text;
  v_clean_rzp_refund_id text;
  v_order_id uuid;
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
  v_refund public.payment_refunds%ROWTYPE;
  v_run public.provider_reconciliation_runs%ROWTYPE;
  v_elem pg_catalog.jsonb;
  v_audit_action text;
  v_target_order_state text;
BEGIN
  PERFORM public.require_service_role_and_read_committed();

  IF p_actor_user_id IS NOT NULL THEN
    v_effective_role := public.assert_active_payment_admin(p_actor_user_id);
    v_audit_role := 'admin';
  END IF;

  v_outcome := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_outcome, '')));
  IF v_outcome NOT IN ('completed', 'failed', 'unknown_outcome') THEN
    RAISE EXCEPTION 'INVALID_OUTCOME: Must be completed, failed, or unknown_outcome.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_rzp_refund_id := NULLIF(pg_catalog.btrim(COALESCE(p_razorpay_refund_id, '')), '');
  IF v_clean_rzp_refund_id IS NOT NULL AND v_clean_rzp_refund_id !~ '^rfnd_[A-Za-z0-9]+$' THEN
    RAISE EXCEPTION 'INVALID_RAZORPAY_REFUND_ID: Valid Razorpay refund ID matching ^rfnd_[A-Za-z0-9]+$ is required.'
      USING ERRCODE = '22023';
  END IF;

  SELECT order_id INTO v_order_id FROM public.payment_refunds WHERE id = p_refund_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REFUND_NOT_FOUND: Refund % not found.', p_refund_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id FOR UPDATE;
  PERFORM 1 FROM public.payment_attempts WHERE order_id = v_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_refund FROM public.payment_refunds WHERE id = p_refund_id FOR UPDATE;
  SELECT * INTO v_attempt FROM public.payment_attempts WHERE id = v_refund.payment_attempt_id;

  -- Never overwrite a stored provider refund ID with a conflicting value (applies to all outcomes & replays)
  IF v_refund.razorpay_refund_id IS NOT NULL
     AND v_clean_rzp_refund_id IS NOT NULL
     AND v_refund.razorpay_refund_id <> v_clean_rzp_refund_id THEN
    RAISE EXCEPTION 'REFUND_ID_CONFLICT: Stored razorpay_refund_id (%) conflicts with incoming refund ID (%).',
      v_refund.razorpay_refund_id, v_clean_rzp_refund_id
      USING ERRCODE = '23505';
  END IF;

  IF v_refund.status = v_outcome THEN
    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'already_recorded',
      'idempotent_replay', true,
      'refund_id', p_refund_id,
      'status', v_refund.status
    );
  END IF;

  IF v_refund.status NOT IN ('processing', 'unknown_outcome') THEN
    RAISE EXCEPTION 'INVALID_REFUND_STATE: Cannot record outcome from refund status %.', v_refund.status
      USING ERRCODE = '22023';
  END IF;

  -- Load linked reconciliation run if supplied (enforces exact 4-field binding on any outcome)
  IF p_reconciliation_run_id IS NOT NULL THEN
    SELECT * INTO v_run
    FROM public.provider_reconciliation_runs r
    WHERE r.id = p_reconciliation_run_id;

    IF NOT FOUND
       OR v_run.order_id IS DISTINCT FROM v_order_id
       OR v_run.payment_attempt_id IS DISTINCT FROM v_attempt.id
       OR v_run.razorpay_payment_id IS DISTINCT FROM v_refund.razorpay_payment_id
       OR v_run.target_refund_id IS DISTINCT FROM p_refund_id THEN
      RAISE EXCEPTION 'RECONCILIATION_BINDING_MISMATCH: Reconciliation run does not match order, payment_attempt, razorpay_payment_id, and target_refund_id.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- Resolving unknown_outcome -> failed strictly requires DB-verified fresh complete reconciliation run
  IF v_refund.status = 'unknown_outcome' AND v_outcome = 'failed' THEN
    IF v_run.id IS NULL
       OR v_run.scan_type IS DISTINCT FROM 'payment_refunds_full_scan'
       OR v_run.completeness IS DISTINCT FROM 'complete'
       OR v_run.has_active_or_processed_refund
       OR v_run.provider_fetched_at < pg_catalog.now() - interval '5 minutes'
       OR v_run.provider_fetched_at < COALESCE(v_refund.initiation_started_at, v_refund.created_at)
       OR v_run.provider_fetched_at < v_refund.updated_at THEN
      RAISE EXCEPTION 'INCOMPLETE_RECONCILIATION: Valid fresh complete reconciliation run bound to target refund and post-dating last update is required to mark unknown_outcome as failed.'
        USING ERRCODE = '23514';
    END IF;

    FOR v_elem IN SELECT * FROM pg_catalog.jsonb_array_elements(v_run.matched_refund_summary) LOOP
      IF v_refund.razorpay_refund_id IS NOT NULL
         AND (v_elem->>'refund_id') = v_refund.razorpay_refund_id
         AND pg_catalog.lower(v_elem->>'status') <> 'failed' THEN
        RAISE EXCEPTION 'INCOMPLETE_RECONCILIATION: Provider still reports target refund in non-failed status.'
          USING ERRCODE = '23514';
      END IF;
    END LOOP;
  END IF;

  IF v_outcome = 'completed' THEN
    UPDATE public.payment_refunds
    SET status = 'completed',
        razorpay_refund_id = COALESCE(v_clean_rzp_refund_id, razorpay_refund_id),
        completed_at = pg_catalog.now(),
        reconciliation_completeness = COALESCE(v_run.completeness, reconciliation_completeness),
        last_reconciled_at = CASE WHEN v_run.id IS NOT NULL THEN v_run.provider_fetched_at ELSE last_reconciled_at END,
        reconciliation_notes = COALESCE(NULLIF(pg_catalog.btrim(p_reconciliation_notes), ''), reconciliation_notes),
        last_error_code = NULL,
        last_error_summary = NULL
    WHERE id = p_refund_id;

    UPDATE public.payment_attempts SET status = 'refund_completed' WHERE id = v_attempt.id;
    v_target_order_state := 'refund_completed';
    v_audit_action := 'refund_outcome_recorded';
  ELSIF v_outcome = 'failed' THEN
    UPDATE public.payment_refunds
    SET status = 'failed',
        razorpay_refund_id = COALESCE(v_clean_rzp_refund_id, razorpay_refund_id),
        reconciliation_completeness = COALESCE(v_run.completeness, reconciliation_completeness),
        last_reconciled_at = CASE WHEN v_run.id IS NOT NULL THEN v_run.provider_fetched_at ELSE last_reconciled_at END,
        last_error_code = pg_catalog.left(p_error_code, 64),
        last_error_summary = pg_catalog.left(p_error_summary, 300),
        reconciliation_notes = COALESCE(NULLIF(pg_catalog.btrim(p_reconciliation_notes), ''), reconciliation_notes)
    WHERE id = p_refund_id;

    UPDATE public.payment_attempts SET status = 'refund_failed' WHERE id = v_attempt.id;
    v_target_order_state := 'refund_failed';
    v_audit_action := 'refund_outcome_recorded';
  ELSE
    UPDATE public.payment_refunds
    SET status = 'unknown_outcome',
        razorpay_refund_id = COALESCE(v_clean_rzp_refund_id, razorpay_refund_id),
        reconciliation_completeness = COALESCE(v_run.completeness, reconciliation_completeness),
        last_error_code = pg_catalog.left(p_error_code, 64),
        last_error_summary = pg_catalog.left(p_error_summary, 300),
        reconciliation_notes = COALESCE(NULLIF(pg_catalog.btrim(p_reconciliation_notes), ''), reconciliation_notes)
    WHERE id = p_refund_id;

    UPDATE public.payment_attempts SET status = 'refund_initiated' WHERE id = v_attempt.id;
    v_target_order_state := 'refund_initiated';
    v_audit_action := 'refund_outcome_unknown';
  END IF;

  IF NOT v_attempt.is_duplicate_capture
     AND v_order.status IN ('payment_review', 'delivered', 'cancelled', 'failed_stock', 'failed_coupon', 'failed_order_items') THEN
    UPDATE public.orders
    SET payment_state = v_target_order_state
    WHERE id = v_order_id;
  END IF;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, previous_state, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    v_audit_role,
    v_audit_action,
    v_order_id,
    v_attempt.id,
    p_refund_id,
    pg_catalog.jsonb_build_object('status', v_refund.status),
    pg_catalog.jsonb_build_object(
      'status', v_outcome,
      'razorpay_refund_id', COALESCE(v_clean_rzp_refund_id, v_refund.razorpay_refund_id),
      'reconciliation_run_id', p_reconciliation_run_id,
      'effective_role', v_effective_role
    ),
    COALESCE(NULLIF(pg_catalog.btrim(p_reconciliation_notes), ''), 'Refund outcome recorded: ' || v_outcome)
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', v_outcome,
    'refund_id', p_refund_id,
    'status', v_outcome,
    'order_id', v_order_id
  );
END;
$$;

-- 6.16 Guarded admin order status transition RPC (atomic COD cancel + optional restock)
CREATE FUNCTION public.admin_transition_order_status(
  p_order_id uuid,
  p_target_status text,
  p_actor_user_id uuid,
  p_tracking_id text DEFAULT NULL,
  p_description text DEFAULT NULL,
  p_restock_items boolean DEFAULT NULL,
  p_cod_cash_collected boolean DEFAULT false
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_target text;
  v_order public.orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_primary_attempt public.payment_attempts%ROWTYPE;
  v_has_legacy_tracking boolean := false;
  v_has_c2_tracking boolean := false;
  v_deduction_count integer := 0;
  v_item_count integer := 0;
  v_invalid_items integer := 0;
  v_invalid_deductions integer := 0;
  v_expected_product_count integer := 0;
  v_mismatch_count integer := 0;
  v_locked_products integer := 0;
  v_overflow_count integer := 0;
  v_new_payment_state text;
  v_restocked boolean := false;
  v_skipped_deleted integer := 0;
  v_item record;
  v_prod public.products%ROWTYPE;
  v_refund_id uuid;
  v_rf_key text;
  v_rf_rcpt text;
  v_is_cod boolean := false;
  v_expired_attempts_count integer := 0;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  v_target := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_target_status, '')));
  IF v_target NOT IN ('confirmed', 'shipped', 'delivered', 'cancelled') THEN
    RAISE EXCEPTION 'INVALID_TARGET_STATUS: Allowed targets are confirmed, shipped, delivered, cancelled.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE order_id = p_order_id FOR UPDATE;

  IF v_order.status = 'payment_review' THEN
    RAISE EXCEPTION 'USE_FULFILLMENT_RPC: Transitions out of payment_review require fulfillment or recovery RPCs.'
      USING ERRCODE = '23514';
  END IF;

  IF v_target = 'cancelled' THEN
    IF v_order.status = 'cancelled' THEN
      RETURN pg_catalog.jsonb_build_object(
        'success', false,
        'outcome', 'already_cancelled',
        'error_code', 'ORDER_ALREADY_CANCELLED',
        'order_id', v_order.id
      );
    END IF;

    IF v_order.status = 'shipped' THEN
      RAISE EXCEPTION 'SHIPPED_ORDER_CANCEL_FORBIDDEN: Shipped orders cannot be auto-cancelled or auto-restocked; verify physical RTO receipt first.'
        USING ERRCODE = '23514';
    END IF;

    IF v_order.status = 'delivered' THEN
      RAISE EXCEPTION 'DELIVERED_ORDER_CANCEL_FORBIDDEN: Delivered orders follow ReturnPolicy and manual inventory inspection.'
        USING ERRCODE = '23514';
    END IF;

    IF v_order.status IN ('failed_stock', 'failed_coupon', 'failed_order_items') THEN
      RAISE EXCEPTION 'INVALID_ORDER_STATE: Order is already in aborted status %.', v_order.status
        USING ERRCODE = '22023';
    END IF;

    v_is_cod := (
      v_order.payment_state = 'cod_pending'
      OR (v_payment.id IS NOT NULL AND pg_catalog.lower(COALESCE(v_payment.method, '')) = 'cod')
    );

    -- pending cancellation: stock was never deducted; expire active pre-capture attempts
    -- (releasing idx_payment_attempts_active_order_slot) while refusing to expire verified captures.
    IF v_order.status = 'pending' THEN
      IF EXISTS (
        SELECT 1
        FROM public.payment_attempts pa
        WHERE pa.order_id = p_order_id
          AND (
            pa.is_primary_capture
            OR pa.provider_verified_at IS NOT NULL
            OR pa.status IN (
              'captured_unfulfilled',
              'fulfilled',
              'refund_required',
              'refund_initiated',
              'refund_completed',
              'refund_failed'
            )
          )
      ) THEN
        RAISE EXCEPTION 'CAPTURED_ATTEMPT_EXISTS: Cannot cancel pending order while a verified or captured payment attempt exists; reconcile capture first.'
          USING ERRCODE = '23514';
      END IF;

      UPDATE public.payment_attempts
      SET status = 'expired',
          last_error_code = COALESCE(last_error_code, 'ORDER_CANCELLED'),
          last_error_summary = COALESCE(last_error_summary, 'Order cancelled before payment capture')
      WHERE order_id = p_order_id
        AND status IN ('order_creating', 'gateway_create_unknown', 'gateway_order_created')
        AND provider_verified_at IS NULL
        AND NOT is_primary_capture;
      GET DIAGNOSTICS v_expired_attempts_count = ROW_COUNT;

      v_new_payment_state := 'voided';
    ELSIF v_order.status IN ('processing', 'confirmed') AND v_is_cod THEN
      IF p_restock_items IS NULL THEN
        RAISE EXCEPTION 'RESTOCK_DECISION_REQUIRED: Explicit p_restock_items boolean is required when cancelling a processed COD order.'
          USING ERRCODE = '22023';
      END IF;

      -- Prove legacy process_order_payment fulfillment with exact tracking state
      -- (never trust arbitrary tracking rows; never fabricate deduction movements)
      SELECT EXISTS (
        SELECT 1 FROM public.order_tracking ot
        WHERE ot.order_id = p_order_id
          AND pg_catalog.lower(pg_catalog.btrim(ot.status)) = 'confirmed'
          AND ot.description = 'Order placed and confirmed'
      ) INTO v_has_legacy_tracking;

      IF v_payment.id IS NULL
         OR pg_catalog.lower(COALESCE(v_payment.method, '')) <> 'cod'
         OR v_payment.status IS DISTINCT FROM 'pending'
         OR NOT v_has_legacy_tracking THEN
        RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Exact COD payment (pending) and confirmed fulfillment tracking are required before cancellation.'
          USING ERRCODE = '23514';
      END IF;

      IF p_restock_items THEN
        IF EXISTS (
          SELECT 1 FROM public.order_stock_movements m
          WHERE m.order_id = p_order_id AND m.movement_type = 'order_cancel_restock'
        ) THEN
          RAISE EXCEPTION 'ALREADY_RESTOCKED: Cancellation restock movements already exist for this order.'
            USING ERRCODE = '23505';
        END IF;

        IF NOT EXISTS (SELECT 1 FROM public.order_items oi WHERE oi.order_id = p_order_id) THEN
          RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Order contains no line items to restock.'
            USING ERRCODE = '23514';
        END IF;

        SELECT pg_catalog.count(*) INTO v_skipped_deleted
        FROM public.order_items oi
        LEFT JOIN public.products p ON p.id = oi.product_id
        WHERE oi.order_id = p_order_id AND (oi.product_id IS NULL OR p.id IS NULL);

        FOR v_item IN
          SELECT oi.product_id, pg_catalog.sum(oi.quantity)::integer AS qty
          FROM public.order_items oi
          JOIN public.products p ON p.id = oi.product_id
          WHERE oi.order_id = p_order_id
          GROUP BY oi.product_id
          ORDER BY oi.product_id ASC
        LOOP
          SELECT * INTO v_prod FROM public.products WHERE id = v_item.product_id FOR UPDATE;
          UPDATE public.products SET stock = v_prod.stock + v_item.qty WHERE id = v_prod.id;

          INSERT INTO public.order_stock_movements (
            order_id, product_id, product_slug, product_name,
            movement_type, delta, previous_stock, new_stock, actor_user_id, actor_role
          )
          VALUES (
            p_order_id, v_prod.id, v_prod.slug, v_prod.name,
            'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, 'admin'
          );
          v_restocked := true;
        END LOOP;
      END IF;

      -- Approved policy: preserve payments.status = 'pending' (no confirmed DB CHECK for 'cancelled')
      v_new_payment_state := 'voided';
    ELSIF v_order.status IN ('processing', 'confirmed') AND v_order.payment_state = 'captured' THEN
      IF p_restock_items IS NULL THEN
        RAISE EXCEPTION 'RESTOCK_DECISION_REQUIRED: Explicit p_restock_items boolean is required when cancelling a processed prepaid order.'
          USING ERRCODE = '22023';
      END IF;

      SELECT * INTO v_primary_attempt
      FROM public.payment_attempts pa
      WHERE pa.order_id = p_order_id AND pa.is_primary_capture = true
      LIMIT 1;

      IF NOT FOUND
         OR v_primary_attempt.status <> 'fulfilled'
         OR v_primary_attempt.fulfilled_payment_id IS NULL
         OR v_primary_attempt.razorpay_payment_id IS NULL
         OR v_payment.id IS DISTINCT FROM v_primary_attempt.fulfilled_payment_id
         OR v_payment.status NOT IN ('completed', 'captured')
         OR v_payment.transaction_id IS DISTINCT FROM v_primary_attempt.razorpay_payment_id THEN
        RAISE EXCEPTION 'PRIMARY_CAPTURE_MISSING: Verified fulfilled primary capture and matching payment row are required.'
          USING ERRCODE = '23514';
      END IF;

      -- Require exact expected fulfillment tracking state (C-2 or legacy process_order_payment)
      SELECT
        EXISTS (
          SELECT 1 FROM public.order_tracking ot
          WHERE ot.order_id = p_order_id
            AND pg_catalog.lower(pg_catalog.btrim(ot.status)) = 'confirmed'
            AND ot.description = 'Payment verified and order confirmed'
        ),
        EXISTS (
          SELECT 1 FROM public.order_tracking ot
          WHERE ot.order_id = p_order_id
            AND pg_catalog.lower(pg_catalog.btrim(ot.status)) = 'confirmed'
            AND ot.description = 'Order placed and confirmed'
        )
      INTO v_has_c2_tracking, v_has_legacy_tracking;

      IF NOT (v_has_c2_tracking OR v_has_legacy_tracking) THEN
        RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: Exact confirmed fulfillment tracking row is missing.'
          USING ERRCODE = '23514';
      END IF;

      SELECT pg_catalog.count(*) INTO v_deduction_count
      FROM public.order_stock_movements m
      WHERE m.order_id = p_order_id
        AND m.movement_type = 'order_fulfillment_deduction';

      IF COALESCE(p_restock_items, false) THEN
        IF EXISTS (
          SELECT 1 FROM public.order_stock_movements m
          WHERE m.order_id = p_order_id AND m.movement_type = 'order_cancel_restock'
        ) THEN
          RAISE EXCEPTION 'ALREADY_RESTOCKED: Cancellation restock movements already exist for this order.'
            USING ERRCODE = '23505';
        END IF;

        IF v_deduction_count > 0 THEN
          -- C-2 fulfilled order: verify complete, exact, primary-attempt-bound deduction evidence
          -- BEFORE locking/updating any product rows (no partial stock restoration).
          SELECT
            pg_catalog.count(*)::integer,
            pg_catalog.count(*) FILTER (
              WHERE oi.product_id IS NULL OR oi.quantity IS NULL OR oi.quantity <= 0
            )::integer,
            pg_catalog.count(DISTINCT oi.product_id)::integer
          INTO v_item_count, v_invalid_items, v_expected_product_count
          FROM public.order_items oi
          WHERE oi.order_id = p_order_id;

          IF v_item_count = 0 OR v_invalid_items > 0 THEN
            RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: Order items are empty or contain null/invalid product_id or quantity; cannot verify deduction evidence.'
              USING ERRCODE = '23514';
          END IF;

          -- Reject any deduction row with wrong/null payment_attempt_id, null product_id,
          -- non-negative delta, or inconsistent stock arithmetic.
          SELECT pg_catalog.count(*)::integer
          INTO v_invalid_deductions
          FROM public.order_stock_movements m
          WHERE m.order_id = p_order_id
            AND m.movement_type = 'order_fulfillment_deduction'
            AND (
              m.payment_attempt_id IS DISTINCT FROM v_primary_attempt.id
              OR m.product_id IS NULL
              OR m.delta >= 0
              OR m.new_stock <> m.previous_stock + m.delta
            );

          IF v_invalid_deductions > 0 THEN
            RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: Found % deduction movement(s) with invalid payment_attempt_id, null product_id, direction, or arithmetic.',
              v_invalid_deductions
              USING ERRCODE = '23514';
          END IF;

          -- Verify exact 1-to-1 per-product parity between order_items and recorded deductions:
          -- detects missing, duplicate, unexpected, overflow, and quantity-mismatched rows.
          WITH expected_items AS (
            SELECT oi.product_id, pg_catalog.sum(oi.quantity)::bigint AS expected_qty
            FROM public.order_items oi
            WHERE oi.order_id = p_order_id
            GROUP BY oi.product_id
          ),
          recorded_deductions AS (
            SELECT
              m.product_id,
              pg_catalog.count(*)::integer AS row_count,
              pg_catalog.sum(-(m.delta::bigint))::bigint AS deducted_qty
            FROM public.order_stock_movements m
            WHERE m.order_id = p_order_id
              AND m.movement_type = 'order_fulfillment_deduction'
              AND m.payment_attempt_id = v_primary_attempt.id
              AND m.product_id IS NOT NULL
            GROUP BY m.product_id
          )
          SELECT pg_catalog.count(*)::integer
          INTO v_mismatch_count
          FROM expected_items e
          FULL OUTER JOIN recorded_deductions d
            ON d.product_id = e.product_id
          WHERE e.product_id IS NULL
             OR d.product_id IS NULL
             OR d.row_count <> 1
             OR d.deducted_qty <> e.expected_qty
             OR e.expected_qty <= 0
             OR d.deducted_qty <= 0
             OR d.deducted_qty > 2147483647;

          IF v_mismatch_count > 0 THEN
            RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: Deduction evidence does not match order_items exactly (% mismatched/missing/duplicate/unexpected product(s)).',
              v_mismatch_count
              USING ERRCODE = '23514';
          END IF;

          -- Pre-lock ALL target products deterministically in ascending product_id order
          -- before performing any stock mutation (deadlock-free, no partial restoration).
          FOR v_prod IN
            SELECT p.*
            FROM public.products p
            WHERE p.id IN (
              SELECT m.product_id
              FROM public.order_stock_movements m
              WHERE m.order_id = p_order_id
                AND m.movement_type = 'order_fulfillment_deduction'
                AND m.payment_attempt_id = v_primary_attempt.id
            )
            ORDER BY p.id ASC
            FOR UPDATE
          LOOP
            v_locked_products := v_locked_products + 1;
          END LOOP;

          IF v_locked_products <> v_expected_product_count THEN
            RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: One or more deducted products no longer exist (locked %, expected %).',
              v_locked_products, v_expected_product_count
              USING ERRCODE = '23514';
          END IF;

          -- Pre-check 32-bit stock overflow across all locked products before any UPDATE.
          SELECT pg_catalog.count(*)::integer
          INTO v_overflow_count
          FROM public.order_stock_movements m
          JOIN public.products p ON p.id = m.product_id
          WHERE m.order_id = p_order_id
            AND m.movement_type = 'order_fulfillment_deduction'
            AND m.payment_attempt_id = v_primary_attempt.id
            AND (p.stock::bigint + (-(m.delta::bigint))) > 2147483647;

          IF v_overflow_count > 0 THEN
            RAISE EXCEPTION 'STOCK_OVERFLOW: Restocking would exceed 32-bit integer stock maximum for % product(s).',
              v_overflow_count
              USING ERRCODE = '22003';
          END IF;

          FOR v_item IN
            SELECT m.product_id, (-(m.delta::bigint))::integer AS qty
            FROM public.order_stock_movements m
            WHERE m.order_id = p_order_id
              AND m.movement_type = 'order_fulfillment_deduction'
              AND m.payment_attempt_id = v_primary_attempt.id
            ORDER BY m.product_id ASC
          LOOP
            SELECT * INTO v_prod FROM public.products WHERE id = v_item.product_id;
            UPDATE public.products SET stock = v_prod.stock + v_item.qty WHERE id = v_prod.id;

            INSERT INTO public.order_stock_movements (
              order_id, payment_attempt_id, product_id, product_slug, product_name,
              movement_type, delta, previous_stock, new_stock, actor_user_id, actor_role
            )
            VALUES (
              p_order_id, v_primary_attempt.id, v_prod.id, v_prod.slug, v_prod.name,
              'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, 'admin'
            );
            v_restocked := true;
          END LOOP;
        ELSIF NOT v_has_c2_tracking AND v_has_legacy_tracking THEN
          -- Legacy process_order_payment reconciled order (zero fabricated deduction rows).
          -- Never permit a C-2 fulfilled order missing deduction movements to fall back here.
          SELECT
            pg_catalog.count(*)::integer,
            pg_catalog.count(*) FILTER (WHERE oi.quantity IS NULL OR oi.quantity <= 0)::integer
          INTO v_item_count, v_invalid_items
          FROM public.order_items oi
          WHERE oi.order_id = p_order_id;

          IF v_item_count = 0 OR v_invalid_items > 0 THEN
            RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: Legacy order contains no valid line items to restock.'
              USING ERRCODE = '23514';
          END IF;

          SELECT pg_catalog.count(*) INTO v_skipped_deleted
          FROM public.order_items oi
          LEFT JOIN public.products p ON p.id = oi.product_id
          WHERE oi.order_id = p_order_id AND (oi.product_id IS NULL OR p.id IS NULL);

          -- Pre-lock all existing target products deterministically in ascending product_id order.
          FOR v_prod IN
            SELECT p.*
            FROM public.products p
            WHERE p.id IN (
              SELECT DISTINCT oi.product_id
              FROM public.order_items oi
              WHERE oi.order_id = p_order_id
                AND oi.product_id IS NOT NULL
            )
            ORDER BY p.id ASC
            FOR UPDATE
          LOOP
            v_locked_products := v_locked_products + 1;
          END LOOP;

          SELECT pg_catalog.count(*)::integer
          INTO v_overflow_count
          FROM (
            SELECT oi.product_id, pg_catalog.sum(oi.quantity)::bigint AS qty
            FROM public.order_items oi
            WHERE oi.order_id = p_order_id AND oi.product_id IS NOT NULL
            GROUP BY oi.product_id
          ) agg
          JOIN public.products p ON p.id = agg.product_id
          WHERE agg.qty <= 0
             OR agg.qty > 2147483647
             OR (p.stock::bigint + agg.qty) > 2147483647;

          IF v_overflow_count > 0 THEN
            RAISE EXCEPTION 'STOCK_OVERFLOW: Legacy restock quantity invalid or exceeds 32-bit stock maximum for % product(s).',
              v_overflow_count
              USING ERRCODE = '22003';
          END IF;

          FOR v_item IN
            SELECT oi.product_id, pg_catalog.sum(oi.quantity)::integer AS qty
            FROM public.order_items oi
            JOIN public.products p ON p.id = oi.product_id
            WHERE oi.order_id = p_order_id
            GROUP BY oi.product_id
            ORDER BY oi.product_id ASC
          LOOP
            SELECT * INTO v_prod FROM public.products WHERE id = v_item.product_id;
            UPDATE public.products SET stock = v_prod.stock + v_item.qty WHERE id = v_prod.id;

            INSERT INTO public.order_stock_movements (
              order_id, payment_attempt_id, product_id, product_slug, product_name,
              movement_type, delta, previous_stock, new_stock, actor_user_id, actor_role
            )
            VALUES (
              p_order_id, v_primary_attempt.id, v_prod.id, v_prod.slug, v_prod.name,
              'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, 'admin'
            );
            v_restocked := true;
          END LOOP;
        ELSE
          RAISE EXCEPTION 'PREPAID_DEDUCTION_UNVERIFIED: Cannot prove stock deduction occurred before restocking.'
            USING ERRCODE = '23514';
        END IF;
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM public.payment_refunds pr
        WHERE pr.payment_attempt_id = v_primary_attempt.id
          AND pr.status NOT IN ('failed', 'cancelled')
      ) AND v_primary_attempt.actual_amount_paise > 0 THEN
        v_rf_key := 'rf_can_' || pg_catalog.substr(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('can:' || v_primary_attempt.razorpay_payment_id, 'UTF8')), 'hex'), 1, 30);
        v_rf_rcpt := v_rf_key;

        INSERT INTO public.payment_refunds (
          order_id, payment_attempt_id, razorpay_payment_id, idempotency_key, receipt,
          amount_paise, currency, reason, status, requested_by_user_id
        )
        VALUES (
          p_order_id, v_primary_attempt.id, v_primary_attempt.razorpay_payment_id, v_rf_key, v_rf_rcpt,
          v_primary_attempt.actual_amount_paise, v_primary_attempt.actual_currency, 'customer_cancellation', 'requested', p_actor_user_id
        )
        RETURNING id INTO v_refund_id;
      END IF;

      UPDATE public.payment_attempts SET status = 'refund_required' WHERE id = v_primary_attempt.id;

      v_new_payment_state := 'refund_required';
    ELSE
      RAISE EXCEPTION 'CANCEL_REQUIRES_MANUAL_RECONCILE: Cannot cancel order in state %/%.',
        v_order.status, v_order.payment_state
        USING ERRCODE = '23514';
    END IF;
  ELSE
    -- Forward fulfillment transitions
    IF NOT (
      (v_order.status = 'processing' AND v_target IN ('confirmed', 'shipped'))
      OR (v_order.status = 'confirmed' AND v_target = 'shipped')
      OR (v_order.status = 'shipped' AND v_target = 'delivered')
    ) THEN
      RAISE EXCEPTION 'INVALID_ORDER_TRANSITION: Transition % -> % is forbidden.',
        v_order.status, v_target
        USING ERRCODE = '22023';
    END IF;

    v_new_payment_state := v_order.payment_state;
    IF v_target = 'delivered' AND v_order.payment_state = 'cod_pending' AND COALESCE(p_cod_cash_collected, false) THEN
      v_new_payment_state := 'cod_collected';
    END IF;
  END IF;

  UPDATE public.orders
  SET status = v_target,
      payment_state = v_new_payment_state,
      review_reason = CASE WHEN v_target = 'cancelled' THEN NULL ELSE review_reason END
  WHERE id = p_order_id;

  INSERT INTO public.order_tracking (order_id, status, description, tracking_id)
  VALUES (
    p_order_id,
    v_target,
    COALESCE(NULLIF(pg_catalog.btrim(p_description), ''), 'Order status changed to ' || v_target),
    NULLIF(pg_catalog.btrim(p_tracking_id), '')
  );

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, refund_id, previous_state, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    'admin',
    'order_status_changed',
    p_order_id,
    v_primary_attempt.id,
    v_refund_id,
    pg_catalog.jsonb_build_object('status', v_order.status, 'payment_state', v_order.payment_state),
    pg_catalog.jsonb_build_object(
      'status', v_target,
      'payment_state', v_new_payment_state,
      'restocked', v_restocked,
      'skipped_deleted_products', v_skipped_deleted,
      'expired_attempts_count', v_expired_attempts_count,
      'payments_status_preserved', v_payment.status,
      'effective_role', v_effective_role
    ),
    COALESCE(NULLIF(pg_catalog.btrim(p_description), ''), 'Guarded admin order status transition to ' || v_target)
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'transitioned',
    'order_id', p_order_id,
    'order_status', v_target,
    'payment_state', v_new_payment_state,
    'restocked', v_restocked,
    'skipped_deleted_products', v_skipped_deleted,
    'refund_id', v_refund_id
  );
END;
$$;

-- 6.17 Admin manual review resolution audit (never fabricates payment or stock rows)
CREATE FUNCTION public.admin_resolve_manual_review(
  p_order_id uuid,
  p_attempt_id uuid,
  p_actor_user_id uuid,
  p_resolution_note text
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_clean_note text;
  v_order public.orders%ROWTYPE;
  v_attempt public.payment_attempts%ROWTYPE;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  v_clean_note := pg_catalog.btrim(COALESCE(p_resolution_note, ''));
  IF pg_catalog.length(v_clean_note) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'INVALID_RESOLUTION_NOTE: Resolution note must be 10-500 characters.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_attempt
  FROM public.payment_attempts
  WHERE id = p_attempt_id AND order_id = p_order_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTEMPT_NOT_FOUND: Attempt % not found.', p_attempt_id
      USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id, actor_role, action, order_id, payment_attempt_id, previous_state, new_state, reason
  )
  VALUES (
    p_actor_user_id,
    'admin',
    'manual_reconcile',
    p_order_id,
    p_attempt_id,
    pg_catalog.jsonb_build_object(
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'review_reason', v_order.review_reason,
      'attempt_status', v_attempt.status
    ),
    pg_catalog.jsonb_build_object(
      'resolved_note_recorded', true,
      'effective_role', v_effective_role,
      'fabricated_payment', false,
      'fabricated_stock_movement', false
    ),
    v_clean_note
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'manual_review_logged',
    'order_id', p_order_id,
    'attempt_id', p_attempt_id,
    'effective_role', v_effective_role
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. EXPLICIT OWNERSHIP & EXECUTE PRIVILEGE HARDENING
-- ------------------------------------------------------------------------------
ALTER FUNCTION public.assert_active_payment_admin(uuid) OWNER TO postgres;
ALTER FUNCTION public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,pg_catalog.jsonb) OWNER TO postgres;
ALTER FUNCTION public.create_order_draft_idempotent(uuid,text,text,text,pg_catalog.jsonb,pg_catalog.jsonb,text,text) OWNER TO postgres;
ALTER FUNCTION public.attach_razorpay_order(uuid,uuid,text,text,text,text) OWNER TO postgres;
ALTER FUNCTION public.claim_webhook_event(text,text,text,text,pg_catalog.jsonb,text,text,text,integer) OWNER TO postgres;
ALTER FUNCTION public.finalize_webhook_event(uuid,uuid,text,text,text,timestamptz) OWNER TO postgres;
ALTER FUNCTION public.record_payment_capture(uuid,text,text,bigint,text,text,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz,pg_catalog.jsonb,boolean) OWNER TO postgres;
ALTER FUNCTION public.fulfill_captured_order(uuid,uuid,uuid) OWNER TO postgres;
ALTER FUNCTION public.record_fulfillment_transient_error(uuid,uuid,text,text,integer,integer) OWNER TO postgres;
ALTER FUNCTION public.reconcile_legacy_fulfilled_payment(uuid,text,text,text,bigint,text,text,boolean,timestamptz,timestamptz,pg_catalog.jsonb,text,text) OWNER TO postgres;
ALTER FUNCTION public.record_provider_reconciliation_run(uuid,uuid,uuid,text,text,text,integer,integer,integer,integer,pg_catalog.jsonb,timestamptz,uuid) OWNER TO postgres;
ALTER FUNCTION public.recover_failed_refund_and_fulfill(uuid,uuid,uuid,uuid,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.admin_request_refund(uuid,uuid,text,text,text,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.admin_approve_refund(uuid,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.admin_cancel_refund(uuid,text,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.claim_refund_initiation(uuid,text,uuid) OWNER TO postgres;
ALTER FUNCTION public.record_refund_outcome(uuid,text,text,uuid,text,text,text,uuid) OWNER TO postgres;
ALTER FUNCTION public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean) OWNER TO postgres;
ALTER FUNCTION public.admin_resolve_manual_review(uuid,uuid,uuid,text) OWNER TO postgres;

-- Revoke ALL from private helpers & trigger function
REVOKE ALL ON FUNCTION public.require_service_role_and_read_committed() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_active_payment_admin(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.guard_orders_client_update() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,pg_catalog.jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- Service-role RPCs: revoke PUBLIC, anon, authenticated; grant EXECUTE to service_role only
DO $$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.create_order_draft_idempotent(uuid,text,text,text,jsonb,jsonb,text,text)',
    'public.attach_razorpay_order(uuid,uuid,text,text,text,text)',
    'public.claim_webhook_event(text,text,text,text,jsonb,text,text,text,integer)',
    'public.finalize_webhook_event(uuid,uuid,text,text,text,timestamptz)',
    'public.record_payment_capture(uuid,text,text,bigint,text,text,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz,jsonb,boolean)',
    'public.fulfill_captured_order(uuid,uuid,uuid)',
    'public.record_fulfillment_transient_error(uuid,uuid,text,text,integer,integer)',
    'public.reconcile_legacy_fulfilled_payment(uuid,text,text,text,bigint,text,text,boolean,timestamptz,timestamptz,jsonb,text,text)',
    'public.record_provider_reconciliation_run(uuid,uuid,uuid,text,text,text,integer,integer,integer,integer,jsonb,timestamptz,uuid)',
    'public.recover_failed_refund_and_fulfill(uuid,uuid,uuid,uuid,uuid,text)',
    'public.admin_request_refund(uuid,uuid,text,text,text,uuid,text)',
    'public.admin_approve_refund(uuid,uuid,text)',
    'public.admin_cancel_refund(uuid,text,uuid,text)',
    'public.claim_refund_initiation(uuid,text,uuid)',
    'public.record_refund_outcome(uuid,text,text,uuid,text,text,text,uuid)',
    'public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean)',
    'public.admin_resolve_manual_review(uuid,uuid,uuid,text)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
    EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
  END LOOP;
END $$;

-- ------------------------------------------------------------------------------
-- 8. POST-MIGRATION FAIL-CLOSED ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_rls boolean;
  v_force_rls boolean;
  v_pol_count integer;
  v_priv text;
  v_col text;
  v_sig text;
  v_fn_oid oid;
  v_fn_ok boolean;
  v_bad_public boolean;
  v_secdef_fns text[] := ARRAY[
    'public.assert_active_payment_admin(uuid)',
    'public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,jsonb)',
    'public.create_order_draft_idempotent(uuid,text,text,text,jsonb,jsonb,text,text)',
    'public.attach_razorpay_order(uuid,uuid,text,text,text,text)',
    'public.claim_webhook_event(text,text,text,text,jsonb,text,text,text,integer)',
    'public.finalize_webhook_event(uuid,uuid,text,text,text,timestamptz)',
    'public.record_payment_capture(uuid,text,text,bigint,text,text,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz,jsonb,boolean)',
    'public.fulfill_captured_order(uuid,uuid,uuid)',
    'public.record_fulfillment_transient_error(uuid,uuid,text,text,integer,integer)',
    'public.reconcile_legacy_fulfilled_payment(uuid,text,text,text,bigint,text,text,boolean,timestamptz,timestamptz,jsonb,text,text)',
    'public.record_provider_reconciliation_run(uuid,uuid,uuid,text,text,text,integer,integer,integer,integer,jsonb,timestamptz,uuid)',
    'public.recover_failed_refund_and_fulfill(uuid,uuid,uuid,uuid,uuid,text)',
    'public.admin_request_refund(uuid,uuid,text,text,text,uuid,text)',
    'public.admin_approve_refund(uuid,uuid,text)',
    'public.admin_cancel_refund(uuid,text,uuid,text)',
    'public.claim_refund_initiation(uuid,text,uuid)',
    'public.record_refund_outcome(uuid,text,text,uuid,text,text,text,uuid)',
    'public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean)',
    'public.admin_resolve_manual_review(uuid,uuid,uuid,text)'
  ];
  v_private_fns text[] := ARRAY[
    'public.require_service_role_and_read_committed()',
    'public.assert_active_payment_admin(uuid)',
    'public.guard_orders_client_update()',
    'public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,jsonb)'
  ];
BEGIN
  -- 8a. Verify webhook_events.claim_token & idx_order_stock_movements_restock_unique
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'webhook_events' AND column_name = 'claim_token' AND data_type = 'uuid'
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: webhook_events.claim_token uuid column missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
    WHERE ns.nspname = 'public'
      AND idx.relname = 'idx_order_stock_movements_restock_unique'
      AND i.indisunique
      AND i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: idx_order_stock_movements_restock_unique missing or invalid.';
  END IF;

  -- 8b. Verify provider_reconciliation_runs RLS, FORCE RLS, 0 policies, append-only grants, immutable trigger
  SELECT c.relrowsecurity, c.relforcerowsecurity
  INTO v_rls, v_force_rls
  FROM pg_catalog.pg_class c
  WHERE c.oid = 'public.provider_reconciliation_runs'::regclass;

  IF NOT COALESCE(v_rls, false) OR NOT COALESCE(v_force_rls, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: provider_reconciliation_runs requires RLS and FORCE RLS.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_pol_count
  FROM pg_catalog.pg_policies
  WHERE schemaname = 'public' AND tablename = 'provider_reconciliation_runs';
  IF v_pol_count > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected policies (%) on provider_reconciliation_runs.', v_pol_count;
  END IF;

  FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF pg_catalog.has_table_privilege('anon', 'public.provider_reconciliation_runs', v_priv)
       OR pg_catalog.has_table_privilege('authenticated', 'public.provider_reconciliation_runs', v_priv) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Client role retains % on provider_reconciliation_runs.', v_priv;
    END IF;
  END LOOP;

  FOR v_col IN
    SELECT a.attname FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.provider_reconciliation_runs'::regclass AND a.attnum > 0 AND NOT a.attisdropped
  LOOP
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF pg_catalog.has_column_privilege('anon', 'public.provider_reconciliation_runs', v_col, v_priv)
         OR pg_catalog.has_column_privilege('authenticated', 'public.provider_reconciliation_runs', v_col, v_priv) THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: Client role retains column % on provider_reconciliation_runs.%.', v_priv, v_col;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT (
    pg_catalog.has_table_privilege('service_role', 'public.provider_reconciliation_runs', 'SELECT')
    AND pg_catalog.has_table_privilege('service_role', 'public.provider_reconciliation_runs', 'INSERT')
  ) OR pg_catalog.has_table_privilege('service_role', 'public.provider_reconciliation_runs', 'UPDATE')
    OR pg_catalog.has_table_privilege('service_role', 'public.provider_reconciliation_runs', 'DELETE')
    OR pg_catalog.has_table_privilege('service_role', 'public.provider_reconciliation_runs', 'TRUNCATE') THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Invalid service_role ACL on provider_reconciliation_runs.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid = 'public.provider_reconciliation_runs'::regclass AND a.grantee = 0
  ) INTO v_bad_public;
  IF COALESCE(v_bad_public, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: PUBLIC ACL detected on provider_reconciliation_runs.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgenabled = 'O'
      AND t.tgrelid = 'public.provider_reconciliation_runs'::regclass
      AND t.tgname = 'trg_provider_reconciliation_runs_immutable'
      AND t.tgtype = 27
      AND t.tgfoid = 'public.prevent_payment_audit_mutation()'::regprocedure::oid
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: trg_provider_reconciliation_runs_immutable invalid.';
  END IF;

  -- 8c. Verify trg_orders_guard_client_update identity (BEFORE UPDATE FOR EACH ROW = 19)
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE NOT t.tgisinternal
      AND t.tgenabled = 'O'
      AND t.tgrelid = 'public.orders'::regclass
      AND t.tgname = 'trg_orders_guard_client_update'
      AND t.tgtype = 19
      AND t.tgfoid = 'public.guard_orders_client_update()'::regprocedure::oid
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: trg_orders_guard_client_update invalid.';
  END IF;

  -- 8d. Verify all private helpers: empty search_path, zero PUBLIC/anon/authenticated/service_role EXECUTE
  FOREACH v_sig IN ARRAY v_private_fns LOOP
    v_fn_oid := v_sig::regprocedure::oid;
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = v_fn_oid
        AND p.proconfig IS NOT NULL
        AND ('search_path=' = ANY(p.proconfig) OR 'search_path=""' = ANY(p.proconfig))
        AND p.proacl IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a WHERE a.grantee = 0)
    ) INTO v_fn_ok;
    IF NOT COALESCE(v_fn_ok, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Private helper % missing empty search_path or exposes PUBLIC EXECUTE.', v_sig;
    END IF;
    IF pg_catalog.has_function_privilege('anon', v_fn_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_fn_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Private helper % exposes forbidden EXECUTE.', v_sig;
    END IF;
  END LOOP;

  -- 8e. Verify all SECURITY DEFINER functions: owner postgres, prosecdef, empty search_path, zero PUBLIC/client EXECUTE
  FOREACH v_sig IN ARRAY v_secdef_fns LOOP
    v_fn_oid := v_sig::regprocedure::oid;
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
      WHERE p.oid = v_fn_oid
        AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
        AND p.prosecdef = true
        AND p.proconfig IS NOT NULL
        AND ('search_path=' = ANY(p.proconfig) OR 'search_path=""' = ANY(p.proconfig))
        AND p.proacl IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) a WHERE a.grantee = 0)
    ) INTO v_fn_ok;
    IF NOT COALESCE(v_fn_ok, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: SECURITY DEFINER function % failed owner/secdef/search_path/PUBLIC checks.', v_sig;
    END IF;

    IF pg_catalog.has_function_privilege('anon', v_fn_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Function % exposes EXECUTE to anon/authenticated.', v_sig;
    END IF;

    IF v_sig <> ALL(v_private_fns)
       AND NOT pg_catalog.has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Service-role RPC % missing service_role EXECUTE.', v_sig;
    END IF;
  END LOOP;

  -- 8f. Verify C-1 invariants remain intact (payments safe column ACL & compat CHECK)
  IF pg_catalog.has_column_privilege('anon', 'public.payments', 'gateway_response', 'SELECT')
     OR pg_catalog.has_column_privilege('authenticated', 'public.payments', 'gateway_response', 'SELECT') THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: C-1 public.payments.gateway_response protection regressed.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'chk_orders_status_payment_state_compat'
      AND convalidated
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: chk_orders_status_payment_state_compat missing or invalid.';
  END IF;
END $$;

COMMIT;
