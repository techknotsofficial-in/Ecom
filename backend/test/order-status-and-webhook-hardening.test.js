const { describe, it, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.NODE_ENV = "test";
process.env.SUPABASE_URL = "https://mock-local.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = "mock-service-role-key";
process.env.RAZORPAY_KEY_ID = "rzp_test_mockkey1234";
process.env.RAZORPAY_KEY_SECRET = "mock_razorpay_secret";
process.env.RAZORPAY_WEBHOOK_SECRET = "mock_webhook_secret";

const { app, supabase, razorpay } = require("../server");

const signWebhook = (body) =>
  crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(body)
    .digest("hex");

describe("Customer payment-status recovery & webhook hardening", () => {
  let srv;
  let baseUrl;
  let origEnv;
  let origGetUser;
  let origRpc;
  let origFrom;
  let origOrderFetch;
  let origPaymentFetch;
  let origFetchPayments;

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
    origOrderFetch = razorpay.orders.fetch;
    origPaymentFetch = razorpay.payments.fetch;
    origFetchPayments = razorpay.orders.fetchPayments;

    process.env.PAYMENT_RECOVERY_ENABLED = "true";
    process.env.DISABLE_SHIPPING_DISPATCH = "true";
    process.env.DISABLE_COUPONS = "true";

    supabase.auth.getUser = async (token) => {
      if (token === "user-1-tok") {
        return { data: { user: { id: "user-1", email: "buyer1@example.test" } }, error: null };
      }
      return { data: { user: null }, error: new Error("Invalid token") };
    };
  });

  afterEach(() => {
    supabase.auth.getUser = origGetUser;
    supabase.rpc = origRpc;
    supabase.from = origFrom;
    razorpay.orders.fetch = origOrderFetch;
    razorpay.payments.fetch = origPaymentFetch;
    razorpay.orders.fetchPayments = origFetchPayments;
    for (const k of Object.keys(process.env)) {
      if (!(k in origEnv)) delete process.env[k];
    }
    Object.assign(process.env, origEnv);
  });

  it("GET /checkout/order-status enforces auth, valid Idempotency-Key, and req.user.id scoping", async () => {
    let res = await fetch(`${baseUrl}/checkout/order-status`, {
      headers: { "Idempotency-Key": "chk_1234567890abcdef" },
    });
    assert.equal(res.status, 401);

    res = await fetch(`${baseUrl}/checkout/order-status`, {
      headers: { Authorization: "Bearer user-1-tok", "Idempotency-Key": "bad" },
    });
    assert.equal(res.status, 400);

    const eqCalls = [];
    supabase.from = (table) => ({
      select: () => {
        const chain = {
          eq: (col, val) => {
            eqCalls.push([table, col, val]);
            return chain;
          },
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return chain;
      },
    });

    // Attempted spoof via ?userId=victim must be completely ignored
    res = await fetch(`${baseUrl}/checkout/order-status?userId=victim-user`, {
      headers: {
        Authorization: "Bearer user-1-tok",
        "Idempotency-Key": "chk_1234567890abcdef",
      },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.found, false);
    assert.deepEqual(eqCalls, [
      ["orders", "user_id", "user-1"],
      ["orders", "idempotency_key", "chk_1234567890abcdef"],
    ]);
  });

  it("GET /checkout/order-status returns safe fields only and detects read-only Razorpay capture without mutating DB", async () => {
    const rpcCalls = [];
    supabase.rpc = async (fn) => {
      rpcCalls.push(fn);
      return { data: null, error: null };
    };
    supabase.from = (table) => {
      if (table === "orders") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: async () => ({
            data: {
              id: "ord-rec-1",
              order_number: "VE-REC-1",
              status: "pending",
              payment_state: "unpaid",
              shipping_address: { phone: "9999999999" },
              request_fingerprint: "secret-fp",
              razorpay_signature: "secret-sig",
            },
            error: null,
          }),
        };
        return chain;
      }
      if (table === "payment_attempts") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: async () => ({
            data: { razorpay_order_id: "order_rzp_rec_1", status: "gateway_order_created" },
            error: null,
          }),
        };
        return chain;
      }
      throw new Error(`Unexpected table: ${table}`);
    };

    razorpay.orders.fetchPayments = async () => ({
      items: [{ id: "pay_123", order_id: "order_rzp_rec_1", status: "captured" }],
    });

    const res = await fetch(`${baseUrl}/checkout/order-status`, {
      headers: {
        Authorization: "Bearer user-1-tok",
        "Idempotency-Key": "chk_1234567890abcdef",
      },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.found, true);
    assert.equal(body.orderNumber, "VE-REC-1");
    assert.equal(body.providerCaptureDetected, true);
    assert.match(body.message, /do not make another payment/i);
    assert.deepEqual(Object.keys(body).sort(), [
      "found",
      "message",
      "orderNumber",
      "orderStatus",
      "paymentState",
      "providerCaptureDetected",
      "success",
    ]);
    assert.equal(rpcCalls.length, 0);
  });

  it("webhook dead-letters payment/order mismatch and retries authorized non-captured payment with 503", async () => {
    const finalized = [];
    supabase.rpc = async (fn, args) => {
      if (fn === "claim_webhook_event") {
        return { data: { outcome: "claimed", webhook_id: "wh-1", claim_token: "tok-1" }, error: null };
      }
      if (fn === "finalize_webhook_event") {
        finalized.push(args);
        return { data: { success: true, outcome: "finalized" }, error: null };
      }
      return { data: null, error: null };
    };
    supabase.from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    });

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_1", order_id: "order_1" } } },
    });

    razorpay.orders.fetch = async () => ({ id: "order_1", receipt: "ord-1", currency: "INR", amount: 10000 });
    razorpay.payments.fetch = async () => ({ id: "pay_1", order_id: "order_OTHER", status: "captured", currency: "INR", amount: 10000 });

    let res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": signWebhook(payload), "x-razorpay-event-id": "evt_mismatch" },
      body: payload,
    });
    assert.equal(res.status, 200);
    assert.equal(finalized[0].p_status, "dead_letter");

    finalized.length = 0;
    razorpay.payments.fetch = async () => ({ id: "pay_1", order_id: "order_1", status: "authorized", currency: "INR", amount: 10000 });
    res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": signWebhook(payload), "x-razorpay-event-id": "evt_auth" },
      body: payload,
    });
    assert.equal(res.status, 503);
    assert.equal(finalized[0].p_status, "retry_pending");
  });

  it("webhook records transient fulfillment error and returns 503 retry_pending instead of 200 fulfilled", async () => {
    const rpcCalls = [];
    supabase.from = () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }),
    });
    supabase.rpc = async (fn, args) => {
      rpcCalls.push({ fn, args });
      if (fn === "claim_webhook_event") {
        return { data: { outcome: "claimed", webhook_id: "wh-2", claim_token: "tok-2" }, error: null };
      }
      if (fn === "record_payment_capture") {
        return { data: { success: true, outcome: "captured_pending_fulfillment", attempt_id: "att-2" }, error: null };
      }
      if (fn === "fulfill_captured_order") {
        return { data: null, error: { code: "40001", message: "could not serialize access" } };
      }
      if (fn === "record_fulfillment_transient_error") {
        return { data: { success: true, outcome: "retry_scheduled" }, error: null };
      }
      if (fn === "finalize_webhook_event") {
        return { data: { success: true, outcome: "finalized" }, error: null };
      }
      return { data: null, error: null };
    };
    razorpay.orders.fetch = async () => ({ id: "order_2", receipt: "ord-2", currency: "INR", amount: 25000 });
    razorpay.payments.fetch = async () => ({ id: "pay_2", order_id: "order_2", status: "captured", currency: "INR", amount: 25000, method: "upi", created_at: 1700000000 });

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_2", order_id: "order_2" } } },
    });
    const res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": signWebhook(payload), "x-razorpay-event-id": "evt_transient" },
      body: payload,
    });
    assert.equal(res.status, 503);
    assert.deepEqual(rpcCalls.map((c) => c.fn), [
      "claim_webhook_event",
      "record_payment_capture",
      "fulfill_captured_order",
      "record_fulfillment_transient_error",
      "finalize_webhook_event",
    ]);
    assert.equal(rpcCalls[4].args.p_status, "retry_pending");
  });

  it("webhook does not falsely mark legacy_fulfillment_reconciled when RPC fails, and returns 500 when finalize fails", async () => {
    const finalized = [];
    supabase.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { id: "p-legacy", order_id: "ord-leg", transaction_id: "pay_leg" }, error: null }),
        }),
      }),
    });
    supabase.rpc = async (fn, args) => {
      if (fn === "claim_webhook_event") {
        return { data: { outcome: "claimed", webhook_id: "wh-3", claim_token: "tok-3" }, error: null };
      }
      if (fn === "reconcile_legacy_fulfilled_payment") {
        return { data: null, error: { message: "db connection dropped" } };
      }
      if (fn === "finalize_webhook_event") {
        finalized.push(args);
        if (args.p_status === "retry_pending") {
          return { data: { success: true, outcome: "finalized" }, error: null };
        }
      }
      return { data: null, error: null };
    };
    razorpay.orders.fetch = async () => ({ id: "order_leg", receipt: "ord-leg", currency: "INR", amount: 15000 });
    razorpay.payments.fetch = async () => ({ id: "pay_leg", order_id: "order_leg", status: "captured", currency: "INR", amount: 15000, method: "card", created_at: 1700000000 });

    const payload = JSON.stringify({
      event: "payment.captured",
      payload: { payment: { entity: { id: "pay_leg", order_id: "order_leg" } } },
    });
    let res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": signWebhook(payload), "x-razorpay-event-id": "evt_leg_err" },
      body: payload,
    });
    assert.equal(res.status, 503);
    assert.equal(finalized[0].p_status, "retry_pending");

    // finalize_webhook_event error returns 500
    supabase.rpc = async (fn) => {
      if (fn === "claim_webhook_event") {
        return { data: { outcome: "claimed", webhook_id: "wh-4", claim_token: "tok-4" }, error: null };
      }
      if (fn === "finalize_webhook_event") {
        return { data: null, error: { message: "write failed" } };
      }
      return { data: null, error: null };
    };
    const ignoredPayload = JSON.stringify({ event: "refund.created", payload: {} });
    res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-razorpay-signature": signWebhook(ignoredPayload), "x-razorpay-event-id": "evt_fin_err" },
      body: ignoredPayload,
    });
    assert.equal(res.status, 500);
  });

  it("checkout/verify returns 202 (not 400) for existing payment on payment_review order in recovery mode", async () => {
    supabase.from = (table) => ({
      select: () => ({
        eq: () => ({
          single: async () =>
            table === "orders"
              ? { data: { id: "ord-rev", user_id: "user-1", order_number: "VE-REV", status: "payment_review", payment_state: "captured", total: 500 }, error: null }
              : { data: null, error: null },
          maybeSingle: async () =>
            table === "payments"
              ? { data: { id: "pay-row-1", order_id: "ord-rev", status: "captured", transaction_id: "pay_rev" }, error: null }
              : { data: null, error: null },
        }),
      }),
    });

    const sig = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update("order_rev|pay_rev")
      .digest("hex");

    const res = await fetch(`${baseUrl}/checkout/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer user-1-tok" },
      body: JSON.stringify({
        razorpay_order_id: "order_rev",
        razorpay_payment_id: "pay_rev",
        razorpay_signature: sig,
        internalOrderId: "ord-rev",
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 202);
    assert.equal(body.code, "PAYMENT_UNDER_REVIEW");
    assert.match(body.message, /do not make another payment/i);
  });
});
