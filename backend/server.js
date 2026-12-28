require("dotenv").config();
const express = require("express");
const Razorpay = require("razorpay");
const cors = require("cors");
const crypto = require("crypto");
const axios = require("axios");
const { createClient } = require("@supabase/supabase-js");

const app = express();

// Enable trust proxy for accurate client IP identification on Render/Vercel
app.set("trust proxy", 1);

const normalizeOrigin = (raw) => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    // Reject origins containing path beyond root slash, query params, or fragment
    if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
};

const getAllowedOrigins = () => {
  const origins = [];

  if (process.env.ALLOWED_ORIGINS) {
    const configured = process.env.ALLOWED_ORIGINS.split(",")
      .map(normalizeOrigin)
      .filter(Boolean);
    origins.push(...configured);
  }

  if (process.env.FRONTEND_URL) {
    const normalized = normalizeOrigin(process.env.FRONTEND_URL);
    if (normalized) {
      origins.push(normalized);
    }
  }

  // In non-production environments (test/development), allow standard local dev origins
  if (process.env.NODE_ENV !== "production") {
    origins.push(
      "http://localhost:5173",
      "http://localhost:8080",
      "http://localhost:3000",
      "http://127.0.0.1:5173",
      "http://127.0.0.1:8080",
      "http://127.0.0.1:3000"
    );
  }

  return Array.from(new Set(origins));
};

const corsOptions = {
  origin: (origin, callback) => {
    // 1. Allow server-to-server requests and webhooks (e.g. Razorpay, curl) without Origin header
    if (!origin) {
      return callback(null, true);
    }

    const allowed = getAllowedOrigins();

    // 2. In non-production environments, allow any localhost or 127.0.0.1 port
    if (process.env.NODE_ENV !== "production") {
      if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        return callback(null, true);
      }
    }

    // 3. Exact origin match from allowlist
    const normalizedOrigin = normalizeOrigin(origin);
    if (normalizedOrigin && allowed.includes(normalizedOrigin)) {
      return callback(null, true);
    }

    // 4. Configurable Vercel preview domain pattern matching (requires explicit VERCEL_PROJECT_NAME)
    if (process.env.ALLOW_VERCEL_PREVIEWS === "true") {
      const projectName = process.env.VERCEL_PROJECT_NAME ? process.env.VERCEL_PROJECT_NAME.trim().toLowerCase() : null;
      if (projectName && /^[a-z0-9-]+$/.test(projectName)) {
        const escapedProject = projectName.replace(/-/g, "\\-");
        const previewRegex = new RegExp(`^https:\\/\\/${escapedProject}-[a-z0-9-]+\\.vercel\\.app$`);
        if (previewRegex.test(origin)) {
          return callback(null, true);
        }
      }
    }

    return callback(new Error(`CORS blocked: Origin ${origin} is not allowed`));
  },
  methods: ["GET", "POST", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
  credentials: true,
};

app.use(cors(corsOptions));

// Capture raw request body bytes for authoritative webhook HMAC verification
app.use(express.json({
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));

// Initialize Supabase Admin Client (Bypasses RLS)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/* -------------------- Rate Limiting -------------------- */
// In-memory sliding-window rate limiter with bounded memory management
// Deployment Note: Suitable for single-instance Render environments.
// For horizontally-scaled multi-instance clusters, a shared Redis store is required.
const createRateLimiter = ({
  windowMs,
  maxRequests,
  message,
  keyGenerator,
  cleanupIntervalMs = 60 * 1000,
  maxKeys = 10000
}) => {
  const hits = new Map();
  let lastCleanup = Date.now();

  const pruneStaleKeys = () => {
    const now = Date.now();
    for (const [key, timestamps] of hits.entries()) {
      const valid = timestamps.filter(t => now - t < windowMs);
      if (valid.length === 0) {
        hits.delete(key);
      } else if (valid.length !== timestamps.length) {
        hits.set(key, valid);
      }
    }
    lastCleanup = now;
  };

  // Periodic cleanup of expired keys to prevent memory leaks
  const timer = setInterval(pruneStaleKeys, cleanupIntervalMs);
  if (timer.unref) timer.unref();

  const limiter = (req, res, next) => {
    const now = Date.now();

    // Lazy cleanup trigger if key capacity threshold exceeded or interval elapsed
    if (now - lastCleanup > cleanupIntervalMs || hits.size > maxKeys) {
      pruneStaleKeys();
    }

    const key = keyGenerator ? keyGenerator(req) : (req.ip || "unknown");
    const timestamps = (hits.get(key) || []).filter(t => now - t < windowMs);

    if (timestamps.length >= maxRequests) {
      return res.status(429).json({
        success: false,
        message: message || "Too many requests. Please try again later.",
      });
    }

    timestamps.push(now);
    hits.set(key, timestamps);
    next();
  };

  limiter.hits = hits;
  limiter.pruneStaleKeys = pruneStaleKeys;
  limiter.timer = timer;

  return limiter;
};

const createOrderRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 20, // 20 order creation requests per minute per authenticated user/IP
  message: "Too many order creation requests. Please try again in a minute.",
  keyGenerator: (req) => req.user?.id || req.ip || "anonymous",
});

const checkoutVerifyRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30, // 30 verification attempts per minute per authenticated user/IP
  message: "Too many payment verification requests. Please try again in a minute.",
  keyGenerator: (req) => req.user?.id || req.ip || "anonymous",
});

const adminOrderRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 60,
  message: "Too many admin order requests. Please try again in a minute.",
  keyGenerator: (req) => req.user?.id || req.ip || "anonymous",
});

const orderStatusRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 60,
  message: "Too many order status requests. Please try again in a minute.",
  keyGenerator: (req) => req.user?.id || req.ip || "anonymous",
});

/* -------------------- Runtime Safety Flags & Helpers -------------------- */
const STAGING_SUPABASE_REF = "xhvvhgixuzyukqzmagpo";
const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9:_-]{16,128}$/;

const isPaymentRecoveryEnabled = () =>
  String(process.env.PAYMENT_RECOVERY_ENABLED || "").trim().toLowerCase() === "true";

const areCouponsDisabled = () =>
  isPaymentRecoveryEnabled() ||
  String(process.env.DISABLE_COUPONS || "").trim().toLowerCase() === "true";

const isShippingDispatchDisabled = () => {
  if (String(process.env.DISABLE_SHIPPING_DISPATCH || "").trim().toLowerCase() === "true") {
    return true;
  }
  if (String(process.env.SUPABASE_URL || "").includes(STAGING_SUPABASE_REF)) {
    return true;
  }
  if (!String(process.env.SHIPROCKET_EMAIL || "").trim() || !String(process.env.SHIPROCKET_PASSWORD || "").trim()) {
    return true;
  }
  return false;
};

