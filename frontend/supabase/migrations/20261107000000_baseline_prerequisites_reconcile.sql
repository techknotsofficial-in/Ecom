-- ==============================================================================
-- BASELINE PREREQUISITES RECONCILIATION (IDEMPOTENT, NON-DESTRUCTIVE)
-- ==============================================================================
-- Purpose:
--   Closes the missing repository prerequisites required for clean replays of
--   20261215194500 (Phase 4G.5), C-1 (20261222154700), and C-2 (20261222180400),
--   while remaining a safe NO-OP for objects that already exist on staging.
--
-- IMPORTANT:
--   - Do NOT execute automatically against production (bcynbivxbunlbpmxumjq).
--   - Do NOT overwrite public.process_order_payment() (staging is already
--     SECURITY DEFINER, empty search_path, service_role-only).
--   - Do NOT fabricate or overwrite public.manage_user_role() — export the live
--     verified definition from staging separately before committing to Git.
--   - Note: ALTER TYPE ... ADD VALUE cannot run inside the same transaction
--     that references the newly added enum literal; execute statement 1 first.
-- ==============================================================================

-- 1. Ensure public.app_role includes 'super_admin' (safe NO-OP if already present)
ALTER TYPE public.app_role ADD VALUE IF NOT EXISTS 'super_admin';

BEGIN;

-- 2. Verify public.manage_user_role exists on target DBs where RBAC is expected.
--    (Does NOT create or overwrite it; warns clearly on greenfield replays.)
DO $$
BEGIN
  IF pg_catalog.to_regprocedure('public.manage_user_role(uuid,public.app_role,text)') IS NULL THEN
    RAISE NOTICE 'PREREQUISITE_NOTE: public.manage_user_role(uuid, public.app_role, text) is not yet installed. Export and commit its verified live definition separately before running admin RBAC tests.';
  END IF;
END $$;

-- 3. Ensure public.payments has unique order_id index (NO-OP if idx_payments_order_id_unique exists)
DO $$
DECLARE
  v_dup_count bigint;
  v_has_unique_order_id boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = idx.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE ns.nspname = 'public'
      AND i.indrelid = 'public.payments'::regclass
      AND i.indisunique
      AND i.indisvalid
      AND i.indnatts = 1
      AND i.indpred IS NULL
      AND a.attname = 'order_id'
  ) INTO v_has_unique_order_id;

  IF NOT COALESCE(v_has_unique_order_id, false) THEN
    SELECT pg_catalog.count(*)
    INTO v_dup_count
    FROM (
      SELECT p.order_id
      FROM public.payments p
      GROUP BY p.order_id
      HAVING p.order_id IS NULL OR pg_catalog.count(*) > 1
    ) d;

    IF v_dup_count > 0 THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: Found % NULL or duplicate order_id group(s) in public.payments.', v_dup_count;
    END IF;

    CREATE UNIQUE INDEX idx_payments_order_id_unique
      ON public.payments (order_id);
  END IF;
END $$;

-- 4. Narrow "Admins can manage products" policy from {public} to {authenticated}
--    only if it is still scoped to {public} (matches 20261215194500 preflight).
DO $$
DECLARE
  v_has_auth_admin_policy boolean;
  v_has_public_admin_policy boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'public'
      AND p.tablename = 'products'
      AND p.policyname = 'Admins can manage products'
      AND p.cmd = 'ALL'
      AND p.roles = ARRAY['authenticated']::name[]
  ) INTO v_has_auth_admin_policy;

  IF NOT v_has_auth_admin_policy THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_policies p
      WHERE p.schemaname = 'public'
        AND p.tablename = 'products'
        AND p.policyname = 'Admins can manage products'
        AND p.cmd = 'ALL'
    ) INTO v_has_public_admin_policy;

    IF v_has_public_admin_policy THEN
      DROP POLICY "Admins can manage products" ON public.products;
    END IF;

    CREATE POLICY "Admins can manage products"
      ON public.products
      FOR ALL
      TO authenticated
      USING (public.has_role((SELECT auth.uid()), 'admin'::public.app_role))
      WITH CHECK (public.has_role((SELECT auth.uid()), 'admin'::public.app_role));
  END IF;
END $$;

COMMIT;
