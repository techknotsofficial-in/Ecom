import type { Product } from "@/types/product";

export interface CartItem {
  product: Product;
  quantity: number;
}

export type CartItemIssueReason =
  | "unavailable"
  | "inactive"
  | "out_of_stock"
  | "insufficient_stock";

export interface CartItemIssue {
  reason: CartItemIssueReason;
  message: string;
  availableStock?: number;
}

export interface CartPriceChange {
  previousPrice: number;
  currentPrice: number;
}

export interface ParsedCartResult {
  items: CartItem[];
  hadInvalidData: boolean;
}

export interface RevalidatedCartState {
  items: CartItem[];
  itemIssues: Record<string, CartItemIssue>;
  priceChanges: Record<string, CartPriceChange>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidStoredProduct(value: unknown): value is Product {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !value.id.trim()) return false;
  if (typeof value.name !== "string" || !value.name.trim()) return false;
  if (typeof value.slug !== "string" || !value.slug.trim()) return false;
  if (typeof value.price !== "number" || !Number.isFinite(value.price) || value.price < 0) return false;
  if (typeof value.stock !== "number" || !Number.isFinite(value.stock)) return false;
  return true;
}

/**
 * Safely parses persisted localStorage cart JSON.
 * Drops malformed entries, deduplicates product IDs, and never throws.
 */
export function parseStoredCart(raw: string | null): ParsedCartResult {
  if (raw === null || raw.trim() === "") {
    return { items: [], hadInvalidData: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { items: [], hadInvalidData: true };
  }

  if (!Array.isArray(parsed)) {
    return { items: [], hadInvalidData: true };
  }

  let hadInvalidData = false;
  const byProductId = new Map<string, CartItem>();

  for (const entry of parsed) {
    if (!isPlainObject(entry)) {
      hadInvalidData = true;
      continue;
    }

    const { product, quantity } = entry;
    if (
      !isValidStoredProduct(product) ||
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity < 1
    ) {
      hadInvalidData = true;
      continue;
    }

    const safeStock = Math.max(0, Math.floor(product.stock));
    const normalizedProduct: Product = {
      ...product,
      stock: safeStock,
    };

    const existing = byProductId.get(product.id);
    if (existing) {
      byProductId.set(product.id, {
        product: normalizedProduct,
        quantity: existing.quantity + quantity,
      });
      hadInvalidData = true;
    } else {
      byProductId.set(product.id, {
        product: normalizedProduct,
        quantity,
      });
    }
  }

  return {
    items: Array.from(byProductId.values()),
    hadInvalidData,
  };
}

/**
 * Reconciles persisted cart items against authoritative product rows returned
 * from the existing frontend Supabase products query.
 *
 * Note: This is a UX freshness check only, NOT a stock reservation.
 */
export function reconcileCartWithProducts(
  currentItems: CartItem[],
  latestProducts: Product[],
  existingPriceChanges: Record<string, CartPriceChange> = {}
): RevalidatedCartState {
  const latestById = new Map<string, Product>();
  for (const product of latestProducts) {
    if (product && typeof product.id === "string") {
      latestById.set(product.id, product);
    }
  }

  const itemIssues: Record<string, CartItemIssue> = {};
  const priceChanges: Record<string, CartPriceChange> = {};
  const nextItems: CartItem[] = [];

  for (const item of currentItems) {
    const productId = item.product.id;
    const latest = latestById.get(productId);

    if (!latest) {
      itemIssues[productId] = {
        reason: "unavailable",
        message: "No longer available. Please remove this item to continue.",
      };
      nextItems.push(item);
      continue;
    }

    const safeStock = typeof latest.stock === "number" && Number.isFinite(latest.stock)
      ? Math.max(0, Math.floor(latest.stock))
      : 0;
    const updatedProduct: Product = {
      ...latest,
      stock: safeStock,
    };

    if (latest.is_active === false) {
      itemIssues[productId] = {
        reason: "inactive",
        message: "This product is currently unavailable. Please remove it to continue.",
      };
    } else if (safeStock <= 0) {
      itemIssues[productId] = {
        reason: "out_of_stock",
        message: "Out of stock. Please remove this item to continue.",
        availableStock: 0,
      };
    } else if (item.quantity > safeStock) {
      itemIssues[productId] = {
        reason: "insufficient_stock",
        message: `Only ${safeStock} in stock. Please reduce quantity to continue.`,
        availableStock: safeStock,
      };
    }

    if (latest.price !== item.product.price) {
      priceChanges[productId] = {
        previousPrice: item.product.price,
        currentPrice: latest.price,
      };
    } else if (existingPriceChanges[productId] && existingPriceChanges[productId].currentPrice === latest.price) {
      priceChanges[productId] = existingPriceChanges[productId];
    }

    nextItems.push({
      product: updatedProduct,
      quantity: item.quantity,
    });
  }

  return {
    items: nextItems,
    itemIssues,
    priceChanges,
  };
}

/**
 * Computes cart subtotal using current valid product prices, excluding items
 * that are unavailable/inactive/deleted.
 */
export function calculateCartTotal(
  items: CartItem[],
  itemIssues: Record<string, CartItemIssue> = {}
): number {
  return items.reduce((sum, item) => {
    const issue = itemIssues[item.product.id];
    if (issue && (issue.reason === "unavailable" || issue.reason === "inactive")) {
      return sum;
    }
    const price = Number.isFinite(item.product.price) ? item.product.price : 0;
    return sum + price * item.quantity;
  }, 0);
}
