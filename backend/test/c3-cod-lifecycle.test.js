const { describe, it, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://mock-local.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "mock-service-role-key";
process.env.RAZORPAY_KEY_ID = "rzp_test_mockkey1234";
process.env.RAZORPAY_KEY_SECRET = "mock_razorpay_secret";
process.env.RAZORPAY_WEBHOOK_SECRET = "mock_webhook_secret";

const {
  app,
  supabase,
  razorpay,
  computeRequestFingerprint,
  mapSafeRpcError,
  isShippingDispatchDisabled,
} = require("../server");
const { runPreflightGuard } = require("../scripts/preflight-staging-guard");

const ROOT = path.resolve(__dirname, "..", "..");
const MIG_DIR = path.join(ROOT, "frontend", "supabase", "migrations");
const PREREQ_SQL = fs.readFileSync(path.join(MIG_DIR, "20261107000000_baseline_prerequisites_reconcile.sql"), "utf8");
const DEC_SQL = fs.readFileSync(path.join(MIG_DIR, "20261107010000_harden_legacy_decrement_stock.sql"), "utf8");
const C3_SQL = fs.readFileSync(path.join(MIG_DIR, "20261223191500_cod_lifecycle_and_audit_hardening.sql"), "utf8");

function sha256File(rel) {
  return crypto.createHash("sha256").update(fs.readFileSync(path.join(MIG_DIR, rel))).digest("hex").toUpperCase();
}

describe("Batch 3.2C-3 static SQL contract checks", () => {
  it("preserves C-1, C-1.9, and C-2 untouched", () => {
    assert.equal(sha256File("20261222154700_payment_recovery_schema.sql"), "472F67147CEE107777401F1862E9EAC615E003D697702E6775B1EC4DC428A92C");
    assert.equal(sha256File("20261222163000_drop_immutable_audit_fks.sql"), "72026F14B2664D4B3EE03E982843F37A9BE127CDAFFEB5B47FD9522E13418153");
    assert.equal(sha256File("20261222180400_payment_recovery_rpcs.sql"), "B0DF7EBA0DD217B65F0FDC5EEF270126960C5CE723579BB44152DC9F826E1602");
  });

  it("reconciles prerequisites idempotently without overwriting process_order_payment or manage_user_role", () => {
    assert.match(PREREQ_SQL, /ALTER TYPE public\.app_role ADD VALUE IF NOT EXISTS 'super_admin'/);
    assert.match(PREREQ_SQL, /idx_payments_order_id_unique/);
    assert.match(PREREQ_SQL, /TO authenticated/);
    assert.equal(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.process_order_payment/i.test(PREREQ_SQL), false);
    assert.equal(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.manage_user_role/i.test(PREREQ_SQL), false);
  });

  it("hardens decrement_stock with empty search_path, positive qty guard, and service_role-only EXECUTE", () => {
    assert.match(DEC_SQL, /SECURITY DEFINER/);
    assert.match(DEC_SQL, /SET search_path = ''/);
    assert.match(DEC_SQL, /p_quantity IS NULL OR p_quantity <= 0/);
    assert.match(DEC_SQL, /pg_catalog\.pg_get_userbyid\(p\.proowner\) = 'postgres'/);
    assert.match(DEC_SQL, /REVOKE ALL ON FUNCTION public\.decrement_stock\(uuid, integer\) FROM PUBLIC, anon, authenticated, service_role/);
    assert.match(DEC_SQL, /GRANT EXECUTE ON FUNCTION public\.decrement_stock\(uuid, integer\) TO service_role/);
    assert.equal(/DROP FUNCTION/i.test(DEC_SQL), false);
  });

  it("C-3 enforces Option A COD invariants, effective_role audit, product delete guard, and partial unique index", () => {
    assert.match(C3_SQL, /ADD COLUMN cod_collected_at timestamptz NULL/);
    assert.match(C3_SQL, /ADD COLUMN cod_collection_reference text NULL/);
    assert.match(C3_SQL, /ADD COLUMN cod_collected_by_actor_ref uuid NULL/);
    assert.equal(/cod_collected_by_actor_ref uuid NULL REFERENCES/i.test(C3_SQL), false);
    assert.match(C3_SQL, /payment_admin_audit_log_actor_role_check[\s\S]*'super_admin'/);
    assert.match(C3_SQL, /order_stock_movements_actor_role_check[\s\S]*'super_admin'/);
    assert.match(C3_SQL, /provider_reconciliation_runs_actor_role_check[\s\S]*'super_admin'/);
    assert.match(C3_SQL, /'cod_order_placed'/);
    assert.match(C3_SQL, /'cod_cash_collected'/);
    assert.match(C3_SQL, /CREATE UNIQUE INDEX idx_order_items_order_product_unique[\s\S]*WHERE product_id IS NOT NULL/);
    assert.match(C3_SQL, /CREATE TRIGGER trg_products_guard_delete[\s\S]*BEFORE DELETE ON public\.products/);
    assert.match(C3_SQL, /USE_COD_RPC/);
    assert.match(C3_SQL, /COUPONS_DISABLED/);
    assert.match(C3_SQL, /STOCK_OVERFLOW/);
    assert.match(C3_SQL, /COLLECTION_REFERENCE_CONFLICT/);
    // Zero hardcoded 'admin' literal in actor_role inserts or assignments
    assert.equal(/v_actor_role\s*:=\s*'admin'/.test(C3_SQL), false);
    assert.equal(/p_actor_user_id,\s*'admin',/.test(C3_SQL), false);
    assert.equal(/WHEN p_actor_user_id IS NOT NULL THEN 'admin'/.test(C3_SQL), false);
    assert.equal(/p_actor_user_id,\s*'admin'\s*\)/.test(C3_SQL), false);
    // Zero payment_attempts insertion inside place_cod_order_idempotent
    const codStart = C3_SQL.indexOf("CREATE FUNCTION public.place_cod_order_idempotent(");
    const codEnd = C3_SQL.indexOf("$$;", codStart);
    const codBody = C3_SQL.slice(codStart, codEnd);
    assert.equal(/INSERT INTO public\.payment_attempts/i.test(codBody), false);
    assert.match(codBody, /'processing'/);
    assert.match(codBody, /'cod_pending'/);
    assert.match(codBody, /'cod_order_placed'/);
    assert.match(codBody, /'service_role'/);
    // Verify record_cod_cash_collected never mutates orders.status and never inserts order_tracking
    const colStart = C3_SQL.indexOf("CREATE FUNCTION public.record_cod_cash_collected(");
    const colEnd = C3_SQL.indexOf("$$;", colStart);
    const colBody = C3_SQL.slice(colStart, colEnd);
    assert.equal(/INSERT INTO public\.order_tracking/i.test(colBody), false);
    assert.equal(/UPDATE\s+public\.orders\s+SET\s+(?:(?!WHERE)[\s\S])*\bstatus\s*=/i.test(colBody), false);
    assert.match(colBody, /UPDATE public\.payments[\s\S]*SET status = 'completed'/);
  });

  it("staging preflight guard blocks Shiprocket creds when DISABLE_SHIPPING_DISPATCH is not true", () => {
    const prev = { ...process.env };
    try {
      process.env.SUPABASE_URL = "https://xhvvhgixuzyukqzmagpo.supabase.co";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "valid_mock_service_key";
      process.env.RAZORPAY_KEY_ID = "rzp_test_12345678";
      process.env.RAZORPAY_KEY_SECRET = "valid_mock_secret";
      process.env.RAZORPAY_WEBHOOK_SECRET = "valid_mock_wh_secret";
      process.env.SHIPROCKET_EMAIL = "ops@example.com";
      process.env.DISABLE_SHIPPING_DISPATCH = "false";
      assert.equal(runPreflightGuard({ envPath: path.join(__dirname, "__nonexistent__") }), false);

      delete process.env.SHIPROCKET_EMAIL;
      process.env.DISABLE_SHIPPING_DISPATCH = "true";
      assert.equal(runPreflightGuard({ envPath: path.join(__dirname, "__nonexistent__") }), true);
    } finally {
      for (const k of Object.keys(process.env)) {
        if (!(k in prev)) delete process.env[k];
      }
      Object.assign(process.env, prev);
    }
  });
});

