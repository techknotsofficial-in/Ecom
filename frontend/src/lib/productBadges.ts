/**
 * Normalizes UI or imported product badge values so placeholder/empty strings
 * such as "none" (case-insensitive) and whitespace persist as SQL NULL.
 */
export const normalizeProductBadge = (badge: string | null | undefined): string | null => {
  if (!badge) return null;
  const trimmed = badge.trim();
  if (!trimmed || trimmed.toLowerCase() === "none") return null;
  return trimmed;
};
