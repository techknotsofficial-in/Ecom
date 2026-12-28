-- ==============================================================================
-- PHASE 4G.5 STAGE 2: INVENTORY STOCK ADJUSTMENT, COLUMN LOCKDOWN & AUDIT LOG
-- Target Environment: Staging Supabase (xhvvhgixuzyukqzmagpo) ONLY
-- Production (bcynbivxbunlbpmxumjq): STRICTLY DO NOT EXECUTE
-- Audit Scope: Records manual Admin / Super Admin stock adjustments executed via
--   public.adjust_product_stock() ONLY. Checkout deductions via
--   public.process_order_payment(), initial product INSERTs, and product DELETEs
--   are unchanged and are NOT logged to public.inventory_audit_log.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_has_bypass boolean;
  v_missing_cols integer;
  v_stock_type text;
  v_stock_notnull boolean;
  v_bad_stock_rows bigint;
  v_products_rls boolean;
  v_has_public_select boolean;
  v_has_admin_all boolean;
  v_unexpected_write_policies integer;
  v_unexpected_select_policies integer;
  v_conflict_count integer;
  v_conflicting_stock_chk boolean;
BEGIN
  -- 1a. Verify postgres role can write to FORCE ROW LEVEL SECURITY tables
  SELECT (r.rolsuper OR r.rolbypassrls)
  INTO v_has_bypass
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = 'postgres';

  IF NOT COALESCE(v_has_bypass, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Role postgres lacks rolsuper/rolbypassrls required for FORCE ROW LEVEL SECURITY internal writes.';
  END IF;

  -- 1b. Verify required columns on public.products and public.profiles
  SELECT pg_catalog.count(*) INTO v_missing_cols
  FROM (VALUES
    ('products', 'id'), ('products', 'slug'), ('products', 'name'),
    ('products', 'description'), ('products', 'price'), ('products', 'original_price'),
    ('products', 'category_id'), ('products', 'image_url'), ('products', 'stock'),
    ('products', 'is_active'), ('products', 'is_featured'), ('products', 'badge'),
    ('profiles', 'user_id'), ('profiles', 'full_name')
  ) AS req(tbl, col)
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = req.tbl
      AND c.column_name = req.col
  );

  IF v_missing_cols > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Missing % required column(s) on public.products or public.profiles.', v_missing_cols;
  END IF;

  -- 1c. Verify public.products.stock data type, NOT NULL constraint, and zero corrupt rows
  SELECT pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull
  INTO v_stock_type, v_stock_notnull
  FROM pg_catalog.pg_attribute a
  WHERE a.attrelid = 'public.products'::regclass
    AND a.attname = 'stock'
    AND NOT a.attisdropped;

  IF v_stock_type IS DISTINCT FROM 'integer' OR NOT COALESCE(v_stock_notnull, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: public.products.stock must be integer NOT NULL (found type=%, notnull=%).',
      v_stock_type, v_stock_notnull;
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_bad_stock_rows
  FROM public.products
  WHERE stock IS NULL OR stock < 0;

  IF v_bad_stock_rows > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % product(s) with NULL or negative stock. Remediate manually before migrating.',
      v_bad_stock_rows;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.products'::regclass
      AND con.conname = 'chk_products_stock_nonnegative'
      AND (
        con.contype <> 'c'
        OR NOT con.convalidated
        OR pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.pg_get_constraintdef(con.oid)), '\s+', '', 'g')
           !~ '^check\(\(?(stock>=0|0<=stock)\)?\)$'
      )
  ) INTO v_conflicting_stock_chk;

  IF v_conflicting_stock_chk THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Constraint chk_products_stock_nonnegative exists with an unexpected definition.';
  END IF;

  -- 1d. Verify public.has_role(uuid, public.app_role)
  IF pg_catalog.to_regprocedure('public.has_role(uuid,public.app_role)') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Required function public.has_role(uuid, public.app_role) not found.';
  END IF;

  -- 1e. Verify public.products RLS enabled and exact policy semantics
  SELECT c.relrowsecurity
  INTO v_products_rls
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'products';

  IF NOT COALESCE(v_products_rls, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Row Level Security is not enabled on public.products.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'products'
      AND p.permissive = 'PERMISSIVE'
      AND p.cmd = 'SELECT'
      AND (p.roles = ARRAY['public']::name[] OR p.roles = ARRAY['anon']::name[] OR p.roles @> ARRAY['anon', 'authenticated']::name[])
      AND pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(p.qual, '')), '\s+', '', 'g') IN ('true', '(true)')
      AND p.with_check IS NULL
  ) INTO v_has_public_select;

  IF NOT v_has_public_select THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected public/anon permissive SELECT USING (true) policy on public.products not found.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'products'
      AND p.permissive = 'PERMISSIVE'
      AND p.cmd = 'ALL'
      AND p.roles = ARRAY['authenticated']::name[]
      AND pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(p.qual, '')), '\s+', '', 'g')
          ~ '^(public\.)?has_role\(\(?((select)?auth\.uid\(\))\)?,''admin''::(public\.)?app_role\)$'
      AND (
        p.with_check IS NULL
        OR pg_catalog.regexp_replace(pg_catalog.lower(p.with_check), '\s+', '', 'g')
           ~ '^(public\.)?has_role\(\(?((select)?auth\.uid\(\))\)?,''admin''::(public\.)?app_role\)$'
      )
  ) INTO v_has_admin_all;

  IF NOT v_has_admin_all THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected authenticated-only Admin has_role(auth.uid(), admin) ALL policy on public.products not found.';
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_unexpected_write_policies
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'products'
    AND p.permissive = 'PERMISSIVE'
    AND p.cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
    AND NOT (
      p.cmd = 'ALL'
      AND p.roles = ARRAY['authenticated']::name[]
      AND pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(p.qual, '')), '\s+', '', 'g')
          ~ '^(public\.)?has_role\(\(?((select)?auth\.uid\(\))\)?,''admin''::(public\.)?app_role\)$'
      AND (
        p.with_check IS NULL
        OR pg_catalog.regexp_replace(pg_catalog.lower(p.with_check), '\s+', '', 'g')
           ~ '^(public\.)?has_role\(\(?((select)?auth\.uid\(\))\)?,''admin''::(public\.)?app_role\)$'
      )
    );

  IF v_unexpected_write_policies > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % unexpected permissive write policy/policies on public.products.',
      v_unexpected_write_policies;
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_unexpected_select_policies
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'products'
    AND p.permissive = 'PERMISSIVE'
    AND p.cmd = 'SELECT'
    AND NOT (
      (p.roles = ARRAY['public']::name[] OR p.roles = ARRAY['anon']::name[] OR p.roles @> ARRAY['anon', 'authenticated']::name[])
      AND pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(p.qual, '')), '\s+', '', 'g') IN ('true', '(true)')
    );

  IF v_unexpected_select_policies > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % unexpected SELECT policy/policies on public.products.',
      v_unexpected_select_policies;
  END IF;

  -- 1f. Fail closed if target objects already exist
  SELECT pg_catalog.count(*) INTO v_conflict_count
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relname IN ('inventory_audit_log', 'inventory_adjustment_requests');

  IF v_conflict_count > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: inventory_audit_log or inventory_adjustment_requests already exists.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'adjust_product_stock'
  ) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: public.adjust_product_stock already exists.';
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. DATABASE-LEVEL NON-NEGATIVE STOCK CONSTRAINT ON public.products
-- ------------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.products'::regclass
      AND con.contype = 'c'
      AND con.convalidated
      AND pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.pg_get_constraintdef(con.oid)), '\s+', '', 'g')
          ~ '^check\(\(?(stock>=0|0<=stock)\)?\)$'
  ) THEN
    ALTER TABLE public.products
      ADD CONSTRAINT chk_products_stock_nonnegative CHECK (stock >= 0);
  END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 3. INVENTORY AUDIT LOG TABLE