const computeRequestFingerprint = ({ userId, items, shippingAddress, paymentMethod }) => {
  const canonicalItems = items
    .map((item) => ({ product_id: item.product_id, quantity: item.quantity }))
    .sort((a, b) => a.product_id.localeCompare(b.product_id));
  const canonicalAddress = {
    full_name: String(shippingAddress.full_name || "").trim(),
    phone: String(shippingAddress.phone || "").replace(/\D/g, ""),
    address_line: String(shippingAddress.address_line || "").trim(),
    city: String(shippingAddress.city || "").trim(),
    state: String(shippingAddress.state || "").trim(),
    pincode: String(shippingAddress.pincode || "").trim(),
  };
  const canonical = JSON.stringify({
    user_id: userId,
    payment_method: paymentMethod === "cod" ? "cod" : "razorpay",
    items: canonicalItems,
    shipping_address: canonicalAddress,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
};

const extractIdempotencyKey = (req) => {
  const headerVal = req.headers["idempotency-key"];
  const raw = typeof headerVal === "string" && headerVal.trim()
    ? headerVal.trim()
    : typeof req.body?.idempotencyKey === "string"
    ? req.body.idempotencyKey.trim()
    : "";
  return raw;
};

const mapSafeRpcError = (err, fallbackMessage = "Request could not be completed") => {
  const msg = String(err?.message || "");
  const code = String(err?.code || "");

  const known = [
    ["COUPONS_DISABLED", 400, "Coupons are temporarily disabled."],
    ["USE_COD_RPC", 400, "Invalid payment flow for Cash on Delivery."],
    ["INVALID_IDEMPOTENCY_KEY", 400, "A valid idempotency key is required."],
    ["IDEMPOTENCY_KEY_CONFLICT", 409, "This order attempt key was already used with different details. Refresh checkout and try again."],
    ["INVALID_REQUEST_FINGERPRINT", 400, "Invalid checkout request fingerprint."],
    ["INVALID_SHIPPING_ADDRESS", 400, "Please provide a complete and valid shipping address."],
    ["INVALID_ITEMS", 400, "One or more cart items are invalid."],
    ["PRODUCT_NOT_FOUND", 400, "One or more products are no longer available."],
    ["PRODUCT_INACTIVE", 400, "One or more products are currently unavailable."],
    ["INVALID_PRODUCT_PRICE", 400, "One or more products have an invalid price."],
    ["INSUFFICIENT_STOCK", 400, "Insufficient stock for one or more products."],
    ["INSUFFICIENT_STOCK_SNAPSHOT", 400, "Insufficient stock for one or more products."],
    ["FRACTIONAL_PAISE_TOTAL", 400, "Order total cannot be processed in exact paise."],
    ["ORDER_NOT_FOUND", 404, "Order not found."],
    ["NOT_COD_ORDER", 400, "This action applies only to Cash on Delivery orders."],
    ["ORDER_NOT_DELIVERED", 409, "Cash collection can only be recorded after the order is marked delivered."],
    ["ORDER_NOT_COLLECTABLE", 409, "This order is not eligible for COD cash collection."],
    ["INVALID_COD_PAYMENT_STATE", 409, "Order payment state is not eligible for cash collection."],
    ["COD_AMOUNT_MISMATCH", 409, "Recorded COD payment amount does not match the order total."],
    ["COD_PAYMENT_INVALID", 409, "COD payment record is missing or invalid."],
    ["COLLECTION_REFERENCE_CONFLICT", 409, "A different collection reference is already recorded for this order."],
    ["INVALID_COLLECTION_REFERENCE", 400, "Collection reference must be 1 to 128 characters."],
    ["INVALID_NOTES", 400, "Notes must be 500 characters or fewer."],
    ["INVALID_TARGET_STATUS", 400, "Invalid target order status."],
    ["INVALID_ORDER_TRANSITION", 409, "This order status transition is not allowed."],
    ["USE_FULFILLMENT_RPC", 409, "Orders in payment review must be resolved through payment recovery actions."],
    ["SHIPPED_ORDER_CANCEL_FORBIDDEN", 409, "Shipped orders cannot be cancelled automatically. Verify physical return first."],
    ["DELIVERED_ORDER_CANCEL_FORBIDDEN", 409, "Delivered orders cannot be cancelled. Follow the return policy instead."],
    ["RESTOCK_DECISION_REQUIRED", 400, "Specify whether deducted inventory should be restocked."],
    ["ALREADY_RESTOCKED", 409, "Inventory for this order has already been restocked."],
    ["COD_DEDUCTION_UNVERIFIED", 409, "Cannot restock automatically because stock deduction evidence is incomplete or a product was deleted."],
    ["PREPAID_DEDUCTION_UNVERIFIED", 409, "Cannot restock automatically because stock deduction evidence is incomplete or a product was deleted."],
    ["STOCK_OVERFLOW", 409, "Restocking would exceed the maximum supported stock value."],
    ["CAPTURED_ATTEMPT_EXISTS", 409, "Cannot cancel while a captured payment attempt exists. Reconcile the capture first."],
    ["CANCEL_REQUIRES_MANUAL_RECONCILE", 409, "This order requires manual reconciliation before cancellation."],
    ["PRIMARY_CAPTURE_MISSING", 409, "Verified captured payment evidence is missing for this order."],
    ["ACCESS_DENIED", 403, "Administrator privileges are required."],
    ["SERVICE_ROLE_REQUIRED", 500, "Internal authorization configuration error."],
  ];

  for (const [prefix, status, safeMessage] of known) {
    if (msg.includes(prefix)) {
      return { status, code: prefix, message: safeMessage };
    }
  }
  if (code === "42501") {
    return { status: 403, code: "ACCESS_DENIED", message: "Action not permitted." };
  }
  if (code === "P0002") {
    return { status: 404, code: "NOT_FOUND", message: "Record not found." };
  }
  return { status: 500, code: "INTERNAL_ERROR", message: fallbackMessage };
};

/* -------------------- Middleware -------------------- */
const authenticateUser = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "Missing or invalid token" });
    }
    const token = authHeader.split(" ")[1];

    // Securely verify token and get user
    const { data: { user }, error } = await supabase.auth.getUser(token);

    if (error || !user) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    req.user = user;
    next();
  } catch (err) {
    res.status(500).json({ success: false, message: "Authentication error" });
  }
};

const requireAdminUser = async (req, res, next) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    const [adminCheck, superAdminCheck] = await Promise.all([
      supabase.rpc("has_role", { _user_id: req.user.id, _role: "admin" }),
      supabase.rpc("has_role", { _user_id: req.user.id, _role: "super_admin" }),
    ]);
    if (adminCheck.error || superAdminCheck.error) {
      console.error("Admin role verification error:", adminCheck.error?.message || superAdminCheck.error?.message);
      return res.status(500).json({ success: false, message: "Unable to verify administrator privileges" });
    }
    if (!adminCheck.data && !superAdminCheck.data) {
      return res.status(403).json({ success: false, code: "ACCESS_DENIED", message: "Administrator privileges are required." });
    }
    // Never trust client-supplied roles; authoritative effective role is re-verified inside PostgreSQL RPCs too.
    next();
  } catch {
    res.status(500).json({ success: false, message: "Unable to verify administrator privileges" });
  }
};

/* -------------------- Shiprocket -------------------- */
let shiprocketToken = null;
let tokenExpiry = null;

async function getShiprocketToken() {
  if (shiprocketToken && tokenExpiry > Date.now()) {
    return shiprocketToken;
  }
  const response = await axios.post(
    "https://apiv2.shiprocket.in/v1/external/auth/login",
    {
      email: process.env.SHIPROCKET_EMAIL,
      password: process.env.SHIPROCKET_PASSWORD,
    }
  );
  shiprocketToken = response.data.token;
  tokenExpiry = Date.now() + 8 * 60 * 60 * 1000;
  return shiprocketToken;
}

async function createShiprocketOrder(orderData) {
  if (isShippingDispatchDisabled()) {
    console.log("Shiprocket dispatch skipped (disabled/staging safety guard):", orderData?.order_id);
    return { skipped: true, reason: "shipping_dispatch_disabled" };
  }
  const token = await getShiprocketToken();
  const response = await axios.post(
    "https://apiv2.shiprocket.in/v1/external/orders/create/adhoc",
    orderData,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
    }
  );
  return response.data;
}

const dispatchShiprocketSafely = async (order, paymentMethod, customerEmail) => {
  if (isShippingDispatchDisabled()) {
    console.log(`Shiprocket dispatch skipped for order ${order?.order_number || order?.id} (disabled/staging guard).`);
    return;
  }
  const addr = order?.shipping_address;
  if (!addr || !Array.isArray(order?.order_items)) return;
  const shiprocketPayload = {
    order_id: order.order_number,
    order_date: new Date().toISOString().split("T")[0],
    pickup_location: "warehouse",
    billing_customer_name: addr.full_name,
    billing_last_name: ".",
    billing_address: addr.address_line,
    billing_city: addr.city,
    billing_pincode: addr.pincode,
    billing_state: addr.state,
    billing_country: "India",
    billing_email: customerEmail || "customer@example.com",
    billing_phone: addr.phone,
    shipping_is_billing: true,
    order_items: order.order_items.map((item) => ({
      name: item.product_name,
      sku: String(item.product_id),
      units: item.quantity,
      selling_price: item.price,
    })),
    payment_method: paymentMethod === "cod" ? "COD" : "Prepaid",
    sub_total: order.total,
    length: 10,
    breadth: 10,
    height: 10,
    weight: 0.5,
  };
  try {
    await createShiprocketOrder(shiprocketPayload);
  } catch (shipErr) {
    console.error("Shiprocket error, but order confirmed:", shipErr.response?.data || shipErr.message);
  }
};

/* -------------------- Order Processor -------------------- */
const sanitizeOrderLogError = (err, fallbackMessage = "Unknown database error") => {
  const rawMessage =
    typeof err === "string"
      ? err
      : err && typeof err.message === "string" && err.message.trim()
      ? err.message
      : fallbackMessage;

  return {
    code: err && typeof err.code === "string" ? err.code : null,
    reason: rawMessage.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s]+/gi, "[REDACTED_URI]").slice(0, 300),
  };
};

const handleOrderItemsInsertFailure = async ({
  orderId,
  expectedCount,
  paymentMethod,
  insertFailure,
}) => {
  console.error("Create Order OrderItems Insert Failure:", {
    orderId,
    expectedCount,
    paymentMethod,
    code: insertFailure.code,
    reason: insertFailure.reason,
  });

  // Mark the parent order failed safely without deleting financial or audit evidence.
  try {
    const { data: updatedRows, error: fallbackError } = await supabase
      .from("orders")
      .update({ status: "failed_order_items" })
      .eq("id", orderId)
      .eq("status", "pending")
      .select();

    if (fallbackError) {
      const sanitized = sanitizeOrderLogError(fallbackError, "Status transition failed");
      console.error("Failed to transition order after order_items insert failure:", {
        orderId,
        targetStatus: "failed_order_items",
        code: sanitized.code,
        reason: sanitized.reason,
      });
    } else if (!Array.isArray(updatedRows) || updatedRows.length === 0) {
      console.error("Failed to transition order after order_items insert failure:", {
        orderId,
        targetStatus: "failed_order_items",
        code: null,
        reason: "No pending order row updated",
      });
    } else {
      console.log(`Order ${orderId} marked as failed_order_items due to order_items insert failure.`);
    }
  } catch (cleanupErr) {
    const sanitized = sanitizeOrderLogError(cleanupErr, "Exception during status transition");
    console.error("Failed to transition order after order_items insert failure:", {
      orderId,
      targetStatus: "failed_order_items",
      code: sanitized.code,
      reason: sanitized.reason,
    });
  }
};

