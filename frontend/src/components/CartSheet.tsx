import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, Minus, Plus, RefreshCw, ShoppingBag, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useCart } from "@/contexts/CartContext";
import { formatINR } from "@/components/ProductCard";
import { handleProductImageError, PRODUCT_IMAGE_PLACEHOLDER } from "@/lib/imageFallback";

const CartSheet = () => {
  const {
    items,
    totalItems,
    updateQuantity,
    removeItem,
    totalPrice,
    isOpen,
    setIsOpen,
    revalidating = false,
    revalidationError = null,
    itemIssues = {},
    priceChanges = {},
    hasBlockingIssues = false,
    revalidateCart,
  } = useCart();

  const resolvedTotalItems =
    typeof totalItems === "number" && Number.isFinite(totalItems)
      ? totalItems
      : items.reduce((sum, item) => sum + item.quantity, 0);

  const openerRef = useRef<HTMLElement | null>(null);
  const navigatingRef = useRef(false);
  const wasOpenRef = useRef(false);

  // Capture the triggering element before Radix moves focus into the drawer.
  useEffect(() => {
    if (isOpen && !wasOpenRef.current) {
      navigatingRef.current = false;
      openerRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  const handleCloseAutoFocus = (event: Event) => {
    if (navigatingRef.current) {
      navigatingRef.current = false;
      openerRef.current = null;
      return;
    }

    const opener = openerRef.current;
    openerRef.current = null;
    if (opener && opener.isConnected) {
      event.preventDefault();
      opener.focus();
    }
  };

  const handleLinkNavigation = () => {
    navigatingRef.current = true;
    setIsOpen(false);
  };

  return (
    <Sheet open={isOpen} onOpenChange={setIsOpen}>
      <SheetContent
        className="flex w-full flex-col sm:max-w-md"
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <SheetHeader className="pr-10 text-left">
          <SheetTitle className="font-heading flex items-center gap-2">
            <ShoppingBag className="h-5 w-5" aria-hidden="true" />
            <span>Your Cart ({resolvedTotalItems})</span>
          </SheetTitle>
          <SheetDescription className="sr-only">
            Review items currently in your shopping cart.
          </SheetDescription>
        </SheetHeader>

        {items.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
            <ShoppingBag className="h-16 w-16 text-muted-foreground/30" aria-hidden="true" />
            <div>
              <p className="font-heading font-semibold">Your cart is empty</p>
              <p className="text-sm text-muted-foreground">
                Browse our products and add items to get started.
              </p>
            </div>
            <Button asChild className="h-10" onClick={handleLinkNavigation}>
              <Link to="/products">Browse Products</Link>
            </Button>
          </div>
        ) : (
          <>
            {revalidationError && (
              <div
                role="alert"
                className="mt-3 flex items-start justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-800 dark:text-amber-300"
              >
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{revalidationError}</span>
                </div>
                {revalidateCart && (
                  <button
                    type="button"
                    onClick={() => void revalidateCart()}
                    disabled={revalidating}
                    className="inline-flex shrink-0 items-center gap-1 font-semibold underline hover:no-underline"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${revalidating ? "animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    Retry
                  </button>
                )}
              </div>
            )}

            <div className="flex-1 overflow-y-auto py-4 space-y-4">
              {items.map((item) => {
                const issue = itemIssues[item.product.id];
                const priceChange = priceChanges[item.product.id];
                const isUnavailable =
                  issue?.reason === "unavailable" || issue?.reason === "inactive";
                const isOutOfStock = issue?.reason === "out_of_stock";

                return (
                  <div
                    key={item.product.id}
                    className={`flex gap-3 rounded-lg border p-3 ${
                      issue ? "border-destructive/40 bg-destructive/5" : "border-border"
                    }`}
                  >
                    <img
                      src={item.product.image_url || PRODUCT_IMAGE_PLACEHOLDER}
                      alt={item.product.name}
                      onError={handleProductImageError}
                      className="h-16 w-16 shrink-0 rounded-md object-contain bg-card border border-border/50 p-1"
                    />
                    <div className="flex flex-1 flex-col min-w-0">
                      <h3 className="text-sm font-medium leading-tight line-clamp-2">
                        {item.product.name}
                      </h3>
                      <p className="mt-1 font-heading text-sm font-bold tabular-nums">
                        {isUnavailable ? (
                          <span className="text-xs font-medium text-destructive">Unavailable</span>
                        ) : (
                          formatINR(item.product.price)
                        )}
                      </p>
                      {priceChange && !isUnavailable && (
                        <p className="mt-0.5 text-xs font-medium text-amber-800 dark:text-amber-300">
                          Price updated from {formatINR(priceChange.previousPrice)} to{" "}
                          {formatINR(priceChange.currentPrice)}
                        </p>
                      )}
                      {issue && (
                        <p role="alert" className="mt-0.5 text-xs font-medium text-destructive">
                          {issue.message}
                        </p>
                      )}
                      <div className="mt-2.5 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-9 w-9"
                            aria-label={`Decrease quantity of ${item.product.name}`}
                            onClick={() => updateQuantity(item.product.id, item.quantity - 1)}
                          >
                            <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                          <span className="w-8 text-center text-sm font-medium tabular-nums">
                            {item.quantity}
                          </span>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-9 w-9"
                            disabled={
                              isUnavailable ||
                              isOutOfStock ||
                              (typeof item.product.stock === "number" &&
                                item.quantity >= item.product.stock)
                            }
                            onClick={() => updateQuantity(item.product.id, item.quantity + 1)}
                            aria-label={`Increase quantity of ${item.product.name}`}
                          >
                            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          </Button>
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-9 w-9 text-muted-foreground hover:text-destructive"
                          aria-label={`Remove ${item.product.name} from cart`}
                          onClick={() => removeItem(item.product.id)}
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Footer */}
            <div className="border-t border-border pt-4 space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Subtotal</span>
                <span className="font-heading text-lg font-bold tabular-nums">
                  {formatINR(totalPrice)}
                </span>
              </div>
              {hasBlockingIssues ? (
                <p role="alert" className="text-xs font-medium text-destructive">
                  Please resolve unavailable or out-of-stock items before checkout.
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Shipping and taxes calculated at checkout.
                </p>
              )}
              <Button asChild className="h-11 w-full" size="lg" onClick={handleLinkNavigation}>
                <Link to="/cart">
                  {hasBlockingIssues ? "Review Cart Issues" : "View Cart"}
                </Link>
              </Button>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
};

export default CartSheet;
