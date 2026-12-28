import { useFeaturedProducts, useBestSellers, useNewArrivals, useRoboticsAndKits } from "@/hooks/useProducts";
import CategoryNavScroll from "@/components/CategoryNavScroll";
import PromoCarousel from "@/components/PromoCarousel";
import CategoryTiles from "@/components/CategoryTiles";
import ProductShowcaseSection from "@/components/ProductShowcaseSection";
import { Truck, ShieldCheck, Headphones, RotateCcw, Sparkles, Flame, Zap, Bot, ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";

const trustFeatures = [
  { icon: Truck, label: "Free Shipping", desc: "Orders of ₹999 and above" },
  { icon: ShieldCheck, label: "100% Genuine", desc: "Tested components" },
  { icon: Headphones, label: "Maker Support", desc: "Mon–Sat, 9 AM – 6 PM IST" },
  { icon: RotateCcw, label: "7-Day Replacement", desc: "DOA & transit damage" },
];

const Index = () => {
  const {
    data: featured = [],
    isLoading: featuredLoading,
    isError: featuredError = false,
    isFetching: featuredFetching = false,
    refetch: refetchFeatured,
  } = useFeaturedProducts();
  const {
    data: bestSellers = [],
    isLoading: bestSellersLoading,
    isError: bestSellersError = false,
    isFetching: bestSellersFetching = false,
    refetch: refetchBestSellers,
  } = useBestSellers();
  const {
    data: newArrivals = [],
    isLoading: newArrivalsLoading,
    isError: newArrivalsError = false,
    isFetching: newArrivalsFetching = false,
    refetch: refetchNewArrivals,
  } = useNewArrivals();
  const {
    data: roboticsKits = [],
    isLoading: roboticsLoading,
    isError: roboticsError = false,
    isFetching: roboticsFetching = false,
    refetch: refetchRobotics,
  } = useRoboticsAndKits();

  return (
    <main className="w-full overflow-x-clip pb-8">
      {/* 1. Compact Horizontal Category Navigation Bar */}
      <CategoryNavScroll />

      {/* 2. Storefront Primary Headline (Semantic H1, always visible) */}
      <section className="pt-3 sm:pt-4">
        <div className="container px-3 sm:px-4">
          <div className="flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1">
            <h1 className="font-heading text-lg sm:text-xl md:text-[1.375rem] font-semibold tracking-[-0.01em] text-foreground">
              IoT Components, Sensors &amp; Robotics Kits
            </h1>
            <p className="text-xs sm:text-sm text-muted-foreground max-w-prose">
              Genuine electronics hardware for makers, students, and engineers across India.
            </p>
          </div>
        </div>
      </section>

      {/* 3. Promotional Banner Carousel */}
      <PromoCarousel />

      {/* 4. Visual Category Tiles Grid */}
      <CategoryTiles />

      {/* 5. Trust & Support Perks Bar (wraps cleanly on mobile — zero clipping) */}
      <section aria-label="Store benefits" className="border-y border-border/70 bg-muted/40 py-3 sm:py-4 my-1">
        <div className="container px-3 sm:px-4">
          <div className="grid grid-cols-1 min-[400px]:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
            {trustFeatures.map((f) => (
              <div
                key={f.label}
                className="flex items-start sm:items-center gap-2.5 sm:gap-3 min-w-0"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                  <f.icon className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs sm:text-sm font-semibold leading-snug text-foreground">
                    {f.label}
                  </p>
                  <p className="text-xs text-muted-foreground leading-snug mt-0.5">
                    {f.desc}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 6. Product Showcase Sections */}
      <ProductShowcaseSection
        title="Featured Products"
        subtitle="Hand-picked components for your next IoT and electronics project"
        badge="Popular"
        icon={Sparkles}
        products={featured}
        isLoading={featuredLoading}
        isError={featuredError}
        isFetching={featuredFetching}
        onRetry={() => void refetchFeatured?.()}
        viewAllLink="/products"
      />

      <ProductShowcaseSection
        title="Best Sellers"
        subtitle="Popular modules, sensors, and boards for everyday builds"
        badge="Hot"
        icon={Flame}
        products={bestSellers}
        isLoading={bestSellersLoading}
        isError={bestSellersError}
        isFetching={bestSellersFetching}
        onRetry={() => void refetchBestSellers?.()}
        viewAllLink="/products"
      />

      <ProductShowcaseSection
        title="New Arrivals"
        subtitle="Freshly stocked microcontrollers, breakout boards, and parts"
        badge="Fresh"
        icon={Zap}
        products={newArrivals}
        isLoading={newArrivalsLoading}
        isError={newArrivalsError}
        isFetching={newArrivalsFetching}
        onRetry={() => void refetchNewArrivals?.()}
        viewAllLink="/products"
      />

      <ProductShowcaseSection
        title="Robotics & Starter Kits"
        subtitle="Motors, motor drivers, chassis, and starter kits for autonomous systems"
        badge="Build"
        icon={Bot}
        products={roboticsKits}
        isLoading={roboticsLoading}
        isError={roboticsError}
        isFetching={roboticsFetching}
        onRetry={() => void refetchRobotics?.()}
        viewAllLink="/products?category=robotics-kits"
      />

      {/* 7. Closing Discovery Banner */}
      <section className="pt-6 sm:pt-8 pb-2">
        <div className="container px-3 sm:px-4">
          <div className="rounded-xl sm:rounded-2xl border border-border/80 bg-card p-6 sm:p-10 text-center shadow-sm">
            <div className="max-w-xl mx-auto">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-[hsl(var(--primary-dark))] mb-3">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Volkitz Maker Store</span>
              </span>
              <h2 className="font-heading text-xl sm:text-2xl font-semibold tracking-[-0.01em] text-foreground">
                Ready to Build Your Next Project?
              </h2>
              <p className="mt-2 text-sm sm:text-base text-muted-foreground leading-relaxed">
                Built for engineers, students, and makers prototyping smart IoT hardware, robotics, and automation systems.
              </p>
              <div className="mt-5 flex flex-col sm:flex-row justify-center gap-2.5 sm:gap-3 max-w-xs sm:max-w-none mx-auto">
                <Button asChild size="default" className="text-sm font-semibold">
                  <Link to="/products" className="inline-flex items-center justify-center gap-1.5">
                    <span>Explore All Products</span>
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
                <Button asChild variant="outline" size="default" className="text-sm font-semibold">
                  <Link to="/products?category=development-boards">
                    Development Boards
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
};

export default Index;