const finalizeOrder = async (orderId, paymentMethod, transactionId, gatewayResponse, customerEmail) => {
  try {
    // 1. Fetch order and items
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("*, order_items(*)")
      .eq("id", orderId)
      .single();

    if (orderError || !order) throw new Error("Order not found");

    // 2. Call the Atomic RPC
    const { data: result, error: rpcError } = await supabase.rpc('process_order_payment', {
      p_order_id: orderId,
      p_payment_method: paymentMethod,
      p_transaction_id: transactionId || null,
      p_gateway_response: gatewayResponse || null
    });

    if (rpcError) {
      if (rpcError.message.includes('INSUFFICIENT_STOCK')) {
        // Safe, conditional fallback update
        const { data, error: fallbackError } = await supabase
          .from("orders")
          .update({ status: "failed_stock" })
          .eq("id", orderId)
          .eq("status", "pending")
          .select();

        if (fallbackError) {
          console.error(`Fallback update error for order ${orderId}:`, fallbackError);
        } else if (data && data.length > 0) {
          console.log(`Order ${orderId} marked as failed_stock due to inventory.`);
        }
        throw new Error("Insufficient stock for one or more products");
      }

      if (rpcError.message.includes('COUPON_EXHAUSTED')) {
        // Safe, conditional fallback update
        const { data, error: fallbackError } = await supabase
          .from("orders")
          .update({ status: "failed_coupon" })
          .eq("id", orderId)
          .eq("status", "pending")
          .select();

        if (fallbackError) {
          console.error(`Fallback update error for order ${orderId}:`, fallbackError);
        } else if (data && data.length > 0) {
          console.log(`Order ${orderId} marked as failed_coupon due to quota exhaustion.`);
        }
        throw new Error("Coupon usage limit reached or coupon no longer valid");
      }

      throw rpcError;
    }

    if (!result || !result.success) throw new Error("Order processing failed");

    // 3. Idempotency check return
    if (result.message === 'Already processed') {
      console.log(`Order ${orderId} already processed. Status: ${result.order?.status}`);
      return result.order; // Already processed
    }

    // 4. Update local order object to reflect RPC changes for downstream logic
    order.status = "processing";

    // 6. Push to Shiprocket (honors DISABLE_SHIPPING_DISPATCH and staging safety guard)
    await dispatchShiprocketSafely(order, paymentMethod, customerEmail);

    return order;
  } catch (err) {
    console.error("Finalize Order Error:", err);
    throw err;
  }
};

/* -------------------- Routes -------------------- */

