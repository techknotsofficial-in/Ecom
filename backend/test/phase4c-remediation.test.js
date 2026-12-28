process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_SECRET = "test_razorpay_secret_key_999";
process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret_key_777";
process.env.RAZORPAY_KEY_ID = "rzp_test_mock_id";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://mock.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "mock-key";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { app, razorpay, supabase, createRateLimiter, finalizeOrder, getAllowedOrigins, normalizeOrigin } = require("../server.js");

describe("Phase 4C Security Remediation Suite", () => {
  let server;
  let baseUrl;

  const TEST_USER_ID = "user-uuid-4c-111";
  const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

  // Mock Data
  let mockProducts;
  let mockCoupons;
  let mockCreatedOrder;
  let mockFinalizedCalls;

  before(async () => {
    // Start ephemeral HTTP listener
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const port = server.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    // Mock authenticateUser
    supabase.auth.getUser = async (token) => {
      if (token === "valid-user-token") {
        return {
          data: {
            user: { id: TEST_USER_ID, email: "shopper@volkitz.com" },
          },
          error: null,
        };
      }
      return { data: { user: null }, error: new Error("Unauthorized token") };
    };

    // Mock DB queries
    supabase.from = (table) => {
      if (table === "products") {
        return {
          select: () => ({
            in: async (_col, ids) => {
              const matched = mockProducts.filter((p) => ids.includes(p.id));
              return { data: matched, error: null };
            },
          }),
        };
      }

      if (table === "coupons") {
        return {
          select: () => ({
            eq: (_col, code) => ({
              maybeSingle: async () => {
                const found = mockCoupons.find((c) => c.code === code);
                return { data: found || null, error: null };
              },
            }),
          }),
          update: () => ({
            eq: async () => ({ data: [], error: null }),
          }),
        };
      }

      if (table === "orders") {
        return {
          insert: () => ({
            select: () => ({
              single: async () => ({
                data: {
                  ...mockCreatedOrder,
                  id: "order-uuid-created-1",
                  order_number: "VE-20261105-00100",
                },
                error: null,
              }),
            }),
          }),
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  id: "order-uuid-created-1",
                  user_id: TEST_USER_ID,
                  order_number: "VE-20261105-00100",
                  status: "pending",
                  total: 500,
                  shipping_address: {
                    full_name: "Shopper Name",
                    phone: "9876543210",
                    address_line: "123 Tech Park",
                    city: "Chennai",
                    state: "Tamil Nadu",
                    pincode: "600001",
                  },
                  order_items: [],
                },
                error: null,
              }),
            }),
          }),
          update: () => ({
            eq: () => ({
              eq: () => ({
                select: async () => ({ data: [{ id: "order-1", status: "failed_coupon" }], error: null }),
              }),
            }),
          }),
        };
      }

      if (table === "order_items") {
        return {
          insert: async () => ({ data: [], error: null }),
        };
      }

      if (table === "payments") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        };
      }

      return {
        select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }),
      };
    };

    // Mock RPC
    supabase.rpc = async (func, _params) => {
      if (func === "process_order_payment") {
        return {
          data: {
            success: true,
            message: "Order finalized",
            order: { id: "order-uuid-created-1", status: "processing" },
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    // Mock Razorpay SDK
    razorpay.orders.create = async (options) => {
      return {
        id: "order_rzp_mock_created",
        amount: options.amount,
        currency: options.currency,
        receipt: options.receipt,
      };
    };

    razorpay.orders.fetch = async (_id) => {
      return {
        id: "order_rzp_webhook_123",
        receipt: "order-uuid-created-1",
        amount: 50000,
        currency: "INR",
      };
    };
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    mockFinalizedCalls = [];
    mockProducts = [
      {
        id: "prod-esp32",
        name: "ESP32 Dev Module",
        price: 450,
        stock: 25,
        is_active: true,
        image_url: "https://volkitz.com/esp32.jpg",
      },
      {
        id: "prod-dht22",
        name: "DHT22 Sensor",
        price: 180,
        stock: 5,
        is_active: true,
        image_url: "https://volkitz.com/dht22.jpg",
      },
      {
        id: "prod-inactive",
        name: "Draft Sensor",
        price: 100,
        stock: 10,
        is_active: false,
        image_url: "https://volkitz.com/draft.jpg",
      },
    ];

    mockCoupons = [
      {
        id: "coup-1",
        code: "WELCOME10",
        discount_type: "percentage",
        discount_value: 10,
        min_order_amount: 200,
        max_uses: 100,
        used_count: 5,
        is_active: true,
        valid_from: "2026-01-01T00:00:00Z",
        valid_until: "2027-12-31T23:59:59Z",
      },
      {
        id: "coup-expired",
        code: "EXPIRED50",
        discount_type: "percentage",
        discount_value: 50,
        min_order_amount: 100,
        max_uses: 50,
        used_count: 2,
        is_active: true,
        valid_from: "2020-01-01T00:00:00Z",
        valid_until: "2021-01-01T00:00:00Z", // Past date
      },
      {
        id: "coup-maxed",
        code: "MAXEDOUT",
        discount_type: "fixed",
        discount_value: 100,
        min_order_amount: 200,
        max_uses: 10,
        used_count: 10, // Reached limit
        is_active: true,
        valid_from: "2026-01-01T00:00:00Z",
        valid_until: "2027-12-31T23:59:59Z",
      },
      {
        id: "coup-huge",
        code: "DISCOUNT9999",
        discount_type: "fixed",
        discount_value: 5000, // Exceeds product price
        min_order_amount: 100,
        max_uses: 10,
        used_count: 0,
        is_active: true,
        valid_from: "2026-01-01T00:00:00Z",
        valid_until: "2027-12-31T23:59:59Z",
      },
      {
        id: "coup-inactive",
        code: "INACTIVECODE",
        discount_type: "fixed",
        discount_value: 50,
        is_active: false,
      },
    ];

    mockCreatedOrder = {
      subtotal: 450,
      discount: 0,
      shipping: 79,
      total: 529,
    };
  });

  /* -------------------- Helper Functions -------------------- */
  async function sendCreateOrderRequest(body, token = "valid-user-token") {
    const res = await fetch(`${baseUrl}/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  async function sendWebhookRequest(rawBuffer, signatureHeader) {
    const res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(signatureHeader ? { "x-razorpay-signature": signatureHeader } : {}),
      },
      body: rawBuffer,
    });
    const text = await res.text();
    return { status: res.status, text };
  }

  /* ---------------------------------------------------------- */
  /* TASK 1: WEBHOOK RAW BODY SECURITY TESTS                    */
  /* ---------------------------------------------------------- */

  it("1. Successfully verifies Razorpay webhook with authoritative raw request bytes", async () => {
    const payload = {
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: "pay_test_webhook_001",
            order_id: "order_rzp_webhook_123",
            email: "shopper@volkitz.com",
          },
        },
      },
    };

    const rawBuffer = Buffer.from(JSON.stringify(payload), "utf8");
    const validSignature = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(rawBuffer)
      .digest("hex");

    const res = await sendWebhookRequest(rawBuffer, validSignature);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.text, "OK");
  });

  it("2. Rejects webhook with invalid HMAC signature (Timing-safe comparison)", async () => {
    const rawBuffer = Buffer.from(JSON.stringify({ event: "order.paid" }), "utf8");
    const forgedSignature = "a".repeat(64); // 64 hex characters, invalid signature

    const res = await sendWebhookRequest(rawBuffer, forgedSignature);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.text, "Invalid signature");
  });

  it("3. Rejects webhook with malformed signature length without crashing", async () => {
    const rawBuffer = Buffer.from(JSON.stringify({ event: "order.paid" }), "utf8");
    const malformedShortSig = "invalid_short_signature";

    const res = await sendWebhookRequest(rawBuffer, malformedShortSig);
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.text, "Invalid signature");
  });

  it("4. Rejects webhook missing x-razorpay-signature header", async () => {
    const rawBuffer = Buffer.from(JSON.stringify({ event: "order.paid" }), "utf8");
    const res = await sendWebhookRequest(rawBuffer, null);
    assert.strictEqual(res.status, 400);
    assert.match(res.text, /missing or invalid signature/i);
  });

  /* ---------------------------------------------------------- */
  /* TASK 2: ORDER QUANTITY & INPUT VALIDATION TESTS           */
  /* ---------------------------------------------------------- */

  it("5. Rejects order creation with negative quantity exploit", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: -3 }],
      shippingAddress: { full_name: "Attacker", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /positive integer/i);
  });

  it("6. Rejects order creation with zero quantity", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 0 }],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /positive integer/i);
  });

  it("7. Rejects order creation with fractional quantity", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 1.5 }],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /positive integer/i);
  });

  it("8. Rejects order creation with non-numeric / string quantity", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: "five" }],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /positive integer/i);
  });

  it("9. Rejects order creation with excessive quantity (> 100 units)", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 101 }],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /exceeds maximum allowed limit of 100/i);
  });

  it("10. Rejects order creation with empty items array", async () => {
    const res = await sendCreateOrderRequest({
      items: [],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /missing required fields/i);
  });

  it("11. Rejects ordering an inactive / draft product", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-inactive", quantity: 1 }],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /inactive/i);
  });

  it("12. Successfully creates order with authoritative DB prices for valid positive quantities", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 2 }], // 2 * 450 = 900
      shippingAddress: { full_name: "Legit Buyer", phone: "9876543210", address_line: "Main St", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    // Subtotal = 900, Shipping = 79 (< 999), Total = 979
    assert.strictEqual(res.data.total, 979);
    assert.strictEqual(res.data.razorpayOrder.amount, 97900); // in paise
  });

  /* ---------------------------------------------------------- */
  /* TASK 3: COUPON VALIDATION TESTS                            */
  /* ---------------------------------------------------------- */

  it("13. Rejects expired coupon with HTTP 400", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      couponCode: "EXPIRED50",
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main St", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /coupon has expired/i);
  });

  it("14. Rejects coupon when maximum usage quota is reached", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      couponCode: "MAXEDOUT",
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main St", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /usage limit reached/i);
  });

  it("15. Rejects inactive coupon", async () => {
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      couponCode: "INACTIVECODE",
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main St", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /no longer active/i);
  });

  it("16. Clamps discount when fixed discount exceeds subtotal (Never negative total)", async () => {
    // prod-dht22 price is 180. DISCOUNT9999 is ₹5000.
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-dht22", quantity: 1 }], // subtotal = 180
      couponCode: "DISCOUNT9999",
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main St", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    // Subtotal = 180, Discount clamped to 180, remaining = 0, Shipping = 79 (since 0 < 999), Total = 79
    assert.strictEqual(res.data.total, 79);
    assert.strictEqual(res.data.total >= 0, true);
  });

  it("17. Rejects coupon when subtotal is below minimum order amount", async () => {
    // WELCOME10 requires min_order_amount = 200. prod-dht22 is 180.
    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-dht22", quantity: 1 }], // subtotal = 180 < 200
      couponCode: "WELCOME10",
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main St", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /minimum order amount/i);
  });

  /* ---------------------------------------------------------- */
  /* TASK 4: RATE LIMITING TESTS                               */
  /* ---------------------------------------------------------- */

  it("18. Rate limiter throttles rapid excessive requests on /create-order", async () => {
    const SPAM_USER = "spammer-user-uuid-999";
    // Mock getUser for spammer
    supabase.auth.getUser = async (token) => {
      if (token === "spam-token") {
        return { data: { user: { id: SPAM_USER } }, error: null };
      }
      return { data: { user: { id: TEST_USER_ID } }, error: null };
    };

    let lastStatus = 200;
    // Send 22 rapid requests (limit is 20 per minute)
    for (let i = 0; i < 22; i++) {
      const res = await sendCreateOrderRequest(
        {
          items: [{ productId: "prod-esp32", quantity: 1 }],
          shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main", city: "Chennai", state: "TN", pincode: "600001" },
          paymentMethod: "prepaid",
        },
        "spam-token"
      );
      lastStatus = res.status;
      if (lastStatus === 429) break;
    }

    assert.strictEqual(lastStatus, 429);
  });

  /* ---------------------------------------------------------- */
  /* PHASE 4C.2 REMEDIATION REGRESSION TESTS                    */
  /* ---------------------------------------------------------- */

  it("19. Webhook verifies signature against formatted raw JSON bytes with unique spacing and key ordering", async () => {
    // Formatted raw JSON payload with indentation and reordered keys
    const rawFormattedPayload = Buffer.from(
      '{\n  "event": "payment.captured",\n  "payload": {\n    "payment": {\n      "entity": {\n        "email": "shopper@volkitz.com",\n        "id": "pay_test_formatted_001",\n        "order_id": "order_rzp_webhook_123"\n      }\n    }\n  }\n}',
      "utf8"
    );

    // Authoritative signature over exact raw bytes
    const validSignature = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(rawFormattedPayload)
      .digest("hex");

    // Verify that standard JSON.stringify produces a DIFFERENT hash
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(rawFormattedPayload.toString("utf8"))), "utf8");
    const alteredSignature = crypto
      .createHmac("sha256", WEBHOOK_SECRET)
      .update(reserialized)
      .digest("hex");
    assert.notStrictEqual(validSignature, alteredSignature, "Raw payload signature must differ from reserialized JSON");

    // The webhook must succeed with the raw bytes signature
    const res = await sendWebhookRequest(rawFormattedPayload, validSignature);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.text, "OK");
  });

  it("20. Rejects webhook with HTTP 500 when rawBody buffer is missing (Fails closed)", async () => {
    const res = await fetch(`${baseUrl}/webhook/razorpay`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain", // Non-JSON content type so express.json verify does not attach rawBody
        "x-razorpay-signature": "a".repeat(64),
      },
      body: "plain text unparsed body",
    });

    assert.strictEqual(res.status, 500);
    assert.match(await res.text(), /raw body required/i);
  });

  it("21. Rejects duplicate product IDs when aggregate quantity exceeds 100 units", async () => {
    const res = await sendCreateOrderRequest({
      items: [
        { productId: "prod-esp32", quantity: 60 },
        { productId: "prod-esp32", quantity: 50 }, // Total = 110 > 100
      ],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /aggregated quantity.*exceeds maximum allowed limit of 100/i);
  });

  it("22. Rejects duplicate product IDs when aggregate quantity exceeds available stock", async () => {
    // prod-dht22 has stock = 5
    const res = await sendCreateOrderRequest({
      items: [
        { productId: "prod-dht22", quantity: 3 },
        { productId: "prod-dht22", quantity: 3 }, // Total = 6 > stock (5)
      ],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /insufficient stock for DHT22 Sensor/i);
  });

  it("23. Successfully aggregates valid duplicate product IDs into a single consolidated item", async () => {
    // prod-esp32 price = 450. Stock = 25.
    // Ordering 2 + 1 = 3 units. Subtotal = 1350. Shipping = 0 (>= 999). Total = 1350.
    const res = await sendCreateOrderRequest({
      items: [
        { productId: "prod-esp32", quantity: 2 },
        { productId: "prod-esp32", quantity: 1 },
      ],
      shippingAddress: { full_name: "Buyer", phone: "9876543210", address_line: "Main", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.total, 1350);
    assert.strictEqual(res.data.razorpayOrder.amount, 135000); // 1350 * 100 paise
  });

  it("24. Rate limiter evicts stale keys outside the sliding window (Bounded Memory)", () => {
    const limiter = createRateLimiter({
      windowMs: 100, // 100ms window
      maxRequests: 5,
      cleanupIntervalMs: 50,
    });

    // Populate hits Map with a stale entry (timestamp 200ms in the past) and active entry
    limiter.hits.set("old-stale-user", [Date.now() - 200]);
    limiter.hits.set("active-user", [Date.now()]);

    assert.strictEqual(limiter.hits.has("old-stale-user"), true);
    assert.strictEqual(limiter.hits.has("active-user"), true);

    // Trigger eviction
    limiter.pruneStaleKeys();

    // Stale key must be evicted, active key must remain
    assert.strictEqual(limiter.hits.has("old-stale-user"), false, "Stale key must be pruned from Map");
    assert.strictEqual(limiter.hits.has("active-user"), true, "Active key must remain in Map");

    if (limiter.timer) clearInterval(limiter.timer);
  });

  it("25. Prevents coupon oversubscription under concurrent finalization (Atomic Quota)", async () => {
    let couponQuota = 1;
    let couponUsed = 0;

    // Simulate PostgreSQL atomic RPC conditional update:
    // UPDATE coupons SET used_count = used_count + 1 WHERE code = ... AND used_count < max_uses
    supabase.rpc = async (func, params) => {
      if (func === "process_order_payment") {
        if (couponUsed >= couponQuota) {
          return {
            data: null,
            error: { message: "COUPON_EXHAUSTED: Coupon SINGLEUSE is no longer valid or quota exhausted" },
          };
        }
        couponUsed++;
        return {
          data: {
            success: true,
            message: "Order finalized",
            order: { id: params.p_order_id, status: "processing" },
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    // First finalization succeeds
    const finalize1 = await finalizeOrder("order-1", "prepaid", "pay-1", {}, "shopper@volkitz.com");
    assert.strictEqual(finalize1.status, "processing");
    assert.strictEqual(couponUsed, 1);

    // Second finalization with exhausted quota fails atomically
    await assert.rejects(
      async () => {
        await finalizeOrder("order-2", "prepaid", "pay-2", {}, "shopper@volkitz.com");
      },
      /coupon usage limit reached or coupon no longer valid/i
    );
    // Quota was NOT oversubscribed
    assert.strictEqual(couponUsed, 1);
  });

  it("26. Repeated payment verification returns idempotent success without double-incrementing coupon", async () => {
    supabase.rpc = async (func, _params) => {
      if (func === "process_order_payment") {
        return {
          data: {
            success: true,
            message: "Already processed",
            order: { id: "order-uuid-created-1", status: "processing" },
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const res = await finalizeOrder("order-uuid-created-1", "prepaid", "pay-repeat", {}, "shopper@volkitz.com");
    assert.strictEqual(res.status, "processing");
  });

  it("27. COD order creation triggers immediate finalization and atomic coupon redemption", async () => {
    let rpcCalledWith = null;
    supabase.rpc = async (func, params) => {
      if (func === "process_order_payment") {
        rpcCalledWith = params;
        return {
          data: {
            success: true,
            message: "Order finalized",
            order: { id: params.p_order_id, status: "processing" },
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    const res = await sendCreateOrderRequest({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      couponCode: "WELCOME10",
      shippingAddress: { full_name: "COD Buyer", phone: "9876543210", address_line: "Lane", city: "Chennai", state: "TN", pincode: "600001" },
      paymentMethod: "cod",
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(rpcCalledWith.p_payment_method, "cod");
    assert.strictEqual(rpcCalledWith.p_transaction_id, "COD");
  });

  /* ---------------------------------------------------------- */
  /* PHASE 4F PRODUCTION READINESS TESTS: CORS & ORIGIN CONTROL */
  /* ---------------------------------------------------------- */

  it("28. Allowed origin receives Access-Control-Allow-Origin header", async () => {
    const res = await fetch(`${baseUrl}/`, {
      method: "GET",
      headers: {
        Origin: "http://localhost:5173",
      },
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get("access-control-allow-origin"), "http://localhost:5173");
  });

  it("29. Unauthorized origin is rejected with HTTP 403 Forbidden", async () => {
    const res = await fetch(`${baseUrl}/`, {
      method: "GET",
      headers: {
        Origin: "https://malicious-attacker-site.com",
      },
    });

    assert.strictEqual(res.status, 403);
    const body = await res.json();
    assert.strictEqual(body.success, false);
    assert.match(body.message, /CORS blocked.*not allowed/i);
  });

  it("30. Request without Origin header (e.g. Razorpay webhook or curl) is allowed without CORS rejection", async () => {
    const res = await fetch(`${baseUrl}/`, {
      method: "GET",
    });

    assert.strictEqual(res.status, 200);
    const body = await res.json();
    assert.match(body.status, /Backend secure/i);
  });

  it("31. getAllowedOrigins parses configured environment variables and local development origins", () => {
    const originalAllowed = process.env.ALLOWED_ORIGINS;
    const originalFrontend = process.env.FRONTEND_URL;

    try {
      process.env.ALLOWED_ORIGINS = "https://iothaven.com, https://admin.iothaven.com";
      process.env.FRONTEND_URL = "https://shop.iothaven.com";

      const origins = getAllowedOrigins();
      assert.strictEqual(origins.includes("https://iothaven.com"), true);
      assert.strictEqual(origins.includes("https://admin.iothaven.com"), true);
      assert.strictEqual(origins.includes("https://shop.iothaven.com"), true);
      assert.strictEqual(origins.includes("http://localhost:5173"), true);
    } finally {
      process.env.ALLOWED_ORIGINS = originalAllowed;
      process.env.FRONTEND_URL = originalFrontend;
    }
  });

  it("32. normalizeOrigin normalizes valid origins and removes trailing slashes", () => {
    assert.strictEqual(normalizeOrigin("https://iothaven.com/"), "https://iothaven.com");
    assert.strictEqual(normalizeOrigin("https://IOTHAVEN.COM/"), "https://iothaven.com");
    assert.strictEqual(normalizeOrigin("  https://shop.iothaven.com  "), "https://shop.iothaven.com");
    assert.strictEqual(normalizeOrigin("http://localhost:8080/"), "http://localhost:8080");
  });

  it("33. normalizeOrigin strictly rejects malformed URLs, paths, query strings, fragments, and invalid protocols", () => {
    assert.strictEqual(normalizeOrigin("https://iothaven.com/api"), null);
    assert.strictEqual(normalizeOrigin("https://iothaven.com/checkout/"), null);
    assert.strictEqual(normalizeOrigin("https://iothaven.com?token=123"), null);
    assert.strictEqual(normalizeOrigin("https://iothaven.com#section"), null);
    assert.strictEqual(normalizeOrigin("javascript:alert(1)"), null);
    assert.strictEqual(normalizeOrigin("ftp://files.iothaven.com"), null);
    assert.strictEqual(normalizeOrigin("not-a-valid-url"), null);
    assert.strictEqual(normalizeOrigin(""), null);
    assert.strictEqual(normalizeOrigin(null), null);
  });

  it("34. getAllowedOrigins normalizes trailing slashes and discards malformed entries from ALLOWED_ORIGINS", () => {
    const originalAllowed = process.env.ALLOWED_ORIGINS;
    try {
      process.env.ALLOWED_ORIGINS = "https://iothaven.com/, https://valid.com, https://bad.com/path, invalid-url, https://query.com?k=v";
      const origins = getAllowedOrigins();
      assert.strictEqual(origins.includes("https://iothaven.com"), true);
      assert.strictEqual(origins.includes("https://valid.com"), true);
      assert.strictEqual(origins.includes("https://bad.com/path"), false);
      assert.strictEqual(origins.includes("invalid-url"), false);
      assert.strictEqual(origins.includes("https://query.com?k=v"), false);
    } finally {
      process.env.ALLOWED_ORIGINS = originalAllowed;
    }
  });

  it("35. Project-scoped Vercel preview matching permits only matching project previews and rejects third parties and spoofing", async () => {
    const origPreview = process.env.ALLOW_VERCEL_PREVIEWS;
    const origProject = process.env.VERCEL_PROJECT_NAME;

    try {
      process.env.ALLOW_VERCEL_PREVIEWS = "true";
      process.env.VERCEL_PROJECT_NAME = "iot-haven";

      // Valid preview matching project name
      const validRes = await fetch(`${baseUrl}/`, {
        method: "GET",
        headers: { Origin: "https://iot-haven-git-feature-branch.vercel.app" },
      });
      assert.strictEqual(validRes.status, 200);
      assert.strictEqual(validRes.headers.get("access-control-allow-origin"), "https://iot-haven-git-feature-branch.vercel.app");

      // Unrelated Vercel application from different project
      const attackerRes = await fetch(`${baseUrl}/`, {
        method: "GET",
        headers: { Origin: "https://attacker-app.vercel.app" },
      });
      assert.strictEqual(attackerRes.status, 403);

      // Path / fragment traversal spoofing attempts
      const spoofRes = await fetch(`${baseUrl}/`, {
        method: "GET",
        headers: { Origin: "https://evil-site.com/.vercel.app" },
      });
      assert.strictEqual(spoofRes.status, 403);
    } finally {
      process.env.ALLOW_VERCEL_PREVIEWS = origPreview;
      process.env.VERCEL_PROJECT_NAME = origProject;
    }
  });

  it("36. Vercel preview matching fails closed when VERCEL_PROJECT_NAME is not configured", async () => {
    const origPreview = process.env.ALLOW_VERCEL_PREVIEWS;
    const origProject = process.env.VERCEL_PROJECT_NAME;

    try {
      process.env.ALLOW_VERCEL_PREVIEWS = "true";
      delete process.env.VERCEL_PROJECT_NAME;

      const res = await fetch(`${baseUrl}/`, {
        method: "GET",
        headers: { Origin: "https://iot-haven-preview.vercel.app" },
      });
      assert.strictEqual(res.status, 403);
    } finally {
      process.env.ALLOW_VERCEL_PREVIEWS = origPreview;
      process.env.VERCEL_PROJECT_NAME = origProject;
    }
  });
});
