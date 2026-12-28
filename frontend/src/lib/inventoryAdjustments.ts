import type { Database } from "@/integrations/supabase/types";

export const POSTGRES_INT_MAX = 2147483647;
export const POSTGRES_INT_MIN = -2147483648;
export const REASON_MIN_LENGTH = 3;
export const REASON_MAX_LENGTH = 500;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;

/**
 * Versioned `sessionStorage` prefix and bounded 24h TTL for unresolved uncertain-outcome requests.
 * Persisted records are keyed per authenticated admin user and removed only on definitive RPC outcome,
 * explicit TTL expiration, or storage reset when no valid record can be verified.
 */
export const UNCERTAIN_ADJUSTMENT_STORAGE_PREFIX =
  "volkitz:admin:inventory-uncertain-adjustment:v1";
export const UNCERTAIN_ADJUSTMENT_STORAGE_PROBE_KEY =
  "volkitz:admin:inventory-storage-probe:v1";
export const UNCERTAIN_ADJUSTMENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface UncertainAdjustmentProductSnapshot {
  id: string;
  name: string;
  slug: string;
  stock: number;
}

export interface UncertainStockAdjustmentRecord {
  version: 1;
  actorUserId: string;
  product: UncertainAdjustmentProductSnapshot;
  request: PendingAdjustmentRequest;
  lastErrorMessage: string;
  createdAt: number;
  updatedAt: number;
}

export type RestoreUncertainAdjustmentResult =
  | { status: "none"; record: null; isExpired: false }
  | { status: "restored"; record: UncertainStockAdjustmentRecord; isExpired: false }
  | { status: "expired"; record: UncertainStockAdjustmentRecord; isExpired: true; message: string }
  | {
      status: "error";
      record: null;
      isExpired: false;
      reason: "storage_unavailable" | "corrupted" | "actor_mismatch";
      message: string;
    };

export type AdjustmentType = "relative" | "absolute";
export type AdjustmentDirection = "add" | "remove";

export type AdjustProductStockArgs =
  Database["public"]["Functions"]["adjust_product_stock"]["Args"];

export interface AdjustProductStockResult {
  success: true;
  modified: boolean;
  idempotent_replay: boolean;
  adjustment_id: string | null;
  product_id: string;
  previous_stock: number;
  new_stock: number;
  delta: number;
  adjustment_type: AdjustmentType;
}

export interface InventoryAuditLogEntry {
  id: string;
  product_id: string | null;
  product_slug: string;
  product_name: string;
  actor_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  adjustment_type: AdjustmentType;
  delta: number;
  previous_stock: number;
  new_stock: number;
  reason: string;
  created_at: string;
}

export interface PendingAdjustmentRequest {
  key: string;
  payload: AdjustProductStockArgs;
  signature: string;
}

export interface ParsedAdjustmentError {
  code: string | null;
  title: string;
  message: string;
  isConcurrencyConflict: boolean;
  isIdempotencyConflict: boolean;
  isTransportError: boolean;
  isUncertainOutcome: boolean;
}

/** Validates an idempotency key against the database CHECK constraint (`^[A-Za-z0-9:_-]{8,128}$`). */
export function isValidIdempotencyKey(key: string): boolean {
  return IDEMPOTENCY_KEY_PATTERN.test(key.trim());
}

/** Generates a UUID v4 idempotency key suitable for `adjust_product_stock`. */
export function generateIdempotencyKey(): string {
  const key =
    typeof globalThis.crypto !== "undefined" && typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

  if (!isValidIdempotencyKey(key)) {
    throw new Error("Generated idempotency key failed format validation.");
  }
  return key;
}

