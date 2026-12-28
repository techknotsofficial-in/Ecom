import { useEffect, useState } from "react";
import { Cpu, Package, Pause, Play, Wrench, Zap, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface AnnouncementItem {
  id: string;
  text: string;
  icon: LucideIcon;
  subtle?: boolean;
}

export const DEFAULT_ANNOUNCEMENTS: AnnouncementItem[] = [
  {
    id: "iot-kits",
    text: "Explore Our Latest IoT Kits",
    icon: Package,
  },
  {
    id: "tech-products",
    text: "Discover New Technology Products",
    icon: Cpu,
  },
  {
    id: "makers-students-engineers",
    text: "Components for Makers, Students & Engineers",
    icon: Wrench,
  },
  {
    id: "powered-by-techknots",
    text: "Powered by TechKnots",
    icon: Zap,
    subtle: true,
  },
];

interface AnnouncementMarqueeProps {
  items?: AnnouncementItem[];
  className?: string;
}

function getPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const AnnouncementMarquee = ({
  items = DEFAULT_ANNOUNCEMENTS,
  className,
}: AnnouncementMarqueeProps) => {
  const [isPaused, setIsPaused] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(getPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const handleChange = (event: MediaQueryListEvent) => {
      setPrefersReducedMotion(event.matches);
    };
    setPrefersReducedMotion(mediaQuery.matches);

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      return () => mediaQuery.removeEventListener("change", handleChange);
    }
    mediaQuery.addListener(handleChange);
    return () => mediaQuery.removeListener(handleChange);
  }, []);

  if (items.length === 0) return null;

  const renderMessageSet = (keyPrefix: string, ariaHidden?: boolean) => (
    <div
      key={keyPrefix}
      aria-hidden={ariaHidden || undefined}
      className={cn("flex shrink-0 items-center", ariaHidden && "volkitz-marquee-clone")}
    >
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <div key={`${keyPrefix}-${item.id}`} className="flex shrink-0 items-center">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 whitespace-nowrap px-4 sm:px-5 text-xs leading-none tracking-wide",
                item.subtle
                  ? "font-normal text-primary-foreground/90"
                  : "font-medium text-primary-foreground"
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0 opacity-90" aria-hidden="true" />
              <span>{item.text}</span>
            </span>
            <span
              aria-hidden="true"
              className="h-3 w-px shrink-0 bg-primary-foreground/30"
            />
          </div>
        );
      })}
    </div>
  );

  const effectivelyPaused = isPaused || prefersReducedMotion;

  return (
    <div
      role="region"
      aria-label="Store announcements"
      data-paused={effectivelyPaused ? "true" : "false"}
      data-reduced-motion={prefersReducedMotion ? "true" : "false"}
      className={cn(
        "volkitz-marquee-region relative w-full border-t border-primary-foreground/15 bg-primary text-primary-foreground",
        className
      )}
    >
      <div className="flex h-10 md:h-8 w-full items-center overflow-x-clip">
        <div
          className={cn(
            "volkitz-marquee-viewport flex-1 min-w-0 overflow-hidden",
            prefersReducedMotion && "overflow-x-auto no-scrollbar"
          )}
        >
          <div className="flex w-max items-center">
            {/* First track: primary accessible set + visual spacer repeat for ultrawide screens */}
            <div className="volkitz-marquee-track">
              {renderMessageSet("primary", false)}
              {!prefersReducedMotion && renderMessageSet("primary-repeat", true)}
            </div>
            {/* Second cloned track for seamless infinite CSS looping */}
            {!prefersReducedMotion && (
              <div className="volkitz-marquee-track volkitz-marquee-clone" aria-hidden="true">
                {renderMessageSet("clone-a", true)}
                {renderMessageSet("clone-b", true)}
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setIsPaused((prev) => !prev)}
          disabled={prefersReducedMotion}
          aria-pressed={isPaused}
          aria-label={
            prefersReducedMotion
              ? "Announcement scrolling disabled due to reduced motion preference"
              : isPaused
                ? "Play announcements"
                : "Pause announcements"
          }
          title={
            prefersReducedMotion
              ? "Motion reduced by system preference"
              : isPaused
                ? "Play announcements"
                : "Pause announcements"
          }
          className="flex h-10 w-10 md:h-8 md:w-8 shrink-0 items-center justify-center border-l border-primary-foreground/20 bg-primary text-primary-foreground transition-colors hover:bg-[hsl(var(--primary-dark))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-foreground disabled:cursor-default disabled:opacity-70"
        >
          {effectivelyPaused ? (
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Pause className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
};

export default AnnouncementMarquee;
