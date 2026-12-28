-- ==============================================================================
-- BATCH 3.2C-1.9: DROP IMMUTABLE AUDIT & STOCK-MOVEMENT ON DELETE SET NULL FKs
-- ==============================================================================
-- Target Environment: Staging Supabase (xhvvhgixuzyukqzmagpo / iothaven-staging)
-- Production (bcynbivxbunlbpmxumjq): STRICTLY DO NOT EXECUTE
--
-- Target PostgreSQL Version: 17.11
-- Ordering: Strictly after C-1 (20261222154700_payment_recovery_schema.sql)
--           and strictly before C-2 (20261222180400_payment_recovery_rpcs.sql).
--
-- Purpose:
--   Resolves the three confirmed referential-action conflicts between
--   ON DELETE SET NULL foreign keys and BEFORE UPDATE OR DELETE immutability
--   triggers calling public.prevent_payment_audit_mutation():
--     1. public.payment_admin_audit_log.payment_admin_audit_log_actor_user_id_fkey
--        (actor_user_id -> auth.users(id) ON DELETE SET NULL)
--     2. public.order_stock_movements.order_stock_movements_actor_user_id_fkey
--        (actor_user_id -> auth.users(id) ON DELETE SET NULL)
--     3. public.order_stock_movements.order_stock_movements_product_id_fkey
--        (product_id -> public.products(id) ON DELETE SET NULL)
--
-- Design & Safety Guarantees:
--   - Single atomic transaction (BEGIN ... COMMIT) with lock/statement timeouts.
--   - Strictly DDL-only: drops ONLY the three named foreign-key constraints.
--   - Zero DML: does not insert, update, delete, or truncate any table rows.
--   - Preserves all three UUID columns as immutable non-FK historical snapshots
--     (historical evidence only; never substitutes for live authorization checks).
--   - Preserves public.prevent_payment_audit_mutation(), both immutable triggers,
--     all indexes, RLS/FORCE RLS, grants/ACLs, unrelated constraints,
--     payment_refunds user FKs, and payments.order_id ON DELETE CASCADE.
--   - Does NOT touch C-1, C-2, or public.provider_reconciliation_runs.
--   - Note: ALTER TABLE ... DROP CONSTRAINT takes ACCESS EXCLUSIVE on the child
--     table and SHARE ROW EXCLUSIVE on the referenced table (auth.users /
--     public.products) until COMMIT. Keep lock_timeout short.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. FAIL-CLOSED PREFLIGHT CHECKS & TRANSACTION-LOCAL BASELINE SNAPSHOTS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_has_bypass boolean;
  v_missing integer;
  v_spec record;
  v_exact_fk_count integer;
  v_any_fk_count integer;
  v_col_ok boolean;
  v_rls boolean;
  v_force_rls boolean;
  v_policy_count integer;
  v_tbl text;
  v_priv text;
  v_col text;
  v_trg_ok boolean;
  v_fn_oid oid;
  v_fn_ok boolean;
  v_bad_public_tbl boolean;
  v_bad_public_col boolean;
  v_refund_fk_count integer;
  v_payments_cascade_ok boolean;
  v_audit_rows bigint;
  v_movements_rows bigint;
  v_indexes_hash text;
  v_acls_hash text;
  v_other_constraints_hash text;
  v_triggers_hash text;