-- ------------------------------------------------------------------------------
CREATE TABLE public.inventory_audit_log (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  product_id uuid NULL REFERENCES public.products(id) ON DELETE SET NULL,
  product_slug text NOT NULL,
  product_name text NOT NULL,
  actor_id uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_name text NULL,
  actor_email text NULL,
  adjustment_type text NOT NULL CHECK (adjustment_type IN ('relative', 'absolute')),
  delta integer NOT NULL CHECK (delta <> 0),
  previous_stock integer NOT NULL CHECK (previous_stock >= 0),
  new_stock integer NOT NULL CHECK (new_stock >= 0),
  reason text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(reason)) BETWEEN 3 AND 500),
  idempotency_key text NOT NULL CHECK (
    pg_catalog.length(idempotency_key) BETWEEN 8 AND 128
    AND idempotency_key ~ '^[A-Za-z0-9:_-]+$'
  ),
  request_payload pg_catalog.jsonb NOT NULL,
  metadata pg_catalog.jsonb NOT NULL DEFAULT '{}'::pg_catalog.jsonb,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

COMMENT ON TABLE public.inventory_audit_log IS
  'Immutable audit log of manual Admin/Super Admin stock adjustments via public.adjust_product_stock(). Does not record checkout stock deductions, initial product inserts, or product deletions.';