// Create Order (Secure Pricing & Strict Validation)
app.post("/create-order", authenticateUser, createOrderRateLimiter, async (req, res) => {
  try {
    const { items, couponCode, shippingAddress, paymentMethod } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0 || !shippingAddress || !paymentMethod) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    if (items.length > 50) {
      return res.status(400).json({ success: false, message: "Order exceeds maximum limit of 50 distinct items" });
    }

    // 1. Strictly validate item structure and aggregate quantities by product ID
    const MAX_ITEM_QUANTITY = 100;
    const aggregatedMap = new Map(); // cleanProductId -> totalQuantity

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item || typeof item !== "object") {
        return res.status(400).json({ success: false, message: `Item at index ${idx} is malformed` });
      }

      const { productId, quantity } = item;
      if (!productId || typeof productId !== "string" || !productId.trim()) {
        return res.status(400).json({ success: false, message: `Item at index ${idx} has an invalid product ID` });
      }

      // Quantity must be a strictly positive integer: reject NaN, Infinity, <=0, fractional, strings
      if (typeof quantity !== "number" || !Number.isFinite(quantity) || !Number.isInteger(quantity) || quantity <= 0) {
        return res.status(400).json({
          success: false,
          message: `Quantity for item ${productId} must be a positive integer`
        });
      }

      const cleanId = productId.trim();
      const currentQty = aggregatedMap.get(cleanId) || 0;
      const combinedQty = currentQty + quantity;

      if (combinedQty > MAX_ITEM_QUANTITY) {
        return res.status(400).json({
          success: false,
          message: `Aggregated quantity for product ${cleanId} exceeds maximum allowed limit of ${MAX_ITEM_QUANTITY}`
        });
      }

      aggregatedMap.set(cleanId, combinedQty);
    }

    const productIds = Array.from(aggregatedMap.keys());
    if (productIds.length > 50) {
      return res.status(400).json({ success: false, message: "Order exceeds maximum limit of 50 distinct items" });
    }

    // Fail-closed coupon block when coupons are disabled or recovery mode is active
    if (couponCode !== undefined && couponCode !== null && String(couponCode).trim() !== "") {
      if (areCouponsDisabled()) {
        return res.status(400).json({
          success: false,
          code: "COUPONS_DISABLED",
          message: "Coupons are temporarily disabled.",
        });
      }
    }

    // 1b. Recovery-mode atomic order creation (C-2 prepaid / C-3 Option A COD)
    if (isPaymentRecoveryEnabled()) {
      const normalizedMethod = String(paymentMethod).trim().toLowerCase();
      if (!["cod", "card", "upi", "prepaid"].includes(normalizedMethod)) {
        return res.status(400).json({ success: false, message: "Invalid payment method" });
      }

      const idempotencyKey = extractIdempotencyKey(req);
      if (!IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_IDEMPOTENCY_KEY",
          message: "A valid idempotency key (16-128 characters) is required.",
        });
      }

      const normalizedItems = Array.from(aggregatedMap.entries()).map(([product_id, quantity]) => ({
        product_id,
        quantity,
      }));
      const requestFingerprint = computeRequestFingerprint({
        userId: req.user.id,
        items: normalizedItems,
        shippingAddress,
        paymentMethod: normalizedMethod,
      });

      if (normalizedMethod === "cod") {
        const { data: codRes, error: codErr } = await supabase.rpc("place_cod_order_idempotent", {
          p_user_id: req.user.id,
          p_idempotency_key: idempotencyKey,
          p_request_fingerprint: requestFingerprint,
          p_items: normalizedItems,
          p_shipping_address: shippingAddress,
          p_notes: "Payment: COD",
          p_coupon_code: null,
        });

        if (codErr || !codRes?.success) {
          const mapped = mapSafeRpcError(codErr, "Failed to place Cash on Delivery order.");
          return res.status(mapped.status).json({
            success: false,
            code: mapped.code,
            message: mapped.message,
          });
        }

        // Dispatch is strictly post-commit and disabled in staging
        if (!codRes.idempotent_replay && !isShippingDispatchDisabled()) {
          const { data: placedOrder } = await supabase
            .from("orders")
            .select("*, order_items(*)")
            .eq("id", codRes.order_id)
            .single();
          if (placedOrder) {
            await dispatchShiprocketSafely(placedOrder, "cod", req.user?.email);
          }
        }

        return res.json({
          success: true,
          internalOrderId: codRes.order_id,
          orderNumber: codRes.order_number,
          orderStatus: codRes.order_status,
          paymentState: codRes.payment_state,
          idempotentReplay: Boolean(codRes.idempotent_replay),
          total: typeof codRes.total_paise === "number" ? codRes.total_paise / 100 : undefined,
        });
      }

      // Prepaid recovery flow: create_order_draft_idempotent -> Razorpay order -> attach_razorpay_order
      const { data: draftRes, error: draftErr } = await supabase.rpc("create_order_draft_idempotent", {
        p_user_id: req.user.id,
        p_idempotency_key: idempotencyKey,
        p_request_fingerprint: requestFingerprint,
        p_payment_provider: "razorpay",
        p_items: normalizedItems,
        p_shipping_address: shippingAddress,
        p_notes: `Payment: ${normalizedMethod.toUpperCase()}`,
        p_coupon_code: null,
      });

      if (draftErr || !draftRes?.success) {
        const mapped = mapSafeRpcError(draftErr, "Failed to create order draft.");
        return res.status(mapped.status).json({
          success: false,
          code: mapped.code,
          message: mapped.message,
        });
      }

      if (draftRes.razorpay_order_id) {
        return res.json({
          success: true,
          internalOrderId: draftRes.order_id,
          orderNumber: draftRes.order_number,
          razorpayOrder: {
            id: draftRes.razorpay_order_id,
            amount: draftRes.total_paise,
            currency: "INR",
          },
          total: draftRes.total_paise / 100,
          idempotentReplay: Boolean(draftRes.idempotent_replay),
        });
      }

      let rzpOrder;
      try {
        rzpOrder = await razorpay.orders.create({
          amount: draftRes.total_paise,
          currency: "INR",
          receipt: draftRes.order_id,
        });
      } catch (rzpErr) {
        console.error("Razorpay order creation failed:", sanitizeOrderLogError(rzpErr));
        const { error: attachErr } = await supabase.rpc("attach_razorpay_order", {
          p_order_id: draftRes.order_id,
          p_attempt_id: draftRes.attempt_id,
          p_outcome: "timeout_unknown",
          p_razorpay_order_id: null,
          p_error_code: "GATEWAY_CREATE_ERROR",
          p_error_summary: sanitizeOrderLogError(rzpErr).reason,
        });
        if (attachErr) {
          console.error("Failed to record gateway_create_unknown:", sanitizeOrderLogError(attachErr));
        }
        return res.status(502).json({
          success: false,
          code: "GATEWAY_ORDER_UNCERTAIN",
          message: "Unable to confirm payment initialization with the gateway. Please retry safely without refreshing your cart.",
        });
      }

      const { error: attachErr } = await supabase.rpc("attach_razorpay_order", {
        p_order_id: draftRes.order_id,
        p_attempt_id: draftRes.attempt_id,
        p_outcome: "created",
        p_razorpay_order_id: rzpOrder.id,
        p_error_code: null,
        p_error_summary: null,
      });

      if (attachErr) {
        console.error("attach_razorpay_order failed:", sanitizeOrderLogError(attachErr));
        return res.status(500).json({
          success: false,
          message: "Payment initialization could not be saved. Please try again.",
        });
      }

      return res.json({
        success: true,
        internalOrderId: draftRes.order_id,
        orderNumber: draftRes.order_number,
        razorpayOrder: rzpOrder,
        total: draftRes.total_paise / 100,
        idempotentReplay: Boolean(draftRes.idempotent_replay),
      });
    }

    // 2. Fetch products securely from DB (Authoritative source)
    const { data: dbProducts, error: prodErr } = await supabase
      .from("products")
      .select("*")
      .in("id", productIds);

    if (prodErr || !dbProducts || dbProducts.length === 0) {
      return res.status(400).json({ success: false, message: "Invalid products" });
    }

    let subtotal = 0;
    const validatedItems = [];

    // 3. Validate items against DB records & verify stock availability against aggregated quantities
    for (const [cleanId, totalQuantity] of aggregatedMap.entries()) {
      const product = dbProducts.find(p => p.id === cleanId);
      if (!product) return res.status(400).json({ success: false, message: `Product not found: ${cleanId}` });
      if (!product.is_active) return res.status(400).json({ success: false, message: `Product inactive: ${product.name}` });

      const price = Number(product.price);
      if (isNaN(price) || price < 0) {
        return res.status(400).json({ success: false, message: `Invalid product price for: ${product.name}` });
      }

      if (product.stock < totalQuantity) {
        return res.status(400).json({ success: false, message: `Insufficient stock for ${product.name}` });
      }

      const itemTotal = Math.round(price * totalQuantity * 100) / 100;
      subtotal += itemTotal;

      validatedItems.push({
        product_id: product.id,
        product_name: product.name,
        product_image: product.image_url,
        quantity: totalQuantity,
        price: price,
        total: itemTotal
      });
    }

    subtotal = Math.round(subtotal * 100) / 100;
    if (subtotal <= 0) {
      return res.status(400).json({ success: false, message: "Order subtotal must be greater than zero" });
    }

    // 4. Secure Coupon Validation
    let discount = 0;
    if (couponCode) {
      if (typeof couponCode !== "string" || !couponCode.trim()) {
        return res.status(400).json({ success: false, message: "Invalid coupon code format" });
      }

      const cleanCode = couponCode.trim().toUpperCase();
      const { data: coupon, error: couponErr } = await supabase
        .from("coupons")
        .select("*")
        .eq("code", cleanCode)
        .maybeSingle();

      if (couponErr || !coupon) {
        return res.status(400).json({ success: false, message: "Invalid or inactive coupon code" });
      }

      if (!coupon.is_active) {
        return res.status(400).json({ success: false, message: "Coupon is no longer active" });
      }

      const now = new Date();
      if (coupon.valid_from && new Date(coupon.valid_from) > now) {
        return res.status(400).json({ success: false, message: "Coupon is not yet active" });
      }

      if (coupon.valid_until && new Date(coupon.valid_until) < now) {
        return res.status(400).json({ success: false, message: "Coupon has expired" });
      }

      if (coupon.max_uses !== null && coupon.max_uses !== undefined && Number(coupon.used_count || 0) >= Number(coupon.max_uses)) {
        return res.status(400).json({ success: false, message: "Coupon maximum usage limit reached" });
      }

      const minOrderAmount = Number(coupon.min_order_amount) || 0;
      if (subtotal < minOrderAmount) {
        return res.status(400).json({
          success: false,
          message: `Minimum order amount of ₹${minOrderAmount} required for this coupon`
        });
      }

      const discountVal = Number(coupon.discount_value);
      if (isNaN(discountVal) || discountVal <= 0) {
        return res.status(400).json({ success: false, message: "Invalid coupon discount value" });
      }

      if (coupon.discount_type === 'percentage') {
        if (discountVal > 100) {
          return res.status(400).json({ success: false, message: "Invalid coupon discount percentage" });
        }
        discount = Math.round(subtotal * (discountVal / 100) * 100) / 100;
      } else {
        discount = discountVal;
      }

      // Safeguards: discount cannot be negative and cannot exceed subtotal
      discount = Math.max(0, discount);
      discount = Math.min(discount, subtotal);
      discount = Math.round(discount * 100) / 100;
    }

    // 5. Calculate total
    const shipping = (subtotal - discount) >= 999 ? 0 : 79;
    const finalTotal = Math.max(0, Math.round((subtotal - discount + shipping) * 100) / 100);

    // 6. Create Internal Order
    const { data: orderData, error: orderErr } = await supabase.from("orders").insert({
      user_id: req.user.id,
      status: "pending",
      subtotal: subtotal,
      discount: discount,
      shipping: shipping,
      total: finalTotal,
      shipping_address: shippingAddress,
      coupon_code: couponCode ? couponCode.trim().toUpperCase() : null,
      notes: `Payment: ${paymentMethod.toUpperCase()}`
    }).select().single();

    if (orderErr || !orderData?.id) throw new Error("Order creation failed in DB");

    // 7. Create Order Items (must succeed completely before payment or COD finalization)
    const orderItemsToInsert = validatedItems.map(item => ({
      ...item,
      order_id: orderData.id
    }));

    let itemsInsertFailure = null;
    try {
      const insertResult = await supabase
        .from("order_items")
        .insert(orderItemsToInsert, { count: "exact" });

      if (!insertResult || typeof insertResult !== "object") {
        itemsInsertFailure = { code: null, reason: "Unexpected response from order_items insert" };
      } else if (insertResult.error) {
        itemsInsertFailure = sanitizeOrderLogError(insertResult.error, "Database error inserting order_items");
      } else if (
        typeof insertResult.count === "number" &&
        insertResult.count !== orderItemsToInsert.length
      ) {
        itemsInsertFailure = {
          code: null,
          reason: `Inserted order_items count mismatch: expected ${orderItemsToInsert.length}, got ${insertResult.count}`,
        };
      } else if (
        Array.isArray(insertResult.data) &&
        insertResult.data.length > 0 &&
        insertResult.data.length !== orderItemsToInsert.length
      ) {
        itemsInsertFailure = {
          code: null,
          reason: `Inserted order_items row length mismatch: expected ${orderItemsToInsert.length}, got ${insertResult.data.length}`,
        };
      }
    } catch (insertErr) {
      itemsInsertFailure = sanitizeOrderLogError(insertErr, "Exception inserting order_items");
    }

    if (itemsInsertFailure) {
      await handleOrderItemsInsertFailure({
        orderId: orderData.id,
        expectedCount: orderItemsToInsert.length,
        paymentMethod,
        insertFailure: itemsInsertFailure,
      });
      return res.status(500).json({ success: false, message: "Failed to create order" });
    }

    // 8. Razorpay specific flow
    if (paymentMethod === "card" || paymentMethod === "upi" || paymentMethod === "prepaid") {
      const rzpOrder = await razorpay.orders.create({
        amount: Math.round(finalTotal * 100),
        currency: "INR",
        receipt: orderData.id, // Tie RZP order to internal order ID
      });

      return res.json({
        success: true,
        internalOrderId: orderData.id,
        razorpayOrder: rzpOrder,
        total: finalTotal
      });
    }

    // 9. COD flow - Finalize immediately
    if (paymentMethod === "cod") {
      await finalizeOrder(orderData.id, "cod", "COD", null, req.user?.email);
      return res.json({ success: true, internalOrderId: orderData.id, orderNumber: orderData.order_number });
    }

    res.status(400).json({ success: false, message: "Invalid payment method" });

  } catch (err) {
    console.error("Create Order Error:", err);
    res.status(500).json({ success: false, message: "Failed to create order" });
  }
});