/** Validates and trims an inventory adjustment reason (3–500 chars). */
export function validateAdjustmentReason(reason: string): {
  valid: boolean;
  trimmed: string;
  error?: string;
} {
  const trimmed = reason.trim();
  if (trimmed.length < REASON_MIN_LENGTH) {
    return {
      valid: false,
      trimmed,
      error: `Reason must be at least ${REASON_MIN_LENGTH} characters.`,
    };
  }
  if (trimmed.length > REASON_MAX_LENGTH) {
    return {
      valid: false,
      trimmed,
      error: `Reason must not exceed ${REASON_MAX_LENGTH} characters.`,
    };
  }
  return { valid: true, trimmed };
}

/** Parses a strict base-10 integer input (rejects decimals, exponents, or empty strings). */
function parseStrictIntegerInput(raw: string | number): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) ? raw : null;
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Validates a relative stock adjustment input against non-zero, non-negative result, and PG INT bounds. */
export function validateRelativeAdjustment(
  quantityInput: string | number,
  direction: AdjustmentDirection,
  currentStock: number
): {
  valid: boolean;
  quantity?: number;
  signedDelta?: number;
  projectedStock?: number;
  error?: string;
} {
  const parsed = parseStrictIntegerInput(quantityInput);
  if (parsed === null || parsed <= 0) {
    return { valid: false, error: "Quantity must be a positive whole number." };
  }
  if (parsed > POSTGRES_INT_MAX) {
    return { valid: false, error: "Quantity exceeds maximum supported stock limit." };
  }

  const signedDelta = direction === "remove" ? -parsed : parsed;
  const projectedStock = currentStock + signedDelta;

  if (projectedStock < 0) {
    return {
      valid: false,
      error: `Cannot remove ${parsed} units when current stock is ${currentStock}.`,
    };
  }
  if (projectedStock > POSTGRES_INT_MAX) {
    return {
      valid: false,
      error: "Resulting stock exceeds maximum supported integer limit.",
    };
  }

  return { valid: true, quantity: parsed, signedDelta, projectedStock };
}

/** Validates an absolute stock correction input against nonnegative, PG INT, and delta bounds. */
export function validateAbsoluteAdjustment(
  targetInput: string | number,
  expectedStock: number | null
): {
  valid: boolean;
  targetStock?: number;
  delta?: number;
  error?: string;
} {
  if (expectedStock === null || !Number.isInteger(expectedStock) || expectedStock < 0) {
    return {
      valid: false,
      error: "Expected current stock snapshot is unavailable. Refresh stock before continuing.",
    };
  }

  const parsed = parseStrictIntegerInput(targetInput);
  if (parsed === null || parsed < 0) {
    return { valid: false, error: "Target stock must be a non-negative whole number." };
  }
  if (parsed > POSTGRES_INT_MAX) {
    return { valid: false, error: "Target stock exceeds maximum supported integer limit." };
  }

  const delta = parsed - expectedStock;
  if (delta < POSTGRES_INT_MIN || delta > POSTGRES_INT_MAX) {
    return { valid: false, error: "Stock delta exceeds supported integer bounds." };
  }

  return { valid: true, targetStock: parsed, delta };
}

/** Builds a deterministic payload signature so any edit forces a new idempotency key. */
export function buildAdjustmentSignature(params: {
  productId: string;
  adjustmentType: AdjustmentType;
  quantity: number;
  reason: string;
  expectedStock: number | null;
}): string {
  return JSON.stringify({
    p_product_id: params.productId,
    p_adjustment_type: params.adjustmentType,
    p_quantity: params.quantity,
    p_reason: params.reason.trim(),
    p_expected_stock: params.adjustmentType === "relative" ? null : params.expectedStock,
  });
}

/** Runtime type guard for the JSONB object returned by `public.adjust_product_stock`. */
export function isAdjustProductStockResult(value: unknown): value is AdjustProductStockResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const obj = value as Record<string, unknown>;
  const adjustmentIdValid = obj.adjustment_id === null || typeof obj.adjustment_id === "string";
  const typeValid = obj.adjustment_type === "relative" || obj.adjustment_type === "absolute";

  return (
    obj.success === true &&
    typeof obj.modified === "boolean" &&
    typeof obj.idempotent_replay === "boolean" &&
    adjustmentIdValid &&
    typeof obj.product_id === "string" &&
    obj.product_id.length > 0 &&
    typeof obj.previous_stock === "number" &&
    Number.isInteger(obj.previous_stock) &&
    obj.previous_stock >= 0 &&
    typeof obj.new_stock === "number" &&
    Number.isInteger(obj.new_stock) &&
    obj.new_stock >= 0 &&
    typeof obj.delta === "number" &&
    Number.isInteger(obj.delta) &&
    typeValid
  );
}