-- ------------------------------------------------------------------------------
-- 4. IDEMPOTENCY REQUEST LEDGER TABLE (Includes Zero-Delta No-Ops)
-- ------------------------------------------------------------------------------
CREATE TABLE public.inventory_adjustment_requests (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  idempotency_key text NOT NULL CHECK (
    pg_catalog.length(idempotency_key) BETWEEN 8 AND 128
    AND idempotency_key ~ '^[A-Za-z0-9:_-]+$'
  ),
  request_payload pg_catalog.jsonb NOT NULL,
  audit_log_id uuid NULL REFERENCES public.inventory_audit_log(id) ON DELETE SET NULL,
  response_payload pg_catalog.jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

-- ------------------------------------------------------------------------------
-- 5. CONSTRAINTS & INDEXES
-- ------------------------------------------------------------------------------
CREATE UNIQUE INDEX idx_inventory_audit_actor_idempotency
  ON public.inventory_audit_log (actor_id, idempotency_key)
  WHERE actor_id IS NOT NULL;

CREATE INDEX idx_inventory_audit_product_created
  ON public.inventory_audit_log (product_id, created_at DESC, id DESC)
  WHERE product_id IS NOT NULL;

CREATE INDEX idx_inventory_audit_slug_created
  ON public.inventory_audit_log (product_slug, created_at DESC, id DESC);

CREATE INDEX idx_inventory_audit_created
  ON public.inventory_audit_log (created_at DESC, id DESC);

CREATE UNIQUE INDEX idx_inventory_adj_req_actor_key
  ON public.inventory_adjustment_requests (actor_id, idempotency_key);

CREATE INDEX idx_inventory_adj_req_created
  ON public.inventory_adjustment_requests (created_at DESC);

-- ------------------------------------------------------------------------------
-- 6. OWNERSHIP
-- ------------------------------------------------------------------------------
ALTER TABLE public.inventory_audit_log OWNER TO postgres;
ALTER TABLE public.inventory_adjustment_requests OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 7. RLS CONFIGURATION & POLICIES
-- ------------------------------------------------------------------------------
ALTER TABLE public.inventory_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_audit_log FORCE ROW LEVEL SECURITY;

CREATE POLICY "Admins can view inventory audit logs"
  ON public.inventory_audit_log
  FOR SELECT
  TO authenticated
  USING (public.has_role(auth.uid(), 'admin'::public.app_role));

ALTER TABLE public.inventory_adjustment_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_adjustment_requests FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------------------
-- 8. UNIFIED ATOMIC STOCK ADJUSTMENT RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adjust_product_stock(
  p_product_id uuid,
  p_adjustment_type text,
  p_quantity integer,
  p_reason text,
  p_expected_stock integer DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
)
RETURNS pg_catalog.jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id uuid;
  v_clean_type text;
  v_clean_reason text;
  v_clean_idem_key text;
  v_norm_expected_stock integer;
  v_canonical_payload pg_catalog.jsonb;
  v_existing_payload pg_catalog.jsonb;
  v_existing_response pg_catalog.jsonb;
  v_product record;
  v_prev_stock integer;
  v_new_stock_bigint bigint;
  v_delta_bigint bigint;
  v_new_stock integer;
  v_delta integer;
  v_actor_email text;
  v_actor_name text;
  v_audit_id uuid;
  v_response pg_catalog.jsonb;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation')
     IS DISTINCT FROM 'read committed' THEN
    RAISE EXCEPTION
      'UNSUPPORTED_ISOLATION: adjust_product_stock requires READ COMMITTED'
      USING ERRCODE = '0A000';
  END IF;

  v_caller_id := (SELECT auth.uid());
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHENTICATED: Authentication is required'
      USING ERRCODE = '28000';
  END IF;

  IF NOT COALESCE(public.has_role(v_caller_id, 'admin'::public.app_role), false) THEN
    RAISE EXCEPTION 'ACCESS_DENIED: Administrator privileges are required'
      USING ERRCODE = '42501';
  END IF;

  IF p_product_id IS NULL THEN
    RAISE EXCEPTION 'PRODUCT_ID_REQUIRED: Product ID cannot be NULL'
      USING ERRCODE = '22023';
  END IF;

  v_clean_type := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_adjustment_type, '')));
  IF v_clean_type NOT IN ('relative', 'absolute') THEN
    RAISE EXCEPTION 'INVALID_ADJUSTMENT_TYPE: Adjustment type must be relative or absolute'
      USING ERRCODE = '22023';
  END IF;

  v_clean_reason := pg_catalog.btrim(COALESCE(p_reason, ''));
  IF pg_catalog.length(v_clean_reason) < 3 OR pg_catalog.length(v_clean_reason) > 500 THEN
    RAISE EXCEPTION 'INVALID_REASON: Reason must be between 3 and 500 characters'
      USING ERRCODE = '22023';
  END IF;

  v_clean_idem_key := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  IF pg_catalog.length(v_clean_idem_key) < 8
     OR pg_catalog.length(v_clean_idem_key) > 128
     OR v_clean_idem_key !~ '^[A-Za-z0-9:_-]+$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY: Valid idempotency key (8-128 safe characters or UUID) is required'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_type = 'relative' THEN
    IF p_quantity IS NULL OR p_quantity = 0 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY: Relative adjustment quantity must be a non-zero integer'
        USING ERRCODE = '22023';
    END IF;
    v_norm_expected_stock := NULL;
  ELSE
    IF p_quantity IS NULL OR p_quantity < 0 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY: Absolute target stock must be a non-negative integer'
        USING ERRCODE = '22023';
    END IF;

    IF p_expected_stock IS NULL OR p_expected_stock < 0 THEN
      RAISE EXCEPTION 'EXPECTED_STOCK_REQUIRED: Non-negative expected current stock is required for absolute corrections'
        USING ERRCODE = '22023';
    END IF;
    v_norm_expected_stock := p_expected_stock;
  END IF;

  v_canonical_payload := pg_catalog.jsonb_build_object(
    'product_id', p_product_id,
    'adjustment_type', v_clean_type,
    'quantity', p_quantity,
    'reason', v_clean_reason,
    'expected_stock', v_norm_expected_stock
  );

  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtext('public.user_roles.super_admin_mutation_lock')
  );

  IF NOT COALESCE(public.has_role(v_caller_id, 'admin'::public.app_role), false) THEN
    RAISE EXCEPTION 'ACCESS_DENIED: Administrator privileges were revoked'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(v_caller_id::text),
    pg_catalog.hashtext(v_clean_idem_key)
  );

  SELECT r.request_payload, r.response_payload
  INTO v_existing_payload, v_existing_response
  FROM public.inventory_adjustment_requests r
  WHERE r.actor_id = v_caller_id
    AND r.idempotency_key = v_clean_idem_key;

  IF FOUND THEN
    IF v_existing_payload IS DISTINCT FROM v_canonical_payload THEN
      RAISE EXCEPTION 'IDEMPOTENCY_KEY_REUSED: Idempotency key was already used with different request parameters'
        USING ERRCODE = '22023';
    END IF;

    RETURN v_existing_response || pg_catalog.jsonb_build_object('idempotent_replay', true);
  END IF;

  SELECT p.id, p.slug, p.name, p.stock
  INTO v_product
  FROM public.products p
  WHERE p.id = p_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'PRODUCT_NOT_FOUND: Product % does not exist', p_product_id
      USING ERRCODE = 'P0002';
  END IF;

  v_prev_stock := v_product.stock;

  IF v_clean_type = 'relative' THEN
    v_new_stock_bigint := v_prev_stock::bigint + p_quantity::bigint;

    IF v_new_stock_bigint < 0 THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK: Resulting stock (%) cannot be negative (current: %, delta: %)',
        v_new_stock_bigint, v_prev_stock, p_quantity
        USING ERRCODE = '23514';
    END IF;

    IF v_new_stock_bigint > 2147483647 THEN
      RAISE EXCEPTION 'STOCK_OVERFLOW: Resulting stock exceeds 32-bit integer maximum'
        USING ERRCODE = '22003';
    END IF;

    v_new_stock := v_new_stock_bigint::integer;
    v_delta := p_quantity;
  ELSE
    IF v_prev_stock IS DISTINCT FROM p_expected_stock THEN
      RAISE EXCEPTION 'CONCURRENT_STOCK_MODIFIED: Expected stock % but current stock is %',
        p_expected_stock, v_prev_stock
        USING ERRCODE = '40001';
    END IF;

    v_new_stock := p_quantity;
    v_delta_bigint := v_new_stock::bigint - v_prev_stock::bigint;

    IF v_delta_bigint < -2147483648 OR v_delta_bigint > 2147483647 THEN
      RAISE EXCEPTION 'STOCK_OVERFLOW: Calculated delta exceeds 32-bit integer bounds'
        USING ERRCODE = '22003';
    END IF;

    v_delta := v_delta_bigint::integer;
  END IF;

  IF v_delta = 0 THEN
    v_response := pg_catalog.jsonb_build_object(
      'success', true,
      'modified', false,
      'idempotent_replay', false,
      'adjustment_id', NULL,
      'product_id', v_product.id,
      'previous_stock', v_prev_stock,
      'new_stock', v_prev_stock,
      'delta', 0,
      'adjustment_type', v_clean_type
    );

    INSERT INTO public.inventory_adjustment_requests (
      actor_id, idempotency_key, request_payload, audit_log_id, response_payload
    )
    VALUES (
      v_caller_id, v_clean_idem_key, v_canonical_payload, NULL, v_response
    );

    RETURN v_response;
  END IF;

  v_actor_email := NULL;
  v_actor_name := NULL;

  SELECT NULLIF(pg_catalog.btrim(u.email), '')
  INTO v_actor_email
  FROM auth.users u
  WHERE u.id = v_caller_id;

  SELECT NULLIF(pg_catalog.btrim(pr.full_name), '')
  INTO v_actor_name
  FROM public.profiles pr
  WHERE pr.user_id = v_caller_id;

  UPDATE public.products
  SET stock = v_new_stock
  WHERE id = v_product.id;

  INSERT INTO public.inventory_audit_log (
    product_id,
    product_slug,
    product_name,
    actor_id,
    actor_name,
    actor_email,
    adjustment_type,
    delta,
    previous_stock,
    new_stock,
    reason,
    idempotency_key,
    request_payload,
    metadata
  )
  VALUES (
    v_product.id,
    v_product.slug,
    v_product.name,
    v_caller_id,
    v_actor_name,
    v_actor_email,
    v_clean_type,
    v_delta,
    v_prev_stock,
    v_new_stock,
    v_clean_reason,
    v_clean_idem_key,
    v_canonical_payload,
    pg_catalog.jsonb_build_object('expected_stock', v_norm_expected_stock)
  )
  RETURNING id INTO v_audit_id;

  v_response := pg_catalog.jsonb_build_object(
    'success', true,
    'modified', true,
    'idempotent_replay', false,
    'adjustment_id', v_audit_id,
    'product_id', v_product.id,
    'previous_stock', v_prev_stock,
    'new_stock', v_new_stock,
    'delta', v_delta,
    'adjustment_type', v_clean_type
  );

  INSERT INTO public.inventory_adjustment_requests (
    actor_id, idempotency_key, request_payload, audit_log_id, response_payload
  )
  VALUES (
    v_caller_id, v_clean_idem_key, v_canonical_payload, v_audit_id, v_response
  );

  RETURN v_response;
