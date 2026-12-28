import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useRef,
  useMemo,
} from "react";
import { supabase } from "@/integrations/supabase/client";
import type { Product } from "@/types/product";
import {
  calculateCartTotal,
  parseStoredCart,
  reconcileCartWithProducts,
  type CartItem,
  type CartItemIssue,
  type CartPriceChange,
} from "@/lib/cart";

export type { CartItem, CartItemIssue, CartPriceChange };

export interface AddItemOptions {
  openDrawer?: boolean;
}

export interface AddItemResult {
  added: boolean;
  reason?: "inactive" | "out_of_stock" | "capped";
  quantityAdded: number;
  resultingQuantity: number;
}

interface CartContextType {
  items: CartItem[];
  cartLoaded: boolean;
  addItem: (product: Product, quantity?: number, options?: AddItemOptions) => AddItemResult;
  removeItem: (productId: string) => void;
  updateQuantity: (productId: string, quantity: number) => void;
  clearCart: () => void;
  totalItems: number;
  totalPrice: number;
  isOpen: boolean;
  setIsOpen: (open: boolean) => void;
  revalidating: boolean;
  revalidationError: string | null;
  itemIssues: Record<string, CartItemIssue>;
  priceChanges: Record<string, CartPriceChange>;
  hasBlockingIssues: boolean;
  revalidateCart: () => Promise<void>;
}

const CartContext = createContext<CartContextType | undefined>(undefined);

function readInitialCart(): { items: CartItem[]; hadInvalidData: boolean } {
  try {
    const raw = window.localStorage.getItem("cart");
    return parseStoredCart(raw);
  } catch {
    return { items: [], hadInvalidData: false };
  }
}

function writeCartToStorage(items: CartItem[]) {
  try {
    if (items.length === 0) {
      window.localStorage.removeItem("cart");
    } else {
      window.localStorage.setItem("cart", JSON.stringify(items));
    }
  } catch {
    // Ignore storage quota or privacy-mode errors without crashing the UI.
  }
}

