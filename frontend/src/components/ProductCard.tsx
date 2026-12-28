import { Link } from "react-router-dom";
import { ShoppingCart, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCart } from "@/contexts/CartContext";
import { handleProductImageError, PRODUCT_IMAGE_PLACEHOLDER } from "@/lib/imageFallback";
import type { Product } from "@/types/product";
import { cn } from "@/lib/utils";

const badgeStyles: Record<string, string> = {
  new: "bg-[hsl(var(--badge-new))] text-white",
  sale: "bg-destructive text-destructive-foreground",
  bestseller: "bg-amber-700 text-white",
  course: "bg-[hsl(var(--badge-course))] text-white",
};

const badgeLabels: Record<string, string> = {
  new: "New",
  sale: "Sale",
  bestseller: "Best Seller",
  course: "Course",
};

interface ProductCardProps {
  product: Product;
  index?: number;
  className?: string;
}

const formatINR = (price: number) =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: 0,
  }).format(price);

const ProductCard = ({ product, className }: ProductCardProps) => {
  const { addItem } = useCart();

  const imageUrl = product.image_url || PRODUCT_IMAGE_PLACEHOLDER;
  const badge = product.badge || undefined;
  const rating = product.rating ?? 0;
  const reviews = product.reviews_count ?? 0;
  const isInactive = product.is_active === false;
  const isOutOfStock = product.stock <= 0;
  const isUnavailable = isInactive || isOutOfStock;
  const isLowStock = !isInactive && product.stock > 0 && product.stock <= 5;

  const discountPercent =
    product.original_price && product.original_price > product.price
      ? Math.round(((product.original_price - product.price) / product.original_price) * 100)
      : 0;

  return (
    <div
      className={cn(
        "group relative flex h-full min-w-0 w-full flex-col rounded-lg sm:rounded-xl border border-border/80 bg-card overflow-hidden transition-shadow duration-200 hover:shadow-md hover:border-primary/40",
        className
      )}
    >
      {/* Product Image Area with Fixed Aspect Ratio (Amazon / Flipkart Style) */}
      <Link
        to={`/product/${product.slug}`}
        className="relative aspect-square w-full bg-white dark:bg-muted/10 p-2.5 sm:p-4 flex items-center justify-center overflow-hidden border-b border-border/40"
      >
        <img
          src={imageUrl}
          alt={product.name}
          onError={handleProductImageError}
          className={cn(
            "h-full w-full object-contain transition-transform duration-300 group-hover:scale-105",
            isUnavailable && "opacity-60 grayscale-[30%]"
          )}
          loading="lazy"
        />

        {/* Top-Left Badges: Discount Tag / Category Badge */}
        <div className="absolute top-2 left-2 flex flex-col gap-1 items-start z-10 pointer-events-none">
          {discountPercent > 0 && (
            <span className="rounded bg-destructive text-destructive-foreground px-1.5 py-0.5 text-[11px] font-bold shadow-sm">
              {discountPercent}% OFF
            </span>
          )}
          {badge && badgeStyles[badge] && (
            <span
              className={cn(
                "rounded px-1.5 py-0.5 text-[11px] font-semibold shadow-sm",
                badgeStyles[badge]
              )}
            >
              {badgeLabels[badge]}
            </span>
          )}
        </div>

        {/* Top-Right Availability Badge */}
        {isUnavailable && (
          <span className="absolute top-2 right-2 rounded bg-muted/95 border border-border text-muted-foreground px-1.5 py-0.5 text-[11px] font-semibold backdrop-blur-sm pointer-events-none">
            {isInactive ? "Unavailable" : "Out of Stock"}
          </span>
        )}
      </Link>

      {/* Content Area */}
      <div className="flex flex-1 flex-col p-2.5 sm:p-3.5 justify-between min-w-0">
        <div>
          {/* 2-line Title */}
          <Link to={`/product/${product.slug}`} className="block group-hover:text-primary transition-colors">
            <h3 className="font-sans text-[13px] sm:text-sm font-medium leading-snug line-clamp-2 min-h-[2.1rem] sm:min-h-[2.45rem] text-foreground">
              {product.name}
            </h3>
          </Link>

          {/* Short Product Description (strictly 2 lines, no 3rd-line bleed) */}
          {product.description && (
            <p className="mt-1 overflow-hidden text-xs leading-[1.35] text-muted-foreground line-clamp-2 min-h-[2.7em] max-h-[2.7em]">
              {product.description}
            </p>
          )}

          {/* Rating & Stock Status */}
          <div className="mt-1.5 flex items-center justify-between gap-1.5 flex-wrap text-xs">
            <div className="flex items-center gap-1 shrink-0">
              {rating > 0 ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/10 text-amber-800 dark:text-amber-300 px-1.5 py-0.5 text-[11px] font-bold">
                  <Star className="h-3 w-3 fill-amber-500 text-amber-500" />
                  {rating.toFixed(1)}
                </span>
              ) : (
                <span className="text-[11px] text-muted-foreground font-medium">New</span>
              )}
              {reviews > 0 && (
                <span className="text-[11px] text-muted-foreground">({reviews})</span>
              )}
            </div>

            {/* Stock indicator */}
            <div className="shrink-0 text-right ml-auto">
              {isInactive ? (
                <span className="text-[11px] font-medium text-muted-foreground">
                  Unavailable
                </span>
              ) : isOutOfStock ? (
                <span className="text-[11px] font-medium text-destructive">
                  Out of Stock
                </span>
              ) : isLowStock ? (
                <span className="text-[11px] font-medium text-amber-800 dark:text-amber-300">
                  Only {product.stock} left
                </span>
              ) : (
                <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                  In Stock
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Price & Add to Cart Section */}
        <div className="mt-auto pt-2.5 sm:pt-3">
          {/* Price row */}
          <div className="flex items-baseline gap-1.5 flex-wrap tabular-nums">
            <span className="font-sans text-[15px] sm:text-base font-bold text-foreground">
              {formatINR(product.price)}
            </span>
            {product.original_price && product.original_price > product.price && (
              <span className="text-[11px] sm:text-xs text-muted-foreground line-through">
                {formatINR(product.original_price)}
              </span>
            )}
          </div>

          {/* Full-width Amazon/Flipkart style Action Button */}
          <Button
            size="sm"
            className={cn(
              "mt-2 w-full h-10 sm:h-9 text-xs font-semibold rounded-lg transition-colors flex items-center justify-center gap-1.5",
              isUnavailable
                ? "cursor-not-allowed opacity-50 bg-muted text-muted-foreground hover:bg-muted"
                : "bg-primary text-primary-foreground hover:bg-primary/90"
            )}
            disabled={isUnavailable}
            aria-label={
              isInactive
                ? `${product.name} is unavailable`
                : isOutOfStock
                  ? `${product.name} is out of stock`
                  : `Add ${product.name} to cart`
            }
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!isUnavailable) {
                addItem(product);
              }
            }}
          >
            <ShoppingCart className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {isInactive ? "Unavailable" : isOutOfStock ? "Out of Stock" : "Add to Cart"}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
};

export { formatINR };
export default ProductCard;