END;
$$;

ALTER FUNCTION public.adjust_product_stock(uuid, text, integer, text, integer, text) OWNER TO postgres;

-- ------------------------------------------------------------------------------
-- 9. FUNCTION ACL & PRODUCT / AUDIT PRIVILEGE HARDENING
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.adjust_product_stock(uuid, text, integer, text, integer, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.adjust_product_stock(uuid, text, integer, text, integer, text)
  TO authenticated;

REVOKE ALL ON TABLE public.products FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  v_col record;
BEGIN
  FOR v_col IN
    SELECT a.attname
    FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.products'::regclass
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE SELECT (%I), INSERT (%I), UPDATE (%I), REFERENCES (%I) ON TABLE public.products FROM PUBLIC, anon, authenticated',
      v_col.attname,
      v_col.attname,
      v_col.attname,
      v_col.attname
    );
  END LOOP;
END $$;

GRANT SELECT ON TABLE public.products TO anon;
GRANT SELECT, INSERT, DELETE ON TABLE public.products TO authenticated;
GRANT UPDATE (
  name,
  slug,
  description,
  price,
  original_price,
  category_id,
  image_url,
  is_active,
  is_featured,
  badge
) ON TABLE public.products TO authenticated;

GRANT ALL ON TABLE public.products TO service_role;