/** Formats a signed delta (`+20`, `-5`, `0`). */
export function formatSignedDelta(delta: number): string {
  if (delta > 0) return `+${delta}`;
  return String(delta);
}

/** Formats a stock transition (`10 → 30`). */
export function formatStockTransition(previousStock: number, newStock: number): string {
  return `${previousStock} → ${newStock}`;
}

interface DomainErrorSpec {
  prefix: string;
  title: string;
  message: string;
  isConcurrencyConflict?: boolean;
  isIdempotencyConflict?: boolean;
}

const KNOWN_RPC_ERRORS: DomainErrorSpec[] = [
  {
    prefix: "CONCURRENT_STOCK_MODIFIED",
    title: "Stock Changed Concurrently",
    message:
      "Product stock was updated by another checkout or admin action before this correction was applied. Review the refreshed current stock and confirm again.",
    isConcurrencyConflict: true,
  },
  {
    prefix: "INSUFFICIENT_STOCK",
    title: "Insufficient Stock",
    message: "This reduction would cause product stock to drop below zero.",
  },
  {
    prefix: "STOCK_OVERFLOW",
    title: "Stock Limit Exceeded",
    message: "The resulting stock quantity exceeds the maximum supported integer limit.",
  },
  {
    prefix: "IDEMPOTENCY_KEY_REUSED",
    title: "Request Conflict",
    message:
      "This request key was already used with different details. A fresh submission key has been prepared—please review and submit again.",
    isIdempotencyConflict: true,
  },
  {
    prefix: "ACCESS_DENIED",
    title: "Authorization Denied",
    message: "Active administrator permissions are required to adjust inventory stock.",
  },
  {
    prefix: "UNAUTHENTICATED",
    title: "Session Required",
    message: "Please sign in again to continue.",
  },
  {
    prefix: "PRODUCT_NOT_FOUND",
    title: "Product Not Found",
    message: "This product no longer exists in the catalog.",
  },
  {
    prefix: "INVALID_REASON",
    title: "Invalid Reason",
    message: `Please enter a reason between ${REASON_MIN_LENGTH} and ${REASON_MAX_LENGTH} characters.`,
  },
  {
    prefix: "INVALID_QUANTITY",
    title: "Invalid Quantity",
    message: "The submitted quantity is not valid for the selected adjustment mode.",
  },
  {
    prefix: "EXPECTED_STOCK_REQUIRED",
    title: "Snapshot Required",
    message: "Current expected stock snapshot is required for exact stock corrections.",
  },
  {
    prefix: "INVALID_IDEMPOTENCY_KEY",
    title: "Invalid Request Key",
    message: "The request key format was rejected. Please try submitting again.",
    isIdempotencyConflict: true,
  },
  {
    prefix: "INVALID_ADJUSTMENT_TYPE",
    title: "Invalid Adjustment Mode",
    message: "Adjustment mode must be relative or exact stock correction.",
  },
  {
    prefix: "PRODUCT_ID_REQUIRED",
    title: "Missing Product",
    message: "A valid product selection is required.",
  },
  {
    prefix: "UNSUPPORTED_ISOLATION",
    title: "Unsupported Transaction Mode",
    message: "The adjustment could not run in this session transaction mode. Please try again.",
  },
];