// Client-side Payment Verification (Hardened against order-swapping, tampering, duplicate payments)
app.post("/checkout/verify", authenticateUser, checkoutVerifyRateLimiter, async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, internalOrderId } = req.body;

    // 1. Validate required inputs
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !internalOrderId) {
      return res.status(400).json({
        success: false,
        message: "Missing required payment verification parameters",
      });
    }

    // 2. Cryptographic HMAC Signature Verification (Timing-Safe)
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret) {
      console.error("RAZORPAY_KEY_SECRET is not configured");
      return res.status(500).json({ success: false, message: "Payment configuration error" });
    }

    const generatedSignature = crypto
      .createHmac("sha256", secret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const sigBuf = Buffer.from(String(razorpay_signature), "utf8");
    const genBuf = Buffer.from(generatedSignature, "utf8");

    if (sigBuf.length !== genBuf.length || !crypto.timingSafeEqual(sigBuf, genBuf)) {
      return res.status(400).json({ success: false, message: "Invalid payment signature" });
    }

    // 3. Lookup Internal Order
    const { data: order, error: orderErr } = await supabase
      .from("orders")
      .select("*, order_items(*)")
      .eq("id", internalOrderId)
      .single();

    if (orderErr) {
      console.error("Order lookup error:", orderErr.message || orderErr);
      return res.status(500).json({ success: false, message: "Payment verification failed due to an internal error" });
    }

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    // 4. Verify Internal Order Ownership against Authenticated User
    if (order.user_id !== req.user.id) {
      return res.status(403).json({ success: false, message: "Unauthorized access to order" });
    }

    // 5. Idempotent Payment Check (Coexist with webhook and duplicate client verifications)
    const { data: existingPayment, error: paymentCheckErr } = await supabase
      .from("payments")
      .select("id, order_id, status, transaction_id")
      .eq("transaction_id", razorpay_payment_id)
      .maybeSingle();

    if (paymentCheckErr) {
      console.error("Payment duplicate check error:", paymentCheckErr);
      return res.status(500).json({ success: false, message: "Payment verification failed due to an internal error" });
    }

    if (existingPayment) {
      // 5a. If payment belongs to a different order, reject as cross-order attack
      if (existingPayment.order_id !== internalOrderId) {
        return res.status(400).json({
          success: false,
          message: "Payment transaction already assigned to a different order",
        });
      }

      // 5b. If payment is already recorded for THIS order and succeeded, return 200 OK idempotently
      const isSuccessStatus = existingPayment.status === "completed" || existingPayment.status === "captured";
      const isOrderFinalized = ["processing", "confirmed", "shipped", "delivered", "completed"].includes(order.status);

      if (isSuccessStatus && isOrderFinalized) {
        return res.status(200).json({
          success: true,
          orderNumber: order.order_number,
          alreadyVerified: true,
        });
      }

      // 5c. In recovery mode, orders already in payment_review must return 202 (never tell paid users to retry)
      if (isPaymentRecoveryEnabled() && order.status === "payment_review") {
        return res.status(202).json({
          success: false,
          code: "PAYMENT_UNDER_REVIEW",
          orderNumber: order.order_number,
          orderStatus: order.status,
          paymentState: order.payment_state,
          message: "Your payment was received and safely recorded for review. Please do not make another payment.",
        });
      }

      // 5d. If the transaction was recorded in an invalid/failed status
      return res.status(400).json({
        success: false,
        message: "Payment transaction has already been processed with an invalid status",
      });
    }

    // 6. Recovery-mode path persists capture evidence BEFORE fulfillment (even on mismatch/short stock)
    if (isPaymentRecoveryEnabled()) {
      let rzpOrder;
      let rzpPayment;
      try {
        rzpOrder = await razorpay.orders.fetch(razorpay_order_id);
        rzpPayment = await razorpay.payments.fetch(razorpay_payment_id);
      } catch (rzpErr) {
        console.error("Razorpay verification fetch failed:", sanitizeOrderLogError(rzpErr));
        return res.status(400).json({
          success: false,
          message: "Unable to verify payment with payment gateway",
        });
      }

      if (!rzpOrder || !rzpPayment) {
        return res.status(400).json({ success: false, message: "Payment gateway record not found" });
      }
      if (rzpPayment.order_id !== razorpay_order_id) {
        return res.status(400).json({ success: false, message: "Payment does not belong to specified Razorpay order" });
      }
      if (rzpPayment.status !== "captured") {
        return res.status(400).json({
          success: false,
          message: `Payment is not captured. Current status: ${rzpPayment.status}`,
        });
      }

      const nowIso = new Date().toISOString();
      const capturedAtIso =
        typeof rzpPayment.created_at === "number"
          ? new Date(rzpPayment.created_at * 1000).toISOString()
          : nowIso;
      const receiptMatched = rzpOrder.receipt === internalOrderId;

      const { data: capRes, error: capErr } = await supabase.rpc("record_payment_capture", {
        p_order_id: internalOrderId,
        p_razorpay_order_id: razorpay_order_id,
        p_razorpay_payment_id: razorpay_payment_id,
        p_actual_amount_paise: Number(rzpPayment.amount),
        p_actual_currency: String(rzpPayment.currency || "").toUpperCase(),
        p_provider_status: String(rzpPayment.status || ""),
        p_method: String(rzpPayment.method || "prepaid").toLowerCase(),
        p_verification_source: "verify_api",
        p_verification_method: "checkout_hmac",
        p_provider_verified_at: nowIso,
        p_checkout_signature_verified_at: nowIso,
        p_webhook_signature_verified_at: null,
        p_gateway_captured_at: capturedAtIso,
        p_gateway_snapshot: rzpPayment,
        p_receipt_matched: receiptMatched,
      });

      if (capErr || !capRes) {
        console.error("record_payment_capture failed:", sanitizeOrderLogError(capErr));
        return res.status(500).json({
          success: false,
          message: "Payment verification is pending. Please do not make another payment.",
        });
      }

      if (capRes.outcome === "cross_order_conflict") {
        return res.status(400).json({
          success: false,
          code: "CROSS_ORDER_CONFLICT",
          message: "Payment transaction already assigned to a different order.",
        });
      }

      if (capRes.outcome === "idempotent_replay" && capRes.attempt_status === "fulfilled") {
        return res.json({
          success: true,
          orderNumber: capRes.order_number || order.order_number,
          orderStatus: capRes.order_status || order.status,
          paymentState: capRes.payment_state || order.payment_state,
          alreadyVerified: true,
        });
      }

      if (capRes.outcome === "legacy_payment_present") {
        const { data: reconRes, error: reconErr } = await supabase.rpc("reconcile_legacy_fulfilled_payment", {
          p_order_id: internalOrderId,
          p_razorpay_order_id: razorpay_order_id,
          p_razorpay_payment_id: razorpay_payment_id,
          p_actual_amount_paise: Number(rzpPayment.amount),
          p_actual_currency: String(rzpPayment.currency || "").toUpperCase(),
          p_provider_status: String(rzpPayment.status || ""),
          p_method: String(rzpPayment.method || "prepaid").toLowerCase(),
          p_receipt_matched: receiptMatched,
          p_provider_verified_at: nowIso,
          p_gateway_captured_at: capturedAtIso,
          p_gateway_snapshot: rzpPayment,
          p_verification_source: "verify_api",
          p_verification_method: "checkout_hmac",
        });
        if (reconErr) {
          console.error("reconcile_legacy_fulfilled_payment failed:", sanitizeOrderLogError(reconErr));
        }
        if (reconRes?.outcome === "legacy_reconciled" || reconRes?.outcome === "already_reconciled") {
          return res.json({
            success: true,
            orderNumber: order.order_number,
            orderStatus: reconRes.order_status || order.status,
            paymentState: "captured",
            alreadyVerified: true,
          });
        }
        return res.status(202).json({
          success: false,
          code: "MANUAL_REVIEW_REQUIRED",
          orderNumber: order.order_number,
          orderStatus: order.status,
          paymentState: order.payment_state,
          message: "Your payment was recorded for manual verification. Please do not make another payment.",
        });
      }

      if (capRes.attempt_id && capRes.outcome === "captured_pending_fulfillment") {
        const { data: fulRes, error: fulErr } = await supabase.rpc("fulfill_captured_order", {
          p_order_id: internalOrderId,
          p_attempt_id: capRes.attempt_id,
          p_actor_user_id: null,
        });

        if (fulErr) {
          const sanitizedFulErr = sanitizeOrderLogError(fulErr);
          console.error("fulfill_captured_order failed (capture preserved):", sanitizedFulErr);
          const { error: transientErr } = await supabase.rpc("record_fulfillment_transient_error", {
            p_order_id: internalOrderId,
            p_attempt_id: capRes.attempt_id,
            p_error_code: sanitizedFulErr.code || "FULFILL_RPC_ERROR",
            p_error_summary: sanitizedFulErr.reason,
            p_retry_after_seconds: 60,
            p_max_retries: 5,
          });
          if (transientErr) {
            console.error("record_fulfillment_transient_error failed:", sanitizeOrderLogError(transientErr));
          }
          return res.status(202).json({
            success: false,
            code: "PAYMENT_CAPTURED_PENDING_FULFILLMENT",
            orderNumber: order.order_number,
            orderStatus: "payment_review",
            paymentState: "captured",
            message: "Payment was captured and safely recorded. Fulfillment is pending — please do not make another payment.",
          });
        }

        if (fulRes?.outcome === "fulfilled" || fulRes?.outcome === "already_fulfilled") {
          if (fulRes.outcome === "fulfilled" && !isShippingDispatchDisabled()) {
            await dispatchShiprocketSafely({ ...order, status: "processing" }, "prepaid", req.user.email);
          }
          return res.json({
            success: true,
            orderNumber: fulRes.order_number || order.order_number,
            orderStatus: fulRes.order_status || "processing",
            paymentState: fulRes.payment_state || "captured",
            alreadyVerified: Boolean(fulRes.idempotent_replay),
          });
        }

        return res.status(202).json({
          success: false,
          code: fulRes?.error_code || "PAYMENT_UNDER_REVIEW",
          orderNumber: order.order_number,
          orderStatus: fulRes?.order_status || "payment_review",
          paymentState: fulRes?.payment_state || "refund_required",
          message: "Your payment was received and safely recorded, but this order needs review. Please do not make another payment.",
        });
      }

      return res.status(202).json({
        success: false,
        code: capRes.outcome || "PAYMENT_UNDER_REVIEW",
        orderNumber: order.order_number,
        orderStatus: capRes.order_status || "payment_review",
        paymentState: capRes.payment_state || "captured",
        message: "Your payment was received and safely recorded for manual review. Please do not make another payment.",
      });
    }

    // 6. Verify Internal Order is in 'pending' state for new payments
    if (order.status !== "pending") {
      return res.status(400).json({
        success: false,
        message: `Order cannot be verified in current status: ${order.status}`,
      });
    }

    // 7. Authoritatively Fetch and Verify Razorpay Order via SDK
    let rzpOrder;
    try {
      rzpOrder = await razorpay.orders.fetch(razorpay_order_id);
    } catch (rzpErr) {
      console.error("Razorpay order fetch failed:", rzpErr.message || rzpErr);
      return res.status(400).json({
        success: false,
        message: "Unable to verify order with payment gateway",
      });
    }

    if (!rzpOrder) {
      return res.status(400).json({ success: false, message: "Payment gateway order not found" });
    }

    // Anti-swapping: Ensure Razorpay order receipt matches the internal order ID
    if (rzpOrder.receipt !== internalOrderId) {
      return res.status(400).json({
        success: false,
        message: "Payment gateway order receipt does not match internal order",
      });
    }

    // Verify order currency is INR
    if (rzpOrder.currency !== "INR") {
      return res.status(400).json({
        success: false,
        message: "Payment gateway order currency mismatch",
      });
    }

    // Verify order amount matches expected order total in paise
    const expectedAmountPaise = Math.round(Number(order.total) * 100);
    if (Number(rzpOrder.amount) !== expectedAmountPaise) {
      return res.status(400).json({
        success: false,
        message: "Order amount mismatch with payment gateway",
      });
    }

    // 8. Authoritatively Fetch and Verify Razorpay Payment via SDK
    let rzpPayment;
    try {
      rzpPayment = await razorpay.payments.fetch(razorpay_payment_id);
    } catch (rzpErr) {
      console.error("Razorpay payment fetch failed:", rzpErr.message || rzpErr);
      return res.status(400).json({
        success: false,
        message: "Unable to verify payment with payment gateway",
      });
    }

    if (!rzpPayment) {
      return res.status(400).json({ success: false, message: "Payment gateway payment not found" });
    }

    // Ensure payment is tied to the verified Razorpay order ID
    if (rzpPayment.order_id !== razorpay_order_id) {
      return res.status(400).json({
        success: false,
        message: "Payment does not belong to specified Razorpay order",
      });
    }

    // Verify payment captured status
    if (rzpPayment.status !== "captured") {
      return res.status(400).json({
        success: false,
        message: `Payment is not captured. Current status: ${rzpPayment.status}`,
      });
    }

    // Verify payment currency is INR
    if (rzpPayment.currency !== "INR") {
      return res.status(400).json({
        success: false,
        message: "Payment captured currency mismatch",
      });
    }

    // Verify payment captured amount matches order total in paise
    if (Number(rzpPayment.amount) !== expectedAmountPaise) {
      return res.status(400).json({
        success: false,
        message: "Payment captured amount mismatch with order total",
      });
    }

    // 9. Finalize Order (Transitions order to 'processing' and executes Shiprocket dispatch)
    const finalizedOrder = await finalizeOrder(
      internalOrderId,
      "prepaid",
      razorpay_payment_id,
      rzpPayment,
      req.user.email
    );

    res.json({ success: true, orderNumber: finalizedOrder.order_number });
  } catch (err) {
    console.error("Verification Error:", err.message || err);
    if (err.message && /insufficient.*stock/i.test(err.message)) {
      return res.status(400).json({ success: false, message: "Insufficient stock for one or more products" });
    }
    if (err.message && /coupon.*(limit|exhausted|valid)/i.test(err.message)) {
      return res.status(400).json({ success: false, message: "Coupon usage limit reached or coupon no longer valid" });
    }
    res.status(500).json({ success: false, message: "Payment verification failed due to an internal error" });
  }
});