REVOKE ALL ON TABLE public.inventory_audit_log FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.inventory_audit_log TO authenticated, service_role;

REVOKE ALL ON TABLE public.inventory_adjustment_requests FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 10. POST-MIGRATION ASSERTIONS (Aborts entire transaction on any mismatch)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_col record;
  v_pg_ver integer;
  v_privs text[];
  v_role text;
  v_priv text;
  v_expected boolean;
  v_public_fn_exec boolean;
  v_public_tbl_privs integer;
  v_unexpected_anon_relacl integer;
  v_unexpected_auth_relacl integer;
  v_public_col_privs integer;
  v_anon_col_privs integer;
  v_unexpected_auth_col_privs integer;
  v_public_inv_privs integer;
  v_checked_meta_cols integer := 0;
  v_stock_checked boolean := false;
  v_audit_tbl_owner text;
  v_req_tbl_owner text;
  v_fn_owner text;
  v_fn_secdef boolean;
  v_fn_config text[];
  v_audit_pol_total integer;
  v_audit_pol_match integer;
  v_req_pol_total integer;
  v_approved_meta_cols CONSTANT text[] := ARRAY[
    'name', 'slug', 'description', 'price', 'original_price',
    'category_id', 'image_url', 'is_active', 'is_featured', 'badge'
  ];
