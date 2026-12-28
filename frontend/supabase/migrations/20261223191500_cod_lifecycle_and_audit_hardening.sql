-- ==============================================================================
-- BATCH 3.2C-3: COD LIFECYCLE (OPTION A), EFFECTIVE-ROLE AUDIT & PRODUCT GUARD
-- ==============================================================================
-- Target Environment: Staging Supabase (xhvvhgixuzyukqzmagpo) ONLY
-- Production (bcynbivxbunlbpmxumjq): STRICTLY DO NOT EXECUTE
--
-- Prerequisites:
--   - 20261107000000_baseline_prerequisites_reconcile.sql (or equivalent live objects)
--   - 20261215194500_inventory_stock_adjustment_audit.sql (inventory_audit_log)
--   - 20261222154700_payment_recovery_schema.sql (C-1)
--   - 20261222163000_drop_immutable_audit_fks.sql (C-1.9)
--   - 20261222180400_payment_recovery_rpcs.sql (C-2)
--   - Public.process_order_payment() is intentionally LEFT UNTOUCHED.
--
-- Scope (Strictly Additive + In-Place Hardening, Zero Historical Backfill):
--   1. Add orders.cod_collected_at, cod_collection_reference, cod_collected_by_actor_ref.
--   2. Widen CHECK constraints to allow 'super_admin' in actor_role on:
--        - public.payment_admin_audit_log
--        - public.order_stock_movements
--        - public.provider_reconciliation_runs
--      and add 'cod_order_placed', 'cod_cash_collected' to payment_admin_audit_log.action.
--   3. Add partial unique index idx_order_items_order_product_unique (post duplicate check).
--   4. Add concurrency-safe BEFORE DELETE trigger guard_products_delete() on public.products.
--   5. Create public.place_cod_order_idempotent() (Option A atomic stock deduction + COD payment).
--   6. Create public.record_cod_cash_collected() (separate idempotent cash-collection RPC).
--   7. Update C-2 admin RPCs to write database-derived effective role ('admin'|'super_admin')
--      into actor_role, harden Option A COD cancellation/restock, fix COD cash collection at
--      delivery (updates payments.status = 'completed'), and route COD away from
--      create_order_draft_idempotent().
--
-- Note on Rollback:
--   - Never drop audit/payment/movement tables or erase cod_collected_* evidence once populated.
--   - Never backfill historical 'admin' audit rows with invented 'super_admin' values.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_has_bypass boolean;
  v_missing integer;
  v_dup_items bigint;
  v_existing_cols integer;
  v_existing_fns integer;
