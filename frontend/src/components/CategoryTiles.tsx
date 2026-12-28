import { Link } from "react-router-dom";
import { useCategories } from "@/hooks/useCategories";
import {
  Activity,
  Cpu,
  Package,
  Bot,
  Layers,
  Tv,
  BatteryCharging,
  Camera,
  Cog,
  HardDrive,
  Sparkles,
  ArrowRight,
  type LucideIcon,
} from "lucide-react";
import { Skeleton } from "@/components/ui/skeleton";

const categoryIconMap: Record<string, LucideIcon> = {
  "development-boards": Cpu,
  "sensors-acuators": Activity,
  "robotics-kits": Bot,
  "iot-starter-kits": Package,
  "motors-pumps": Cog,
  "motor-drivers": Cpu,
  display: Tv,
  "power-supply-batteries": BatteryCharging,
  "modules-storage": HardDrive,
  "prototyping-accessories": Layers,
  "camera-modules": Camera,
  "electronic-components": Sparkles,
};

const CategoryTiles = () => {
  const { data: categories = [], isLoading } = useCategories();

  if (isLoading && categories.length === 0) {
    return (
      <section className="py-3 sm:py-4 md:hidden">
        <div className="container px-3 sm:px-4">
          <div className="grid grid-cols-2 min-[380px]:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-2 sm:gap-3">
            {Array.from({ length: 8 }).map((_, i) => (
              <Skeleton key={i} className="h-20 sm:h-24 rounded-xl" />
            ))}
          </div>
        </div>
      </section>
    );
  }

  if (categories.length === 0) return null;

  // Display top categories up to 8 (2 rows of 4 on mobile, 1 row of 8 on desktop)
  const displayCategories = categories.slice(0, 8);

  return (
    <section className="py-3 sm:py-4 md:hidden">
      <div className="container px-3 sm:px-4">
        {/* Section Header */}
        <div className="flex items-end justify-between gap-2 mb-2.5 sm:mb-3">
          <div>
            <h2 className="text-base sm:text-lg font-heading font-semibold tracking-[-0.01em] text-foreground">
              Shop by Category
            </h2>
            <p className="text-xs text-muted-foreground hidden sm:block">
              Core hardware, boards, sensors, and maker essentials
            </p>
          </div>
          <Link
            to="/products"
            className="text-xs font-semibold text-primary hover:underline inline-flex items-center gap-1 shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>View All</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        {/* Category Tiles Grid: 2-col readable horizontal tiles on mobile, 4-col on larger phones/tablets */}
        <div className="grid grid-cols-2 min-[560px]:grid-cols-4 gap-2 sm:gap-2.5">
          {displayCategories.map((cat) => {
            const Icon = categoryIconMap[cat.slug] || Package;

            return (
              <Link
                key={cat.id}
                to={`/products?category=${cat.slug}`}
                className="group flex min-w-0 min-h-[52px] flex-row min-[560px]:flex-col items-center justify-start gap-2.5 min-[560px]:gap-1.5 rounded-xl border border-border/80 bg-card p-2.5 text-left min-[560px]:text-center transition-all duration-200 hover:border-primary/40 hover:shadow-sm active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {/* Sage/Slate Icon Container */}
                <div className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-lg bg-secondary text-[hsl(var(--primary-dark))] transition-colors duration-200 group-hover:bg-primary group-hover:text-primary-foreground">
                  <Icon className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
                </div>

                {/* Category Label */}
                <span className="min-w-0 flex-1 min-[560px]:flex-none min-[560px]:w-full text-xs font-medium text-foreground leading-snug line-clamp-2 break-words">
                  {cat.name}
                </span>
              </Link>
            );
          })}
        </div>
      </div>
    </section>
  );
};

export default CategoryTiles;
