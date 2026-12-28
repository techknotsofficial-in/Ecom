process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_SECRET = "test_razorpay_secret_key_999";
process.env.RAZORPAY_KEY_ID = "rzp_test_mock_id";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://mock.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "mock-key";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { app, razorpay, supabase } = require("../server.js");

describe("Hardened Razorpay Checkout Verification (/checkout/verify)", () => {
  let server;
  let baseUrl;

  const TEST_USER_ID = "user-uuid-1111";
  const OTHER_USER_ID = "user-uuid-2222";
  const TEST_ORDER_ID = "order-uuid-9999";
  const OTHER_ORDER_ID = "order-uuid-8888";
  const TEST_RZP_ORDER_ID = "order_rzp_mock_123";
  const TEST_PAYMENT_ID = "pay_rzp_mock_456";
  const SECRET = process.env.RAZORPAY_KEY_SECRET;

  function generateValidSignature(orderId, paymentId) {
    return crypto
      .createHmac("sha256", SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest("hex");
  }

  // Mock State
  let mockOrder;
  let mockExistingPayment;
  let mockRzpOrder;
  let mockRzpPayment;
  let mockRzpOrderError;
  let mockRzpPaymentError;
  let mockOrderError;
  let mockRpcError;

  before(async () => {
    // Start ephemeral server for testing
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const port = server.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    // Mock authenticateUser via supabase.auth.getUser
    supabase.auth.getUser = async (token) => {
      if (token === "valid-token") {
        return {
          data: {
            user: { id: TEST_USER_ID, email: "tester@example.com" },
          },
          error: null,
        };
      }
      return { data: { user: null }, error: new Error("Invalid token") };
    };

    // Mock supabase.from queries
    const originalFrom = supabase.from.bind(supabase);
    supabase.from = (table) => {
      if (table === "orders") {
        return {
          select: () => ({
            eq: (_col, id) => ({
              single: async () => {
                if (mockOrderError) {
                  return { data: null, error: mockOrderError };
                }
                if (mockOrder && mockOrder.id === id) {
                  return { data: { ...mockOrder }, error: null };
                }
                return { data: null, error: new Error("Order not found") };
              },
            }),
          }),
          update: (updates) => ({
            eq: (_col1, id) => ({
              eq: (_col2, _val) => ({
                select: async () => {
                  if (mockOrder && mockOrder.id === id) {
                    Object.assign(mockOrder, updates);
                    return { data: [mockOrder], error: null };
                  }
                  return { data: [], error: null };
                },
              }),
            }),
          }),
        };
      }

      if (table === "payments") {
        return {
          select: () => ({
            eq: (_col, txId) => ({
              maybeSingle: async () => {
                if (mockExistingPayment && mockExistingPayment.transaction_id === txId) {
                  return { data: mockExistingPayment, error: null };
                }
                return { data: null, error: null };
              },
            }),
          }),
        };
      }

      return originalFrom(table);
    };

    // Mock Supabase RPC for finalizeOrder
    supabase.rpc = async (funcName, params) => {
      if (funcName === "process_order_payment") {
        if (mockRpcError) {
          return { data: null, error: mockRpcError };
        }
        // Simulate Postgres row locking and idempotency check
        if (mockOrder && mockOrder.status !== "pending") {
          return {
            data: {
              success: true,
              message: "Already processed",
              order: { ...mockOrder },
            },
            error: null,
          };
        }

        if (mockOrder) {
          mockOrder.status = "processing";
        }
        if (params && params.p_transaction_id) {
          mockExistingPayment = {
            id: "pay-rec-uuid-1",
            order_id: params.p_order_id,
            transaction_id: params.p_transaction_id,
            status: "completed",
          };
        }

        return {
          data: {
            success: true,
            message: "Order finalized",
            order: { ...mockOrder },
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    // Mock Razorpay SDK methods
    razorpay.orders.fetch = async (id) => {
      if (mockRzpOrderError) throw mockRzpOrderError;
      return mockRzpOrder;
    };

    razorpay.payments.fetch = async (id) => {
      if (mockRzpPaymentError) throw mockRzpPaymentError;
      return mockRzpPayment;
    };
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    mockRzpOrderError = null;
    mockRzpPaymentError = null;
    mockExistingPayment = null;
    mockOrderError = null;
    mockRpcError = null;

    mockOrder = {
      id: TEST_ORDER_ID,
      user_id: TEST_USER_ID,
      order_number: "VE-20261103-00001",
      status: "pending",
      subtotal: 500,
      discount: 0,
      shipping: 0,
      total: 500, // ₹500 = 50000 paise
      shipping_address: {
        full_name: "Test User",
        address_line: "123 Tech Lane",
        city: "Chennai",
        state: "Tamil Nadu",
        pincode: "600001",
        phone: "9176747268",
      },
      order_items: [],
    };

    mockRzpOrder = {
      id: TEST_RZP_ORDER_ID,
      amount: 50000, // 50000 paise
      currency: "INR",
      receipt: TEST_ORDER_ID,
      status: "paid",
    };

    mockRzpPayment = {
      id: TEST_PAYMENT_ID,
      order_id: TEST_RZP_ORDER_ID,
      amount: 50000,
      currency: "INR",
      status: "captured",
    };
  });

  async function sendVerifyRequest(body, token = "valid-token") {
    const res = await fetch(`${baseUrl}/checkout/verify`, {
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

  it("1. Successfully verifies a valid, authenticated, captured payment", async () => {
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);
    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.orderNumber, "VE-20261103-00001");
  });

  it("2. Rejects request with Invalid Signature", async () => {
    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: "tampered_invalid_signature_hex",
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /invalid payment signature/i);
  });

  it("3. Rejects payment-order swapping (Razorpay receipt mismatch)", async () => {
    // Razorpay order receipt points to a different internal order
    mockRzpOrder.receipt = OTHER_ORDER_ID;
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /receipt does not match internal order/i);
  });

  it("4. Rejects payment when payment.order_id does not match razorpay_order_id", async () => {
    mockRzpPayment.order_id = "different_rzp_order_id_777";
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /payment does not belong to specified/i);
  });

  it("5. Rejects payment on Razorpay order amount mismatch", async () => {
    mockRzpOrder.amount = 1000; // ₹10 instead of ₹500
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /order amount mismatch with payment gateway/i);
  });

  it("6. Rejects payment on Razorpay captured payment amount mismatch", async () => {
    mockRzpPayment.amount = 25000; // ₹250 instead of ₹500
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /payment captured amount mismatch/i);
  });

  it("7. Rejects unauthorized order verification (User Ownership Mismatch)", async () => {
    mockOrder.user_id = OTHER_USER_ID;
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /unauthorized access to order/i);
  });

  it("8. Rejects verification on non-pending order when payment not yet recorded", async () => {
    mockOrder.status = "processing";
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /order cannot be verified in current status/i);
  });

  it("9. Rejects uncaptured payment (status !== 'captured')", async () => {
    mockRzpPayment.status = "authorized"; // not yet captured
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /payment is not captured/i);
  });

  it("10. Rejects duplicate payment transaction ID when assigned to a different order", async () => {
    mockExistingPayment = {
      id: "pay-rec-1",
      order_id: OTHER_ORDER_ID,
      transaction_id: TEST_PAYMENT_ID,
      status: "completed",
    };
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /already assigned to a different order/i);
  });

  it("11. Handles Razorpay API failure gracefully (Invalid Razorpay API response)", async () => {
    mockRzpOrderError = new Error("Gateway connection timed out");
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /unable to verify order with payment gateway/i);
  });

  it("12. Rejects request with missing required parameters", async () => {
    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_signature: "sig",
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /missing required payment verification parameters/i);
  });

  it("13. Webhook processes payment before client verification (Idempotent 200 OK)", async () => {
    // Simulate Razorpay webhook having already completed processing
    mockOrder.status = "processing";
    mockExistingPayment = {
      id: "payment-webhook-uuid",
      order_id: TEST_ORDER_ID,
      transaction_id: TEST_PAYMENT_ID,
      status: "completed",
    };

    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);
    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.orderNumber, "VE-20261103-00001");
    assert.strictEqual(res.data.alreadyVerified, true);
  });

  it("14. Same payment replay returns HTTP 200 success with alreadyVerified flag", async () => {
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    // First verification call
    const res1 = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res1.data.success, true);

    // Second verification call (Replay of exact same transaction)
    const res2 = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });
    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res2.data.success, true);
    assert.strictEqual(res2.data.alreadyVerified, true);
    assert.strictEqual(res2.data.orderNumber, "VE-20261103-00001");
  });

  it("15. Rejects different payment ID when order is already processed", async () => {
    // Order was processed under TEST_PAYMENT_ID
    mockOrder.status = "processing";
    mockExistingPayment = {
      id: "payment-rec-1",
      order_id: TEST_ORDER_ID,
      transaction_id: TEST_PAYMENT_ID,
      status: "completed",
    };

    // Attempting verification with a new unrecorded payment ID
    const NEW_PAYMENT_ID = "pay_new_unrecorded_789";
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, NEW_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: NEW_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /order cannot be verified in current status: processing/i);
  });

  it("16. Rejects payment transaction already assigned to a different order (Anti-Hijack)", async () => {
    mockExistingPayment = {
      id: "payment-rec-2",
      order_id: OTHER_ORDER_ID,
      transaction_id: TEST_PAYMENT_ID,
      status: "completed",
    };

    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);
    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /payment transaction already assigned to a different order/i);
  });

  it("17. Safely handles concurrent verification requests (Race condition prevention)", async () => {
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    // Fire 2 simultaneous requests
    const [res1, res2] = await Promise.all([
      sendVerifyRequest({
        razorpay_order_id: TEST_RZP_ORDER_ID,
        razorpay_payment_id: TEST_PAYMENT_ID,
        razorpay_signature: sig,
        internalOrderId: TEST_ORDER_ID,
      }),
      sendVerifyRequest({
        razorpay_order_id: TEST_RZP_ORDER_ID,
        razorpay_payment_id: TEST_PAYMENT_ID,
        razorpay_signature: sig,
        internalOrderId: TEST_ORDER_ID,
      }),
    ]);

    // Both requests must succeed idempotently
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(res1.data.success, true);
    assert.strictEqual(res1.data.orderNumber, "VE-20261103-00001");

    assert.strictEqual(res2.status, 200);
    assert.strictEqual(res2.data.success, true);
    assert.strictEqual(res2.data.orderNumber, "VE-20261103-00001");

    // Order status should be processing
    assert.strictEqual(mockOrder.status, "processing");
  });

  it("18. Rejects Razorpay order currency mismatch (currency !== 'INR')", async () => {
    mockRzpOrder.currency = "USD";
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /order currency mismatch/i);
  });

  it("19. Rejects Razorpay payment currency mismatch (currency !== 'INR')", async () => {
    mockRzpPayment.currency = "EUR";
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /payment captured currency mismatch/i);
  });

  it("20. Sanitizes internal database errors and prevents information disclosure", async () => {
    mockOrderError = new Error("FATAL: connection pool exhausted at postgresql://postgres:secret@db.internal:5432");
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.data.success, false);
    // Asserts safe generic response without leaking secret credentials or connection strings
    assert.strictEqual(res.data.message, "Payment verification failed due to an internal error");
    assert.strictEqual(JSON.stringify(res.data).includes("postgresql://"), false);
  });

  it("21. Handles insufficient stock during finalization gracefully", async () => {
    mockRpcError = new Error("INSUFFICIENT_STOCK: Product prod-999");
    const sig = generateValidSignature(TEST_RZP_ORDER_ID, TEST_PAYMENT_ID);

    const res = await sendVerifyRequest({
      razorpay_order_id: TEST_RZP_ORDER_ID,
      razorpay_payment_id: TEST_PAYMENT_ID,
      razorpay_signature: sig,
      internalOrderId: TEST_ORDER_ID,
    });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.data.success, false);
    assert.match(res.data.message, /insufficient stock/i);
  });
});
