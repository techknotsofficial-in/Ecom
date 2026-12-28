import { useEffect } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, ArrowLeft, Minus, Plus, RefreshCw, ShoppingBag, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { useCart } from "@/contexts/CartContext";
import { formatINR } from "@/components/ProductCard";
import { handleProductImageError, PRODUCT_IMAGE_PLACEHOLDER } from "@/lib/imageFallback";
import { motion } from "framer-motion";

const Cart = () => {
  const {
    items,
    totalItems,
    updateQuantity,
    removeItem,
    totalPrice,
    clearCart,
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

  useEffect(() => {
    if (items.length > 0 && revalidateCart) {
      void revalidateCart();
    }
    // Revalidate when visiting the cart page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (items.length === 0) {
    return (
      <main className="py-20">
        <div className="container text-center">
          <ShoppingBag className="mx-auto mb-6 h-20 w-20 text-muted-foreground/20" />
          <h1 className="mb-3 font-heading text-2xl sm:text-[1.75rem] font-semibold tracking-[-0.01em]">Your Cart is Empty</h1>
          <p className="mb-6 text-muted-foreground">
            Looks like you haven't added any items yet.
          </p>
          <Button asChild size="lg">
            <Link to="/products">Start Shopping</Link>
          </Button>
        </div>
      </main>
    );
  }

  const shipping = totalPrice >= 999 ? 0 : 79;
  const grandTotal = totalPrice + shipping;

  return (
    <main className="py-8 md:py-12 w-full overflow-x-clip">
      <div className="container">
        <Link
          to="/products"
          className="mb-6 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary transition-colors"
        >
          <ArrowLeft className="h-4 w-4" />
          Continue Shopping
        </Link>

        <h1 className="mb-6 sm:mb-8 font-heading text-2xl sm:text-[1.75rem] font-semibold tracking-[-0.01em]">Shopping Cart</h1>

        {revalidationError && (
          <div
            role="alert"
            className="mb-6 flex flex-col gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-300 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{revalidationError}</span>
            </div>
            {revalidateCart && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void revalidateCart()}
                disabled={revalidating}
                className="shrink-0"
              >
                <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${revalidating ? "animate-spin" : ""}`} />
                Retry Check
              </Button>
            )}
          </div>
        )}

        {hasBlockingIssues && (
          <div
            role="alert"
            className="mb-6 flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              Some items in your cart are unavailable, out of stock, or exceed current stock.
              Please update or remove highlighted items before proceeding to checkout.
            </span>
          </div>
        )}

        <div className="grid gap-8 lg:grid-cols-3">
          {/* Cart Items */}
          <div className="lg:col-span-2 space-y-4">
            {items.map((item, i) => {
              const issue = itemIssues[item.product.id];
              const priceChange = priceChanges[item.product.id];
              const isUnavailable =
                issue?.reason === "unavailable" || issue?.reason === "inactive";
              const isOutOfStock = issue?.reason === "out_of_stock";

              return (
                <motion.div
                  key={item.product.id}
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.05 }}
                  className={`flex gap-3 sm:gap-4 rounded-xl border bg-card p-3 sm:p-4 min-w-0 ${
                    issue ? "border-destructive/40" : "border-border"
                  }`}
                >
                  <Link to={`/product/${item.product.slug}`} className="shrink-0">
                    <img
                      src={item.product.image_url || PRODUCT_IMAGE_PLACEHOLDER}
                      alt={item.product.name}
                      onError={handleProductImageError}
                      className="h-20 w-20 sm:h-24 sm:w-24 rounded-lg object-contain bg-card border border-border/50 p-1"
                    />
                  </Link>
                  <div className="flex flex-1 flex-col min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        to={`/product/${item.product.slug}`}
                        className="font-sans font-medium text-sm sm:text-base leading-snug hover:text-primary transition-colors line-clamp-2"
                      >
                        {item.product.name}
                      </Link>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-10 w-10 shrink-0 text-muted-foreground hover:text-destructive"
                        aria-label={`Remove ${item.product.name} from cart`}
                        onClick={() => removeItem(item.product.id)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                    <p className="mt-1 text-sm text-muted-foreground line-clamp-1">
                      {item.product.description?.slice(0, 60) || ""}
                    </p>
                    {priceChange && !isUnavailable && (
                      <p className="mt-1 text-xs font-medium text-amber-800 dark:text-amber-300">
                        Price updated from {formatINR(priceChange.previousPrice)} to{" "}
                        {formatINR(priceChange.currentPrice)}.
                      </p>
                    )}
                    {issue && (
                      <p role="alert" className="mt-1 text-xs font-medium text-destructive">
                        {issue.message}
                      </p>
                    )}
                    <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-2">
                      <div className="flex items-center rounded-lg border border-border">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-10 w-10 rounded-r-none"
                          aria-label={`Decrease quantity of ${item.product.name}`}
                          onClick={() =>
                            updateQuantity(item.product.id, item.quantity - 1)
                          }
                        >
                          <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                        <span className="w-10 text-center text-sm font-medium tabular-nums">
                          {item.quantity}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-10 w-10 rounded-l-none"
                          disabled={
                            isUnavailable ||
                            isOutOfStock ||
                            (typeof item.product.stock === "number" &&
                              item.quantity >= item.product.stock)
                          }
                          onClick={() =>
                            updateQuantity(item.product.id, item.quantity + 1)
                          }
                          aria-label={`Increase quantity of ${item.product.name}`}
                        >
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                      <span className="font-sans font-bold tabular-nums">
                        {isUnavailable ? (
                          <span className="text-sm font-medium text-destructive">Excluded</span>
                        ) : (
                          formatINR(item.product.price * item.quantity)
                        )}
                      </span>
                    </div>
                  </div>
                </motion.div>
              );
            })}
            <div className="pt-2">
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-10 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    Clear Cart
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent className="w-[calc(100%-2rem)] rounded-xl">
                  <AlertDialogHeader>
                    <AlertDialogTitle>Clear shopping cart?</AlertDialogTitle>
                    <AlertDialogDescription>
                      This will remove all {resolvedTotalItems}{" "}
                      {resolvedTotalItems === 1 ? "item" : "items"} from your cart. This action
                      cannot be undone.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel className="h-10">Keep Items</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={clearCart}
                      className="h-10 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                    >
                      Clear Cart
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </div>
          </div>

          {/* Order Summary */}
          <div className="lg:col-span-1">
            <div className="sticky top-[calc(var(--storefront-header-offset)+1rem)] rounded-xl border border-border bg-card p-6">
              <h2 className="mb-4 font-heading text-lg font-bold">Order Summary</h2>
              <div className="space-y-3 text-sm">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Subtotal</span>
                  <span className="font-medium">{formatINR(totalPrice)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Shipping</span>
                  <span className="font-medium">
                    {shipping === 0 ? (
                      <span className="text-[hsl(var(--primary-dark))]">FREE</span>
                    ) : (
                      formatINR(shipping)
                    )}
                  </span>
                </div>
                {shipping > 0 && (
                  <p className="text-xs text-muted-foreground">
                    Free shipping on orders of ₹999 and above
                  </p>
                )}
                <div className="border-t border-border pt-3">
                  <div className="flex justify-between">
                    <span className="font-heading font-bold">Total</span>
                    <span className="font-heading text-xl font-bold">
                      {formatINR(grandTotal)}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Including all taxes
                  </p>
                </div>
              </div>
              {hasBlockingIssues ? (
                <Button className="mt-6 w-full" size="lg" disabled>
                  Resolve Cart Issues to Checkout
                </Button>
              ) : revalidating ? (
                <Button className="mt-6 w-full" size="lg" disabled>
                  Checking Availability...
                </Button>
              ) : (
                <Button className="mt-6 w-full" size="lg" asChild>
                  <Link to="/checkout">Proceed to Checkout</Link>
                </Button>
              )}
              <p className="mt-3 text-center text-xs text-muted-foreground">
                Secure checkout powered by Razorpay. Stock is confirmed when your order is placed.
              </p>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
};

export default Cart;
