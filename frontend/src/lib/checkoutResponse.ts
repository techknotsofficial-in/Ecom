export interface SafeApiResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T | null;
  errorMessage?: string;
}

export const DEFAULT_CHECKOUT_ERROR =
  "We could not complete this request right now. Please try again shortly.";

export const CREATE_ORDER_PENDING_ERROR =
  "Your order request was received and is pending review. Please do not place another order. Check your Orders page before trying again.";

export const IDEMPOTENCY_CONFLICT_ERROR =
  "This order request conflicts with a previous checkout attempt. Please check your Orders page before attempting another order.";

export const VERIFICATION_UNCERTAIN_ERROR =
  "We received a response from Razorpay, but could not yet confirm your payment with Volkitz. Please do not make another payment.";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getSafeHttpErrorMessage(status: number, fallback: string): string {
  if (status === 401 || status === 403) {
    return "Your session has expired or is not authorized. Please sign in again.";
  }
  if (status === 409) {
    return IDEMPOTENCY_CONFLICT_ERROR;
  }
  if (status === 429) {
    return "Too many attempts. Please wait a moment before trying again.";
  }
  if (status >= 500) {
    return "Our server is temporarily unavailable. Please try again in a few moments.";
  }
  if (status >= 400) {
    return fallback;
  }
  return fallback;
}

/**
 * Safely parses a real Fetch Response without exposing raw HTML, stack traces,
 * or arbitrary backend exception messages to customers.
 * Rejects non-2xx statuses, HTTP 202 accepted/pending responses, empty bodies,
 * HTML responses, and malformed JSON.
 */
export async function parseCheckoutJsonResponse<T extends Record<string, unknown>>(
  response: Response,
  fallbackError: string = DEFAULT_CHECKOUT_ERROR
): Promise<SafeApiResult<T>> {
  const status = typeof response.status === "number" ? response.status : 0;

  if (status === 202) {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: CREATE_ORDER_PENDING_ERROR,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: getSafeHttpErrorMessage(status, fallbackError),
    };
  }

  let rawText = "";
  try {
    rawText = await response.text();
  } catch {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: fallbackError,
    };
  }

  const trimmed = rawText.trim();
  if (!trimmed || trimmed.startsWith("<")) {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: fallbackError,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: fallbackError,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: fallbackError,
    };
  }

  if (parsed.success !== true) {
    return {
      ok: false,
      status,
      data: null,
      errorMessage: fallbackError,
    };
  }

  return {
    ok: true,
    status,
    data: parsed as T,
  };
}

/**
 * Wraps fetch with an AbortController timeout so hung requests fail cleanly.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20000
): Promise<Response> {
  if (typeof AbortController === "undefined") {
    return fetch(url, init);
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}