BEGIN
  -- 1a. Executing role must hold rolsuper or rolbypassrls.
  SELECT (r.rolsuper OR r.rolbypassrls)
  INTO v_has_bypass
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = current_user;

  IF NOT COALESCE(v_has_bypass, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Executing role % lacks rolsuper/rolbypassrls.', current_user;
  END IF;

  -- 1b. Both target tables plus referenced/preserved tables must exist.
  SELECT pg_catalog.count(*)
  INTO v_missing
  FROM (VALUES
    ('public.payment_admin_audit_log'),
    ('public.order_stock_movements'),
    ('public.payment_refunds'),
    ('public.payment_attempts'),
    ('public.orders'),
    ('public.payments'),
    ('public.products'),
    ('auth.users')
  ) AS req(relname)
  WHERE pg_catalog.to_regclass(req.relname) IS NULL;

  IF v_missing > 0 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Missing % required table(s).', v_missing;
  END IF;

  -- 1c. Verify the exact three target foreign-key constraints exist, are
  --     validated, are single-column ON DELETE SET NULL FKs matching the exact
  --     source column and referenced table/column, and no other FK touches
  --     any of the three snapshot columns.
  FOR v_spec IN
    SELECT *
    FROM (VALUES
      (
        'public.payment_admin_audit_log'::regclass,
        'payment_admin_audit_log_actor_user_id_fkey'::text,
        'actor_user_id'::text,
        'auth.users'::regclass,
        'id'::text
      ),
      (
        'public.order_stock_movements'::regclass,
        'order_stock_movements_actor_user_id_fkey'::text,
        'actor_user_id'::text,
        'auth.users'::regclass,
        'id'::text
      ),
      (
        'public.order_stock_movements'::regclass,
        'order_stock_movements_product_id_fkey'::text,
        'product_id'::text,
        'public.products'::regclass,
        'id'::text
      )
    ) AS s(table_oid, constraint_name, column_name, ref_table_oid, ref_column_name)
  LOOP
    -- Snapshot column must exist, not be dropped, and be nullable uuid.
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = v_spec.table_oid
        AND a.attname = v_spec.column_name
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.atttypid = 'pg_catalog.uuid'::regtype
        AND NOT a.attnotnull
    ) INTO v_col_ok;

    IF NOT COALESCE(v_col_ok, false) THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: Snapshot column %.% is missing, dropped, non-uuid, or NOT NULL.',
        v_spec.table_oid, v_spec.column_name;
    END IF;

    -- Exact named FK definition must match.
    SELECT pg_catalog.count(*)
    INTO v_exact_fk_count
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src
      ON src.attrelid = con.conrelid
     AND src.attnum = con.conkey[1]
    JOIN pg_catalog.pg_attribute dst
      ON dst.attrelid = con.confrelid
     AND dst.attnum = con.confkey[1]
    WHERE con.conrelid = v_spec.table_oid
      AND con.conname = v_spec.constraint_name
      AND con.contype = 'f'
      AND con.confrelid = v_spec.ref_table_oid
      AND con.confdeltype = 'n'
      AND con.convalidated
      AND pg_catalog.array_length(con.conkey, 1) = 1
      AND pg_catalog.array_length(con.confkey, 1) = 1
      AND NOT src.attisdropped
      AND NOT dst.attisdropped
      AND src.attname = v_spec.column_name
      AND dst.attname = v_spec.ref_column_name;

    IF v_exact_fk_count <> 1 THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected exactly 1 validated ON DELETE SET NULL FK % on %.% -> %(%), found %.',
        v_spec.constraint_name, v_spec.table_oid, v_spec.column_name,
        v_spec.ref_table_oid, v_spec.ref_column_name, v_exact_fk_count;
    END IF;

    -- Ensure no unexpected second or composite FK also references this column.
    SELECT pg_catalog.count(*)
    INTO v_any_fk_count
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src
      ON src.attrelid = con.conrelid
     AND src.attnum = ANY(con.conkey)
    WHERE con.conrelid = v_spec.table_oid
      AND con.contype = 'f'
      AND src.attname = v_spec.column_name;

    IF v_any_fk_count <> 1 THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected exactly 1 total FK touching %.%, found %.',
        v_spec.table_oid, v_spec.column_name, v_any_fk_count;
    END IF;
  END LOOP;

  -- 1d. Verify immutable audit trigger function exists, is SECURITY INVOKER,
  --     has empty search_path, and exposes zero PUBLIC/client/service_role EXECUTE.
  v_fn_oid := pg_catalog.to_regprocedure('public.prevent_payment_audit_mutation()');
  IF v_fn_oid IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: public.prevent_payment_audit_mutation() is missing.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_proc p
    WHERE p.oid = v_fn_oid
      AND NOT p.prosecdef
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
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: prevent_payment_audit_mutation() failed SECURITY INVOKER, empty search_path, or PUBLIC ACL check.';
  END IF;

  IF pg_catalog.has_function_privilege('anon', v_fn_oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_fn_oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('service_role', v_fn_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: prevent_payment_audit_mutation() exposes forbidden EXECUTE privilege.';
  END IF;

  -- 1e. Verify both immutable triggers exist, are enabled ('O'), are
  --     BEFORE UPDATE OR DELETE FOR EACH ROW (tgtype = 1|2|8|16 = 27), and
  --     bind to public.prevent_payment_audit_mutation().
  --     Also verify trg_payment_refunds_guard remains intact (tgtype = 31).
  SELECT (pg_catalog.count(*) = 3)
  INTO v_trg_ok
  FROM pg_catalog.pg_trigger t
  WHERE NOT t.tgisinternal
    AND t.tgenabled = 'O'
    AND (
      (
        t.tgrelid = 'public.payment_admin_audit_log'::regclass
        AND t.tgname = 'trg_payment_admin_audit_log_immutable'
        AND t.tgtype = 27
        AND t.tgfoid = v_fn_oid
      )
      OR (
        t.tgrelid = 'public.order_stock_movements'::regclass
        AND t.tgname = 'trg_order_stock_movements_immutable'
        AND t.tgtype = 27
        AND t.tgfoid = v_fn_oid
      )
      OR (
        t.tgrelid = 'public.payment_refunds'::regclass
        AND t.tgname = 'trg_payment_refunds_guard'
        AND t.tgtype = 31
        AND t.tgfoid = pg_catalog.to_regprocedure('public.guard_payment_refunds_mutation()')
      )
    );

  IF NOT COALESCE(v_trg_ok, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: One or more required immutable/guard triggers are missing, disabled, or misconfigured.';
  END IF;

  -- 1f. Verify RLS, FORCE RLS, zero policies, and baseline least-privilege
  --     grants on both target append-only tables.
  FOREACH v_tbl IN ARRAY ARRAY[
    'public.payment_admin_audit_log',
    'public.order_stock_movements'
  ] LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_rls, v_force_rls
    FROM pg_catalog.pg_class c
    WHERE c.oid = v_tbl::regclass;

    IF NOT COALESCE(v_rls, false) OR NOT COALESCE(v_force_rls, false) THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: % requires RLS and FORCE ROW LEVEL SECURITY.', v_tbl;
    END IF;

    SELECT pg_catalog.count(*)
    INTO v_policy_count
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'public'
      AND 'public.' || p.tablename = v_tbl;

    IF v_policy_count > 0 THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: Unexpected RLS policy count (%) on %.', v_policy_count, v_tbl;
    END IF;

    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege('anon', v_tbl, v_priv)
         OR pg_catalog.has_table_privilege('authenticated', v_tbl, v_priv) THEN
        RAISE EXCEPTION 'PREFLIGHT_ABORTED: Client role retains table % on %.', v_priv, v_tbl;
      END IF;
    END LOOP;

    FOR v_col IN
      SELECT a.attname
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = v_tbl::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
    LOOP
      FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF pg_catalog.has_column_privilege('anon', v_tbl, v_col, v_priv)
           OR pg_catalog.has_column_privilege('authenticated', v_tbl, v_col, v_priv) THEN
          RAISE EXCEPTION 'PREFLIGHT_ABORTED: Client role retains column % on %.%.', v_priv, v_tbl, v_col;
        END IF;
      END LOOP;
    END LOOP;

    IF NOT (
      pg_catalog.has_table_privilege('service_role', v_tbl, 'SELECT')
      AND pg_catalog.has_table_privilege('service_role', v_tbl, 'INSERT')
    )
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'UPDATE')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'DELETE')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'TRUNCATE')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'REFERENCES')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'PREFLIGHT_ABORTED: Unexpected service_role table privileges on %.', v_tbl;
    END IF;
  END LOOP;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c,
         pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN (
      'public.payment_admin_audit_log'::regclass,
      'public.order_stock_movements'::regclass
    )
      AND a.grantee = 0
  ) INTO v_bad_public_tbl;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute att,
         pg_catalog.aclexplode(att.attacl) a
    WHERE att.attrelid IN (
      'public.payment_admin_audit_log'::regclass,
      'public.order_stock_movements'::regclass
    )
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = 0
  ) INTO v_bad_public_col;

  IF COALESCE(v_bad_public_tbl, false) OR COALESCE(v_bad_public_col, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Unexpected PUBLIC ACL detected on immutable target table(s).';
  END IF;

  -- 1g. Verify unrelated payment_refunds FKs and payments.order_id CASCADE FK exist.
  SELECT pg_catalog.count(*)
  INTO v_refund_fk_count
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_attribute src
    ON src.attrelid = con.conrelid
   AND src.attnum = con.conkey[1]
  JOIN pg_catalog.pg_attribute dst
    ON dst.attrelid = con.confrelid
   AND dst.attnum = con.confkey[1]
  WHERE con.conrelid = 'public.payment_refunds'::regclass
    AND con.contype = 'f'
    AND con.convalidated
    AND pg_catalog.array_length(con.conkey, 1) = 1
    AND pg_catalog.array_length(con.confkey, 1) = 1
    AND NOT src.attisdropped
    AND NOT dst.attisdropped
    AND dst.attname = 'id'
    AND (
      (src.attname = 'requested_by_user_id' AND con.confrelid = 'auth.users'::regclass AND con.confdeltype = 'n')
      OR (src.attname = 'approved_by_user_id' AND con.confrelid = 'auth.users'::regclass AND con.confdeltype = 'n')
      OR (src.attname = 'cancelled_by_user_id' AND con.confrelid = 'auth.users'::regclass AND con.confdeltype = 'n')
      OR (src.attname = 'order_id' AND con.confrelid = 'public.orders'::regclass AND con.confdeltype = 'r')
      OR (src.attname = 'payment_attempt_id' AND con.confrelid = 'public.payment_attempts'::regclass AND con.confdeltype = 'r')
    );

  IF v_refund_fk_count <> 5 THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Expected all 5 validated payment_refunds FKs, found %.', v_refund_fk_count;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src
      ON src.attrelid = con.conrelid
     AND src.attnum = con.conkey[1]
    JOIN pg_catalog.pg_attribute dst
      ON dst.attrelid = con.confrelid
     AND dst.attnum = con.confkey[1]
    WHERE con.conrelid = 'public.payments'::regclass
      AND con.confrelid = 'public.orders'::regclass
      AND con.contype = 'f'
      AND con.confdeltype = 'c'
      AND con.convalidated
      AND pg_catalog.array_length(con.conkey, 1) = 1
      AND pg_catalog.array_length(con.confkey, 1) = 1
      AND NOT src.attisdropped
      AND NOT dst.attisdropped
      AND src.attname = 'order_id'
      AND dst.attname = 'id'
  ) INTO v_payments_cascade_ok;

  IF NOT COALESCE(v_payments_cascade_ok, false) THEN
    RAISE EXCEPTION 'PREFLIGHT_ABORTED: Validated payments.order_id -> orders(id) ON DELETE CASCADE FK missing.';
  END IF;

  -- 1h. Snapshot target-table row counts, indexes, ACLs, unrelated constraints, and
  --     triggers into transaction-local GUCs for exact postflight equality checks.
  --     payment_refunds row count is intentionally excluded because this migration
  --     does not modify or lock payment_refunds.
  SELECT pg_catalog.count(*) INTO v_audit_rows FROM public.payment_admin_audit_log;
  SELECT pg_catalog.count(*) INTO v_movements_rows FROM public.order_stock_movements;

  IF v_audit_rows <> 0 OR v_movements_rows <> 0 THEN
    RAISE NOTICE 'PREFLIGHT_NOTICE: Observed non-zero baseline target row counts (audit=%, movements=%). Exact equality will be enforced postflight.',
      v_audit_rows, v_movements_rows;
  END IF;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(
            i.indrelid::text || '|' || i.indexrelid::text || '|' || idx.relname || '|' ||
            i.indisunique::text || '|' || i.indisvalid::text || '|' || i.indisready::text || '|' ||
            i.indislive::text || '|' || pg_catalog.pg_get_indexdef(i.indexrelid),
            E'\n' ORDER BY i.indrelid, idx.relname
          )
          FROM pg_catalog.pg_index i
          JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
          WHERE i.indrelid IN (
            'public.payment_admin_audit_log'::regclass,
            'public.order_stock_movements'::regclass,
            'public.payment_refunds'::regclass
          )
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_indexes_hash;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(entry, E'\n' ORDER BY entry)
          FROM (
            SELECT
              'T|' || c.oid::text || '|' || COALESCE(c.relacl::text, '<NULL>') AS entry
            FROM pg_catalog.pg_class c
            WHERE c.oid IN (
              'public.payment_admin_audit_log'::regclass,
              'public.order_stock_movements'::regclass,
              'public.payment_refunds'::regclass
            )
            UNION ALL
            SELECT
              'C|' || a.attrelid::text || '|' || a.attnum::text || '|' || a.attname || '|' ||
              COALESCE(a.attacl::text, '<NULL>') AS entry
            FROM pg_catalog.pg_attribute a
            WHERE a.attrelid IN (
              'public.payment_admin_audit_log'::regclass,
              'public.order_stock_movements'::regclass,
              'public.payment_refunds'::regclass
            )
              AND a.attnum > 0
              AND NOT a.attisdropped
          ) acl_rows
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_acls_hash;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(
            con.conrelid::text || '|' || con.oid::text || '|' || con.conname || '|' ||
            con.contype::text || '|' || con.convalidated::text || '|' ||
            con.confdeltype::text || '|' || pg_catalog.pg_get_constraintdef(con.oid),
            E'\n' ORDER BY con.conrelid, con.conname
          )
          FROM pg_catalog.pg_constraint con
          WHERE con.conrelid IN (
            'public.payment_admin_audit_log'::regclass,
            'public.order_stock_movements'::regclass,
            'public.payment_refunds'::regclass,
            'public.payments'::regclass
          )
            AND NOT (
              (con.conrelid = 'public.payment_admin_audit_log'::regclass AND con.conname = 'payment_admin_audit_log_actor_user_id_fkey')
              OR (con.conrelid = 'public.order_stock_movements'::regclass AND con.conname = 'order_stock_movements_actor_user_id_fkey')
              OR (con.conrelid = 'public.order_stock_movements'::regclass AND con.conname = 'order_stock_movements_product_id_fkey')
            )
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_other_constraints_hash;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(
            t.tgrelid::text || '|' || t.oid::text || '|' || t.tgname || '|' ||
            t.tgtype::text || '|' || t.tgfoid::text || '|' || t.tgenabled::text,
            E'\n' ORDER BY t.tgrelid, t.tgname
          )
          FROM pg_catalog.pg_trigger t
          WHERE NOT t.tgisinternal
            AND t.tgrelid IN (
              'public.payment_admin_audit_log'::regclass,
              'public.order_stock_movements'::regclass,
              'public.payment_refunds'::regclass
            )
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_triggers_hash;

  PERFORM pg_catalog.set_config('volkitz_32c19.audit_rows', v_audit_rows::text, true);
  PERFORM pg_catalog.set_config('volkitz_32c19.movements_rows', v_movements_rows::text, true);
  PERFORM pg_catalog.set_config('volkitz_32c19.indexes_hash', v_indexes_hash, true);
  PERFORM pg_catalog.set_config('volkitz_32c19.acls_hash', v_acls_hash, true);
  PERFORM pg_catalog.set_config('volkitz_32c19.other_constraints_hash', v_other_constraints_hash, true);
  PERFORM pg_catalog.set_config('volkitz_32c19.triggers_hash', v_triggers_hash, true);
