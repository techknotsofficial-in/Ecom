export interface ClampedPagination {
  requestedPage: number;
  safePage: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

/**
 * Parses a URL page query parameter into a positive integer.
 * Missing, empty, negative, zero, decimal, and non-numeric values fall back to 1.
 */
export function parsePageParam(raw: string | null | undefined): number {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 1;
  return parsed;
}

/**
 * Clamps a page number to the valid range for the available dataset.
 * Never produces negative slice indices and handles zero-item datasets safely.
 */
export function clampPage(
  rawPage: string | number | null | undefined,
  totalItems: number,
  pageSize: number
): ClampedPagination {
  const safeTotalItems = Number.isFinite(totalItems) ? Math.max(0, Math.floor(totalItems)) : 0;
  const safePageSize = Number.isFinite(pageSize) && pageSize > 0 ? Math.floor(pageSize) : 1;

  const requestedPage =
    typeof rawPage === "number"
      ? Number.isSafeInteger(rawPage) && rawPage >= 1
        ? rawPage
        : 1
      : parsePageParam(rawPage);

  const totalPages = safeTotalItems > 0 ? Math.ceil(safeTotalItems / safePageSize) : 0;
  const safePage = totalPages > 0 ? Math.min(Math.max(1, requestedPage), totalPages) : 1;
  const startIndex = (safePage - 1) * safePageSize;
  const endIndex = startIndex + safePageSize;

  return {
    requestedPage,
    safePage,
    totalPages,
    startIndex,
    endIndex,
  };
}