BEGIN
  SELECT (r.rolsuper OR r.rolbypassrls)
  INTO v_has_bypass
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF NOT COALESCE(v_has_bypass, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Executing role % lacks rolsuper/rolbypassrls.', current_user;
  END IF;

  SELECT pg_catalog.count(*) INTO v_missing
  FROM (VALUES
    ('public.orders'),
    ('public.order_items'),
    ('public.products'),
    ('public.payments'),
    ('public.order_tracking'),
    ('public.payment_attempts'),
    ('public.payment_refunds'),
    ('public.payment_admin_audit_log'),
    ('public.order_stock_movements'),
    ('public.provider_reconciliation_runs')
  ) AS req(relname)
  WHERE pg_catalog.to_regclass(req.relname) IS NULL;

  IF v_missing > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Missing % required C-1/C-2 table(s). Apply C-1, C-1.9, and C-2 before C-3.', v_missing;
  END IF;

  IF pg_catalog.to_regprocedure('public.require_service_role_and_read_committed()') IS NULL
     OR pg_catalog.to_regprocedure('public.assert_active_payment_admin(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean)') IS NULL
     OR pg_catalog.to_regprocedure('public.create_order_draft_idempotent(uuid,text,text,text,jsonb,jsonb,text,text)') IS NULL
     OR pg_catalog.to_regprocedure('public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Required C-2 RPC(s) missing. Apply C-2 before C-3.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'chk_orders_status_payment_state_compat'
      AND convalidated
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected validated chk_orders_status_payment_state_compat on public.orders.';
  END IF;

  -- Check zero duplicate (order_id, product_id) rows where product_id IS NOT NULL
  SELECT pg_catalog.count(*) INTO v_dup_items
  FROM (
    SELECT oi.order_id, oi.product_id
    FROM public.order_items oi
    WHERE oi.product_id IS NOT NULL
    GROUP BY oi.order_id, oi.product_id
    HAVING pg_catalog.count(*) > 1
  ) dup;

  IF v_dup_items > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % duplicate (order_id, product_id) group(s) in public.order_items. Reconcile manually before creating partial unique index.',
      v_dup_items;
  END IF;

  SELECT pg_catalog.count(*) INTO v_existing_cols
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'orders'
    AND c.column_name IN ('cod_collected_at', 'cod_collection_reference', 'cod_collected_by_actor_ref');

  IF v_existing_cols > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % pre-existing cod_collected_* column(s) on public.orders.', v_existing_cols;
  END IF;

  v_existing_fns := 0;
  IF pg_catalog.to_regprocedure('public.place_cod_order_idempotent(uuid,text,text,jsonb,jsonb,text,text)') IS NOT NULL THEN
    v_existing_fns := v_existing_fns + 1;
  END IF;
  IF pg_catalog.to_regprocedure('public.record_cod_cash_collected(uuid,uuid,text,text)') IS NOT NULL THEN
    v_existing_fns := v_existing_fns + 1;
  END IF;
  IF v_existing_fns > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: One or more target C-3 RPCs already exist.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.products'::regclass
      AND tgname = 'trg_products_guard_delete'
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Trigger trg_products_guard_delete already exists.';
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. ADDITIVE COD COLLECTION COLUMNS ON public.orders
-- ------------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN cod_collected_at timestamptz NULL,
  ADD COLUMN cod_collection_reference text NULL,
  -- Non-FK immutable UUID snapshot (preserves audit attribution after auth user deletion)
  ADD COLUMN cod_collected_by_actor_ref uuid NULL;

ALTER TABLE public.orders
  ADD CONSTRAINT chk_orders_cod_collection_reference_format CHECK (
    cod_collection_reference IS NULL
    OR pg_catalog.length(pg_catalog.btrim(cod_collection_reference)) BETWEEN 1 AND 128
  );

COMMENT ON COLUMN public.orders.cod_collected_at IS
  'Timestamp when COD cash collection was recorded (separate from delivery).';
COMMENT ON COLUMN public.orders.cod_collection_reference IS
  'Optional trimmed remittance/receipt reference (1-128 chars) recorded on COD cash collection.';
COMMENT ON COLUMN public.orders.cod_collected_by_actor_ref IS
  'Immutable non-FK UUID snapshot of the administrator who recorded COD cash collection.';

-- ------------------------------------------------------------------------------
-- 3. WIDEN AUDIT ROLE & ACTION CHECK CONSTRAINTS (NO HISTORICAL BACKFILL)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_con record;
BEGIN
  -- 3a. public.payment_admin_audit_log.actor_role -> add 'super_admin'
  FOR v_con IN
    SELECT con.conname
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.payment_admin_audit_log'::regclass
      AND con.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%actor_role%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.payment_admin_audit_log DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.payment_admin_audit_log
    ADD CONSTRAINT payment_admin_audit_log_actor_role_check CHECK (
      actor_role IN ('admin', 'super_admin', 'service_role', 'webhook', 'system')
    );

  -- 3b. public.payment_admin_audit_log.action -> preserve all 17 + add 'cod_order_placed', 'cod_cash_collected'
  FOR v_con IN
    SELECT con.conname
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.payment_admin_audit_log'::regclass
      AND con.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%action%'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%capture_recorded%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.payment_admin_audit_log DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.payment_admin_audit_log
    ADD CONSTRAINT payment_admin_audit_log_action_check CHECK (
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
        'manual_reconcile',
        'cod_order_placed',
        'cod_cash_collected'
      )
    );

  -- 3c. public.order_stock_movements.actor_role -> add 'super_admin'
  FOR v_con IN
    SELECT con.conname
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.order_stock_movements'::regclass
      AND con.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%actor_role%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.order_stock_movements DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.order_stock_movements
    ADD CONSTRAINT order_stock_movements_actor_role_check CHECK (
      actor_role IN ('admin', 'super_admin', 'service_role', 'webhook', 'system')
    );

  -- 3d. public.provider_reconciliation_runs.actor_role -> add 'super_admin'
  FOR v_con IN
    SELECT con.conname
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.provider_reconciliation_runs'::regclass
      AND con.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%actor_role%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.provider_reconciliation_runs DROP CONSTRAINT %I', v_con.conname);
  END LOOP;

  ALTER TABLE public.provider_reconciliation_runs
    ADD CONSTRAINT provider_reconciliation_runs_actor_role_check CHECK (
      actor_role IN ('admin', 'super_admin', 'service_role', 'system')
    );
END $$;

-- ------------------------------------------------------------------------------
-- 4. PARTIAL UNIQUE INDEX ON public.order_items (order_id, product_id)
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX idx_order_items_order_product_unique
  ON public.order_items (order_id, product_id)
  WHERE product_id IS NOT NULL;

-- ------------------------------------------------------------------------------
-- 5. CONCURRENCY-SAFE PRODUCT DELETION GUARD TRIGGER
-- ------------------------------------------------------------------------------
-- PostgreSQL DELETE holds an exclusive row lock on the target products row,
-- serializing against concurrent FOR UPDATE checks in checkout/fulfillment RPCs.
-- Physical DELETE is blocked whenever any order_items, order_stock_movements,
-- or inventory_audit_log row references the product; deactivate via is_active = false.
CREATE FUNCTION public.guard_products_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.order_items oi
    WHERE oi.product_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'PRODUCT_IN_USE: Product "%" cannot be deleted because it appears in order history. Deactivate it (is_active = false) instead.',
      OLD.name
      USING ERRCODE = '23503';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.order_stock_movements m
    WHERE m.product_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'PRODUCT_IN_USE: Product "%" cannot be deleted because stock movement audit records reference it. Deactivate it (is_active = false) instead.',
      OLD.name
      USING ERRCODE = '23503';
  END IF;

  IF pg_catalog.to_regclass('public.inventory_audit_log') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.inventory_audit_log l
      WHERE l.product_id = OLD.id
    ) THEN
      RAISE EXCEPTION 'PRODUCT_IN_USE: Product "%" cannot be deleted because inventory audit history references it. Deactivate it (is_active = false) instead.',
        OLD.name
        USING ERRCODE = '23503';
    END IF;
  END IF;

  RETURN OLD;