const TRANSPORT_ERROR_CODES = new Set([
  "408",
  "502",
  "503",
  "504",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ERR_NETWORK",
  "ABORT_ERR",
  "FETCH_ERROR",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * Explicit allowlist of PostgreSQL SQLSTATE codes and pre-execution PostgREST codes that reliably
 * indicate the RPC transaction aborted cleanly without committing (or never executed).
 * All ambiguous/infrastructure/completion-unknown codes (e.g. 40003, 08xxx, 53xxx, 57xxx, 58xxx,
 * XXxxx, PGRST0xx, or unrecognized SQLSTATEs) remain uncertain so idempotency keys are preserved.
 */
const DEFINITIVE_POSTGRES_SQLSTATES = new Set([
  "0A000", // feature_not_supported (e.g. UNSUPPORTED_ISOLATION)
  "22001", // string_data_right_truncation
  "22003", // numeric_value_out_of_range (e.g. STOCK_OVERFLOW)
  "22007", // invalid_datetime_format
  "22023", // invalid_parameter_value (explicit input/domain validation raise)
  "22P02", // invalid_text_representation
  "23502", // not_null_violation
  "23503", // foreign_key_violation
  "23505", // unique_violation
  "23514", // check_violation
  "23P01", // exclusion_violation
  "28000", // invalid_authorization_specification
  "28P01", // invalid_password
  "40001", // serialization_failure (CONCURRENT_STOCK_MODIFIED rollback)
  "40002", // transaction_integrity_constraint_violation (explicitly excludes 40003 statement_completion_unknown)
  "42501", // insufficient_privilege
  "42601", // syntax_error
  "42703", // undefined_column
  "42883", // undefined_function
  "42P01", // undefined_table
  "P0001", // plpgsql raise_exception
  "P0002", // no_data_found
]);

/**
 * Explicit allowlist of PostgREST error codes that are strictly verified to fail pre-execution
 * before invoking the database function (schema cache lookup / JWT auth middleware rejections).
 * Response/post-execution codes such as PGRST111 (response.headers) and PGRST116 (row coercion)
 * and connection errors (PGRST0xx) are intentionally excluded so they remain uncertain.
 */
const DEFINITIVE_POSTGREST_PRE_EXEC_CODES = new Set([
  "PGRST202", // 404: requested RPC function/signature not found in schema cache
  "PGRST203", // 300: ambiguous overloaded RPC function selection in schema cache
  "PGRST301", // 401: invalid/malformed JWT or failed signature verification
  "PGRST302", // 401: expired JWT / anonymous access rejected by auth verification
  "PGRST303", // 401: JWT issued-at / future clock-skew validation rejection
]);

function isDefinitivePostgresOrPreExecCode(code: string | null): boolean {
  if (!code) return false;
  const normalized = code.trim().toUpperCase();
  if (DEFINITIVE_POSTGRES_SQLSTATES.has(normalized)) {
    return true;
  }
  if (DEFINITIVE_POSTGREST_PRE_EXEC_CODES.has(normalized)) {
    return true;
  }
  return false;
}

export function isTransportFailure(
  error: unknown,
  rawMessage: string,
  errorCode: string | null,
  httpStatus: number | null = null
): boolean {
  if (httpStatus !== null && (httpStatus === 408 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504)) {
    return true;
  }

  if (errorCode) {
    const normalizedCode = errorCode.trim().toUpperCase();
    if (TRANSPORT_ERROR_CODES.has(normalizedCode)) return true;
    // PGRST0xx covers PostgREST connection pool / DB unreachable / timeout errors (e.g., PGRST000, PGRST003).
    if (/^PGRST0\d{2}$/.test(normalizedCode)) return true;
    // PG class 08 connection errors, 40003 statement_completion_unknown, 53xxx insufficient resources,
    // 57xxx shutdown/cancel, and 58xxx system/I/O errors leave outcome uncertain.
    if (/^(08|53|57|58)[0-9A-Z]{3}$/.test(normalizedCode) || normalizedCode === "40003") {
      return true;
    }
  }

  if (error instanceof TypeError) return true;
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return true;
  }

  return /failed to fetch|networkerror|network request failed|fetcherror|timed?\s*out|time-out|bad gateway|service unavailable|gateway time-?out|econnreset|econnrefused|etimedout|load failed|abort|socket hang up|connection reset|connection terminated|\b(502|503|504)\b/i.test(
    rawMessage
  );
}

/** Maps RPC, Supabase, or transport failures to sanitized UI error details without exposing SQL internals. */
export function mapInventoryAdjustmentError(error: unknown): ParsedAdjustmentError {
  const errObj =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : null;
  const rawMessage =
    typeof error === "string"
      ? error
      : typeof errObj?.message === "string"
        ? errObj.message
        : error instanceof Error
          ? error.message
          : "";
  const sqlCode =
    typeof errObj?.code === "string"
      ? errObj.code
      : typeof errObj?.code === "number"
        ? String(errObj.code)
        : null;
  const httpStatus = typeof errObj?.status === "number" ? errObj.status : null;

  for (const spec of KNOWN_RPC_ERRORS) {
    if (rawMessage.includes(spec.prefix)) {
      return {
        code: spec.prefix,
        title: spec.title,
        message: spec.message,
        isConcurrencyConflict: Boolean(spec.isConcurrencyConflict),
        isIdempotencyConflict: Boolean(spec.isIdempotencyConflict),
        isTransportError: false,
        isUncertainOutcome: false,
      };
    }
  }

  if (sqlCode === "40001") {
    return {
      code: "CONCURRENT_STOCK_MODIFIED",
      title: "Stock Changed Concurrently",
      message:
        "Product stock changed concurrently before this correction could complete. Review the refreshed stock and confirm again.",
      isConcurrencyConflict: true,
      isIdempotencyConflict: false,
      isTransportError: false,
      isUncertainOutcome: false,
    };
  }

  if (sqlCode === "42501") {
    return {
      code: "ACCESS_DENIED",
      title: "Authorization Denied",
      message: "You do not have permission to adjust product stock.",
      isConcurrencyConflict: false,
      isIdempotencyConflict: false,
      isTransportError: false,
      isUncertainOutcome: false,
    };
  }

  if (isTransportFailure(error, rawMessage, sqlCode, httpStatus)) {
    return {
      code: "NETWORK_UNCERTAIN",
      title: "Connection Interrupted",
      message:
        "Could not confirm whether the adjustment completed due to a network or gateway interruption. Click Retry Same Request to safely confirm or complete without duplicating changes.",
      isConcurrencyConflict: false,
      isIdempotencyConflict: false,
      isTransportError: true,
      isUncertainOutcome: true,
    };
  }

  if (isDefinitivePostgresOrPreExecCode(sqlCode)) {
    if (import.meta.env.DEV) {
      console.error("[inventoryAdjustments] Definitive adjustment error", { code: sqlCode });
    }

    return {
      code: sqlCode,
      title: "Stock Adjustment Rejected",
      message: "The server rejected the stock adjustment request. No stock changes were committed.",
      isConcurrencyConflict: false,
      isIdempotencyConflict: false,
      isTransportError: false,
      isUncertainOutcome: false,
    };
  }

  if (import.meta.env.DEV) {
    console.error("[inventoryAdjustments] Ambiguous adjustment error", {
      code: sqlCode,
      status: httpStatus,
    });
  }

  return {
    code: sqlCode ?? "AMBIGUOUS_OUTCOME",
    title: "Unconfirmed Server Response",
    message:
      "Could not confirm whether the adjustment was committed due to an ambiguous server response. Click Retry Same Request to safely check or complete without duplicating changes.",
    isConcurrencyConflict: false,
    isIdempotencyConflict: false,
    isTransportError: false,
    isUncertainOutcome: true,
  };
}

export function getUncertainAdjustmentStorageKey(actorUserId: string): string {
  return `${UNCERTAIN_ADJUSTMENT_STORAGE_PREFIX}:${actorUserId.trim()}`;
}

export function checkUncertainStorageAvailable(): boolean {
  if (typeof window === "undefined" || !window.sessionStorage) {
    return false;
  }
  try {
    window.sessionStorage.setItem(UNCERTAIN_ADJUSTMENT_STORAGE_PROBE_KEY, "1");
    window.sessionStorage.removeItem(UNCERTAIN_ADJUSTMENT_STORAGE_PROBE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function validateUncertainStockAdjustmentRecord(
  value: unknown,
  expectedActorUserId: string
): { valid: true; record: UncertainStockAdjustmentRecord } | { valid: false; reason: "actor_mismatch" | "corrupted" } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { valid: false, reason: "corrupted" };
  }

  const obj = value as Record<string, unknown>;
  if (obj.version !== 1) {
    return { valid: false, reason: "corrupted" };
  }

  if (typeof obj.actorUserId !== "string" || obj.actorUserId.trim().length === 0) {
    return { valid: false, reason: "corrupted" };
  }

  if (obj.actorUserId !== expectedActorUserId) {
    return { valid: false, reason: "actor_mismatch" };
  }

  const prod = obj.product as Record<string, unknown> | undefined;
  if (
    !prod ||
    typeof prod !== "object" ||
    typeof prod.id !== "string" ||
    prod.id.trim().length === 0 ||
    typeof prod.name !== "string" ||
    prod.name.length === 0 ||
    typeof prod.slug !== "string" ||
    typeof prod.stock !== "number" ||
    !Number.isInteger(prod.stock) ||
    prod.stock < 0
  ) {
    return { valid: false, reason: "corrupted" };
  }

  const req = obj.request as Record<string, unknown> | undefined;
  if (!req || typeof req !== "object") {
    return { valid: false, reason: "corrupted" };
  }

  const payload = req.payload as Record<string, unknown> | undefined;
  if (
    typeof req.key !== "string" ||
    !isValidIdempotencyKey(req.key) ||
    typeof req.signature !== "string" ||
    !payload ||
    typeof payload !== "object"
  ) {
    return { valid: false, reason: "corrupted" };
  }

  const adjType = payload.p_adjustment_type;
  const qty = payload.p_quantity;
  const reason = payload.p_reason;
  const expectedStock = payload.p_expected_stock;
  const payloadKey = payload.p_idempotency_key;
  const payloadProductId = payload.p_product_id;

  if (
    payloadProductId !== prod.id ||
    payloadKey !== req.key ||
    (adjType !== "relative" && adjType !== "absolute") ||
    typeof qty !== "number" ||
    !Number.isInteger(qty) ||
    qty < POSTGRES_INT_MIN ||
    qty > POSTGRES_INT_MAX ||
    typeof reason !== "string"
  ) {
    return { valid: false, reason: "corrupted" };
  }

  if (adjType === "relative") {
    if (qty === 0 || expectedStock !== null) {
      return { valid: false, reason: "corrupted" };
    }
  } else {
    if (qty < 0 || typeof expectedStock !== "number" || !Number.isInteger(expectedStock) || expectedStock < 0) {
      return { valid: false, reason: "corrupted" };
    }
  }

  const reasonCheck = validateAdjustmentReason(reason);
  if (!reasonCheck.valid || reason !== reasonCheck.trimmed) {
    return { valid: false, reason: "corrupted" };
  }

  const recomputedSig = buildAdjustmentSignature({
    productId: prod.id,
    adjustmentType: adjType,
    quantity: qty,
    reason: reasonCheck.trimmed,
    expectedStock: adjType === "relative" ? null : (expectedStock as number),
  });

  if (recomputedSig !== req.signature) {
    return { valid: false, reason: "corrupted" };
  }

  if (
    typeof obj.lastErrorMessage !== "string" ||
    typeof obj.createdAt !== "number" ||
    !Number.isFinite(obj.createdAt) ||
    typeof obj.updatedAt !== "number" ||
    !Number.isFinite(obj.updatedAt)
  ) {
    return { valid: false, reason: "corrupted" };
  }

  return {
    valid: true,
    record: {
      version: 1,
      actorUserId: obj.actorUserId,
      product: {
        id: prod.id,
        name: prod.name,
        slug: prod.slug,
        stock: prod.stock,
      },
      request: {
        key: req.key,
        payload: {
          p_product_id: payloadProductId as string,
          p_adjustment_type: adjType,
          p_quantity: qty,
          p_reason: reason,
          p_expected_stock: adjType === "relative" ? null : (expectedStock as number),
          p_idempotency_key: payloadKey as string,
        },
        signature: req.signature,
      },
      lastErrorMessage: obj.lastErrorMessage,
      createdAt: obj.createdAt,
      updatedAt: obj.updatedAt,
    },
  };
}

export function restoreUncertainAdjustment(
  actorUserId: string | null | undefined,
  nowMs: number = Date.now()
): RestoreUncertainAdjustmentResult {
  if (!actorUserId || actorUserId.trim().length === 0) {
    return {
      status: "error",
      record: null,
      isExpired: false,
      reason: "actor_mismatch",
      message: "Authenticated administrator identity is required to verify pending stock adjustments.",
    };
  }

  if (typeof window === "undefined" || !window.sessionStorage) {
    return {
      status: "error",
      record: null,
      isExpired: false,
      reason: "storage_unavailable",
      message: "Session storage is unavailable; stock adjustments are locked to prevent unrecoverable retries.",
    };
  }

  const storageKey = getUncertainAdjustmentStorageKey(actorUserId);
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(storageKey);
  } catch {
    return {
      status: "error",
      record: null,
      isExpired: false,
      reason: "storage_unavailable",
      message: "Unable to read session storage; stock adjustments are locked until storage is accessible.",
    };
  }

  if (raw === null) {
    return { status: "none", record: null, isExpired: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: "error",
      record: null,
      isExpired: false,
      reason: "corrupted",
      message: "Saved pending stock adjustment data is corrupted and cannot be safely bypassed.",
    };
  }

  const validation = validateUncertainStockAdjustmentRecord(parsed, actorUserId);
  if ("reason" in validation) {
    return {
      status: "error",
      record: null,
      isExpired: false,
      reason: validation.reason,
      message:
        validation.reason === "actor_mismatch"
          ? "Saved pending stock adjustment belongs to a different user and cannot be executed."
          : "Saved pending stock adjustment failed integrity validation and cannot be safely bypassed.",
    };
  }

  if (nowMs - validation.record.createdAt > UNCERTAIN_ADJUSTMENT_TTL_MS) {
    // Expiry does NOT prove rollback or failure: retain the record locked for explicit reconciliation/retry.
    return {
      status: "expired",
      record: validation.record,
      isExpired: true,
      message:
        "This unconfirmed stock adjustment exceeded 24 hours without confirmation. Its database outcome remains unknown—verify Audit History or retry with the original key before adjusting any stock.",
    };
  }

  return { status: "restored", record: validation.record, isExpired: false };
}

export function persistUncertainAdjustment(
  record: UncertainStockAdjustmentRecord
): { ok: true } | { ok: false; message: string } {
  if (typeof window === "undefined" || !window.sessionStorage) {
    return {
      ok: false,
      message: "Session storage is unavailable; keep this tab open until this adjustment resolves.",
    };
  }
  try {
    const key = getUncertainAdjustmentStorageKey(record.actorUserId);
    window.sessionStorage.setItem(key, JSON.stringify(record));
    return { ok: true };
  } catch {
    return {
      ok: false,
      message: "Failed to persist pending adjustment to session storage; keep this tab open until retry resolves.",
    };
  }
}

export function clearPersistedUncertainAdjustment(actorUserId: string | null | undefined): void {
  if (!actorUserId || actorUserId.trim().length === 0) return;
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    window.sessionStorage.removeItem(getUncertainAdjustmentStorageKey(actorUserId));
  } catch {
    // Best-effort cleanup
  }
}