export const CartProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initialStateRef = useRef<{ items: CartItem[]; hadInvalidData: boolean } | null>(null);
  if (initialStateRef.current === null) {
    initialStateRef.current = readInitialCart();
  }

  const [items, setItems] = useState<CartItem[]>(initialStateRef.current.items);
  const [isOpen, setIsOpen] = useState(false);
  const [cartLoaded] = useState(true);
  const [revalidating, setRevalidating] = useState(false);
  const [revalidationError, setRevalidationError] = useState<string | null>(null);
  const [itemIssues, setItemIssues] = useState<Record<string, CartItemIssue>>({});
  const [priceChanges, setPriceChanges] = useState<Record<string, CartPriceChange>>({});

  const itemsRef = useRef<CartItem[]>(items);
  const priceChangesRef = useRef<Record<string, CartPriceChange>>(priceChanges);
  const revalSeqRef = useRef(0);
  const inFlightRevalRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const isMountedRef = useRef(true);
  const didInitialRevalidateRef = useRef(false);

  itemsRef.current = items;
  priceChangesRef.current = priceChanges;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      revalSeqRef.current += 1;
    };
  }, []);

  // Persist cart changes (and clean up invalid initial localStorage payloads once).
  useEffect(() => {
    if (cartLoaded) {
      writeCartToStorage(items);
    }
  }, [items, cartLoaded]);

  const revalidateCart = useCallback(async () => {
    const snapshot = itemsRef.current;

    if (snapshot.length === 0) {
      revalSeqRef.current += 1;
      inFlightRevalRef.current = null;
      setItemIssues({});
      setPriceChanges({});
      setRevalidationError(null);
      setRevalidating(false);
      return;
    }

    if (typeof supabase?.from !== "function") {
      return;
    }

    const requestKey = snapshot
      .map((item) => `${item.product.id}:${item.quantity}:${item.product.price}`)
      .sort()
      .join("|");

    if (inFlightRevalRef.current && inFlightRevalRef.current.key === requestKey) {
      return inFlightRevalRef.current.promise;
    }

    const reqSeq = ++revalSeqRef.current;
    const productIds = snapshot.map((item) => item.product.id);
    setRevalidating(true);
    setRevalidationError(null);

    const promise = (async () => {
      try {
        const { data, error } = await supabase
          .from("products")
          .select("*")
          .in("id", productIds);

        if (!isMountedRef.current || revalSeqRef.current !== reqSeq) {
          return;
        }

        if (error) {
          setRevalidationError(
            "Could not verify latest product availability and pricing. You can retry before checkout."
          );
          return;
        }

        const reconciled = reconcileCartWithProducts(
          itemsRef.current,
          (data ?? []) as Product[],
          priceChangesRef.current
        );

        setItems(reconciled.items);
        setItemIssues(reconciled.itemIssues);
        setPriceChanges(reconciled.priceChanges);
      } catch {
        if (!isMountedRef.current || revalSeqRef.current !== reqSeq) {
          return;
        }
        setRevalidationError(
          "Could not verify latest product availability and pricing. You can retry before checkout."
        );
      } finally {
        if (inFlightRevalRef.current?.promise === promise) {
          inFlightRevalRef.current = null;
        }
        if (isMountedRef.current && revalSeqRef.current === reqSeq) {
          setRevalidating(false);
        }
      }
    })();

    inFlightRevalRef.current = { key: requestKey, promise };
    return promise;
  }, []);

  // Revalidate persisted cart items once on initial mount when non-empty.
  useEffect(() => {
    if (didInitialRevalidateRef.current) return;
    didInitialRevalidateRef.current = true;
    if (itemsRef.current.length > 0) {
      void revalidateCart();
    }
  }, [revalidateCart]);

  // Refresh availability whenever the cart drawer is opened with items.
  useEffect(() => {
    if (isOpen && itemsRef.current.length > 0) {
      void revalidateCart();
    }
  }, [isOpen, revalidateCart]);

  const addItem = useCallback(
    (product: Product, quantity = 1, options?: AddItemOptions): AddItemResult => {
      const openDrawer = options?.openDrawer ?? true;
      const existing = itemsRef.current.find((item) => item.product.id === product.id);
      const existingQty = existing?.quantity ?? 0;

      if (product.is_active === false) {
        return {
          added: false,
          reason: "inactive",
          quantityAdded: 0,
          resultingQuantity: existingQty,
        };
      }

      const safeStock =
        typeof product.stock === "number" && Number.isFinite(product.stock)
          ? Math.max(0, Math.floor(product.stock))
          : 0;

      if (safeStock <= 0) {
        return {
          added: false,
          reason: "out_of_stock",
          quantityAdded: 0,
          resultingQuantity: existingQty,
        };
      }

      const requestedQty =
        typeof quantity === "number" && Number.isFinite(quantity)
          ? Math.max(1, Math.floor(quantity))
          : 1;
      const desiredTotal = existingQty + requestedQty;
      const nextTotal = Math.min(safeStock, desiredTotal);
      const quantityAdded = Math.max(0, nextTotal - existingQty);
      const wasCapped = nextTotal < desiredTotal;

      revalSeqRef.current += 1;

      const updatedItems = existing
        ? itemsRef.current.map((item) =>
            item.product.id === product.id ? { product, quantity: nextTotal } : item
          )
        : [...itemsRef.current, { product, quantity: nextTotal }];

      itemsRef.current = updatedItems;
      setItems(updatedItems);

      setItemIssues((prev) => {
        if (!prev[product.id]) return prev;
        const next = { ...prev };
        delete next[product.id];
        return next;
      });
      setPriceChanges((prev) => {
        if (!prev[product.id]) return prev;
        const next = { ...prev };
        delete next[product.id];
        return next;
      });

      if (openDrawer) {
        setIsOpen(true);
      } else {
        setIsOpen(false);
      }

      return {
        added: quantityAdded > 0,
        reason: wasCapped ? "capped" : undefined,
        quantityAdded,
        resultingQuantity: nextTotal,
      };
    },
    []
  );

  const removeItem = useCallback((productId: string) => {
    revalSeqRef.current += 1;
    setItems((prev) => prev.filter((item) => item.product.id !== productId));
    setItemIssues((prev) => {
      if (!prev[productId]) return prev;
      const next = { ...prev };
      delete next[productId];
      return next;
    });
    setPriceChanges((prev) => {
      if (!prev[productId]) return prev;
      const next = { ...prev };
      delete next[productId];
      return next;
    });
  }, []);

  const updateQuantity = useCallback((productId: string, quantity: number) => {
    revalSeqRef.current += 1;
    if (quantity <= 0) {
      setItems((prev) => prev.filter((item) => item.product.id !== productId));
      setItemIssues((prev) => {
        if (!prev[productId]) return prev;
        const next = { ...prev };
        delete next[productId];
        return next;
      });
      setPriceChanges((prev) => {
        if (!prev[productId]) return prev;
        const next = { ...prev };
        delete next[productId];
        return next;
      });
      return;
    }

    const targetItem = itemsRef.current.find((item) => item.product.id === productId);
    const resolvedStock =
      targetItem &&
      typeof targetItem.product.stock === "number" &&
      Number.isFinite(targetItem.product.stock)
        ? Math.max(0, Math.floor(targetItem.product.stock))
        : null;

    setItems((prev) =>
      prev.map((item) => {
        if (item.product.id === productId) {
          const maxStock =
            typeof item.product.stock === "number" && Number.isFinite(item.product.stock)
              ? Math.max(0, Math.floor(item.product.stock))
              : Infinity;
          const cappedQty = maxStock === 0 ? item.quantity : Math.min(maxStock, quantity);
          return { ...item, quantity: cappedQty };
        }
        return item;
      })
    );

    if (resolvedStock !== null && resolvedStock > 0 && quantity <= resolvedStock) {
      setItemIssues((prev) => {
        if (prev[productId]?.reason !== "insufficient_stock") return prev;
        const next = { ...prev };
        delete next[productId];
        return next;
      });
    }
  }, []);

  const clearCart = useCallback(() => {
    revalSeqRef.current += 1;
    setItems([]);
    setItemIssues({});
    setPriceChanges({});
    setRevalidationError(null);
    writeCartToStorage([]);
  }, []);

  const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);
  const totalPrice = useMemo(
    () => calculateCartTotal(items, itemIssues),
    [items, itemIssues]
  );
  const hasBlockingIssues = useMemo(
    () => Object.keys(itemIssues).length > 0,
    [itemIssues]
  );

  return (
    <CartContext.Provider
      value={{
        items,
        cartLoaded,
        addItem,
        removeItem,
        updateQuantity,
        clearCart,
        totalItems,
        totalPrice,
        isOpen,
        setIsOpen,
        revalidating,
        revalidationError,
        itemIssues,
        priceChanges,
        hasBlockingIssues,
        revalidateCart,
      }}
    >
      {children}
    </CartContext.Provider>
  );
};

export const useCart = () => {
  const context = useContext(CartContext);
  if (!context) throw new Error("useCart must be used within CartProvider");
  return context;
};