END;
$$;

CREATE TRIGGER trg_products_guard_delete
  BEFORE DELETE ON public.products
  FOR EACH ROW EXECUTE FUNCTION public.guard_products_delete();

-- ------------------------------------------------------------------------------
-- 6. NEW OPTION A COD ORDER PLACEMENT RPC (ATOMIC DEDUCTION, NO payment_attempts)
-- ------------------------------------------------------------------------------
CREATE FUNCTION public.place_cod_order_idempotent(
  p_user_id uuid,
  p_idempotency_key text,
  p_request_fingerprint text,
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
  v_existing public.orders%ROWTYPE;
  v_existing_payment_id uuid;
  v_elem pg_catalog.jsonb;
  v_prod_id uuid;
  v_qty integer;
  v_item_count integer;
  v_items_agg pg_catalog.jsonb := '{}'::pg_catalog.jsonb;
  v_current_qty integer;
  v_distinct_count integer := 0;
  v_locked_count integer := 0;
  v_agg record;
  v_prod public.products%ROWTYPE;
  v_subtotal numeric := 0;
  v_shipping numeric := 0;
  v_total numeric := 0;
  v_total_paise bigint;
  v_order_id uuid;
  v_order_number text;
  v_payment_id uuid;
  v_try integer;
  v_con_name text;
  v_pincode text;
  v_phone_digits text;
  v_order_items_buf pg_catalog.jsonb := '[]'::pg_catalog.jsonb;
  v_new_stock integer;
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

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'INVALID_ITEMS: Items must be a non-empty JSON array.'
      USING ERRCODE = '22023';
  END IF;

  v_item_count := pg_catalog.jsonb_array_length(p_items);
  IF v_item_count < 1 OR v_item_count > 50 THEN
    RAISE EXCEPTION 'INVALID_ITEMS: Order must contain 1 to 50 line items.'
      USING ERRCODE = '22023';
  END IF;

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

  -- Aggregate duplicate product_id lines BEFORE validation, stock checks, and insertion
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

  -- Serialize idempotent COD placement per (user_id, idempotency_key)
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

    SELECT p.id INTO v_existing_payment_id
    FROM public.payments p
    WHERE p.order_id = v_existing.id;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'replayed',
      'idempotent_replay', true,
      'order_id', v_existing.id,
      'order_number', v_existing.order_number,
      'order_status', v_existing.status,
      'payment_state', v_existing.payment_state,
      'total_paise', pg_catalog.round(v_existing.total * 100)::bigint,
      'payment_id', v_existing_payment_id
    );
  END IF;

  SELECT pg_catalog.count(*) INTO v_distinct_count
  FROM pg_catalog.jsonb_object_keys(v_items_agg);

  -- Lock ALL distinct products in deterministic ascending product_id order and validate BEFORE any write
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
      RAISE EXCEPTION 'INSUFFICIENT_STOCK: Product % has insufficient stock (available %, requested %).',
        v_prod.name, v_prod.stock, v_agg.qty
        USING ERRCODE = '23514';
    END IF;

    v_locked_count := v_locked_count + 1;
    v_subtotal := v_subtotal + pg_catalog.round(v_prod.price * v_agg.qty, 2);
    v_order_items_buf := v_order_items_buf || pg_catalog.jsonb_build_object(
      'product_id', v_prod.id,
      'product_slug', v_prod.slug,
      'product_name', v_prod.name,
      'product_image', v_prod.image_url,
      'quantity', v_agg.qty,
      'price', v_prod.price,
      'total', pg_catalog.round(v_prod.price * v_agg.qty, 2),
      'prev_stock', v_prod.stock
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
        'processing',
        'cod_pending',
        v_subtotal,
        0,
        v_shipping,
        v_total,
        p_shipping_address,
        NULL,
        COALESCE(NULLIF(pg_catalog.btrim(p_notes), ''), 'Payment: COD'),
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

  -- Exactly one order_items row per distinct product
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

  -- Deduct stock atomically and record immutable order_stock_movements (products already locked ASC)
  FOR v_elem IN SELECT * FROM pg_catalog.jsonb_array_elements(v_order_items_buf) LOOP
    v_prod_id := (v_elem->>'product_id')::uuid;
    v_qty := (v_elem->>'quantity')::integer;
    v_new_stock := (v_elem->>'prev_stock')::integer - v_qty;

    UPDATE public.products
    SET stock = v_new_stock
    WHERE id = v_prod_id;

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
      v_order_id,
      NULL,
      v_prod_id,
      v_elem->>'product_slug',
      v_elem->>'product_name',
      'order_fulfillment_deduction',
      -v_qty,
      (v_elem->>'prev_stock')::integer,
      v_new_stock,
      NULL,
      'service_role'
    );
  END LOOP;

  -- Insert exactly one COD payment row (NO payment_attempts row for COD)
  INSERT INTO public.payments (
    order_id,
    amount,
    method,
    status,
    transaction_id,
    gateway_response
  )
  VALUES (
    v_order_id,
    v_total,
    'cod',
    'pending',
    'COD',
    NULL
  )
  RETURNING id INTO v_payment_id;

  INSERT INTO public.order_tracking (order_id, status, description)
  VALUES (v_order_id, 'confirmed', 'COD order placed and confirmed');

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id,
    actor_role,
    action,
    order_id,
    new_state,
    reason
  )
  VALUES (
    NULL,
    'service_role',
    'cod_order_placed',
    v_order_id,
    pg_catalog.jsonb_build_object(
      'order_status', 'processing',
      'payment_state', 'cod_pending',
      'payment_id', v_payment_id,
      'payment_method', 'cod',
      'payment_status', 'pending',
      'total_paise', v_total_paise,
      'distinct_products', v_distinct_count
    ),
    'COD order placed atomically with stock deduction and pending payment record'
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'created',
    'idempotent_replay', false,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'order_status', 'processing',
    'payment_state', 'cod_pending',
    'total_paise', v_total_paise,
    'payment_id', v_payment_id
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 7. NEW SEPARATE COD CASH COLLECTION RPC (NEVER MODIFIES orders.status)
-- ------------------------------------------------------------------------------
CREATE FUNCTION public.record_cod_cash_collected(
  p_order_id uuid,
  p_actor_user_id uuid,
  p_collection_reference text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_effective_role text;
  v_clean_ref text;
  v_clean_notes text;
  v_order public.orders%ROWTYPE;
  v_payment public.payments%ROWTYPE;
  v_collected_ts timestamptz;
BEGIN
  PERFORM public.require_service_role_and_read_committed();
  v_effective_role := public.assert_active_payment_admin(p_actor_user_id);

  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'ORDER_ID_REQUIRED: Order ID is required.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_ref := NULLIF(pg_catalog.btrim(COALESCE(p_collection_reference, '')), '');
  IF v_clean_ref IS NOT NULL AND pg_catalog.length(v_clean_ref) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'INVALID_COLLECTION_REFERENCE: Reference must be 1-128 characters.'
      USING ERRCODE = '22023';
  END IF;

  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
  IF v_clean_notes IS NOT NULL AND pg_catalog.length(v_clean_notes) > 500 THEN
    RAISE EXCEPTION 'INVALID_NOTES: Notes must be 500 characters or fewer.'
      USING ERRCODE = '22023';
  END IF;

  -- Canonical global lock order
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND: Order % not found.', p_order_id
      USING ERRCODE = 'P0002';
  END IF;

  PERFORM 1 FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  PERFORM 1 FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE order_id = p_order_id FOR UPDATE;

  IF v_order.status = 'cancelled' OR v_order.status IN ('failed_stock', 'failed_coupon', 'failed_order_items') THEN
    RAISE EXCEPTION 'ORDER_NOT_COLLECTABLE: Cancelled or failed order (%) cannot record COD collection.', v_order.status
      USING ERRCODE = '23514';
  END IF;

  IF v_payment.id IS NULL OR pg_catalog.lower(COALESCE(v_payment.method, '')) <> 'cod' THEN
    RAISE EXCEPTION 'NOT_COD_ORDER: Order % does not have a matching COD payment record.', p_order_id
      USING ERRCODE = '22023';
  END IF;

  -- Idempotent replay if already collected
  IF v_order.payment_state = 'cod_collected' AND v_payment.status = 'completed' THEN
    IF v_clean_ref IS NOT NULL
       AND v_order.cod_collection_reference IS NOT NULL
       AND v_order.cod_collection_reference <> v_clean_ref THEN
      RAISE EXCEPTION 'COLLECTION_REFERENCE_CONFLICT: Stored cod_collection_reference conflicts with incoming reference.'
        USING ERRCODE = '23505';
    END IF;

    IF v_clean_ref IS NOT NULL AND v_order.cod_collection_reference IS NULL THEN
      UPDATE public.orders
      SET cod_collection_reference = v_clean_ref
      WHERE id = p_order_id;
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'success', true,
      'outcome', 'already_collected',
      'idempotent_replay', true,
      'order_id', v_order.id,
      'order_status', v_order.status,
      'payment_state', v_order.payment_state,
      'payment_status', v_payment.status,
      'cod_collected_at', v_order.cod_collected_at,
      'cod_collection_reference', COALESCE(v_order.cod_collection_reference, v_clean_ref)
    );
  END IF;

  IF v_order.status <> 'delivered' THEN
    RAISE EXCEPTION 'ORDER_NOT_DELIVERED: Standalone COD collection requires delivered status (got %). Use delivered transition with p_cod_cash_collected = true if collecting at delivery.',
      v_order.status
      USING ERRCODE = '23514';
  END IF;

  IF v_order.payment_state <> 'cod_pending' OR v_payment.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'INVALID_COD_PAYMENT_STATE: Expected cod_pending/pending, got %/%.',
      v_order.payment_state, v_payment.status
      USING ERRCODE = '23514';
  END IF;

  IF v_payment.amount IS DISTINCT FROM v_order.total THEN
    RAISE EXCEPTION 'COD_AMOUNT_MISMATCH: Payment amount (%) does not match order total (%).',
      v_payment.amount, v_order.total
      USING ERRCODE = '23514';
  END IF;

  v_collected_ts := pg_catalog.now();

  -- Never modify orders.status (stays 'delivered'); never insert duplicate payment or Delivered tracking row
  UPDATE public.orders
  SET payment_state = 'cod_collected',
      cod_collected_at = v_collected_ts,
      cod_collection_reference = v_clean_ref,
      cod_collected_by_actor_ref = p_actor_user_id
  WHERE id = p_order_id;

  UPDATE public.payments
  SET status = 'completed'
  WHERE id = v_payment.id;

  INSERT INTO public.payment_admin_audit_log (
    actor_user_id,
    actor_role,
    action,
    order_id,
    previous_state,
    new_state,
    reason
  )
  VALUES (
    p_actor_user_id,
    v_effective_role,
    'cod_cash_collected',
    p_order_id,
    pg_catalog.jsonb_build_object(
      'order_status', v_order.status,
      'payment_state', 'cod_pending',
      'payment_status', 'pending'
    ),
    pg_catalog.jsonb_build_object(
      'order_status', v_order.status,
      'payment_state', 'cod_collected',
      'payment_status', 'completed',
      'cod_collected_at', v_collected_ts,
      'cod_collection_reference', v_clean_ref,
      'cod_collected_by_actor_ref', p_actor_user_id,
      'effective_role', v_effective_role
    ),
    COALESCE(v_clean_notes, 'COD cash collection recorded')
  );

  RETURN pg_catalog.jsonb_build_object(
    'success', true,
    'outcome', 'collected',
    'idempotent_replay', false,
    'order_id', v_order.id,
    'order_status', v_order.status,
    'payment_state', 'cod_collected',
    'payment_status', 'completed',
    'cod_collected_at', v_collected_ts,
    'cod_collection_reference', v_clean_ref,
    'effective_role', v_effective_role
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 8. UPDATED C-2 FUNCTIONS (EFFECTIVE-ROLE ATTRIBUTION & COD COMPATIBILITY)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.internal_fulfill_order_locked(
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
    WHEN p_actor_user_id IS NOT NULL THEN
      CASE WHEN p_effective_role IN ('admin', 'super_admin') THEN p_effective_role ELSE public.assert_active_payment_admin(p_actor_user_id) END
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

CREATE OR REPLACE FUNCTION public.create_order_draft_idempotent(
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
  IF v_provider = 'cod' THEN
    RAISE EXCEPTION 'USE_COD_RPC: Cash on Delivery orders must use public.place_cod_order_idempotent().'
      USING ERRCODE = '22023';
  END IF;
  IF v_provider <> 'razorpay' THEN
    RAISE EXCEPTION 'INVALID_PAYMENT_PROVIDER: Must be razorpay.'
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

CREATE OR REPLACE FUNCTION public.fulfill_captured_order(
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
    WHEN p_actor_user_id IS NOT NULL THEN v_effective_role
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

CREATE OR REPLACE FUNCTION public.record_provider_reconciliation_run(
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
    v_actor_role := public.assert_active_payment_admin(p_actor_user_id);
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

CREATE OR REPLACE FUNCTION public.admin_request_refund(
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
    v_effective_role,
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

CREATE OR REPLACE FUNCTION public.admin_approve_refund(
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
    v_effective_role,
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

CREATE OR REPLACE FUNCTION public.admin_cancel_refund(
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
      v_effective_role,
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

CREATE OR REPLACE FUNCTION public.claim_refund_initiation(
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
    v_effective_role,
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

CREATE OR REPLACE FUNCTION public.record_refund_outcome(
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
    v_audit_role := v_effective_role;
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

CREATE OR REPLACE FUNCTION public.admin_transition_order_status(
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
  v_cod_collected_now boolean := false;
  v_cod_collected_ts timestamptz := NULL;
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

      SELECT
        EXISTS (
          SELECT 1 FROM public.order_tracking ot
          WHERE ot.order_id = p_order_id
            AND pg_catalog.lower(pg_catalog.btrim(ot.status)) = 'confirmed'
            AND ot.description = 'COD order placed and confirmed'
        ),
        EXISTS (
          SELECT 1 FROM public.order_tracking ot
          WHERE ot.order_id = p_order_id
            AND pg_catalog.lower(pg_catalog.btrim(ot.status)) = 'confirmed'
            AND ot.description = 'Order placed and confirmed'
        )
      INTO v_has_c2_tracking, v_has_legacy_tracking;

      IF v_payment.id IS NULL
         OR pg_catalog.lower(COALESCE(v_payment.method, '')) <> 'cod'
         OR v_payment.status IS DISTINCT FROM 'pending'
         OR NOT (v_has_c2_tracking OR v_has_legacy_tracking) THEN
        RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Exact COD payment (pending) and confirmed fulfillment tracking are required before cancellation.'
          USING ERRCODE = '23514';
      END IF;

      SELECT pg_catalog.count(*) INTO v_deduction_count
      FROM public.order_stock_movements m
      WHERE m.order_id = p_order_id
        AND m.movement_type = 'order_fulfillment_deduction';

      IF p_restock_items THEN
        IF EXISTS (
          SELECT 1 FROM public.order_stock_movements m
          WHERE m.order_id = p_order_id AND m.movement_type = 'order_cancel_restock'
        ) THEN
          RAISE EXCEPTION 'ALREADY_RESTOCKED: Cancellation restock movements already exist for this order.'
            USING ERRCODE = '23505';
        END IF;

        IF v_deduction_count > 0 THEN
          -- Option A COD order: enforce exact 1-to-1 parity between order_items and
          -- recorded order_stock_movements (payment_attempt_id IS NULL). Fail closed on
          -- any missing/deleted product; never silently skip.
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
            RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Order items are empty or contain null/invalid product_id or quantity.'
              USING ERRCODE = '23514';
          END IF;

          SELECT pg_catalog.count(*)::integer
          INTO v_invalid_deductions
          FROM public.order_stock_movements m
          WHERE m.order_id = p_order_id
            AND m.movement_type = 'order_fulfillment_deduction'
            AND (
              m.payment_attempt_id IS NOT NULL
              OR m.product_id IS NULL
              OR m.delta >= 0
              OR m.new_stock <> m.previous_stock + m.delta
            );

          IF v_invalid_deductions > 0 THEN
            RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Found % invalid COD deduction movement(s).',
              v_invalid_deductions
              USING ERRCODE = '23514';
          END IF;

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
              AND m.payment_attempt_id IS NULL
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
            RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: COD deduction evidence does not match order_items exactly (% mismatched product(s)).',
              v_mismatch_count
              USING ERRCODE = '23514';
          END IF;

          FOR v_prod IN
            SELECT p.*
            FROM public.products p
            WHERE p.id IN (
              SELECT m.product_id
              FROM public.order_stock_movements m
              WHERE m.order_id = p_order_id
                AND m.movement_type = 'order_fulfillment_deduction'
                AND m.payment_attempt_id IS NULL
            )
            ORDER BY p.id ASC
            FOR UPDATE
          LOOP
            v_locked_products := v_locked_products + 1;
          END LOOP;

          IF v_locked_products <> v_expected_product_count THEN
            RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: One or more ordered products are missing/deleted and cannot be restocked automatically (locked %, expected %).',
              v_locked_products, v_expected_product_count
              USING ERRCODE = '23514';
          END IF;

          SELECT pg_catalog.count(*)::integer
          INTO v_overflow_count
          FROM public.order_stock_movements m
          JOIN public.products p ON p.id = m.product_id
          WHERE m.order_id = p_order_id
            AND m.movement_type = 'order_fulfillment_deduction'
            AND m.payment_attempt_id IS NULL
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
              AND m.payment_attempt_id IS NULL
            ORDER BY m.product_id ASC
          LOOP
            SELECT * INTO v_prod FROM public.products WHERE id = v_item.product_id;
            UPDATE public.products SET stock = v_prod.stock + v_item.qty WHERE id = v_prod.id;

            INSERT INTO public.order_stock_movements (
              order_id, payment_attempt_id, product_id, product_slug, product_name,
              movement_type, delta, previous_stock, new_stock, actor_user_id, actor_role
            )
            VALUES (
              p_order_id, NULL, v_prod.id, v_prod.slug, v_prod.name,
              'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, v_effective_role
            );
            v_restocked := true;
          END LOOP;
        ELSIF NOT v_has_c2_tracking AND v_has_legacy_tracking THEN
          -- Legacy process_order_payment COD order (no deduction movement rows).
          -- Fail closed on any missing/deleted product; never silently skip.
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
            RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Legacy COD order contains empty or missing/deleted product line items; cannot restock automatically.'
              USING ERRCODE = '23514';
          END IF;

          FOR v_prod IN
            SELECT p.*
            FROM public.products p
            WHERE p.id IN (
              SELECT DISTINCT oi.product_id
              FROM public.order_items oi
              WHERE oi.order_id = p_order_id
            )
            ORDER BY p.id ASC
            FOR UPDATE
          LOOP
            v_locked_products := v_locked_products + 1;
          END LOOP;

          IF v_locked_products <> v_expected_product_count THEN
            RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: One or more products in legacy COD order no longer exist (locked %, expected %).',
              v_locked_products, v_expected_product_count
              USING ERRCODE = '23514';
          END IF;

          SELECT pg_catalog.count(*)::integer
          INTO v_overflow_count
          FROM (
            SELECT oi.product_id, pg_catalog.sum(oi.quantity)::bigint AS qty
            FROM public.order_items oi
            WHERE oi.order_id = p_order_id
            GROUP BY oi.product_id
          ) agg
          JOIN public.products p ON p.id = agg.product_id
          WHERE agg.qty <= 0
             OR agg.qty > 2147483647
             OR (p.stock::bigint + agg.qty) > 2147483647;

          IF v_overflow_count > 0 THEN
            RAISE EXCEPTION 'STOCK_OVERFLOW: Legacy COD restock quantity exceeds 32-bit stock maximum for % product(s).',
              v_overflow_count
              USING ERRCODE = '22003';
          END IF;

          FOR v_item IN
            SELECT oi.product_id, pg_catalog.sum(oi.quantity)::integer AS qty
            FROM public.order_items oi
            WHERE oi.order_id = p_order_id
            GROUP BY oi.product_id
            ORDER BY oi.product_id ASC
          LOOP
            SELECT * INTO v_prod FROM public.products WHERE id = v_item.product_id;
            UPDATE public.products SET stock = v_prod.stock + v_item.qty WHERE id = v_prod.id;

            INSERT INTO public.order_stock_movements (
              order_id, product_id, product_slug, product_name,
              movement_type, delta, previous_stock, new_stock, actor_user_id, actor_role
            )
            VALUES (
              p_order_id, v_prod.id, v_prod.slug, v_prod.name,
              'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, v_effective_role
            );
            v_restocked := true;
          END LOOP;
        ELSE
          RAISE EXCEPTION 'COD_DEDUCTION_UNVERIFIED: Option A COD order is missing expected deduction movements.'
            USING ERRCODE = '23514';
        END IF;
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
              'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, v_effective_role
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
              'order_cancel_restock', v_item.qty, v_prod.stock, v_prod.stock + v_item.qty, p_actor_user_id, v_effective_role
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
      IF v_payment.id IS NULL
         OR pg_catalog.lower(COALESCE(v_payment.method, '')) <> 'cod'
         OR v_payment.status IS DISTINCT FROM 'pending'
         OR v_payment.amount IS DISTINCT FROM v_order.total THEN
        RAISE EXCEPTION 'COD_PAYMENT_INVALID: Matching pending COD payment row matching order total is required to mark cash collected at delivery.'
          USING ERRCODE = '23514';
      END IF;

      UPDATE public.payments
      SET status = 'completed'
      WHERE id = v_payment.id;

      v_new_payment_state := 'cod_collected';
      v_cod_collected_now := true;
      v_cod_collected_ts := pg_catalog.now();
    END IF;
  END IF;

  UPDATE public.orders
  SET status = v_target,
      payment_state = v_new_payment_state,
      review_reason = CASE WHEN v_target = 'cancelled' THEN NULL ELSE review_reason END,
      cod_collected_at = CASE WHEN v_cod_collected_now THEN v_cod_collected_ts ELSE cod_collected_at END,
      cod_collected_by_actor_ref = CASE WHEN v_cod_collected_now THEN p_actor_user_id ELSE cod_collected_by_actor_ref END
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
    v_effective_role,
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
      'payments_status_after', CASE WHEN v_cod_collected_now THEN 'completed' ELSE v_payment.status END,
      'cod_collected_at', v_cod_collected_ts,
      'effective_role', v_effective_role
    ),
    COALESCE(NULLIF(pg_catalog.btrim(p_description), ''), 'Guarded admin order status transition to ' || v_target)
  );

  IF v_cod_collected_now THEN
    INSERT INTO public.payment_admin_audit_log (
      actor_user_id, actor_role, action, order_id, previous_state, new_state, reason
    )
    VALUES (
      p_actor_user_id,
      v_effective_role,
      'cod_cash_collected',
      p_order_id,
      pg_catalog.jsonb_build_object(
        'order_status', v_order.status,
        'payment_state', 'cod_pending',
        'payment_status', 'pending'
      ),
      pg_catalog.jsonb_build_object(
        'order_status', 'delivered',
        'payment_state', 'cod_collected',
        'payment_status', 'completed',
        'cod_collected_at', v_cod_collected_ts,
        'cod_collected_by_actor_ref', p_actor_user_id,
        'effective_role', v_effective_role
      ),
      'COD cash collected at delivery'
    );
  END IF;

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

CREATE OR REPLACE FUNCTION public.admin_resolve_manual_review(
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
    v_effective_role,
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
-- 9. OWNERSHIP & LEAST-PRIVILEGE EXECUTE GRANTS
-- ------------------------------------------------------------------------------
ALTER FUNCTION public.guard_products_delete() OWNER TO postgres;
ALTER FUNCTION public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,pg_catalog.jsonb) OWNER TO postgres;
ALTER FUNCTION public.place_cod_order_idempotent(uuid,text,text,pg_catalog.jsonb,pg_catalog.jsonb,text,text) OWNER TO postgres;
ALTER FUNCTION public.record_cod_cash_collected(uuid,uuid,text,text) OWNER TO postgres;
ALTER FUNCTION public.create_order_draft_idempotent(uuid,text,text,text,pg_catalog.jsonb,pg_catalog.jsonb,text,text) OWNER TO postgres;
ALTER FUNCTION public.fulfill_captured_order(uuid,uuid,uuid) OWNER TO postgres;
ALTER FUNCTION public.record_provider_reconciliation_run(uuid,uuid,uuid,text,text,text,integer,integer,integer,integer,pg_catalog.jsonb,timestamptz,uuid) OWNER TO postgres;
ALTER FUNCTION public.admin_request_refund(uuid,uuid,text,text,text,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.admin_approve_refund(uuid,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.admin_cancel_refund(uuid,text,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.claim_refund_initiation(uuid,text,uuid) OWNER TO postgres;
ALTER FUNCTION public.record_refund_outcome(uuid,text,text,uuid,text,text,text,uuid) OWNER TO postgres;
ALTER FUNCTION public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean) OWNER TO postgres;
ALTER FUNCTION public.admin_resolve_manual_review(uuid,uuid,uuid,text) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.guard_products_delete() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.internal_fulfill_order_locked(uuid,uuid,uuid,text,text,uuid,pg_catalog.jsonb) FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.place_cod_order_idempotent(uuid,text,text,jsonb,jsonb,text,text)',
    'public.record_cod_cash_collected(uuid,uuid,text,text)',
    'public.create_order_draft_idempotent(uuid,text,text,text,jsonb,jsonb,text,text)',
    'public.fulfill_captured_order(uuid,uuid,uuid)',
    'public.record_provider_reconciliation_run(uuid,uuid,uuid,text,text,text,integer,integer,integer,integer,jsonb,timestamptz,uuid)',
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
-- 10. POST-MIGRATION FAIL-CLOSED ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_sig text;
  v_oid oid;
  v_ok boolean;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
    WHERE ns.nspname = 'public'
      AND idx.relname = 'idx_order_items_order_product_unique'
      AND i.indisunique
      AND i.indisvalid
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: idx_order_items_order_product_unique missing or invalid.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.products'::regclass
      AND t.tgname = 'trg_products_guard_delete'
      AND NOT t.tgisinternal
      AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: trg_products_guard_delete missing or disabled.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.payment_admin_audit_log'::regclass
      AND con.conname = 'payment_admin_audit_log_actor_role_check'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%super_admin%'
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: payment_admin_audit_log_actor_role_check missing super_admin.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.payment_admin_audit_log'::regclass
      AND con.conname = 'payment_admin_audit_log_action_check'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%cod_order_placed%'
      AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%cod_cash_collected%'
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: payment_admin_audit_log_action_check missing COD actions.';
  END IF;

  FOREACH v_sig IN ARRAY ARRAY[
    'public.place_cod_order_idempotent(uuid,text,text,jsonb,jsonb,text,text)',
    'public.record_cod_cash_collected(uuid,uuid,text,text)',
    'public.admin_transition_order_status(uuid,text,uuid,text,text,boolean,boolean)'
  ] LOOP
    v_oid := pg_catalog.to_regprocedure(v_sig);
    SELECT (
      p.prosecdef
      AND pg_catalog.pg_get_userbyid(p.proowner) = 'postgres'
      AND EXISTS (
        SELECT 1 FROM pg_catalog.unnest(COALESCE(p.proconfig, ARRAY[]::text[])) cfg
        WHERE cfg IN ('search_path=""', 'search_path=')
      )
    )
    INTO v_ok
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_oid;

    IF NOT COALESCE(v_ok, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Function % failed SECURITY DEFINER / owner / empty search_path check.', v_sig;
    END IF;

    IF pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Function % failed service_role-only EXECUTE check.', v_sig;
    END IF;
  END LOOP;
END $$;

COMMIT;
