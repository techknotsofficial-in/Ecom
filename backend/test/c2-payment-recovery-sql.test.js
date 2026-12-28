/**
 * Offline Batch 3.2C-2.4 regression tests for:
 *   frontend/supabase/migrations/20261222180400_payment_recovery_rpcs.sql
 *
 * IMPORTANT LIMITATION:
 * These tests perform static SQL contract checks and in-memory state-machine
 * simulations against the C-1 CHECK constraint rules. They do NOT connect to
 * PostgreSQL and do NOT prove live transactional isolation, row-locking, or
 * multi-session concurrency semantics.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ROOT = path.resolve(__dirname, "..", "..");
const MIG_DIR = path.join(ROOT, "frontend", "supabase", "migrations");
const C1_PATH = path.join(MIG_DIR, "20261222154700_payment_recovery_schema.sql");
const C19_PATH = path.join(MIG_DIR, "20261222163000_drop_immutable_audit_fks.sql");
const C2_PATH = path.join(MIG_DIR, "20261222180400_payment_recovery_rpcs.sql");
const TYPES_PATH = path.join(ROOT, "frontend", "src", "integrations", "supabase", "types.ts");

const c1Sql = fs.readFileSync(C1_PATH, "utf8");
const c2Sql = fs.readFileSync(C2_PATH, "utf8");
const typesTs = fs.readFileSync(TYPES_PATH, "utf8");

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex").toUpperCase();
}

function stripCommentsAndStrings(sql) {
  const noComments = sql
    .split(/\r?\n/)
    .map((line) => {
      let out = "";
      let inStr = false;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === "'" && line[i + 1] === "'" && inStr) {
          out += "''";
          i++;
          continue;
        }
        if (line[i] === "'") {
          inStr = !inStr;
          out += line[i];
          continue;
        }
        if (!inStr && line[i] === "-" && line[i + 1] === "-") break;
        out += line[i];
      }
      return out;
    })
    .join("\n");
  return noComments.replace(/'(?:''|[^'])*'/g, "''");
}

function extractFunctionBody(sql, fnName) {
  const marker = `CREATE FUNCTION public.${fnName}(`;
  const start = sql.indexOf(marker);
  assert.notEqual(start, -1, `Function ${fnName} not found`);
  const bodyStart = sql.indexOf("AS $$", start);
  assert.notEqual(bodyStart, -1, `AS $$ not found for ${fnName}`);
  const bodyEnd = sql.indexOf("$$;", bodyStart);
  assert.notEqual(bodyEnd, -1, `$$; not found for ${fnName}`);
  return sql.slice(start, bodyEnd + 3);
}

// ---------------------------------------------------------------------------
// C-1 CHECK constraint enums (extracted directly from C-1 definitions)
// ---------------------------------------------------------------------------
const C1_ATTEMPT_STATUSES = new Set([
  "order_creating", "gateway_create_unknown", "gateway_order_created",
  "captured_unfulfilled", "fulfilled", "manual_review_required",
  "refund_required", "refund_initiated", "refund_completed", "refund_failed",
  "failed", "expired", "historical_cod", "historical_recorded", "historical_unverified",
]);
const C1_ACTIVE_SLOT_STATUSES = new Set([
  "order_creating", "gateway_create_unknown", "gateway_order_created",
]);
const C1_AUDIT_ACTIONS = new Set([
  "capture_recorded", "fulfillment_succeeded", "fulfillment_failed",
  "fulfillment_transient_error", "legacy_fulfillment_reconciled",
  "payment_conflict_detected", "refund_requested", "refund_approved",
  "refund_cancelled", "refund_superseded_by_fulfillment",
  "refund_initiation_claimed", "refund_outcome_unknown",
  "refund_outcome_recorded", "refund_reissued",
  "refund_failed_recovery_reconciled", "order_status_changed", "manual_reconcile",
]);
const C1_VERIF_SOURCES = new Set(["verify_api", "webhook", "admin_reconcile"]);
const C1_VERIF_METHODS = new Set(["checkout_hmac", "webhook_hmac", "provider_api_reconcile"]);
const C1_REFUND_STATUSES = new Set([
  "requested", "approved", "processing", "completed", "failed", "unknown_outcome", "cancelled",
]);

function isOrderPaymentCompat(status, paymentState) {
  if (status === "pending") return ["unpaid", "cod_pending"].includes(paymentState);
  if (status === "payment_review") return ["captured", "refund_required", "refund_initiated", "refund_completed", "refund_failed"].includes(paymentState);
  if (["processing", "confirmed", "shipped"].includes(status)) return ["unpaid", "captured", "cod_pending", "unverified_historical"].includes(paymentState);
  if (status === "delivered") return ["unpaid", "captured", "cod_pending", "cod_collected", "refund_required", "refund_initiated", "refund_completed", "refund_failed", "unverified_historical"].includes(paymentState);
  if (["cancelled", "failed_stock", "failed_coupon", "failed_order_items"].includes(status)) return ["unpaid", "voided", "refund_required", "refund_initiated", "refund_completed", "refund_failed", "unverified_historical"].includes(paymentState);
  return false;
}

// ---------------------------------------------------------------------------
// In-memory reference models mirroring the patched C-2 SQL guards
// ---------------------------------------------------------------------------
function simReconcileLegacy(state, args) {
  const now = args.nowMs ?? Date.now();
  if (!args.orderId) throw new Error("INVALID_ORDER_ID");
  const rzpOrderId = (args.razorpayOrderId ?? "").trim();
  if (!/^order_[A-Za-z0-9]+$/.test(rzpOrderId)) throw new Error("INVALID_RAZORPAY_ORDER_ID");
  const rzpPayId = (args.razorpayPaymentId ?? "").trim();
  if (!/^pay_[A-Za-z0-9]+$/.test(rzpPayId)) throw new Error("INVALID_RAZORPAY_PAYMENT_ID");
  if (
    args.providerVerifiedAtMs == null ||
    args.providerVerifiedAtMs > now + 60_000 ||
    args.providerVerifiedAtMs < now - 5 * 60_000
  ) throw new Error("INVALID_VERIFICATION_TIMESTAMP");
  if (!C1_VERIF_SOURCES.has((args.verificationSource ?? "").trim().toLowerCase())) {
    throw new Error("INVALID_VERIFICATION_PROVENANCE");
  }
  if (!C1_VERIF_METHODS.has((args.verificationMethod ?? "").trim().toLowerCase())) {
    throw new Error("INVALID_VERIFICATION_PROVENANCE");
  }
  if (!Number.isInteger(args.actualAmountPaise) || args.actualAmountPaise <= 0) {
    throw new Error("INVALID_AMOUNT_OR_CURRENCY");
  }
  if ((args.actualCurrency ?? "").trim() !== "INR") {
    throw new Error("INVALID_AMOUNT_OR_CURRENCY");
  }
  const providerStatus = (args.providerStatus ?? "").trim().toLowerCase();
  if (providerStatus.length < 1 || providerStatus.length > 64) {
    throw new Error("INVALID_PROVIDER_STATUS");
  }

  // Serialized via advisory lock key 'payment_capture:' + rzpPayId
  const lockKey = `payment_capture:${rzpPayId}`;
  assert.equal(lockKey, `payment_capture:${rzpPayId}`);

  const order = state.orders.find((o) => o.id === args.orderId);
  if (!order) throw new Error("ORDER_NOT_FOUND");

  const crossOrderAttempt = state.attempts.find(
    (a) => a.razorpay_payment_id === rzpPayId && a.order_id !== args.orderId
  );
  const crossOrderPayment = state.payments.find(
    (p) => p.transaction_id === rzpPayId && p.order_id !== args.orderId
  );
  if (crossOrderAttempt || crossOrderPayment) throw new Error("CROSS_ORDER_PAYMENT_CONFLICT");

  const existingAttempt = state.attempts.find(
    (a) => a.razorpay_payment_id === rzpPayId && a.order_id === args.orderId
  );
  if (
    existingAttempt &&
    existingAttempt.status === "fulfilled" &&
    existingAttempt.is_primary_capture &&
    existingAttempt.fulfilled_payment_id &&
    order.payment_state === "captured"
  ) {
    return { success: true, outcome: "already_reconciled", idempotent_replay: true, failed_checks: [] };
  }

  const failed = [];
  const expectedPaise = Math.round(order.total * 100);
  const orderStateOk =
    ["processing", "confirmed", "shipped", "delivered"].includes(order.status) &&
    (["unpaid", "captured"].includes(order.payment_state) ||
      (order.payment_state === "unverified_historical" &&
        order.review_reason === "unverified_legacy_payment"));
  if (!orderStateOk) failed.push("order_status_or_payment_state");

  const otherPrimary = state.attempts.some(
    (a) => a.order_id === args.orderId && a.is_primary_capture && a.id !== existingAttempt?.id
  );
  if (otherPrimary) failed.push("other_primary_capture_exists");

  if (existingAttempt) {
    const blockingRefunds = state.refunds.filter(
      (r) => r.payment_attempt_id === existingAttempt.id && r.status !== "cancelled"
    );
    if (blockingRefunds.length > 0) failed.push("blocking_refund_exists");

    const promotableStatus =
      ["order_creating", "gateway_create_unknown", "gateway_order_created", "captured_unfulfilled"].includes(existingAttempt.status) ||
      (existingAttempt.status === "manual_review_required" && existingAttempt.review_reason === "unverified_legacy_payment");
    if (
      existingAttempt.provider !== "razorpay" ||
      existingAttempt.is_amount_mismatch ||
      existingAttempt.is_currency_mismatch ||
      existingAttempt.is_duplicate_capture ||
      existingAttempt.is_late_capture ||
      existingAttempt.is_historical_backfill ||
      existingAttempt.expected_amount_paise !== expectedPaise ||
      existingAttempt.expected_currency !== "INR" ||
      (existingAttempt.actual_amount_paise != null && existingAttempt.actual_amount_paise !== expectedPaise) ||
      (existingAttempt.actual_currency != null && existingAttempt.actual_currency !== "INR") ||
      (existingAttempt.razorpay_order_id != null && existingAttempt.razorpay_order_id !== rzpOrderId) ||
      !promotableStatus
    ) {
      failed.push("existing_attempt_not_promotable");
    }
  }

  const orderPayments = state.payments.filter((p) => p.order_id === args.orderId);
  if (orderPayments.length !== 1) {
    failed.push("single_payment_row");
  } else {
    const p = orderPayments[0];
    if (!p.transaction_id || p.transaction_id === "COD" || p.transaction_id !== rzpPayId) {
      failed.push("transaction_id_match");
    }
    if (!["prepaid", "razorpay", "card", "upi", "netbanking", "wallet"].includes((p.method ?? "").toLowerCase())) {
      failed.push("prepaid_payment_method");
    }
    if (!["completed", "captured"].includes(p.status)) {
      failed.push("payment_status_success");
    }
    if (
      Math.round(p.amount * 100) !== expectedPaise ||
      args.actualAmountPaise !== expectedPaise ||
      providerStatus !== "captured"
    ) {
      failed.push("amount_currency_capture_match");
    }
  }

  if (!args.receiptMatched || (order.razorpay_order_id && order.razorpay_order_id !== rzpOrderId)) {
    failed.push("razorpay_order_receipt_binding");
  }
  if (!state.tracking.some((t) => t.order_id === args.orderId)) {
    failed.push("order_tracking_present");
  }

  if (failed.length === 0) {
    const p = orderPayments[0];
    if (existingAttempt) {
      existingAttempt.is_primary_capture = true;
      existingAttempt.status = "fulfilled";
      existingAttempt.fulfilled_payment_id = p.id;
      existingAttempt.review_reason = null;
      existingAttempt.provider_status = "captured";
      existingAttempt.actual_amount_paise = args.actualAmountPaise;
      existingAttempt.actual_currency = "INR";
    } else {
      state.attempts.push({
        id: `att-${state.attempts.length + 1}`,
        order_id: args.orderId,
        provider: "razorpay",
        razorpay_order_id: rzpOrderId,
        razorpay_payment_id: rzpPayId,
        provider_status: "captured",
        expected_amount_paise: expectedPaise,
        expected_currency: "INR",
        actual_amount_paise: args.actualAmountPaise,
        actual_currency: "INR",
        is_amount_mismatch: false,
        is_currency_mismatch: false,
        is_duplicate_capture: false,
        is_late_capture: false,
        is_historical_backfill: false,
        is_primary_capture: true,
        status: "fulfilled",
        fulfilled_payment_id: p.id,
        review_reason: null,
      });
    }
    const prevState = order.payment_state;
    order.payment_state = "captured";
    order.razorpay_order_id = order.razorpay_order_id ?? rzpOrderId;
    if (order.review_reason === "unverified_legacy_payment") order.review_reason = null;
    assert(isOrderPaymentCompat(order.status, order.payment_state));
    state.audit.push({ action: "legacy_fulfillment_reconciled", from: prevState, to: "captured" });
    return { success: true, outcome: "legacy_reconciled", idempotent_replay: false, failed_checks: [] };
  }

  if (!existingAttempt) {
    state.attempts.push({
      id: `att-${state.attempts.length + 1}`,
      order_id: args.orderId,
      provider: "razorpay",
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPayId,
      provider_status: providerStatus,
      expected_amount_paise: expectedPaise,
      expected_currency: "INR",
      actual_amount_paise: args.actualAmountPaise,
      actual_currency: "INR",
      is_amount_mismatch: args.actualAmountPaise !== expectedPaise,
      is_currency_mismatch: false,
      is_duplicate_capture: false,
      is_late_capture: false,
      is_historical_backfill: false,
      is_primary_capture: false,
      status: "manual_review_required",
      fulfilled_payment_id: null,
      review_reason: "unverified_legacy_payment",
    });
  }
  if (
    ["processing", "confirmed", "shipped", "delivered", "cancelled", "failed_stock", "failed_coupon", "failed_order_items"].includes(order.status) &&
    ["unpaid", "unverified_historical"].includes(order.payment_state)
  ) {
    order.payment_state = "unverified_historical";
    order.review_reason = "unverified_legacy_payment";
    assert(isOrderPaymentCompat(order.status, order.payment_state));
  }
  state.audit.push({ action: "manual_reconcile", failed });
  return { success: false, outcome: "manual_review_required", failed_checks: failed };
}

function simRecordRefundOutcome(refund, outcome, incomingRefundId) {
  const normOutcome = (outcome ?? "").trim().toLowerCase();
  if (!["completed", "failed", "unknown_outcome"].includes(normOutcome)) {
    throw new Error("INVALID_OUTCOME");
  }
  const cleanId = (incomingRefundId ?? "").trim() || null;
  if (cleanId && !/^rfnd_[A-Za-z0-9]+$/.test(cleanId)) {
    throw new Error("INVALID_RAZORPAY_REFUND_ID");
  }
  if (refund.razorpay_refund_id && cleanId && refund.razorpay_refund_id !== cleanId) {
    throw new Error("REFUND_ID_CONFLICT");
  }
  if (refund.status === normOutcome) {
    return { success: true, outcome: "already_recorded", idempotent_replay: true };
  }
  if (!["processing", "unknown_outcome"].includes(refund.status)) {
    throw new Error("INVALID_REFUND_STATE");
  }
  refund.razorpay_refund_id = cleanId ?? refund.razorpay_refund_id;
  refund.status = normOutcome;
  assert(C1_REFUND_STATUSES.has(refund.status));
  return { success: true, outcome: normOutcome, razorpay_refund_id: refund.razorpay_refund_id };
}

function simCancelPendingOrder(state, orderId) {
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error("ORDER_NOT_FOUND");
  if (order.status === "cancelled") {
    return { success: false, outcome: "already_cancelled", error_code: "ORDER_ALREADY_CANCELLED" };
  }
  if (order.status !== "pending") throw new Error("INVALID_ORDER_STATE");
  const attempts = state.attempts.filter((a) => a.order_id === orderId);
  const hasVerified = attempts.some(
    (a) =>
      a.is_primary_capture ||
      a.provider_verified_at != null ||
      ["captured_unfulfilled", "fulfilled", "refund_required", "refund_initiated", "refund_completed", "refund_failed"].includes(a.status)
  );
  if (hasVerified) throw new Error("CAPTURED_ATTEMPT_EXISTS");
  let expired = 0;
  for (const a of attempts) {
    if (C1_ACTIVE_SLOT_STATUSES.has(a.status) && a.provider_verified_at == null && !a.is_primary_capture) {
      a.status = "expired";
      expired++;
    }
  }
  order.status = "cancelled";
  order.payment_state = "voided";
  assert(isOrderPaymentCompat(order.status, order.payment_state));
  state.audit.push({ action: "order_status_changed", expired_attempts_count: expired });
  return { success: true, outcome: "transitioned", expired_attempts_count: expired };
}

function simAttachRazorpayOrder(state, orderId, attemptId, outcome, rzpOrderId) {
  const cleanRzpOrderId = (rzpOrderId ?? "").trim() || null;
  if (outcome === "created" && (!cleanRzpOrderId || !/^order_[A-Za-z0-9]+$/.test(cleanRzpOrderId))) {
    throw new Error("INVALID_RAZORPAY_ORDER_ID");
  }
  const order = state.orders.find((o) => o.id === orderId);
  const attempt = state.attempts.find((a) => a.id === attemptId && a.order_id === orderId);
  if (!order) throw new Error("ORDER_NOT_FOUND");
  if (!attempt) throw new Error("ATTEMPT_NOT_FOUND");
  if (order.status !== "pending") {
    const code = order.status === "cancelled" ? "ORDER_ALREADY_CANCELLED" : "INVALID_ORDER_STATE";
    if (outcome === "created" || outcome === "timeout_unknown") {
      state.audit.push({ action: "manual_reconcile", late_razorpay_order_id: cleanRzpOrderId, order_attached: false });
    }
    return { success: false, error_code: code, late_razorpay_order_id: cleanRzpOrderId };
  }
  if (outcome === "created") {
    if (attempt.status === "gateway_order_created" && attempt.razorpay_order_id === cleanRzpOrderId) {
      return { success: true, outcome: "already_attached", idempotent_replay: true };
    }
    if (!["order_creating", "gateway_create_unknown"].includes(attempt.status)) {
      return { success: false, error_code: "INVALID_ATTEMPT_STATE" };
    }
    order.razorpay_order_id = cleanRzpOrderId;
    attempt.razorpay_order_id = cleanRzpOrderId;
    attempt.status = "gateway_order_created";
    return { success: true, outcome: "attached", razorpay_order_id: cleanRzpOrderId };
  }
  if (!["order_creating", "gateway_create_unknown"].includes(attempt.status)) {
    return { success: false, error_code: "INVALID_ATTEMPT_STATE" };
  }
  if (outcome === "timeout_unknown") {
    attempt.status = "gateway_create_unknown";
    order.review_reason = order.review_reason ?? "gateway_create_timeout";
    return { success: true, outcome: "gateway_create_unknown" };
  }
  attempt.status = "failed";
  return { success: true, outcome: "failed" };
}

// ---------------------------------------------------------------------------
// 1. Static SQL Integrity, Security & Architecture Preservation
// ---------------------------------------------------------------------------
describe("C-2 static SQL structure, hashes, and architecture", () => {
  it("preserves C-1 and C-1.9 migration files untouched", () => {
    assert.equal(sha256(C1_PATH), "472F67147CEE107777401F1862E9EAC615E003D697702E6775B1EC4DC428A92C");
    assert.equal(sha256(C19_PATH), "72026F14B2664D4B3EE03E982843F37A9BE127CDAFFEB5B47FD9522E13418153");
  });

  it("maintains balanced transaction, dollar-quote, block, and paren syntax", () => {
    const stripped = stripCommentsAndStrings(c2Sql);
    assert.equal((stripped.match(/^\s*BEGIN\s*;/gm) || []).length, 1);
    assert.equal((stripped.match(/^\s*COMMIT\s*;/gm) || []).length, 1);
    const dollars = (stripped.match(/\$\$/g) || []).length;
    assert.equal(dollars % 2, 0);
    assert.equal((stripped.match(/\bDO\s+\$\$/g) || []).length, (stripped.match(/\bEND\s+\$\$\s*;/g) || []).length);
    const noEndIf = stripped.replace(/\bEND\s+IF\b/g, "");
    assert.equal((noEndIf.match(/\bIF\b/g) || []).length, (stripped.match(/\bEND\s+IF\s*;/g) || []).length);
    const noEndLoop = stripped.replace(/\bEND\s+LOOP\b/g, "");
    assert.equal((noEndLoop.match(/\bLOOP\b/g) || []).length, (stripped.match(/\bEND\s+LOOP\s*;/g) || []).length);
    let depth = 0;
    for (const ch of stripped) {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      assert.ok(depth >= 0, "Negative parenthesis depth detected");
    }
    assert.equal(depth, 0);
  });

  it("preserves exact advisory-lock key and canonical row-lock order in patched RPCs", () => {
    const capBody = extractFunctionBody(c2Sql, "record_payment_capture");
    const recBody = extractFunctionBody(c2Sql, "reconcile_legacy_fulfilled_payment");
    assert.match(capBody, /pg_advisory_xact_lock\(\s*pg_catalog\.hashtext\('payment_capture:' \|\| p_razorpay_payment_id\)\s*\)/);
    assert.match(recBody, /pg_advisory_xact_lock\(\s*pg_catalog\.hashtext\('payment_capture:' \|\| v_clean_rzp_payment_id\)\s*\)/);

    const idxLock = recBody.indexOf("pg_advisory_xact_lock");
    const idxOrders = recBody.indexOf("FROM public.orders WHERE id = p_order_id FOR UPDATE");
    const idxAttempts = recBody.indexOf("FROM public.payment_attempts WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE");
    const idxRefunds = recBody.indexOf("FROM public.payment_refunds WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE");
    const idxPayments = recBody.indexOf("FROM public.payments WHERE order_id = p_order_id ORDER BY id ASC FOR UPDATE");
    assert.ok(idxLock > 0 && idxLock < idxOrders && idxOrders < idxAttempts && idxAttempts < idxRefunds && idxRefunds < idxPayments);
  });

  it("enforces REFUND_ID_CONFLICT before replay return and removes redundant subquery in record_refund_outcome", () => {
    const body = extractFunctionBody(c2Sql, "record_refund_outcome");
    assert.match(body, /INVALID_RAZORPAY_REFUND_ID/);
    assert.match(body, /REFUND_ID_CONFLICT/);
    assert.ok(body.indexOf("REFUND_ID_CONFLICT") < body.indexOf("IF v_refund.status = v_outcome THEN"));
    assert.equal(body.includes("SELECT completeness FROM public.provider_reconciliation_runs"), false);
  });

  it("guards pending cancellation and late attach_razorpay_order with C-1-valid status/action literals", () => {
    const cancelBody = extractFunctionBody(c2Sql, "admin_transition_order_status");
    const attachBody = extractFunctionBody(c2Sql, "attach_razorpay_order");
    assert.match(cancelBody, /CAPTURED_ATTEMPT_EXISTS/);
    assert.match(cancelBody, /SET status = 'expired'/);
    assert.ok(C1_ATTEMPT_STATUSES.has("expired"));
    assert.match(attachBody, /IF v_order\.status <> 'pending' THEN/);
    assert.match(attachBody, /ORDER_ALREADY_CANCELLED/);
    assert.ok(attachBody.indexOf("FROM public.orders WHERE id = p_order_id FOR UPDATE") < attachBody.indexOf("FROM public.payment_attempts"));
    assert.ok(C1_AUDIT_ACTIONS.has("manual_reconcile"));
  });

  it("preserves SECURITY DEFINER, empty search_path, service_role-only grants, and 17/17 types.ts parity", () => {
    assert.equal(c1Sql.includes("public.provider_reconciliation_runs"), false);
    const fnRegex = /CREATE FUNCTION (public\.\w+)\(([\s\S]*?)\)\s+RETURNS\s+([\s\S]*?)\s+LANGUAGE plpgsql\s+(SECURITY DEFINER\s+)?SET search_path = ''/g;
    const fns = [];
    let m;
    while ((m = fnRegex.exec(c2Sql)) !== null) {
      fns.push({ name: m[1], secDef: Boolean(m[4]), params: m[2].trim() ? m[2].split(",").length : 0 });
    }
    assert.equal(fns.length, 21);
    const publicRpcs = fns.filter((f) => ![
      "public.require_service_role_and_read_committed",
      "public.assert_active_payment_admin",
      "public.guard_orders_client_update",
      "public.internal_fulfill_order_locked",
    ].includes(f.name));
    assert.equal(publicRpcs.length, 17);
    for (const rpc of publicRpcs) {
      assert.equal(rpc.secDef, true, `${rpc.name} must be SECURITY DEFINER`);
      const shortName = rpc.name.replace("public.", "");
      assert.ok(typesTs.includes(`      ${shortName}: {`), `${shortName} missing in types.ts`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Offline State-Machine Regression Scenarios (NO DB execution)
// ---------------------------------------------------------------------------
describe("Offline regression scenarios: legacy reconciliation (P1-1 / P2-2)", () => {
  const baseArgs = () => ({
    orderId: "ord-1",
    razorpayOrderId: "order_ABC123",
    razorpayPaymentId: "pay_XYZ789",
    providerStatus: "captured",
    actualAmountPaise: 100000,
    actualCurrency: "INR",
    method: "upi",
    receiptMatched: true,
    providerVerifiedAtMs: Date.now() - 10_000,
    verificationSource: "webhook",
    verificationMethod: "provider_api_reconcile",
  });

  const makeLegacyState = () => ({
    orders: [{ id: "ord-1", status: "processing", payment_state: "unpaid", total: 1000, razorpay_order_id: null, review_reason: null }],
    attempts: [],
    refunds: [],
    payments: [{ id: "pmt-1", order_id: "ord-1", amount: 1000, method: "prepaid", status: "completed", transaction_id: "pay_XYZ789" }],
    tracking: [{ order_id: "ord-1", status: "confirmed", description: "Order placed and confirmed" }],
    audit: [],
  });

  it("blocks promoting manual_review_required attempt when active requested refund exists", () => {
    const s = makeLegacyState();
    s.attempts.push({
      id: "att-1", order_id: "ord-1", provider: "razorpay", razorpay_order_id: "order_ABC123",
      razorpay_payment_id: "pay_XYZ789", expected_amount_paise: 100000, expected_currency: "INR",
      actual_amount_paise: 100000, actual_currency: "INR", is_amount_mismatch: false, is_currency_mismatch: false,
      is_duplicate_capture: false, is_late_capture: false, is_historical_backfill: false,
      is_primary_capture: false, status: "manual_review_required", review_reason: "unverified_legacy_payment",
    });
    s.refunds.push({ id: "rf-1", payment_attempt_id: "att-1", status: "requested" });
    const res = simReconcileLegacy(s, baseArgs());
    assert.equal(res.success, false);
    assert.ok(res.failed_checks.includes("blocking_refund_exists"));
    assert.equal(s.attempts[0].status, "manual_review_required");
  });

  it("blocks promoting attempt when failed refund exists", () => {
    const s = makeLegacyState();
    s.attempts.push({
      id: "att-1", order_id: "ord-1", provider: "razorpay", razorpay_order_id: "order_ABC123",
      razorpay_payment_id: "pay_XYZ789", expected_amount_paise: 100000, expected_currency: "INR",
      actual_amount_paise: 100000, actual_currency: "INR", is_amount_mismatch: false, is_currency_mismatch: false,
      is_duplicate_capture: false, is_late_capture: false, is_historical_backfill: false,
      is_primary_capture: false, status: "manual_review_required", review_reason: "unverified_legacy_payment",
    });
    s.refunds.push({ id: "rf-1", payment_attempt_id: "att-1", status: "failed" });
    const res = simReconcileLegacy(s, baseArgs());
    assert.equal(res.success, false);
    assert.ok(res.failed_checks.includes("blocking_refund_exists"));
  });

  it("blocks promoting attempt with amount mismatch flag", () => {
    const s = makeLegacyState();
    s.attempts.push({
      id: "att-1", order_id: "ord-1", provider: "razorpay", razorpay_order_id: "order_ABC123",
      razorpay_payment_id: "pay_XYZ789", expected_amount_paise: 100000, expected_currency: "INR",
      actual_amount_paise: 90000, actual_currency: "INR", is_amount_mismatch: true, is_currency_mismatch: false,
      is_duplicate_capture: false, is_late_capture: false, is_historical_backfill: false,
      is_primary_capture: false, status: "manual_review_required", review_reason: "unverified_legacy_payment",
    });
    const res = simReconcileLegacy(s, baseArgs());
    assert.equal(res.success, false);
    assert.ok(res.failed_checks.includes("existing_attempt_not_promotable"));
  });

  it("blocks promoting duplicate or late capture attempts", () => {
    for (const flag of ["is_duplicate_capture", "is_late_capture"]) {
      const s = makeLegacyState();
      s.attempts.push({
        id: "att-1", order_id: "ord-1", provider: "razorpay", razorpay_order_id: "order_ABC123",
        razorpay_payment_id: "pay_XYZ789", expected_amount_paise: 100000, expected_currency: "INR",
        actual_amount_paise: 100000, actual_currency: "INR", is_amount_mismatch: false, is_currency_mismatch: false,
        is_duplicate_capture: flag === "is_duplicate_capture",
        is_late_capture: flag === "is_late_capture",
        is_historical_backfill: false, is_primary_capture: false,
        status: "manual_review_required", review_reason: "unverified_legacy_payment",
      });
      const res = simReconcileLegacy(s, baseArgs());
      assert.equal(res.success, false);
      assert.ok(res.failed_checks.includes("existing_attempt_not_promotable"));
    }
  });

  it("allows constrained re-reconciliation from unverified_historical when corrected evidence arrives", () => {
    const s = makeLegacyState();
    const first = simReconcileLegacy(s, { ...baseArgs(), receiptMatched: false });
    assert.equal(first.success, false);
    assert.equal(s.orders[0].payment_state, "unverified_historical");
    assert.equal(s.orders[0].review_reason, "unverified_legacy_payment");

    const second = simReconcileLegacy(s, { ...baseArgs(), receiptMatched: true });
    assert.equal(second.success, true);
    assert.equal(second.outcome, "legacy_reconciled");
    assert.equal(s.orders[0].payment_state, "captured");
    assert.equal(s.orders[0].review_reason, null);
    assert.equal(s.attempts.length, 1);
    assert.equal(s.payments.length, 1);
  });

  it("serializes two sequential/replayed reconciliation calls for the same payment ID without duplicating attempts", () => {
    const s = makeLegacyState();
    const r1 = simReconcileLegacy(s, baseArgs());
    const r2 = simReconcileLegacy(s, baseArgs());
    assert.equal(r1.outcome, "legacy_reconciled");
    assert.equal(r2.outcome, "already_reconciled");
    assert.equal(r2.idempotent_replay, true);
    assert.equal(s.attempts.length, 1);
    assert.equal(s.payments.length, 1);
  });
});

describe("Offline regression scenarios: refund identity (P1-2)", () => {
  it("accepts identical refund ID repeated", () => {
    const r = { status: "completed", razorpay_refund_id: "rfnd_AAA111" };
    const res = simRecordRefundOutcome(r, "completed", "rfnd_AAA111");
    assert.equal(res.outcome, "already_recorded");
    assert.equal(r.razorpay_refund_id, "rfnd_AAA111");
  });

  it("preserves stored refund ID when incoming ID is NULL", () => {
    const r = { status: "processing", razorpay_refund_id: "rfnd_AAA111" };
    const res = simRecordRefundOutcome(r, "completed", null);
    assert.equal(res.outcome, "completed");
    assert.equal(r.razorpay_refund_id, "rfnd_AAA111");
  });

  it("rejects conflicting refund ID", () => {
    const r = { status: "processing", razorpay_refund_id: "rfnd_AAA111" };
    assert.throws(() => simRecordRefundOutcome(r, "completed", "rfnd_BBB222"), /REFUND_ID_CONFLICT/);
    assert.equal(r.razorpay_refund_id, "rfnd_AAA111");
  });

  it("rejects malformed incoming refund ID", () => {
    const r = { status: "processing", razorpay_refund_id: null };
    assert.throws(() => simRecordRefundOutcome(r, "completed", "bad_id!"), /INVALID_RAZORPAY_REFUND_ID/);
  });

  it("rejects unknown_outcome -> failed with conflicting refund ID", () => {
    const r = { status: "unknown_outcome", razorpay_refund_id: "rfnd_AAA111" };
    assert.throws(() => simRecordRefundOutcome(r, "failed", "rfnd_BBB222"), /REFUND_ID_CONFLICT/);
    assert.equal(r.status, "unknown_outcome");
    assert.equal(r.razorpay_refund_id, "rfnd_AAA111");
  });
});

describe("Offline regression scenarios: cancellation & gateway attachment race (P1-3)", () => {
  const makePendingState = (attemptStatus = "order_creating") => ({
    orders: [{ id: "ord-1", status: "pending", payment_state: "unpaid", razorpay_order_id: null, review_reason: null }],
    attempts: [{ id: "att-1", order_id: "ord-1", status: attemptStatus, razorpay_order_id: null, provider_verified_at: null, is_primary_capture: false }],
    audit: [],
  });

  it("cancelling pending order before gateway attachment expires active attempt and releases slot", () => {
    const s = makePendingState("order_creating");
    const res = simCancelPendingOrder(s, "ord-1");
    assert.equal(res.success, true);
    assert.equal(res.expired_attempts_count, 1);
    assert.equal(s.attempts[0].status, "expired");
    assert.equal(C1_ACTIVE_SLOT_STATUSES.has(s.attempts[0].status), false);
  });

  it("gateway attachment before cancellation binds order ID; subsequent cancellation expires pre-capture attempt", () => {
    const s = makePendingState("order_creating");
    const att = simAttachRazorpayOrder(s, "ord-1", "att-1", "created", "order_PRE123");
    assert.equal(att.outcome, "attached");
    const can = simCancelPendingOrder(s, "ord-1");
    assert.equal(can.expired_attempts_count, 1);
    assert.equal(s.orders[0].status, "cancelled");
    assert.equal(s.attempts[0].status, "expired");
  });

  it("gateway creation timeout followed by cancellation expires unknown attempt", () => {
    const s = makePendingState("order_creating");
    const to = simAttachRazorpayOrder(s, "ord-1", "att-1", "timeout_unknown", null);
    assert.equal(to.outcome, "gateway_create_unknown");
    const can = simCancelPendingOrder(s, "ord-1");
    assert.equal(can.expired_attempts_count, 1);
    assert.equal(s.attempts[0].status, "expired");
  });

  it("late gateway attachment after cancellation is rejected without attaching order ID and logs audit evidence", () => {
    const s = makePendingState("order_creating");
    simCancelPendingOrder(s, "ord-1");
    const late = simAttachRazorpayOrder(s, "ord-1", "att-1", "created", "order_LATE999");
    assert.equal(late.success, false);
    assert.equal(late.error_code, "ORDER_ALREADY_CANCELLED");
    assert.equal(s.orders[0].razorpay_order_id, null);
    assert.equal(s.attempts[0].status, "expired");
    assert.equal(s.audit.at(-1).late_razorpay_order_id, "order_LATE999");
    assert.equal(s.audit.at(-1).order_attached, false);
  });

  it("repeated cancellation is idempotent", () => {
    const s = makePendingState("order_creating");
    simCancelPendingOrder(s, "ord-1");
    const repeat = simCancelPendingOrder(s, "ord-1");
    assert.equal(repeat.outcome, "already_cancelled");
  });

  it("refuses to expire verified/captured payment attempts on pending cancellation", () => {
    const s = makePendingState("captured_unfulfilled");
    s.attempts[0].provider_verified_at = new Date().toISOString();
    s.attempts[0].is_primary_capture = true;
    assert.throws(() => simCancelPendingOrder(s, "ord-1"), /CAPTURED_ATTEMPT_EXISTS/);
    assert.equal(s.orders[0].status, "pending");
    assert.equal(s.attempts[0].status, "captured_unfulfilled");
  });
});

// ---------------------------------------------------------------------------
// 3. Batch 3.2C-2.6: Prepaid Cancellation Restock Evidence Hardening
// ---------------------------------------------------------------------------
function simPrepaidCancelRestock(state, { orderId, restockItems = true }) {
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) throw new Error("ORDER_NOT_FOUND");
  const primary = state.attempts.find((a) => a.order_id === orderId && a.is_primary_capture);
  if (!primary || primary.status !== "fulfilled") throw new Error("PRIMARY_CAPTURE_MISSING");

  const hasC2Tracking = state.tracking.some(
    (t) => t.order_id === orderId && t.status.trim().toLowerCase() === "confirmed" && t.description === "Payment verified and order confirmed"
  );
  const hasLegacyTracking = state.tracking.some(
    (t) => t.order_id === orderId && t.status.trim().toLowerCase() === "confirmed" && t.description === "Order placed and confirmed"
  );
  if (!hasC2Tracking && !hasLegacyTracking) throw new Error("PREPAID_DEDUCTION_UNVERIFIED");

  if (!restockItems) return { restocked: false };

  if (state.movements.some((m) => m.order_id === orderId && m.movement_type === "order_cancel_restock")) {
    throw new Error("ALREADY_RESTOCKED");
  }

  const allDeductions = state.movements.filter(
    (m) => m.order_id === orderId && m.movement_type === "order_fulfillment_deduction"
  );

  if (allDeductions.length > 0) {
    const items = state.orderItems.filter((oi) => oi.order_id === orderId);
    if (items.length === 0 || items.some((oi) => !oi.product_id || !Number.isInteger(oi.quantity) || oi.quantity <= 0)) {
      throw new Error("PREPAID_DEDUCTION_UNVERIFIED");
    }
    const invalidDeductions = allDeductions.filter(
      (m) =>
        m.payment_attempt_id !== primary.id ||
        !m.product_id ||
        m.delta >= 0 ||
        m.new_stock !== m.previous_stock + m.delta
    );
    if (invalidDeductions.length > 0) throw new Error("PREPAID_DEDUCTION_UNVERIFIED");

    const expectedByProd = new Map();
    for (const oi of items) {
      expectedByProd.set(oi.product_id, (expectedByProd.get(oi.product_id) ?? 0) + oi.quantity);
    }
    const recordedByProd = new Map();
    for (const m of allDeductions) {
      const prev = recordedByProd.get(m.product_id) ?? { rowCount: 0, qty: 0 };
      recordedByProd.set(m.product_id, { rowCount: prev.rowCount + 1, qty: prev.qty + -m.delta });
    }
    const allProdIds = new Set([...expectedByProd.keys(), ...recordedByProd.keys()]);
    for (const pid of allProdIds) {
      const exp = expectedByProd.get(pid);
      const rec = recordedByProd.get(pid);
      if (exp == null || rec == null || rec.rowCount !== 1 || rec.qty !== exp || exp <= 0 || rec.qty > 2147483647) {
        throw new Error("PREPAID_DEDUCTION_UNVERIFIED");
      }
    }

    const sortedIds = [...expectedByProd.keys()].sort();
    const lockedProducts = [];
    for (const pid of sortedIds) {
      const prod = state.products.find((p) => p.id === pid);
      if (!prod) throw new Error("PREPAID_DEDUCTION_UNVERIFIED");
      lockedProducts.push({ prod, qty: expectedByProd.get(pid) });
    }
    for (const { prod, qty } of lockedProducts) {
      if (prod.stock + qty > 2147483647) throw new Error("STOCK_OVERFLOW");
    }
    // Mutate only after all checks pass (no partial restoration)
    for (const { prod, qty } of lockedProducts) {
      const prev = prod.stock;
      prod.stock += qty;
      state.movements.push({
        order_id: orderId,
        payment_attempt_id: primary.id,
        product_id: prod.id,
        movement_type: "order_cancel_restock",
        delta: qty,
        previous_stock: prev,
        new_stock: prod.stock,
      });
    }
    return { restocked: true, count: lockedProducts.length };
  }

  if (!hasC2Tracking && hasLegacyTracking) {
    const items = state.orderItems.filter((oi) => oi.order_id === orderId);
    if (items.length === 0 || items.some((oi) => !Number.isInteger(oi.quantity) || oi.quantity <= 0)) {
      throw new Error("PREPAID_DEDUCTION_UNVERIFIED");
    }
    const agg = new Map();
    for (const oi of items) {
      if (!oi.product_id) continue;
      agg.set(oi.product_id, (agg.get(oi.product_id) ?? 0) + oi.quantity);
    }
    const locked = [...agg.keys()].sort().map((pid) => ({
      prod: state.products.find((p) => p.id === pid),
      qty: agg.get(pid),
    })).filter((x) => x.prod);
    for (const { prod, qty } of locked) {
      if (prod.stock + qty > 2147483647) throw new Error("STOCK_OVERFLOW");
    }
    for (const { prod, qty } of locked) {
      const prev = prod.stock;
      prod.stock += qty;
      state.movements.push({
        order_id: orderId,
        payment_attempt_id: primary.id,
        product_id: prod.id,
        movement_type: "order_cancel_restock",
        delta: qty,
        previous_stock: prev,
        new_stock: prod.stock,
      });
    }
    return { restocked: true, legacy: true, count: locked.length };
  }

  throw new Error("PREPAID_DEDUCTION_UNVERIFIED");
}

describe("Batch 3.2C-2.6 static SQL & offline restock evidence hardening", () => {
  it("contains strict deduction parity, attempt-binding, full pre-locking, overflow, and legacy fallback guards", () => {
    const body = extractFunctionBody(c2Sql, "admin_transition_order_status");
    assert.match(body, /m\.payment_attempt_id IS DISTINCT FROM v_primary_attempt\.id/);
    assert.match(body, /FULL OUTER JOIN recorded_deductions d/);
    assert.match(body, /d\.row_count <> 1/);
    assert.match(body, /d\.deducted_qty <> e\.expected_qty/);
    assert.match(body, /ELSIF NOT v_has_c2_tracking AND v_has_legacy_tracking THEN/);
    assert.match(body, /ORDER BY p\.id ASC\s+FOR UPDATE/);
    assert.match(body, /v_locked_products <> v_expected_product_count/);
    assert.match(body, /STOCK_OVERFLOW/);
    assert.match(body, /-\(m\.delta::bigint\)/);
    assert.equal(c2Sql.includes("INSERT INTO public.order_stock_movements") && body.includes("order_fulfillment_deduction"), true);
    // Ensure legacy branch never fabricates order_fulfillment_deduction rows
    const legacySlice = body.slice(body.indexOf("ELSIF NOT v_has_c2_tracking AND v_has_legacy_tracking THEN"));
    assert.equal(legacySlice.includes("'order_fulfillment_deduction'"), false);
  });

  const makeC2FulfilledState = () => ({
    orders: [{ id: "ord-1", status: "processing", payment_state: "captured" }],
    attempts: [{ id: "att-primary", order_id: "ord-1", is_primary_capture: true, status: "fulfilled" }],
    tracking: [{ order_id: "ord-1", status: "confirmed", description: "Payment verified and order confirmed" }],
    products: [
      { id: "prod-a", stock: 8 },
      { id: "prod-b", stock: 5 },
    ],
    orderItems: [
      { order_id: "ord-1", product_id: "prod-a", quantity: 1 },
      { order_id: "ord-1", product_id: "prod-a", quantity: 1 }, // aggregated expected = 2
      { order_id: "ord-1", product_id: "prod-b", quantity: 3 },
    ],
    movements: [
      { order_id: "ord-1", payment_attempt_id: "att-primary", product_id: "prod-a", movement_type: "order_fulfillment_deduction", delta: -2, previous_stock: 10, new_stock: 8 },
      { order_id: "ord-1", payment_attempt_id: "att-primary", product_id: "prod-b", movement_type: "order_fulfillment_deduction", delta: -3, previous_stock: 8, new_stock: 5 },
    ],
  });

  it("restores stock atomically when deduction movements match order_items exactly (including aggregated lines)", () => {
    const s = makeC2FulfilledState();
    const res = simPrepaidCancelRestock(s, { orderId: "ord-1" });
    assert.equal(res.restocked, true);
    assert.equal(res.count, 2);
    assert.equal(s.products.find((p) => p.id === "prod-a").stock, 10);
    assert.equal(s.products.find((p) => p.id === "prod-b").stock, 8);
    assert.equal(s.movements.filter((m) => m.movement_type === "order_cancel_restock").length, 2);
  });

  it("rejects wrong or NULL payment_attempt_id with zero writes", () => {
    for (const badAttempt of ["att-other", null]) {
      const s = makeC2FulfilledState();
      s.movements[0].payment_attempt_id = badAttempt;
      const before = structuredClone(s);
      assert.throws(() => simPrepaidCancelRestock(s, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
      assert.deepEqual(s.products, before.products);
      assert.deepEqual(s.movements, before.movements);
    }
  });

  it("rejects missing deduction movement (and C-2 order with zero deductions even if legacy tracking present) with zero writes", () => {
    const s1 = makeC2FulfilledState();
    s1.movements.pop();
    const b1 = structuredClone(s1);
    assert.throws(() => simPrepaidCancelRestock(s1, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(s1.products, b1.products);
    assert.deepEqual(s1.movements, b1.movements);

    const s2 = makeC2FulfilledState();
    s2.movements = [];
    s2.tracking.push({ order_id: "ord-1", status: "confirmed", description: "Order placed and confirmed" });
    const b2 = structuredClone(s2);
    assert.throws(() => simPrepaidCancelRestock(s2, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(s2.products, b2.products);
    assert.deepEqual(s2.movements, b2.movements);
  });

  it("rejects duplicate deduction movement for the same product with zero writes", () => {
    const s = makeC2FulfilledState();
    s.movements[0].delta = -1;
    s.movements[0].new_stock = 9;
    s.movements.push({
      order_id: "ord-1", payment_attempt_id: "att-primary", product_id: "prod-a",
      movement_type: "order_fulfillment_deduction", delta: -1, previous_stock: 9, new_stock: 8,
    });
    const before = structuredClone(s);
    assert.throws(() => simPrepaidCancelRestock(s, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(s.products, before.products);
    assert.deepEqual(s.movements, before.movements);
  });

  it("rejects unexpected product deduction movement (and null product_id) with zero writes", () => {
    const s1 = makeC2FulfilledState();
    s1.products.push({ id: "prod-x", stock: 4 });
    s1.movements.push({
      order_id: "ord-1", payment_attempt_id: "att-primary", product_id: "prod-x",
      movement_type: "order_fulfillment_deduction", delta: -1, previous_stock: 5, new_stock: 4,
    });
    const b1 = structuredClone(s1);
    assert.throws(() => simPrepaidCancelRestock(s1, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(s1.products, b1.products);
    assert.deepEqual(s1.movements, b1.movements);

    const s2 = makeC2FulfilledState();
    s2.movements[0].product_id = null;
    const b2 = structuredClone(s2);
    assert.throws(() => simPrepaidCancelRestock(s2, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(s2.products, b2.products);
    assert.deepEqual(s2.movements, b2.movements);
  });

  it("rejects repeated restock request with ALREADY_RESTOCKED and zero extra writes", () => {
    const s = makeC2FulfilledState();
    simPrepaidCancelRestock(s, { orderId: "ord-1" });
    const afterFirst = structuredClone(s);
    assert.throws(() => simPrepaidCancelRestock(s, { orderId: "ord-1" }), /ALREADY_RESTOCKED/);
    assert.deepEqual(s.products, afterFirst.products);
    assert.deepEqual(s.movements, afterFirst.movements);
  });

  it("rejects quantity mismatch, broken arithmetic, missing product, and overflow with zero partial writes", () => {
    const mismatch = makeC2FulfilledState();
    mismatch.movements[1].delta = -2;
    mismatch.movements[1].new_stock = 6;
    const b1 = structuredClone(mismatch);
    assert.throws(() => simPrepaidCancelRestock(mismatch, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(mismatch.products, b1.products);

    const badMath = makeC2FulfilledState();
    badMath.movements[1].new_stock = 999;
    const b2 = structuredClone(badMath);
    assert.throws(() => simPrepaidCancelRestock(badMath, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(badMath.products, b2.products);

    const missingProd = makeC2FulfilledState();
    missingProd.products = [{ id: "prod-a", stock: 8 }];
    const b3 = structuredClone(missingProd);
    assert.throws(() => simPrepaidCancelRestock(missingProd, { orderId: "ord-1" }), /PREPAID_DEDUCTION_UNVERIFIED/);
    assert.deepEqual(missingProd.products, b3.products);

    const overflow = makeC2FulfilledState();
    overflow.products[1].stock = 2147483647;
    const b4 = structuredClone(overflow);
    assert.throws(() => simPrepaidCancelRestock(overflow, { orderId: "ord-1" }), /STOCK_OVERFLOW/);
    assert.deepEqual(overflow.products, b4.products);
  });

  it("preserves verified legacy-order restock compatibility without fabricating deduction movements", () => {
    const legacy = {
      orders: [{ id: "ord-l", status: "processing", payment_state: "captured" }],
      attempts: [{ id: "att-l", order_id: "ord-l", is_primary_capture: true, status: "fulfilled" }],
      tracking: [{ order_id: "ord-l", status: "confirmed", description: "Order placed and confirmed" }],
      products: [{ id: "prod-a", stock: 5 }],
      orderItems: [{ order_id: "ord-l", product_id: "prod-a", quantity: 2 }],
      movements: [],
    };
    const res = simPrepaidCancelRestock(legacy, { orderId: "ord-l" });
    assert.equal(res.restocked, true);
    assert.equal(res.legacy, true);
    assert.equal(legacy.products[0].stock, 7);
    assert.equal(legacy.movements.filter((m) => m.movement_type === "order_fulfillment_deduction").length, 0);
    assert.equal(legacy.movements.filter((m) => m.movement_type === "order_cancel_restock").length, 1);
  });
});