END $$;

-- ------------------------------------------------------------------------------
-- 2. FORWARD-ONLY REPAIR: DROP ONLY THE THREE CONFLICTING FOREIGN KEYS
-- ------------------------------------------------------------------------------
-- Snapshot UUID columns, data, indexes, triggers, RLS, and grants are untouched.

ALTER TABLE public.payment_admin_audit_log
  DROP CONSTRAINT payment_admin_audit_log_actor_user_id_fkey;

ALTER TABLE public.order_stock_movements
  DROP CONSTRAINT order_stock_movements_actor_user_id_fkey;

ALTER TABLE public.order_stock_movements
  DROP CONSTRAINT order_stock_movements_product_id_fkey;

-- ------------------------------------------------------------------------------
-- 3. FAIL-CLOSED POSTFLIGHT ASSERTIONS
-- ------------------------------------------------------------------------------
DO $$
DECLARE
  v_spec record;
  v_col_ok boolean;
  v_fk_remaining integer;
  v_rls boolean;
  v_force_rls boolean;
  v_policy_count integer;
  v_tbl text;
  v_priv text;
  v_col text;
  v_fn_oid oid;
  v_trg_ok boolean;
  v_bad_public_tbl boolean;
  v_bad_public_col boolean;
  v_refund_fk_count integer;
  v_payments_cascade_ok boolean;
  v_audit_rows bigint;
  v_movements_rows bigint;
  v_indexes_hash text;
  v_acls_hash text;
  v_other_constraints_hash text;
  v_triggers_hash text;
