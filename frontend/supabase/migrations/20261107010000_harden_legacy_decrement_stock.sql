-- ==============================================================================
-- HARDEN LEGACY public.decrement_stock(uuid, integer) (NO DROP)
-- ==============================================================================
-- Purpose:
--   Remediates the legacy SECURITY DEFINER decrement_stock() function defined in
--   20260815000000_security_rebuild.sql:
--     - Fixes missing search_path (sets empty search_path = '')
--     - Fully qualifies pg_catalog / public object references
--     - Rejects NULL and non-positive quantities (prevents negative-qty inflation)
--     - Restricts EXECUTE to service_role only (revokes PUBLIC, anon, authenticated)
--   Does NOT drop the function (safest first step until external callers are
--   audited and confirmed absent).
--
-- Target: Staging (xhvvhgixuzyukqzmagpo) first. DO NOT run against production
--         (bcynbivxbunlbpmxumjq) without separate approval and caller audit.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.decrement_stock(
  p_product_id uuid,
  p_quantity integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_current_stock integer;
BEGIN
  IF p_product_id IS NULL THEN
    RAISE EXCEPTION 'PRODUCT_ID_REQUIRED: Product ID cannot be NULL.'
      USING ERRCODE = '22023';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'INVALID_QUANTITY: Quantity must be a strictly positive integer.'
      USING ERRCODE = '22023';
  END IF;

  -- Lock the product row for update to prevent concurrent race conditions
  SELECT p.stock
  INTO v_current_stock
  FROM public.products p
  WHERE p.id = p_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product not found'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_current_stock < p_quantity THEN
    RAISE EXCEPTION 'Insufficient stock. Available: %, Requested: %', v_current_stock, p_quantity
      USING ERRCODE = '23514';
  END IF;

  UPDATE public.products
  SET stock = stock - p_quantity
  WHERE id = p_product_id;

  RETURN true;
END;
$$;

ALTER FUNCTION public.decrement_stock(uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.decrement_stock(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decrement_stock(uuid, integer) TO service_role;

DO $$
DECLARE
  v_oid oid;
  v_ok boolean;
BEGIN
  v_oid := pg_catalog.to_regprocedure('public.decrement_stock(uuid,integer)');
  IF v_oid IS NULL THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: public.decrement_stock(uuid, integer) missing.';
  END IF;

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
    RAISE EXCEPTION 'ASSERTION_FAILED: decrement_stock owner, SECURITY DEFINER, or empty search_path check failed.';
  END IF;

  IF pg_catalog.has_function_privilege('anon', v_oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('authenticated', v_oid, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'ASSERTION_FAILED: decrement_stock EXECUTE privileges invalid.';
  END IF;
END $$;

COMMIT;
