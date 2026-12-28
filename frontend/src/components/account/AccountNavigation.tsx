import { useEffect, useRef } from "react";
import {
  LayoutGrid,
  User,
  MapPin,
  ShoppingBag,
  Shield,
  LogOut,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { ACCOUNT_SECTIONS, type AccountSectionId } from "./types";

const SECTION_ICONS: Record<AccountSectionId, LucideIcon> = {
  overview: LayoutGrid,
  profile: User,
  address: MapPin,
  orders: ShoppingBag,
  security: Shield,
};

interface AccountNavigationProps {
  activeSection: AccountSectionId;
  onSelectSection: (section: AccountSectionId) => void;
  orderCount: number;
  onSignOut: () => void;
  signingOut: boolean;
}

const AccountNavigation = ({
  activeSection,
  onSelectSection,
  orderCount,
  onSignOut,
  signingOut,
}: AccountNavigationProps) => {
  const mobileNavRef = useRef<HTMLElement | null>(null);
  const mobileTabRefs = useRef<Partial<Record<AccountSectionId, HTMLButtonElement | null>>>({});

  useEffect(() => {
    const activeBtn = mobileTabRefs.current[activeSection];
    if (!activeBtn || !mobileNavRef.current) return;
    if (mobileNavRef.current.offsetParent === null) return;
    if (typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView({ behavior: "auto", block: "nearest", inline: "center" });
    }
  }, [activeSection]);

  return (
    <>
      {/* Mobile & Tablet Horizontal Navigation */}
      <nav
        ref={mobileNavRef}
        aria-label="Account sections"
        className="lg:hidden flex items-center gap-1.5 overflow-x-auto no-scrollbar scroll-px-3 px-1 pb-1"
      >
        {ACCOUNT_SECTIONS.map((section) => {
          const Icon = SECTION_ICONS[section.id];
          const isActive = activeSection === section.id;
          return (
            <button
              key={section.id}
              ref={(el) => {
                mobileTabRefs.current[section.id] = el;
              }}
              type="button"
              onClick={() => onSelectSection(section.id)}
              onFocus={(e) => {
                if (typeof e.currentTarget.scrollIntoView === "function") {
                  e.currentTarget.scrollIntoView({
                    behavior: "auto",
                    block: "nearest",
                    inline: "nearest",
                  });
                }
              }}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "inline-flex h-10 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 sm:px-3 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                isActive
                  ? "border-primary bg-primary text-primary-foreground shadow-sm"
                  : "border-border/80 bg-card text-muted-foreground hover:bg-muted hover:text-foreground"
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{section.shortLabel}</span>
              {section.id === "orders" && orderCount > 0 && (
                <span
                  className={cn(
                    "ml-0.5 rounded-full px-1.5 py-0.5 text-[11px] font-semibold leading-none tabular-nums",
                    isActive
                      ? "bg-primary-foreground/20 text-primary-foreground"
                      : "bg-muted text-foreground"
                  )}
                >
                  {orderCount}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Desktop Sticky Sidebar Navigation */}
      <aside className="hidden lg:block lg:w-60 lg:shrink-0 lg:sticky lg:top-[calc(var(--storefront-header-offset)+1.5rem)]">
        <nav
          aria-label="Account navigation"
          className="rounded-2xl border border-border/90 bg-card p-2.5 shadow-sm"
        >
          <ul className="space-y-1">
            {ACCOUNT_SECTIONS.map((section) => {
              const Icon = SECTION_ICONS[section.id];
              const isActive = activeSection === section.id;
              return (
                <li key={section.id}>
                  <button
                    type="button"
                    onClick={() => onSelectSection(section.id)}
                    aria-current={isActive ? "page" : undefined}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
                      isActive
                        ? "bg-primary/10 text-[hsl(var(--primary-dark))] font-semibold"
                        : "text-muted-foreground hover:bg-muted/80 hover:text-foreground"
                    )}
                  >
                    <Icon
                      className={cn(
                        "h-4 w-4 shrink-0",
                        isActive ? "text-[hsl(var(--primary-dark))]" : "text-muted-foreground"
                      )}
                      aria-hidden="true"
                    />
                    <span className="flex-1 truncate">{section.label}</span>
                    {section.id === "orders" && orderCount > 0 && (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold leading-none tabular-nums text-foreground">
                        {orderCount}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="mt-2.5 border-t border-border/70 pt-2.5">
            <button
              type="button"
              onClick={onSignOut}
              disabled={signingOut}
              className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-left text-sm font-medium text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 disabled:opacity-60"
            >
              <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{signingOut ? "Signing out..." : "Sign Out"}</span>
            </button>
          </div>
        </nav>
      </aside>
    </>
  );
};

export default AccountNavigation;