// Razorpay Webhook (Authoritative - Cryptographically Verified via Raw Request Bytes)
app.post("/webhook/razorpay", async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.headers["x-razorpay-signature"];

  if (!secret) {
    console.error("RAZORPAY_WEBHOOK_SECRET is not configured");
    return res.status(500).send("Webhook configuration error");
  }

  if (!signature || typeof signature !== "string") {
    return res.status(400).send("Missing or invalid signature header");
  }

  // Strictly require raw request body Buffer - Fail closed if absent
  if (!req.rawBody || !Buffer.isBuffer(req.rawBody)) {
    console.error("Webhook rejected: Raw request body buffer is missing or invalid");
    return res.status(500).send("Webhook processing error: raw body required");
  }

  try {
    // Verify Webhook Signature strictly against original raw bytes
    const expectedSignature = crypto
      .createHmac("sha256", secret)
      .update(req.rawBody)
      .digest("hex");

    const sigBuf = Buffer.from(signature, "utf8");
    const expectedBuf = Buffer.from(expectedSignature, "utf8");

    // Constant-time comparison to prevent side-channel timing attacks
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return res.status(400).send("Invalid signature");
    }

    const event = req.body?.event;
    const payload = req.body?.payload;

    if (isPaymentRecoveryEnabled()) {
      const payloadSha256 = crypto.createHash("sha256").update(req.rawBody).digest("hex");
      const rawEventId = req.headers["x-razorpay-event-id"];
      const eventId =
        typeof rawEventId === "string" && rawEventId.trim()
          ? rawEventId.trim().slice(0, 255)
          : `fallback_${payloadSha256}`;
      const paymentEntity = payload?.payment?.entity || null;
      const refundEntity = payload?.refund?.entity || null;
      const rzpOrderId = paymentEntity?.order_id || payload?.order?.entity?.id || null;
      const rzpPaymentId = paymentEntity?.id || refundEntity?.payment_id || null;
      const rzpRefundId = refundEntity?.id || null;

      const { data: claim, error: claimErr } = await supabase.rpc("claim_webhook_event", {
        p_provider: "razorpay",
        p_event_id: eventId,
        p_event_type: String(event || "unknown").slice(0, 128),
        p_payload_sha256: payloadSha256,
        p_payload_summary: {
          event: String(event || "unknown"),
          razorpay_order_id: rzpOrderId,
          razorpay_payment_id: rzpPaymentId,
          razorpay_refund_id: rzpRefundId,
        },
        p_razorpay_order_id: rzpOrderId,
        p_razorpay_payment_id: rzpPaymentId,
        p_razorpay_refund_id: rzpRefundId,
        p_lease_seconds: 120,
      });

      if (claimErr || !claim) {
        console.error("claim_webhook_event failed:", sanitizeOrderLogError(claimErr));
        return res.status(500).send("Webhook durability error");
      }

      if (
        claim.outcome === "duplicate_processed" ||
        claim.outcome === "dead_letter_existing" ||
        claim.outcome === "in_flight_duplicate" ||
        claim.outcome === "retry_not_due" ||
        claim.outcome === "payload_hash_mismatch"
      ) {
        return res.status(200).send("OK");
      }

      const webhookId = claim.webhook_id;
      const claimToken = claim.claim_token;

      const finalizeWebhook = async (params) => {
        const { data: finData, error: finErr } = await supabase.rpc("finalize_webhook_event", {
          p_webhook_id: webhookId,
          p_claim_token: claimToken,
          ...params,
        });
        if (finErr) {
          console.error("finalize_webhook_event failed:", sanitizeOrderLogError(finErr));
          return { ok: false, leaseLost: false };
        }
        if (finData?.outcome === "lease_lost") {
          console.warn("finalize_webhook_event lease lost:", { webhookId });
          return { ok: true, leaseLost: true };
        }
        return { ok: true, leaseLost: false };
      };

      try {
        if (event !== "payment.captured" && event !== "order.paid") {
          const fin = await finalizeWebhook({
            p_status: "ignored",
            p_domain_outcome: "no_op",
            p_last_error: null,
            p_next_retry_at: null,
          });
          return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
        }

        if (!rzpOrderId || !rzpPaymentId) {
          const fin = await finalizeWebhook({
            p_status: "dead_letter",
            p_domain_outcome: null,
            p_last_error: "Missing order_id or payment_id in webhook entity",
            p_next_retry_at: null,
          });
          return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
        }

        const rzpOrder = await razorpay.orders.fetch(rzpOrderId);
        const rzpPayment = await razorpay.payments.fetch(rzpPaymentId);
        const internalOrderId = rzpOrder?.receipt;
        if (!internalOrderId || !rzpPayment) {
          const fin = await finalizeWebhook({
            p_status: "dead_letter",
            p_domain_outcome: null,
            p_last_error: "Unable to resolve internal order receipt from Razorpay",
            p_next_retry_at: null,
          });
          return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
        }

        if (rzpPayment.order_id !== rzpOrderId) {
          const fin = await finalizeWebhook({
            p_status: "dead_letter",
            p_domain_outcome: null,
            p_last_error: "Payment order_id mismatch with webhook order",
            p_next_retry_at: null,
          });
          return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
        }

        const rzpPaymentStatus = String(rzpPayment.status || "").trim().toLowerCase();
        if (rzpPaymentStatus !== "captured") {
          if (rzpPaymentStatus === "authorized" || rzpPaymentStatus === "created") {
            const fin = await finalizeWebhook({
              p_status: "retry_pending",
              p_domain_outcome: "awaiting_capture",
              p_last_error: `Payment not yet captured (status: ${rzpPaymentStatus})`,
              p_next_retry_at: new Date(Date.now() + 60_000).toISOString(),
            });
            return res.status(fin.ok ? 503 : 500).send("Retry pending");
          }
          const fin = await finalizeWebhook({
            p_status: "ignored",
            p_domain_outcome: "non_captured_payment",
            p_last_error: null,
            p_next_retry_at: null,
          });
          return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
        }

        const nowIso = new Date().toISOString();
        const capturedAtIso =
          typeof rzpPayment.created_at === "number"
            ? new Date(rzpPayment.created_at * 1000).toISOString()
            : nowIso;

        // Check for legacy fulfillment overlap before attempting new fulfillment
        const { data: existingLegacyPayment, error: legacyCheckErr } = await supabase
          .from("payments")
          .select("id, order_id, transaction_id")
          .eq("order_id", internalOrderId)
          .maybeSingle();

        if (legacyCheckErr) {
          throw legacyCheckErr;
        }

        if (existingLegacyPayment) {
          const { data: reconRes, error: reconErr } = await supabase.rpc("reconcile_legacy_fulfilled_payment", {
            p_order_id: internalOrderId,
            p_razorpay_order_id: rzpOrderId,
            p_razorpay_payment_id: rzpPaymentId,
            p_actual_amount_paise: Number(rzpPayment.amount),
            p_actual_currency: String(rzpPayment.currency || "").toUpperCase(),
            p_provider_status: rzpPaymentStatus,
            p_method: String(rzpPayment.method || "prepaid").toLowerCase(),
            p_receipt_matched: rzpOrder.receipt === internalOrderId,
            p_provider_verified_at: nowIso,
            p_gateway_captured_at: capturedAtIso,
            p_gateway_snapshot: rzpPayment,
            p_verification_source: "webhook",
            p_verification_method: "webhook_hmac",
          });
          if (reconErr || !reconRes) {
            throw reconErr || new Error("reconcile_legacy_fulfilled_payment returned empty response");
          }
          const fin = await finalizeWebhook({
            p_status: "processed",
            p_domain_outcome: reconRes.outcome === "manual_review_required" ? "payment_conflict_review" : "legacy_fulfillment_reconciled",
            p_last_error: null,
            p_next_retry_at: null,
          });
          return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
        }

        const { data: capRes, error: capErr } = await supabase.rpc("record_payment_capture", {
          p_order_id: internalOrderId,
          p_razorpay_order_id: rzpOrderId,
          p_razorpay_payment_id: rzpPaymentId,
          p_actual_amount_paise: Number(rzpPayment.amount),
          p_actual_currency: String(rzpPayment.currency || "").toUpperCase(),
          p_provider_status: rzpPaymentStatus,
          p_method: String(rzpPayment.method || "prepaid").toLowerCase(),
          p_verification_source: "webhook",
          p_verification_method: "webhook_hmac",
          p_provider_verified_at: nowIso,
          p_checkout_signature_verified_at: null,
          p_webhook_signature_verified_at: nowIso,
          p_gateway_captured_at: capturedAtIso,
          p_gateway_snapshot: rzpPayment,
          p_receipt_matched: rzpOrder.receipt === internalOrderId,
        });

        if (capErr || !capRes) {
          throw capErr || new Error("record_payment_capture returned empty response");
        }

        let domainOutcome = "payment_review";
        if (capRes.outcome === "duplicate_capture_review") {
          domainOutcome = "duplicate_capture_review";
        } else if (capRes.outcome === "late_capture_review") {
          domainOutcome = "late_capture_review";
        } else if (capRes.outcome === "mismatch_review") {
          domainOutcome = "mismatch_review";
        } else if (capRes.outcome === "payment_conflict_review" || capRes.outcome === "cross_order_conflict") {
          domainOutcome = "payment_conflict_review";
        } else if (capRes.outcome === "idempotent_replay" && capRes.attempt_status === "fulfilled") {
          domainOutcome = "fulfilled";
        } else if (capRes.outcome === "legacy_payment_present") {
          const { data: reconRes, error: reconErr } = await supabase.rpc("reconcile_legacy_fulfilled_payment", {
            p_order_id: internalOrderId,
            p_razorpay_order_id: rzpOrderId,
            p_razorpay_payment_id: rzpPaymentId,
            p_actual_amount_paise: Number(rzpPayment.amount),
            p_actual_currency: String(rzpPayment.currency || "").toUpperCase(),
            p_provider_status: rzpPaymentStatus,
            p_method: String(rzpPayment.method || "prepaid").toLowerCase(),
            p_receipt_matched: rzpOrder.receipt === internalOrderId,
            p_provider_verified_at: nowIso,
            p_gateway_captured_at: capturedAtIso,
            p_gateway_snapshot: rzpPayment,
            p_verification_source: "webhook",
            p_verification_method: "webhook_hmac",
          });
          if (reconErr || !reconRes) {
            throw reconErr || new Error("reconcile_legacy_fulfilled_payment returned empty response");
          }
          domainOutcome = reconRes.outcome === "manual_review_required" ? "payment_conflict_review" : "legacy_fulfillment_reconciled";
        } else if (capRes.attempt_id && capRes.outcome === "captured_pending_fulfillment") {
          const { data: fulRes, error: fulErr } = await supabase.rpc("fulfill_captured_order", {
            p_order_id: internalOrderId,
            p_attempt_id: capRes.attempt_id,
            p_actor_user_id: null,
          });
          if (fulErr) {
            const sanitizedFulErr = sanitizeOrderLogError(fulErr);
            const { error: transientErr } = await supabase.rpc("record_fulfillment_transient_error", {
              p_order_id: internalOrderId,
              p_attempt_id: capRes.attempt_id,
              p_error_code: sanitizedFulErr.code || "FULFILL_RPC_ERROR",
              p_error_summary: sanitizedFulErr.reason,
              p_retry_after_seconds: 60,
              p_max_retries: 5,
            });
            if (transientErr) {
              console.error("record_fulfillment_transient_error failed:", sanitizeOrderLogError(transientErr));
            }
            throw fulErr;
          } else if (fulRes?.outcome === "fulfilled" || fulRes?.outcome === "already_fulfilled") {
            domainOutcome = "fulfilled";
          } else if (fulRes?.outcome === "insufficient_stock_refund_required" || fulRes?.outcome === "manual_review_required") {
            domainOutcome = fulRes.outcome;
          } else {
            domainOutcome = "payment_review";
          }
        }

        const fin = await finalizeWebhook({
          p_status: "processed",
          p_domain_outcome: domainOutcome,
          p_last_error: null,
          p_next_retry_at: null,
        });
        return res.status(fin.ok ? 200 : 500).send(fin.ok ? "OK" : "Webhook durability error");
      } catch (whErr) {
        const sanitized = sanitizeOrderLogError(whErr);
        console.error("Recovery webhook processing error:", sanitized);
        const fin = await finalizeWebhook({
          p_status: "retry_pending",
          p_domain_outcome: null,
          p_last_error: sanitized.reason,
          p_next_retry_at: new Date(Date.now() + 60_000).toISOString(),
        });
        return res.status(fin.ok ? 503 : 500).send("Retry pending");
      }
    }

    if (event === "payment.captured" || event === "order.paid") {
      const paymentEntity = payload?.payment?.entity;
      const orderId = paymentEntity?.order_id;

      if (!orderId) {
        return res.status(400).send("Missing order_id in payment entity");
      }

      // Fetch the Razorpay order to find the internal receipt (our order ID)
      const rzpOrder = await razorpay.orders.fetch(orderId);
      const internalOrderId = rzpOrder?.receipt;

      if (internalOrderId) {
        await finalizeOrder(internalOrderId, "prepaid", paymentEntity.id, payload, paymentEntity.email);
      }
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("Webhook Error:", err.message || err);
    res.status(500).send("Webhook Error");
  }
});

