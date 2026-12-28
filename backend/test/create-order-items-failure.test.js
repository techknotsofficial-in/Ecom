process.env.NODE_ENV = "test";
process.env.RAZORPAY_KEY_SECRET = "test_razorpay_secret_key_999";
process.env.RAZORPAY_WEBHOOK_SECRET = "test_webhook_secret_key_777";
process.env.RAZORPAY_KEY_ID = "rzp_test_mock_id";
process.env.SUPABASE_URL = process.env.SUPABASE_URL || "https://mock.supabase.co";
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "mock-key";

const { describe, it, before, after, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const { app, razorpay, supabase } = require("../server.js");

describe("Checkout /create-order order_items Insert Failure Remediation", () => {
  let server;
  let baseUrl;

  const TEST_USER_ID = "user-uuid-items-test-1";
  const VALID_SHIPPING_ADDRESS = {
    full_name: "Test Shopper",
    phone: "9876543210",
    address_line: "42 Circuit Way",
    city: "Bengaluru",
    state: "Karnataka",
    pincode: "560001",
  };

  let mockProducts;
  let mockOrderRow;
  let mockOrderItemsInsertHandler;
  let mockOrderStatusUpdateHandler;
  let orderDeleteCalled;
  let orderItemsDeleteCalled;
  let orderUpdatePayloads;
  let razorpayCreateCalls;
  let rpcCalls;
  let capturedConsoleErrors;
  let originalConsoleError;

  before(async () => {
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        const port = server.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });

    supabase.auth.getUser = async (token) => {
      if (token === "valid-items-token") {
        return {
          data: {
            user: { id: TEST_USER_ID, email: "buyer@volkitz.com" },
          },
          error: null,
        };
      }
      return { data: { user: null }, error: new Error("Unauthorized") };
    };

    supabase.from = (table) => {
      if (table === "products") {
        return {
          select: () => ({
            in: async (_col, ids) => ({
              data: mockProducts.filter((p) => ids.includes(p.id)),
              error: null,
            }),
          }),
        };
      }

      if (table === "orders") {
        return {
          insert: (payload) => ({
            select: () => ({
              single: async () => {
                mockOrderRow = {
                  id: "order-uuid-items-100",
                  order_number: "VE-20261216-00100",
                  ...payload,
                  order_items: [],
                };
                return { data: { ...mockOrderRow }, error: null };
              },
            }),
          }),
          select: () => ({
            eq: (_col, id) => ({
              single: async () => {
                if (mockOrderRow && mockOrderRow.id === id) {
                  return { data: { ...mockOrderRow }, error: null };
                }
                return { data: null, error: new Error("Order not found") };
              },
            }),
          }),
          update: (updates) => ({
            eq: (col1, id) => ({
              eq: (col2, expectedStatus) => ({
                select: async () => mockOrderStatusUpdateHandler(updates, col1, id, col2, expectedStatus),
              }),
            }),
          }),
          delete: () => {
            orderDeleteCalled = true;
            return { eq: async () => ({ data: [], error: null }) };
          },
        };
      }

      if (table === "order_items") {
        return {
          insert: async (rows, options) => mockOrderItemsInsertHandler(rows, options),
          delete: () => {
            orderItemsDeleteCalled = true;
            return { eq: async () => ({ data: [], error: null }) };
          },
        };
      }

      return {
        select: () => ({ eq: () => ({ single: async () => ({ data: null, error: null }) }) }),
      };
    };

    supabase.rpc = async (funcName, params) => {
      rpcCalls.push({ funcName, params });
      if (funcName === "process_order_payment") {
        if (mockOrderRow && mockOrderRow.status !== "pending") {
          return {
            data: {
              success: true,
              message: "Already processed",
              order: { ...mockOrderRow },
            },
            error: null,
          };
        }
        mockOrderRow.status = "processing";
        return {
          data: {
            success: true,
            message: "Order finalized",
            order: { ...mockOrderRow },
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };

    razorpay.orders.create = async (options) => {
      razorpayCreateCalls.push(options);
      return {
        id: "order_rzp_created_100",
        amount: options.amount,
        currency: options.currency,
        receipt: options.receipt,
      };
    };
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  beforeEach(() => {
    originalConsoleError = console.error;
    capturedConsoleErrors = [];
    console.error = (...args) => {
      capturedConsoleErrors.push(args);
    };

    mockProducts = [
      {
        id: "prod-esp32",
        name: "ESP32 DevKit",
        price: 500,
        stock: 15,
        is_active: true,
        image_url: "https://volkitz.com/esp32.jpg",
      },
      {
        id: "prod-sensor",
        name: "BME280 Sensor",
        price: 600,
        stock: 10,
        is_active: true,
        image_url: "https://volkitz.com/bme280.jpg",
      },
    ];

    mockOrderRow = null;
    orderDeleteCalled = false;
    orderItemsDeleteCalled = false;
    orderUpdatePayloads = [];
    razorpayCreateCalls = [];
    rpcCalls = [];

    mockOrderItemsInsertHandler = async (rows) => ({
      data: null,
      error: null,
      count: rows.length,
    });

    mockOrderStatusUpdateHandler = async (updates, col1, id, col2, expectedStatus) => {
      orderUpdatePayloads.push({ updates, col1, id, col2, expectedStatus });
      if (mockOrderRow && mockOrderRow.id === id && mockOrderRow.status === expectedStatus) {
        mockOrderRow.status = updates.status;
        return { data: [{ ...mockOrderRow }], error: null };
      }
      return { data: [], error: null };
    };
  });

  afterEach(() => {
    console.error = originalConsoleError;
  });

  async function postCreateOrder(body) {
    const res = await fetch(`${baseUrl}/create-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-items-token",
      },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  it("1. Proceeds normally for COD when order_items insertion succeeds", async () => {
    const res = await postCreateOrder({
      items: [
        { productId: "prod-esp32", quantity: 1 },
        { productId: "prod-sensor", quantity: 1 },
      ],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "cod",
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.internalOrderId, "order-uuid-items-100");
    assert.strictEqual(res.data.orderNumber, "VE-20261216-00100");
    assert.strictEqual(rpcCalls.length, 1);
    assert.strictEqual(rpcCalls[0].funcName, "process_order_payment");
    assert.strictEqual(rpcCalls[0].params.p_payment_method, "cod");
    assert.strictEqual(razorpayCreateCalls.length, 0);
    assert.strictEqual(mockOrderRow.status, "processing");
  });

  it("2. Proceeds normally for prepaid checkout when order_items insertion succeeds", async () => {
    const res = await postCreateOrder({
      items: [{ productId: "prod-esp32", quantity: 2 }],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.success, true);
    assert.strictEqual(res.data.internalOrderId, "order-uuid-items-100");
    assert.strictEqual(res.data.razorpayOrder.id, "order_rzp_created_100");
    assert.strictEqual(razorpayCreateCalls.length, 1);
    assert.strictEqual(rpcCalls.length, 0);
    assert.strictEqual(mockOrderRow.status, "pending");
  });

  it("3. Prevents COD finalization and stock deduction when order_items insert returns DB error", async () => {
    mockOrderItemsInsertHandler = async () => ({
      data: null,
      error: {
        code: "23503",
        message: "insert or update on table order_items violates foreign key postgresql://secret:pw@db/internal",
      },
      count: null,
    });

    const res = await postCreateOrder({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "cod",
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.data.success, false);
    assert.strictEqual(res.data.message, "Failed to create order");

    // COD finalization (process_order_payment / stock deduction) and Razorpay must not run
    assert.strictEqual(rpcCalls.length, 0);
    assert.strictEqual(razorpayCreateCalls.length, 0);

    // Parent order transitioned safely to terminal failed state without deleting evidence
    assert.strictEqual(orderDeleteCalled, false);
    assert.strictEqual(orderItemsDeleteCalled, false);
    assert.strictEqual(orderUpdatePayloads.length, 1);
    assert.deepStrictEqual(orderUpdatePayloads[0], {
      updates: { status: "failed_order_items" },
      col1: "id",
      id: "order-uuid-items-100",
      col2: "status",
      expectedStatus: "pending",
    });
    assert.strictEqual(mockOrderRow.status, "failed_order_items");

    // Logged error must redact connection URIs and exclude PII
    const loggedText = JSON.stringify(capturedConsoleErrors);
    assert.match(loggedText, /\[REDACTED_URI\]/);
    assert.strictEqual(loggedText.includes("secret:pw@db"), false);
    assert.strictEqual(loggedText.includes("42 Circuit Way"), false);
  });

  it("4. Prevents Razorpay order creation when order_items insert throws an exception", async () => {
    mockOrderItemsInsertHandler = async () => {
      throw new Error("Connection reset while inserting order_items");
    };

    const res = await postCreateOrder({
      items: [{ productId: "prod-esp32", quantity: 2 }],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.data.success, false);
    assert.strictEqual(res.data.message, "Failed to create order");
    assert.strictEqual(razorpayCreateCalls.length, 0);
    assert.strictEqual(rpcCalls.length, 0);
    assert.strictEqual(mockOrderRow.status, "failed_order_items");
    assert.strictEqual(orderDeleteCalled, false);
    assert.strictEqual(orderItemsDeleteCalled, false);
  });

  it("5. Rejects partial order_items insertion (count mismatch) before COD finalization or Razorpay", async () => {
    mockOrderItemsInsertHandler = async () => ({
      data: null,
      error: null,
      count: 1, // Expected 2 distinct items
    });

    const res = await postCreateOrder({
      items: [
        { productId: "prod-esp32", quantity: 1 },
        { productId: "prod-sensor", quantity: 1 },
      ],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "cod",
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.data.success, false);
    assert.strictEqual(rpcCalls.length, 0);
    assert.strictEqual(razorpayCreateCalls.length, 0);
    assert.strictEqual(mockOrderRow.status, "failed_order_items");
    assert.strictEqual(orderDeleteCalled, false);
    assert.strictEqual(orderItemsDeleteCalled, false);
  });

  it("6. Logs sanitized structured error when parent order status update fails and still blocks finalization", async () => {
    mockOrderItemsInsertHandler = async () => ({
      data: null,
      error: { code: "40001", message: "could not serialize access due to concurrent update" },
      count: null,
    });
    mockOrderStatusUpdateHandler = async () => ({
      data: null,
      error: {
        code: "08006",
        message: "connection failure postgresql://admin:topsecret@db.internal:5432/postgres",
      },
    });

    const res = await postCreateOrder({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "cod",
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.data.success, false);
    assert.strictEqual(res.data.message, "Failed to create order");
    assert.strictEqual(rpcCalls.length, 0);
    assert.strictEqual(razorpayCreateCalls.length, 0);

    const statusFailureLog = capturedConsoleErrors.find(
      (entry) =>
        typeof entry[0] === "string" &&
        entry[0].includes("Failed to transition order after order_items insert failure")
    );
    assert.ok(statusFailureLog, "Expected structured error log when parent status transition fails");
    assert.strictEqual(statusFailureLog[1].orderId, "order-uuid-items-100");
    assert.strictEqual(statusFailureLog[1].targetStatus, "failed_order_items");
    assert.strictEqual(statusFailureLog[1].code, "08006");
    assert.match(statusFailureLog[1].reason, /\[REDACTED_URI\]/);
    assert.strictEqual(statusFailureLog[1].reason.includes("topsecret"), false);
  });

  it("7. Logs sanitized structured error when parent order status update rejects and blocks Razorpay creation", async () => {
    mockOrderItemsInsertHandler = async () => ({
      data: null,
      error: { code: "23502", message: "null value in column product_name violates not-null constraint" },
      count: null,
    });
    mockOrderStatusUpdateHandler = async () => {
      throw new Error("Socket hang up talking to https://user:secret@supabase.internal/rest/v1/orders");
    };

    const res = await postCreateOrder({
      items: [{ productId: "prod-esp32", quantity: 1 }],
      shippingAddress: VALID_SHIPPING_ADDRESS,
      paymentMethod: "prepaid",
    });

    assert.strictEqual(res.status, 500);
    assert.strictEqual(res.data.success, false);
    assert.strictEqual(res.data.message, "Failed to create order");
    assert.strictEqual(razorpayCreateCalls.length, 0);
    assert.strictEqual(rpcCalls.length, 0);

    const statusFailureLog = capturedConsoleErrors.find(
      (entry) =>
        typeof entry[0] === "string" &&
        entry[0].includes("Failed to transition order after order_items insert failure")
    );
    assert.ok(statusFailureLog, "Expected structured error log when status transition throws");
    assert.strictEqual(statusFailureLog[1].orderId, "order-uuid-items-100");
    assert.match(statusFailureLog[1].reason, /\[REDACTED_URI\]/);
    assert.strictEqual(statusFailureLog[1].reason.includes("user:secret"), false);
  });
});