BEGIN
  v_pg_ver := pg_catalog.current_setting('server_version_num')::integer;
  v_privs := ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  IF v_pg_ver >= 170000 THEN
    v_privs := v_privs || ARRAY['MAINTAIN']::text[];
  END IF;

  -- 10a. Verify non-negative stock CHECK constraint active and validated
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.products'::regclass
      AND con.contype = 'c'
      AND con.convalidated
      AND pg_catalog.regexp_replace(pg_catalog.lower(pg_catalog.pg_get_constraintdef(con.oid)), '\s+', '', 'g')
          ~ '^check\(\(?(stock>=0|0<=stock)\)?\)$'
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Non-negative stock CHECK constraint on public.products missing or unvalidated.';
  END IF;

  -- 10b. Verify RLS & FORCE RLS on new tables
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'inventory_audit_log'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: inventory_audit_log missing RLS or FORCE ROW LEVEL SECURITY.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'inventory_adjustment_requests'
      AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: inventory_adjustment_requests missing RLS or FORCE ROW LEVEL SECURITY.';
  END IF;

  -- 10c. Verify anon effective table privileges on public.products (SELECT only)
  FOREACH v_priv IN ARRAY v_privs
  LOOP
    v_expected := (v_priv = 'SELECT');
    IF pg_catalog.has_table_privilege('anon', 'public.products', v_priv) IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: anon % privilege on public.products invalid (expected=%).', v_priv, v_expected;
    END IF;
  END LOOP;

  -- 10d. Verify authenticated effective table privileges on public.products (SELECT, INSERT, DELETE only)
  FOREACH v_priv IN ARRAY v_privs
  LOOP
    v_expected := (v_priv IN ('SELECT', 'INSERT', 'DELETE'));
    IF pg_catalog.has_table_privilege('authenticated', 'public.products', v_priv) IS DISTINCT FROM v_expected THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: authenticated % privilege on public.products invalid (expected=%).', v_priv, v_expected;
    END IF;
  END LOOP;

  -- 10e. Verify service_role complete effective table privileges + stock UPDATE on public.products
  FOREACH v_priv IN ARRAY v_privs
  LOOP
    IF NOT pg_catalog.has_table_privilege('service_role', 'public.products', v_priv) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: service_role missing % privilege on public.products.', v_priv;
    END IF;
  END LOOP;

  IF NOT pg_catalog.has_column_privilege('service_role', 'public.products', 'stock', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: service_role missing UPDATE privilege on public.products.stock.';
  END IF;

  -- 10f. Verify raw pg_class.relacl and pg_attribute.attacl on public.products
  SELECT pg_catalog.count(*) INTO v_public_tbl_privs
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       pg_catalog.aclexplode(c.relacl) a
  WHERE n.nspname = 'public' AND c.relname = 'products' AND a.grantee = 0;

  IF v_public_tbl_privs > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: PUBLIC retains table privileges on public.products.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_unexpected_anon_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       pg_catalog.aclexplode(c.relacl) a
  WHERE n.nspname = 'public' AND c.relname = 'products'
    AND a.grantee = 'anon'::regrole
    AND a.privilege_type <> 'SELECT';

  IF v_unexpected_anon_relacl > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: anon retains unexpected table-level privilege in public.products relacl.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_unexpected_auth_relacl
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       pg_catalog.aclexplode(c.relacl) a
  WHERE n.nspname = 'public' AND c.relname = 'products'
    AND a.grantee = 'authenticated'::regrole
    AND a.privilege_type NOT IN ('SELECT', 'INSERT', 'DELETE');

  IF v_unexpected_auth_relacl > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: authenticated retains unexpected table-level privilege in public.products relacl.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_public_col_privs
  FROM pg_catalog.pg_attribute att,
       pg_catalog.aclexplode(att.attacl) a
  WHERE att.attrelid = 'public.products'::regclass
    AND att.attnum > 0
    AND NOT att.attisdropped
    AND a.grantee = 0;

  IF v_public_col_privs > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: PUBLIC retains column-level privilege(s) on public.products.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_anon_col_privs
  FROM pg_catalog.pg_attribute att,
       pg_catalog.aclexplode(att.attacl) a
  WHERE att.attrelid = 'public.products'::regclass
    AND att.attnum > 0
    AND NOT att.attisdropped
    AND a.grantee = 'anon'::regrole;

  IF v_anon_col_privs > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: anon retains unexpected column-level ACL entry on public.products.';
  END IF;

  SELECT pg_catalog.count(*) INTO v_unexpected_auth_col_privs
  FROM pg_catalog.pg_attribute att,
       pg_catalog.aclexplode(att.attacl) a
  WHERE att.attrelid = 'public.products'::regclass
    AND att.attnum > 0
    AND NOT att.attisdropped
    AND a.grantee = 'authenticated'::regrole
    AND NOT (a.privilege_type = 'UPDATE' AND att.attname = ANY(v_approved_meta_cols));

  IF v_unexpected_auth_col_privs > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: authenticated retains unexpected column-level ACL entry on public.products.';
  END IF;

  -- 10g. Verify effective column-level privileges for anon and authenticated
  FOR v_col IN
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products'
  LOOP
    IF pg_catalog.has_column_privilege('anon', 'public.products', v_col.column_name, 'INSERT')
       OR pg_catalog.has_column_privilege('anon', 'public.products', v_col.column_name, 'UPDATE')
       OR pg_catalog.has_column_privilege('anon', 'public.products', v_col.column_name, 'REFERENCES') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: anon unexpectedly holds INSERT/UPDATE/REFERENCES on column %.', v_col.column_name;
    END IF;

    IF pg_catalog.has_column_privilege('authenticated', 'public.products', v_col.column_name, 'REFERENCES') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: authenticated unexpectedly holds REFERENCES on column %.', v_col.column_name;
    END IF;

    IF v_col.column_name = ANY(v_approved_meta_cols) THEN
      IF NOT pg_catalog.has_column_privilege('authenticated', 'public.products', v_col.column_name, 'UPDATE') THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: authenticated missing UPDATE on metadata column %.', v_col.column_name;
      END IF;
      v_checked_meta_cols := v_checked_meta_cols + 1;
    ELSE
      IF pg_catalog.has_column_privilege('authenticated', 'public.products', v_col.column_name, 'UPDATE') THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: authenticated unexpectedly holds UPDATE on restricted column %.', v_col.column_name;
      END IF;
      IF v_col.column_name = 'stock' THEN
        v_stock_checked := true;
      END IF;
    END IF;
  END LOOP;

  IF v_checked_meta_cols <> pg_catalog.array_length(v_approved_meta_cols, 1) OR NOT v_stock_checked THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Column verification incomplete (meta_cols=%, stock_checked=%).',
      v_checked_meta_cols, v_stock_checked;
  END IF;

  IF pg_catalog.has_column_privilege('authenticated', 'public.products', 'stock', 'UPDATE') THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: authenticated unexpectedly holds UPDATE on public.products.stock.';
  END IF;

  -- 10h. Verify complete effective table privileges on inventory tables
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role']
  LOOP
    FOREACH v_priv IN ARRAY v_privs
    LOOP
      v_expected := (v_role IN ('authenticated', 'service_role') AND v_priv = 'SELECT');
      IF pg_catalog.has_table_privilege(v_role, 'public.inventory_audit_log', v_priv) IS DISTINCT FROM v_expected THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected % privilege state (expected=%) for % on public.inventory_audit_log.',
          v_priv, v_expected, v_role;
      END IF;

      IF pg_catalog.has_table_privilege(v_role, 'public.inventory_adjustment_requests', v_priv) THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected % privilege granted to % on public.inventory_adjustment_requests.',
          v_priv, v_role;
      END IF;
    END LOOP;
  END LOOP;

  SELECT pg_catalog.count(*) INTO v_public_inv_privs
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
       pg_catalog.aclexplode(c.relacl) a
  WHERE n.nspname = 'public'
    AND c.relname IN ('inventory_audit_log', 'inventory_adjustment_requests')
    AND a.grantee = 0;

  IF v_public_inv_privs > 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: PUBLIC retains table privilege(s) on inventory audit/idempotency tables.';
  END IF;

  -- 10i. Verify adjust_product_stock ACL (authenticated EXECUTE only)
  SELECT COALESCE((
    SELECT bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE')
    FROM pg_catalog.aclexplode(p.proacl) a
  ), p.proacl IS NULL)
  INTO v_public_fn_exec
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.adjust_product_stock(uuid,text,integer,text,integer,text)'::regprocedure;

  IF v_public_fn_exec
     OR pg_catalog.has_function_privilege('anon', 'public.adjust_product_stock(uuid,text,integer,text,integer,text)'::regprocedure, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('authenticated', 'public.adjust_product_stock(uuid,text,integer,text,integer,text)'::regprocedure, 'EXECUTE')
     OR pg_catalog.has_function_privilege('service_role', 'public.adjust_product_stock(uuid,text,integer,text,integer,text)'::regprocedure, 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: adjust_product_stock ACL invalid.';
  END IF;

  -- 10j. Verify postgres ownership on inventory_audit_log & inventory_adjustment_requests
  SELECT pg_catalog.pg_get_userbyid(c.relowner)
  INTO v_audit_tbl_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'inventory_audit_log';

  IF v_audit_tbl_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.inventory_audit_log owner is %, expected postgres.', v_audit_tbl_owner;
  END IF;

  SELECT pg_catalog.pg_get_userbyid(c.relowner)
  INTO v_req_tbl_owner
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'inventory_adjustment_requests';

  IF v_req_tbl_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.inventory_adjustment_requests owner is %, expected postgres.', v_req_tbl_owner;
  END IF;

  -- 10k. Verify adjust_product_stock owner (postgres), prosecdef = true, and empty search_path in proconfig
  SELECT
    pg_catalog.pg_get_userbyid(p.proowner),
    p.prosecdef,
    p.proconfig
  INTO v_fn_owner, v_fn_secdef, v_fn_config
  FROM pg_catalog.pg_proc p
  WHERE p.oid = 'public.adjust_product_stock(uuid,text,integer,text,integer,text)'::regprocedure;

  IF v_fn_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.adjust_product_stock owner is %, expected postgres.', v_fn_owner;
  END IF;

  IF v_fn_secdef IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.adjust_product_stock pg_proc.prosecdef is %, expected TRUE.', v_fn_secdef;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(COALESCE(v_fn_config, ARRAY[]::text[])) AS t(cfg)
    WHERE t.cfg IN ('search_path=', 'search_path=""')
  ) OR EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(COALESCE(v_fn_config, ARRAY[]::text[])) AS t(cfg)
    WHERE t.cfg LIKE 'search_path=%'
      AND t.cfg NOT IN ('search_path=', 'search_path=""')
  ) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.adjust_product_stock pg_proc.proconfig (%) does not contain an empty search_path.', v_fn_config;
  END IF;

  -- 10l. Verify inventory_audit_log has exactly one policy with exact expected definition
  SELECT pg_catalog.count(*)
  INTO v_audit_pol_total
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'inventory_audit_log';

  IF v_audit_pol_total <> 1 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.inventory_audit_log has % policy/policies, expected exactly 1.', v_audit_pol_total;
  END IF;

  SELECT pg_catalog.count(*)
  INTO v_audit_pol_match
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'inventory_audit_log'
    AND p.policyname = 'Admins can view inventory audit logs'
    AND p.cmd = 'SELECT'
    AND p.permissive = 'PERMISSIVE'
    AND p.roles = ARRAY['authenticated']::name[]
    AND pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(p.qual, '')), '\s+', '', 'g')
        ~ '^\(?(public\.)?has_role\(auth\.uid\(\),''admin''::(public\.)?app_role\)\)?$'
    AND p.with_check IS NULL;

  IF v_audit_pol_match <> 1 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.inventory_audit_log policy mismatch (expected Admins can view inventory audit logs, SELECT, PERMISSIVE, authenticated only, USING public.has_role(auth.uid(), admin)).';
  END IF;

  -- 10m. Verify inventory_adjustment_requests has zero policies
  SELECT pg_catalog.count(*)
  INTO v_req_pol_total
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'inventory_adjustment_requests';

  IF v_req_pol_total <> 0 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.inventory_adjustment_requests has % policy/policies, expected 0.', v_req_pol_total;
  END IF;
END $$;

COMMIT;