BEGIN
  -- 3a. Verify all three named constraints are absent, zero FKs remain on any
  --     of the three snapshot columns, and all three columns remain nullable uuid.
  FOR v_spec IN
    SELECT *
    FROM (VALUES
      ('public.payment_admin_audit_log'::regclass, 'payment_admin_audit_log_actor_user_id_fkey'::text, 'actor_user_id'::text),
      ('public.order_stock_movements'::regclass, 'order_stock_movements_actor_user_id_fkey'::text, 'actor_user_id'::text),
      ('public.order_stock_movements'::regclass, 'order_stock_movements_product_id_fkey'::text, 'product_id'::text)
    ) AS s(table_oid, constraint_name, column_name)
  LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_constraint con
      WHERE con.conrelid = v_spec.table_oid
        AND con.conname = v_spec.constraint_name
    ) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Constraint % still exists on %.',
        v_spec.constraint_name, v_spec.table_oid;
    END IF;

    SELECT pg_catalog.count(*)
    INTO v_fk_remaining
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src
      ON src.attrelid = con.conrelid
     AND src.attnum = ANY(con.conkey)
    WHERE con.conrelid = v_spec.table_oid
      AND con.contype = 'f'
      AND src.attname = v_spec.column_name;

    IF v_fk_remaining <> 0 THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected FK(s) (%) remain on %.%.',
        v_fk_remaining, v_spec.table_oid, v_spec.column_name;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = v_spec.table_oid
        AND a.attname = v_spec.column_name
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.atttypid = 'pg_catalog.uuid'::regtype
        AND NOT a.attnotnull
    ) INTO v_col_ok;

    IF NOT COALESCE(v_col_ok, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Snapshot column %.% missing, dropped, non-uuid, or NOT NULL.',
        v_spec.table_oid, v_spec.column_name;
    END IF;
  END LOOP;

  -- 3b. Verify immutable triggers and refund guard trigger remain enabled and identical.
  v_fn_oid := pg_catalog.to_regprocedure('public.prevent_payment_audit_mutation()');

  SELECT (pg_catalog.count(*) = 3)
  INTO v_trg_ok
  FROM pg_catalog.pg_trigger t
  WHERE NOT t.tgisinternal
    AND t.tgenabled = 'O'
    AND (
      (
        t.tgrelid = 'public.payment_admin_audit_log'::regclass
        AND t.tgname = 'trg_payment_admin_audit_log_immutable'
        AND t.tgtype = 27
        AND t.tgfoid = v_fn_oid
      )
      OR (
        t.tgrelid = 'public.order_stock_movements'::regclass
        AND t.tgname = 'trg_order_stock_movements_immutable'
        AND t.tgtype = 27
        AND t.tgfoid = v_fn_oid
      )
      OR (
        t.tgrelid = 'public.payment_refunds'::regclass
        AND t.tgname = 'trg_payment_refunds_guard'
        AND t.tgtype = 31
        AND t.tgfoid = pg_catalog.to_regprocedure('public.guard_payment_refunds_mutation()')
      )
    );

  IF NOT COALESCE(v_trg_ok, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: One or more immutable/guard triggers altered or disabled.';
  END IF;

  -- 3c. Verify RLS, FORCE RLS, zero policies, and zero client/PUBLIC privileges
  --     on both target append-only tables.
  FOREACH v_tbl IN ARRAY ARRAY[
    'public.payment_admin_audit_log',
    'public.order_stock_movements'
  ] LOOP
    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_rls, v_force_rls
    FROM pg_catalog.pg_class c
    WHERE c.oid = v_tbl::regclass;

    IF NOT COALESCE(v_rls, false) OR NOT COALESCE(v_force_rls, false) THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: % lost RLS or FORCE ROW LEVEL SECURITY.', v_tbl;
    END IF;

    SELECT pg_catalog.count(*)
    INTO v_policy_count
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'public'
      AND 'public.' || p.tablename = v_tbl;

    IF v_policy_count > 0 THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected RLS policy count (%) on %.', v_policy_count, v_tbl;
    END IF;

    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege('anon', v_tbl, v_priv)
         OR pg_catalog.has_table_privilege('authenticated', v_tbl, v_priv) THEN
        RAISE EXCEPTION 'ASSERTION_FAILED: Client role retains table % on %.', v_priv, v_tbl;
      END IF;
    END LOOP;

    FOR v_col IN
      SELECT a.attname
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = v_tbl::regclass
        AND a.attnum > 0
        AND NOT a.attisdropped
    LOOP
      FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF pg_catalog.has_column_privilege('anon', v_tbl, v_col, v_priv)
           OR pg_catalog.has_column_privilege('authenticated', v_tbl, v_col, v_priv) THEN
          RAISE EXCEPTION 'ASSERTION_FAILED: Client role retains column % on %.%.', v_priv, v_tbl, v_col;
        END IF;
      END LOOP;
    END LOOP;

    IF NOT (
      pg_catalog.has_table_privilege('service_role', v_tbl, 'SELECT')
      AND pg_catalog.has_table_privilege('service_role', v_tbl, 'INSERT')
    )
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'UPDATE')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'DELETE')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'TRUNCATE')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'REFERENCES')
    OR pg_catalog.has_table_privilege('service_role', v_tbl, 'TRIGGER') THEN
      RAISE EXCEPTION 'ASSERTION_FAILED: service_role table privileges altered on %.', v_tbl;
    END IF;
  END LOOP;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c,
         pg_catalog.aclexplode(c.relacl) a
    WHERE c.oid IN (
      'public.payment_admin_audit_log'::regclass,
      'public.order_stock_movements'::regclass
    )
      AND a.grantee = 0
  ) INTO v_bad_public_tbl;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute att,
         pg_catalog.aclexplode(att.attacl) a
    WHERE att.attrelid IN (
      'public.payment_admin_audit_log'::regclass,
      'public.order_stock_movements'::regclass
    )
      AND att.attnum > 0
      AND NOT att.attisdropped
      AND a.grantee = 0
  ) INTO v_bad_public_col;

  IF COALESCE(v_bad_public_tbl, false) OR COALESCE(v_bad_public_col, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected PUBLIC ACL detected on immutable target table(s).';
  END IF;

  -- 3d. Verify unrelated payment_refunds FKs and payments.order_id CASCADE FK remain intact.
  SELECT pg_catalog.count(*)
  INTO v_refund_fk_count
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_attribute src
    ON src.attrelid = con.conrelid
   AND src.attnum = con.conkey[1]
  JOIN pg_catalog.pg_attribute dst
    ON dst.attrelid = con.confrelid
   AND dst.attnum = con.confkey[1]
  WHERE con.conrelid = 'public.payment_refunds'::regclass
    AND con.contype = 'f'
    AND con.convalidated
    AND pg_catalog.array_length(con.conkey, 1) = 1
    AND pg_catalog.array_length(con.confkey, 1) = 1
    AND NOT src.attisdropped
    AND NOT dst.attisdropped
    AND dst.attname = 'id'
    AND (
      (src.attname = 'requested_by_user_id' AND con.confrelid = 'auth.users'::regclass AND con.confdeltype = 'n')
      OR (src.attname = 'approved_by_user_id' AND con.confrelid = 'auth.users'::regclass AND con.confdeltype = 'n')
      OR (src.attname = 'cancelled_by_user_id' AND con.confrelid = 'auth.users'::regclass AND con.confdeltype = 'n')
      OR (src.attname = 'order_id' AND con.confrelid = 'public.orders'::regclass AND con.confdeltype = 'r')
      OR (src.attname = 'payment_attempt_id' AND con.confrelid = 'public.payment_attempts'::regclass AND con.confdeltype = 'r')
    );

  IF v_refund_fk_count <> 5 THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Expected all 5 validated payment_refunds FKs postflight, found %.', v_refund_fk_count;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_attribute src
      ON src.attrelid = con.conrelid
     AND src.attnum = con.conkey[1]
    JOIN pg_catalog.pg_attribute dst
      ON dst.attrelid = con.confrelid
     AND dst.attnum = con.confkey[1]
    WHERE con.conrelid = 'public.payments'::regclass
      AND con.confrelid = 'public.orders'::regclass
      AND con.contype = 'f'
      AND con.confdeltype = 'c'
      AND con.convalidated
      AND pg_catalog.array_length(con.conkey, 1) = 1
      AND pg_catalog.array_length(con.confkey, 1) = 1
      AND NOT src.attisdropped
      AND NOT dst.attisdropped
      AND src.attname = 'order_id'
      AND dst.attname = 'id'
  ) INTO v_payments_cascade_ok;

  IF NOT COALESCE(v_payments_cascade_ok, false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: payments.order_id -> orders(id) ON DELETE CASCADE FK missing postflight.';
  END IF;

  -- 3e. Verify exact pre-to-post equality for target-table row counts, indexes,
  --     ACLs, all unrelated constraints, and triggers.
  SELECT pg_catalog.count(*) INTO v_audit_rows FROM public.payment_admin_audit_log;
  SELECT pg_catalog.count(*) INTO v_movements_rows FROM public.order_stock_movements;

  IF v_audit_rows::text <> pg_catalog.current_setting('volkitz_32c19.audit_rows', false)
     OR v_movements_rows::text <> pg_catalog.current_setting('volkitz_32c19.movements_rows', false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Target row counts changed during FK-drop migration (audit=%, movements=%).',
      v_audit_rows, v_movements_rows;
  END IF;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(
            i.indrelid::text || '|' || i.indexrelid::text || '|' || idx.relname || '|' ||
            i.indisunique::text || '|' || i.indisvalid::text || '|' || i.indisready::text || '|' ||
            i.indislive::text || '|' || pg_catalog.pg_get_indexdef(i.indexrelid),
            E'\n' ORDER BY i.indrelid, idx.relname
          )
          FROM pg_catalog.pg_index i
          JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
          WHERE i.indrelid IN (
            'public.payment_admin_audit_log'::regclass,
            'public.order_stock_movements'::regclass,
            'public.payment_refunds'::regclass
          )
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_indexes_hash;

  IF v_indexes_hash <> pg_catalog.current_setting('volkitz_32c19.indexes_hash', false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Index set or validity changed during migration.';
  END IF;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(entry, E'\n' ORDER BY entry)
          FROM (
            SELECT
              'T|' || c.oid::text || '|' || COALESCE(c.relacl::text, '<NULL>') AS entry
            FROM pg_catalog.pg_class c
            WHERE c.oid IN (
              'public.payment_admin_audit_log'::regclass,
              'public.order_stock_movements'::regclass,
              'public.payment_refunds'::regclass
            )
            UNION ALL
            SELECT
              'C|' || a.attrelid::text || '|' || a.attnum::text || '|' || a.attname || '|' ||
              COALESCE(a.attacl::text, '<NULL>') AS entry
            FROM pg_catalog.pg_attribute a
            WHERE a.attrelid IN (
              'public.payment_admin_audit_log'::regclass,
              'public.order_stock_movements'::regclass,
              'public.payment_refunds'::regclass
            )
              AND a.attnum > 0
              AND NOT a.attisdropped
          ) acl_rows
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_acls_hash;

  IF v_acls_hash <> pg_catalog.current_setting('volkitz_32c19.acls_hash', false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Table or column ACLs changed during migration.';
  END IF;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(
            con.conrelid::text || '|' || con.oid::text || '|' || con.conname || '|' ||
            con.contype::text || '|' || con.convalidated::text || '|' ||
            con.confdeltype::text || '|' || pg_catalog.pg_get_constraintdef(con.oid),
            E'\n' ORDER BY con.conrelid, con.conname
          )
          FROM pg_catalog.pg_constraint con
          WHERE con.conrelid IN (
            'public.payment_admin_audit_log'::regclass,
            'public.order_stock_movements'::regclass,
            'public.payment_refunds'::regclass,
            'public.payments'::regclass
          )
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_other_constraints_hash;

  IF v_other_constraints_hash <> pg_catalog.current_setting('volkitz_32c19.other_constraints_hash', false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Unexpected constraint set change detected postflight.';
  END IF;

  SELECT pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to(
        COALESCE((
          SELECT pg_catalog.string_agg(
            t.tgrelid::text || '|' || t.oid::text || '|' || t.tgname || '|' ||
            t.tgtype::text || '|' || t.tgfoid::text || '|' || t.tgenabled::text,
            E'\n' ORDER BY t.tgrelid, t.tgname
          )
          FROM pg_catalog.pg_trigger t
          WHERE NOT t.tgisinternal
            AND t.tgrelid IN (
              'public.payment_admin_audit_log'::regclass,
              'public.order_stock_movements'::regclass,
              'public.payment_refunds'::regclass
            )
        ), ''),
        'UTF8'
      )
    ),
    'hex'
  ) INTO v_triggers_hash;

  IF v_triggers_hash <> pg_catalog.current_setting('volkitz_32c19.triggers_hash', false) THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: Trigger definitions changed during migration.';
  END IF;
END $$;

COMMIT;