/* -------------------- Customer Payment Status Recovery -------------------- */
const FINALIZED_ORDER_STATUSES = new Set([
  "processing",
  "confirmed",
  "shipped",
  "delivered",
  "completed",
]);

const getSafeOrderStatusMessage = ({ orderStatus, paymentState, providerCaptureDetected }) => {
  if (
    providerCaptureDetected ||
    orderStatus === "payment_review" ||
    paymentState === "refund_required" ||
    paymentState === "refund_initiated" ||
    paymentState === "refund_failed"
  ) {
    return "Your payment was received or is under review. Please do not make another payment. Check your Orders page for updates.";
  }
  if (FINALIZED_ORDER_STATUSES.has(orderStatus)) {
    if (paymentState === "cod_pending" || paymentState === "cod_collected") {
      return "Your Cash on Delivery order is confirmed.";
    }
    if (paymentState === "captured") {
      return "Your payment has been verified and your order is confirmed.";
    }
    return "Your order has been received. Check your Orders page for details.";
  }
  if (orderStatus === "cancelled" || String(orderStatus || "").startsWith("failed_")) {
    return "This order could not be completed. Check your Orders page for details.";
  }
  return "Your order draft is awaiting payment confirmation.";
};

app.get(
  "/checkout/order-status",
  authenticateUser,
  orderStatusRateLimiter,
  async (req, res) => {
    try {
      const rawHeader = req.headers["idempotency-key"];
      const idempotencyKey = typeof rawHeader === "string" ? rawHeader.trim() : "";
      if (!IDEMPOTENCY_KEY_REGEX.test(idempotencyKey)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_IDEMPOTENCY_KEY",
          message: "A valid idempotency key header is required.",
        });
      }

      // Authorization derives strictly from req.user.id (never from client-supplied user ID).
      const { data: order, error: orderErr } = await supabase
        .from("orders")
        .select("id, order_number, status, payment_state")
        .eq("user_id", req.user.id)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();

      if (orderErr) {
        console.error("Order status lookup failed:", sanitizeOrderLogError(orderErr));
        return res.status(500).json({
          success: false,
          message: "Unable to check order status right now.",
        });
      }

      if (!order) {
        return res.json({
          success: true,
          found: false,
          orderNumber: null,
          orderStatus: null,
          paymentState: null,
          providerCaptureDetected: false,
          message: "No order was found for this checkout attempt.",
        });
      }

      let providerCaptureDetected = false;
      if (
        isPaymentRecoveryEnabled() &&
        order.status === "pending" &&
        order.payment_state === "unpaid"
      ) {
        try {
          const { data: latestAttempt, error: attemptErr } = await supabase
            .from("payment_attempts")
            .select("razorpay_order_id, status")
            .eq("order_id", order.id)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();

          if (
            !attemptErr &&
            latestAttempt?.razorpay_order_id &&
            typeof razorpay.orders.fetchPayments === "function"
          ) {
            const rzpPayments = await razorpay.orders.fetchPayments(latestAttempt.razorpay_order_id);
            const items = Array.isArray(rzpPayments?.items) ? rzpPayments.items : [];
            providerCaptureDetected = items.some(
              (p) =>
                p &&
                p.order_id === latestAttempt.razorpay_order_id &&
                String(p.status || "").trim().toLowerCase() === "captured"
            );
          }
        } catch (rzpErr) {
          console.warn("Read-only payment status reconciliation skipped:", sanitizeOrderLogError(rzpErr));
        }
      }

      return res.json({
        success: true,
        found: true,
        orderNumber: order.order_number,
        orderStatus: order.status,
        paymentState: order.payment_state,
        providerCaptureDetected,
        message: getSafeOrderStatusMessage({
          orderStatus: order.status,
          paymentState: order.payment_state,
          providerCaptureDetected,
        }),
      });
    } catch (err) {
      console.error("Order status endpoint error:", sanitizeOrderLogError(err));
      return res.status(500).json({
        success: false,
        message: "Unable to check order status right now.",
      });
    }
  }
);

