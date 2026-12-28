import { Link, useSearchParams } from "react-router-dom";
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
  LayoutGrid,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

// Map category slugs to distinctive Lucide icons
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

const CategoryNavScroll = () => {
  const { data: categories = [], isLoading } = useCategories();
  const [searchParams] = useSearchParams();
  const currentCategory = searchParams.get("category");

  if (isLoading && categories.length === 0) {
    return (
      <div className="w-full bg-card border-b border-border/70 py-1.5 md:py-1">
        <div className="container flex gap-2.5 sm:gap-3 overflow-x-auto no-scrollbar px-3 sm:px-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="flex flex-col md:flex-row items-center gap-1 md:gap-1.5 shrink-0 min-w-[64px] md:min-w-0 animate-pulse">
              <div className="h-10 w-10 md:h-6 md:w-6 rounded-full bg-muted" />
              <div className="h-3 w-12 md:w-20 rounded bg-muted" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (categories.length === 0) return null;

  return (
    <nav
      aria-label="Categories navigation"
      className="relative md:sticky md:top-[var(--storefront-header-offset)] z-30 w-full bg-card/95 backdrop-blur-sm border-b border-border/70"
    >
      <div className="container px-2 sm:px-4">
        <div className="flex items-start md:items-center gap-1.5 sm:gap-2 overflow-x-auto no-scrollbar py-1.5 md:py-1.5 scroll-smooth overscroll-x-contain">
          {/* "All" Item */}
          <Link
            to="/products"
            aria-current={!currentCategory ? "page" : undefined}
            className={cn(
              "group flex flex-col md:flex-row items-center gap-1 md:gap-1.5 shrink-0 px-2 md:px-2.5 py-1 md:h-8 rounded-lg md:rounded-full transition-colors min-w-[62px] md:min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              !currentCategory
                ? "text-[hsl(var(--primary-dark))] md:bg-primary md:text-primary-foreground"
                : "text-muted-foreground hover:text-foreground md:hover:bg-muted"
            )}
          >
            <div
              className={cn(
                "flex h-10 w-10 md:h-auto md:w-auto items-center justify-center rounded-full md:rounded-none transition-colors shadow-sm md:shadow-none",
                !currentCategory
                  ? "bg-primary text-primary-foreground md:bg-transparent"
                  : "bg-muted text-muted-foreground group-hover:bg-primary/10 group-hover:text-[hsl(var(--primary-dark))] md:bg-transparent md:group-hover:bg-transparent"
              )}
            >
              <LayoutGrid className="h-5 w-5 md:h-3.5 md:w-3.5" aria-hidden="true" />
            </div>
            <span
              className={cn(
                "text-[11px] sm:text-xs font-medium text-center leading-tight whitespace-nowrap",
                !currentCategory && "font-semibold text-[hsl(var(--primary-dark))] md:text-primary-foreground"
              )}
            >
              All
            </span>
          </Link>

          {/* Database Categories */}
          {categories.map((cat) => {
            const Icon = categoryIconMap[cat.slug] || Package;
            const isActive = currentCategory === cat.slug;

            return (
              <Link
                key={cat.id}
                to={`/products?category=${cat.slug}`}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "group flex flex-col md:flex-row items-center gap-1 md:gap-1.5 shrink-0 px-1.5 md:px-2.5 py-1 md:h-8 rounded-lg md:rounded-full transition-colors min-w-[68px] md:min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isActive
                    ? "text-[hsl(var(--primary-dark))] md:bg-primary md:text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground md:hover:bg-muted"
                )}
              >
                <div
                  className={cn(
                    "flex h-10 w-10 md:h-auto md:w-auto items-center justify-center rounded-full md:rounded-none transition-colors shadow-sm md:shadow-none",
                    isActive
                      ? "bg-primary text-primary-foreground md:bg-transparent"
                      : "bg-muted text-muted-foreground group-hover:bg-primary/10 group-hover:text-[hsl(var(--primary-dark))] md:bg-transparent md:group-hover:bg-transparent"
                  )}
                >
                  <Icon className="h-5 w-5 md:h-3.5 md:w-3.5" aria-hidden="true" />
                </div>
                <span
                  className={cn(
                    "text-[11px] sm:text-xs font-medium text-center leading-tight line-clamp-2 md:line-clamp-none max-w-[78px] md:max-w-none md:whitespace-nowrap",
                    isActive && "font-semibold text-[hsl(var(--primary-dark))] md:text-primary-foreground"
                  )}
                  title={cat.name}
                >
                  <span className="md:hidden">{cat.name.replace(" & ", "/")}</span>
                  <span className="hidden md:inline">{cat.name}</span>
                </span>
              </Link>
            );
          })}
        </div>
      </div>
    </nav>
  );
};

export default CategoryNavScroll;