describe("Batch 3.2C-3 Express recovery, COD, security & Shiprocket guard tests", () => {
  let srv;
  let baseUrl;
  let origGetUser;
  let origRpc;
  let origFrom;
  let origRzpOrderCreate;
  let origRzpOrderFetch;
  let origRzpPaymentFetch;
  let origEnv;

  before(async () => {
    srv = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${srv.address().port}`;
  });

  after(async () => {
    if (srv) await new Promise((resolve) => srv.close(resolve));
  });

  beforeEach(() => {
    origEnv = { ...process.env };
    origGetUser = supabase.auth.getUser;
    origRpc = supabase.rpc;
    origFrom = supabase.from;
    origRzpOrderCreate = razorpay.orders.create;
    origRzpOrderFetch = razorpay.orders.fetch;
    origRzpPaymentFetch = razorpay.payments.fetch;

    process.env.PAYMENT_RECOVERY_ENABLED = "true";
    process.env.DISABLE_SHIPPING_DISPATCH = "true";
    process.env.DISABLE_COUPONS = "true";
    process.env.SUPABASE_URL = "https://mock-local.supabase.co";

    supabase.auth.getUser = async (token) => {
      if (token === "cust-token") return { data: { user: { id: "user-1", email: "c@example.com" } }, error: null };
      if (token === "admin-token") return { data: { user: { id: "admin-1", email: "a@example.com" } }, error: null };
      if (token === "super-token") return { data: { user: { id: "super-1", email: "s@example.com" } }, error: null };
      return { data: { user: null }, error: new Error("sensitive-auth-detail") };
    };
  });

  afterEach(() => {
    supabase.auth.getUser = origGetUser;
    supabase.rpc = origRpc;
    supabase.from = origFrom;
    razorpay.orders.create = origRzpOrderCreate;
    razorpay.orders.fetch = origRzpOrderFetch;
    razorpay.payments.fetch = origRzpPaymentFetch;
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  });

  const validAddress = {
    full_name: "Ada Lovelace",
    phone: "9876543210",
    address_line: "42 Circuit Road",
    city: "Chennai",
    state: "Tamil Nadu",
    pincode: "600001",
  };

  it("sanitizes 401 auth errors and disables Shiprocket for staging ref even with creds", async () => {
    const res = await fetch(`${baseUrl}/create-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer bad-token" },
      body: JSON.stringify({}),
    });
    const body = await res.json();
    assert.equal(res.status, 401);
    assert.equal("error" in body, false);
    assert.equal(JSON.stringify(body).includes("sensitive-auth-detail"), false);

    process.env.DISABLE_SHIPPING_DISPATCH = "false";
    process.env.SHIPROCKET_EMAIL = "a@b.com";
    process.env.SHIPROCKET_PASSWORD = "pw";
    process.env.SUPABASE_URL = "https://xhvvhgixuzyukqzmagpo.supabase.co";
    assert.equal(isShippingDispatchDisabled(), true);
  });

  it("rejects coupons with 400 COUPONS_DISABLED in recovery mode", async () => {
    const res = await fetch(`${baseUrl}/create-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer cust-token" },
      body: JSON.stringify({
        items: [{ productId: "p-1", quantity: 1 }],
        couponCode: "SAVE10",
        shippingAddress: validAddress,
        paymentMethod: "cod",
        idempotencyKey: "chk_1234567890abcdef",
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.code, "COUPONS_DISABLED");
  });

  it("aggregates duplicate cart lines and routes COD to place_cod_order_idempotent", async () => {
    let capturedRpc = null;
    supabase.rpc = async (fn, args) => {
      capturedRpc = { fn, args };
      return {
        data: {
          success: true,
          outcome: "created",
          idempotent_replay: false,
          order_id: "ord-1",
          order_number: "VE-20261223-123456",
          order_status: "processing",
          payment_state: "cod_pending",
          total_paise: 120000,
        },
        error: null,
      };
    };

    const res = await fetch(`${baseUrl}/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer cust-token",
        "Idempotency-Key": "chk_1234567890abcdef",
      },
      body: JSON.stringify({
        items: [
          { productId: "prod-a", quantity: 2 },
          { productId: "prod-a", quantity: 3 },
        ],
        shippingAddress: validAddress,
        paymentMethod: "cod",
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.orderNumber, "VE-20261223-123456");
    assert.equal(body.paymentState, "cod_pending");
    assert.equal(capturedRpc.fn, "place_cod_order_idempotent");
    assert.deepEqual(capturedRpc.args.p_items, [{ product_id: "prod-a", quantity: 5 }]);
    assert.equal(
      capturedRpc.args.p_request_fingerprint,
      computeRequestFingerprint({
        userId: "user-1",
        items: [{ product_id: "prod-a", quantity: 5 }],
        shippingAddress: validAddress,
        paymentMethod: "cod",
      })
    );
  });

  it("handles prepaid recovery capture-before-fulfill and preserves evidence on stock shortage (202)", async () => {
    const calls = [];
    supabase.from = (tbl) => ({
      select: () => ({
        eq: () => ({
          single: async () =>
            tbl === "orders"
              ? { data: { id: "ord-2", user_id: "user-1", order_number: "VE-2", status: "pending", payment_state: "unpaid", total: 500 }, error: null }
              : { data: null, error: null },
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
    });
    razorpay.orders.fetch = async () => ({ id: "order_abc", receipt: "ord-2", currency: "INR", amount: 50000 });
    razorpay.payments.fetch = async () => ({ id: "pay_xyz", order_id: "order_abc", status: "captured", currency: "INR", amount: 50000, method: "upi", created_at: 1700000000 });
    supabase.rpc = async (fn) => {
      calls.push(fn);
      if (fn === "record_payment_capture") {
        return { data: { success: true, outcome: "captured_pending_fulfillment", attempt_id: "att-1" }, error: null };
      }
      if (fn === "fulfill_captured_order") {
        return {
          data: {
            success: false,
            outcome: "insufficient_stock_refund_required",
            error_code: "INSUFFICIENT_STOCK",
            order_status: "payment_review",
            payment_state: "refund_required",
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const sig = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update("order_abc|pay_xyz")
      .digest("hex");

    const res = await fetch(`${baseUrl}/checkout/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer cust-token" },
      body: JSON.stringify({
        razorpay_order_id: "order_abc",
        razorpay_payment_id: "pay_xyz",
        razorpay_signature: sig,
        internalOrderId: "ord-2",
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 202);
    assert.deepEqual(calls, ["record_payment_capture", "fulfill_captured_order"]);
    assert.match(body.message, /do not make another payment/i);
  });

  it("handles prepaid gateway creation timeout via attach_razorpay_order(timeout_unknown)", async () => {
    const rpcCalls = [];
    supabase.rpc = async (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "create_order_draft_idempotent") {
        return { data: { success: true, order_id: "ord-3", order_number: "VE-3", attempt_id: "att-3", total_paise: 50000, razorpay_order_id: null }, error: null };
      }
      return { data: { success: true, outcome: "gateway_create_unknown" }, error: null };
    };
    razorpay.orders.create = async () => {
      throw new Error("socket hang up");
    };

    const res = await fetch(`${baseUrl}/create-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer cust-token" },
      body: JSON.stringify({
        items: [{ productId: "prod-a", quantity: 1 }],
        shippingAddress: validAddress,
        paymentMethod: "prepaid",
        idempotencyKey: "chk_gateway_timeout_1234",
      }),
    });
    assert.equal(res.status, 502);
    assert.equal(rpcCalls[1].fn, "attach_razorpay_order");
    assert.equal(rpcCalls[1].args.p_outcome, "timeout_unknown");
  });

  it("deduplicates webhooks and routes captured events through claim -> capture -> fulfill -> finalize", async () => {
    const rpcCalls = [];
    supabase.from = (tbl) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            tbl === "payments" ? { data: null, error: null } : { data: null, error: null },
        }),
      }),
    });
    supabase.rpc = async (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "claim_webhook_event") {
        if (args.p_event_id === "evt_dup") return { data: { outcome: "duplicate_processed" }, error: null };
        return { data: { outcome: "claimed", webhook_id: "wh-1", claim_token: "tok-1" }, error: null };
      }
      if (fn === "record_payment_capture") {
        return { data: { success: true, outcome: "captured_pending_fulfillment", attempt_id: "att-wh" }, error: null };
      }
      if (fn === "fulfill_captured_order") {
        return { data: { success: true, outcome: "fulfilled" }, error: null };
      }
      return { data: { success: true, outcome: "finalized" }, error: null };
    };
    razorpay.orders.fetch = async () => ({ id: "order_wh", receipt: "ord-wh", currency: "INR", amount: 10000 });
    razorpay.payments.fetch = async () => ({ id: "pay_wh", order_id: "order_wh", status: "captured", currency: "INR", amount: 10000, method: "card", created_at: 1700000000 });

    const payload = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { id: "pay_wh", order_id: "order_wh" } } } });
    const sig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET).update(payload).digest("hex");

    const dupRes = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": sig, "x-razorpay-event-id": "evt_dup" },
      body: payload,
    });
    assert.equal(dupRes.status, 200);
    assert.equal(rpcCalls.length, 1);

    rpcCalls.length = 0;
    const okRes = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": sig, "x-razorpay-event-id": "evt_new" },
      body: payload,
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(
      rpcCalls.map((c) => c.fn),
      ["claim_webhook_event", "record_payment_capture", "fulfill_captured_order", "finalize_webhook_event"]
    );
    assert.equal(rpcCalls[3].args.p_claim_token, "tok-1");
    assert.equal(rpcCalls[3].args.p_domain_outcome, "fulfilled");
  });

  it("enforces admin RBAC and maps COD collection / transition errors safely", async () => {
    supabase.rpc = async (fn, args) => {
      if (fn === "has_role") {
        if (args._user_id === "admin-1" && args._role === "admin") return { data: true, error: null };
        if (args._user_id === "super-1" && args._role === "super_admin") return { data: true, error: null };
        return { data: false, error: null };
      }
      if (fn === "record_cod_cash_collected") {
        if (args.p_collection_reference === "CONFLICT") {
          return { data: null, error: { message: "COLLECTION_REFERENCE_CONFLICT: secret sql detail" } };
        }
        return { data: { success: true, outcome: "collected", payment_state: "cod_collected", payment_status: "completed" }, error: null };
      }
      if (fn === "admin_transition_order_status") {
        return { data: { success: true, outcome: "transitioned", order_status: args.p_target_status, payment_state: "voided", restocked: true }, error: null };
      }
      return { data: null, error: null };
    };

    // Unauthenticated -> 401
    let res = await fetch(`${baseUrl}/admin/orders/ord-1/cod-collected`, { method: "POST" });
    assert.equal(res.status, 401);

    // Non-admin customer -> 403
    res = await fetch(`${baseUrl}/admin/orders/ord-1/cod-collected`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer cust-token" },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 403);

    // Admin conflicting reference -> 409 sanitized
    res = await fetch(`${baseUrl}/admin/orders/ord-1/cod-collected`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer admin-token" },
      body: JSON.stringify({ collectionReference: "CONFLICT" }),
    });
    let body = await res.json();
    assert.equal(res.status, 409);
    assert.equal(body.code, "COLLECTION_REFERENCE_CONFLICT");
    assert.equal(JSON.stringify(body).includes("secret sql detail"), false);

    // Super Admin collection -> 200
    res = await fetch(`${baseUrl}/admin/orders/ord-1/cod-collected`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer super-token" },
      body: JSON.stringify({ collectionReference: "REM-101" }),
    });
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.payment_state, "cod_collected");

    // Admin cancel with explicit restock -> 200
    res = await fetch(`${baseUrl}/admin/orders/ord-1/transition`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer admin-token" },
      body: JSON.stringify({ targetStatus: "cancelled", restockItems: true }),
    });
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.restocked, true);

    assert.equal(mapSafeRpcError({ message: "COD_DEDUCTION_UNVERIFIED: raw" }).status, 409);
    assert.equal(mapSafeRpcError({ message: "unknown boom" }).status, 500);
  });
});
