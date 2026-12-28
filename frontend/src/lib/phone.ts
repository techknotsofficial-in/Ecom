export interface PhoneValidationResult {
  valid: boolean;
  normalized?: string;
  error?: string;
}

const INVALID_INDIAN_PHONE_MSG =
  "Enter a valid 10-digit Indian phone number (e.g. 9876543210 or +91 98765 43210).";

/**
 * Validates and normalizes Indian phone numbers to a 10-digit string compatible
 * with the existing checkout backend contract.
 *
 * Accepts:
 * - 10-digit numbers (e.g. "9876543210", "98765 43210", "98765-43210")
 * - "+91" prefixed 10-digit numbers (e.g. "+91 98765 43210", "+919876543210")
 * - "91" prefixed 12-digit numbers (e.g. "91 9876543210")
 * - "0" trunk-prefixed 11-digit numbers (e.g. "09876543210")
 *
 * Rejects empty values, non-Indian country codes (e.g. +1, +44), alphabetic
 * characters, incomplete numbers, and all-zero placeholders.
 */
export function validateIndianPhone(input: string): PhoneValidationResult {
  const trimmed = input.trim();

  if (!trimmed) {
    return {
      valid: false,
      error: "Phone number is required.",
    };
  }

  if (!/^\+?[\d\s\-()]+$/.test(trimmed)) {
    return {
      valid: false,
      error: INVALID_INDIAN_PHONE_MSG,
    };
  }

  const digits = trimmed.replace(/\D/g, "");
  let normalized = "";

  if (trimmed.startsWith("+")) {
    if (!/^\+91(?:[\s\-()]|\d)/.test(trimmed)) {
      return {
        valid: false,
        error: "Only Indian (+91) 10-digit phone numbers are supported.",
      };
    }
    if (digits.length !== 12) {
      return {
        valid: false,
        error: INVALID_INDIAN_PHONE_MSG,
      };
    }
    normalized = digits.slice(2);
  } else if (digits.length === 10) {
    normalized = digits;
  } else if (digits.length === 12 && digits.startsWith("91")) {
    normalized = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith("0")) {
    normalized = digits.slice(1);
  } else {
    return {
      valid: false,
      error: INVALID_INDIAN_PHONE_MSG,
    };
  }

  if (!/^\d{10}$/.test(normalized) || /^0{10}$/.test(normalized)) {
    return {
      valid: false,
      error: INVALID_INDIAN_PHONE_MSG,
    };
  }

  return {
    valid: true,
    normalized,
  };
}
