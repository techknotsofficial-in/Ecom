import type { SyntheticEvent } from "react";

export const PRODUCT_IMAGE_PLACEHOLDER = "/placeholder.svg";

/**
 * Safely swaps a broken product image to the local placeholder asset once.
 * Guards against infinite onError loops if the placeholder itself fails to load.
 */
export function handleProductImageError(event: SyntheticEvent<HTMLImageElement>): void {
  const img = event.currentTarget;
  if (img.dataset.fallbackApplied === "true") {
    img.onerror = null;
    return;
  }

  const currentSrc = img.getAttribute("src") || "";
  if (currentSrc === PRODUCT_IMAGE_PLACEHOLDER) {
    img.dataset.fallbackApplied = "true";
    img.onerror = null;
    return;
  }

  img.dataset.fallbackApplied = "true";
  img.src = PRODUCT_IMAGE_PLACEHOLDER;
}
