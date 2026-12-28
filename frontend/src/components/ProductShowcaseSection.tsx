import { Link } from "react-router-dom";
import { AlertCircle, ArrowRight, RefreshCw, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import ProductCard from "@/components/ProductCard";
import type { Product } from "@/types/product";

interface ProductShowcaseSectionProps {
  title: string;
  subtitle?: string;
  icon?: LucideIcon;
  badge?: string;
  viewAllLink?: string;
  products: Product[];
  isLoading?: boolean;
  isError?: boolean;
  isFetching?: boolean;
  onRetry?: () => void;
}

const ProductShowcaseSection = ({
  title,
  subtitle,
  icon: Icon,
  badge,
  viewAllLink = "/products",
  products,
  isLoading,
  isError = false,
  isFetching = false,
  onRetry,
}: ProductShowcaseSectionProps) => {
  if (!isLoading && !isError && products.length === 0) return null;

  return (
    <section className="py-4 sm:py-6 border-b border-border/50 last:border-b-0">
      <div className="container px-3 sm:px-4">
        {/* Header Row */}
        <div className="mb-3 sm:mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            {Icon && (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <Icon className="h-4 w-4" aria-hidden="true" />
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-heading text-base sm:text-lg font-semibold tracking-[-0.01em] text-foreground">
                  {title}
                </h2>
                {badge && (
                  <span className="hidden sm:inline-block rounded-full bg-primary/10 text-[hsl(var(--primary-dark))] px-2 py-0.5 text-[11px] font-semibold">
                    {badge}
                  </span>
                )}
              </div>
              {subtitle && (
                <p className="text-xs text-muted-foreground hidden sm:block leading-snug">
                  {subtitle}
                </p>
              )}
            </div>
          </div>

          <Button
            asChild
            variant="ghost"
            size="sm"
            className="h-9 px-2.5 text-xs text-[hsl(var(--primary-dark))] font-semibold hover:bg-primary/10 hover:text-[hsl(var(--primary-dark))] shrink-0"
          >
            <Link to={viewAllLink} className="group inline-flex items-center gap-1">
              <span>View All</span>
              <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
            </Link>
          </Button>
        </div>

        {/* Product Grid: 2 per row on mobile, 3 on tablet, 4 on desktop, 5 on wide */}
        {isLoading ? (
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3.5 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="rounded-lg sm:rounded-xl border border-border/80 bg-card overflow-hidden">
                <Skeleton className="aspect-square w-full" />
                <div className="p-2.5 sm:p-3.5 space-y-2">
                  <Skeleton className="h-4 w-3/4" />
                  <Skeleton className="h-3 w-1/2" />
                  <Skeleton className="h-8 w-full rounded-md mt-2" />
                </div>
              </div>
            ))}
          </div>
        ) : isError ? (
          <div
            role="alert"
            className="flex flex-col items-start justify-between gap-3 rounded-xl border border-destructive/30 bg-card p-4 sm:flex-row sm:items-center sm:p-5 shadow-sm"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
              <p className="text-xs sm:text-sm text-foreground leading-relaxed">
                Couldn't load {title.toLowerCase()} right now. Please check your connection and try again.
              </p>
            </div>
            {onRetry && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetry}
                disabled={isFetching}
                className="h-9 shrink-0 gap-1.5 text-xs font-semibold"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} aria-hidden="true" />
                <span>{isFetching ? "Retrying..." : "Retry"}</span>
              </Button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3.5 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5">
            {products.map((product, i) => (
              <ProductCard key={product.id} product={product} index={i} />
            ))}
          </div>
        )}
      </div>
    </section>
  );
};

export default ProductShowcaseSection;