/* -------------------- Guarded Admin Order & COD Routes -------------------- */

app.post(
  "/admin/orders/:orderId/transition",
  authenticateUser,
  requireAdminUser,
  adminOrderRateLimiter,
  async (req, res) => {
    try {
      const orderId = String(req.params.orderId || "").trim();
      if (!orderId) {
        return res.status(400).json({ success: false, message: "Order ID is required." });
      }
      const { targetStatus, trackingId, description, restockItems, codCashCollected } = req.body || {};
      const cleanTarget = typeof targetStatus === "string" ? targetStatus.trim().toLowerCase() : "";
      if (!["confirmed", "shipped", "delivered", "cancelled"].includes(cleanTarget)) {
        return res.status(400).json({
          success: false,
          code: "INVALID_TARGET_STATUS",
          message: "Allowed statuses are confirmed, shipped, delivered, and cancelled.",
        });
      }

      if (restockItems !== undefined && restockItems !== null && typeof restockItems !== "boolean") {
        return res.status(400).json({ success: false, message: "restockItems must be a boolean when supplied." });
      }

      const { data, error } = await supabase.rpc("admin_transition_order_status", {
        p_order_id: orderId,
        p_target_status: cleanTarget,
        p_actor_user_id: req.user.id,
        p_tracking_id: typeof trackingId === "string" && trackingId.trim() ? trackingId.trim() : null,
        p_description: typeof description === "string" && description.trim() ? description.trim() : null,
        p_restock_items: typeof restockItems === "boolean" ? restockItems : null,
        p_cod_cash_collected: Boolean(codCashCollected),
      });

      if (error || !data) {
        const mapped = mapSafeRpcError(error, "Unable to update order status.");
        return res.status(mapped.status).json({
          success: false,
          code: mapped.code,
          message: mapped.message,
        });
      }

      if (data.outcome === "already_cancelled") {
        return res.status(409).json({
          success: false,
          code: data.error_code || "ORDER_ALREADY_CANCELLED",
          message: "This order has already been cancelled.",
        });
      }

      return res.json(data);
    } catch (err) {
      console.error("Admin order transition error:", sanitizeOrderLogError(err));
      return res.status(500).json({ success: false, message: "Unable to update order status." });
    }
  }
);

app.post(
  "/admin/orders/:orderId/cod-collected",
  authenticateUser,
  requireAdminUser,
  adminOrderRateLimiter,
  async (req, res) => {
    try {
      const orderId = String(req.params.orderId || "").trim();
      if (!orderId) {
        return res.status(400).json({ success: false, message: "Order ID is required." });
      }
      const rawRef = req.body?.collectionReference;
      const cleanRef = typeof rawRef === "string" && rawRef.trim() ? rawRef.trim() : null;
      if (cleanRef !== null && cleanRef.length > 128) {
        return res.status(400).json({
          success: false,
          code: "INVALID_COLLECTION_REFERENCE",
          message: "Collection reference must be 1 to 128 characters.",
        });
      }
      const rawNotes = req.body?.notes;
      const cleanNotes = typeof rawNotes === "string" && rawNotes.trim() ? rawNotes.trim() : null;
      if (cleanNotes !== null && cleanNotes.length > 500) {
        return res.status(400).json({
          success: false,
          code: "INVALID_NOTES",
          message: "Notes must be 500 characters or fewer.",
        });
      }

      const { data, error } = await supabase.rpc("record_cod_cash_collected", {
        p_order_id: orderId,
        p_actor_user_id: req.user.id,
        p_collection_reference: cleanRef,
        p_notes: cleanNotes,
      });

      if (error || !data) {
        const mapped = mapSafeRpcError(error, "Unable to record COD cash collection.");
        return res.status(mapped.status).json({
          success: false,
          code: mapped.code,
          message: mapped.message,
        });
      }

      return res.json(data);
    } catch (err) {
      console.error("COD cash collection error:", sanitizeOrderLogError(err));
      return res.status(500).json({ success: false, message: "Unable to record COD cash collection." });
    }
  }
);

app.get("/", (req, res) => {
  res.json({ status: "Backend secure 🚀" });
});

// Centralized CORS Error Handler
app.use((err, req, res, next) => {
  if (err && err.message && err.message.includes("CORS blocked")) {
    return res.status(403).json({ success: false, message: err.message });
  }
  next(err);
});

const PORT = process.env.PORT || 5000;
let server = null;
if (process.env.NODE_ENV !== "test") {
  server = app.listen(PORT, () => console.log("Server running on port " + PORT));
}

module.exports = {
  app,
  server,
  finalizeOrder,
  authenticateUser,
  requireAdminUser,
  razorpay,
  supabase,
  createRateLimiter,
  getAllowedOrigins,
  normalizeOrigin,
  computeRequestFingerprint,
  mapSafeRpcError,
  isShippingDispatchDisabled,
  isPaymentRecoveryEnabled,
  areCouponsDisabled,
};