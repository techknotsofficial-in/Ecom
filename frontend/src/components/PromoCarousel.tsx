import { useState, useEffect, useRef, useCallback } from "react";
import { Link } from "react-router-dom";
import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import {
  ArrowRight,
  BatteryCharging,
  Bot,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Pause,
  Play,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import heroBg from "@/assets/hero-bg.jpg";

interface BannerSlide {
  id: string;
  badge: string;
  title: string;
  subtitle: string;
  ctaText: string;
  ctaLink: string;
  bgType: "image" | "gradient";
  bgImage?: string;
  gradientClass?: string;
  icon: typeof Cpu;
}

const slides: BannerSlide[] = [
  {
    id: "hardware",
    badge: "Hardware Catalog",
    title: "Next-Gen IoT Hardware & Dev Boards",
    subtitle: "ESP32 boards, microcontrollers, and precision sensors ready for prototyping.",
    ctaText: "Shop Components",
    ctaLink: "/products",
    bgType: "image",
    bgImage: heroBg,
    icon: Cpu,
  },
  {
    id: "robotics",
    badge: "Robotics & Motors",
    title: "Build Autonomous Robotics Kits",
    subtitle: "Gear motors, L298N drivers, chassis kits, and sensors for maker builds.",
    ctaText: "Explore Robotics",
    ctaLink: "/products?category=robotics-kits",
    bgType: "gradient",
    gradientClass: "from-slate-950 via-teal-950 to-slate-900",
    icon: Bot,
  },
  {
    id: "power",
    badge: "Power & Prototyping",
    title: "Reliable Power & Prototyping Essentials",
    subtitle: "Li-ion chargers, solar panels, breadboards, and bench accessories.",
    ctaText: "Shop Power & Tools",
    ctaLink: "/products?category=power-supply-batteries",
    bgType: "gradient",
    gradientClass: "from-slate-950 via-emerald-950 to-slate-900",
    icon: BatteryCharging,
  },
];

const PromoCarousel = () => {
  const prefersReducedMotion = useReducedMotion();
  const [currentIndex, setCurrentIndex] = useState(0);
  const [isUserPaused, setIsUserPaused] = useState(false);
  const [isHoverOrFocusPaused, setIsHoverOrFocusPaused] = useState(false);
  const touchStartX = useRef<number | null>(null);

  const isPaused = isUserPaused || isHoverOrFocusPaused || Boolean(prefersReducedMotion);

  const nextSlide = useCallback(() => {
    setCurrentIndex((prev) => (prev + 1) % slides.length);
  }, []);

  const prevSlide = useCallback(() => {
    setCurrentIndex((prev) => (prev - 1 + slides.length) % slides.length);
  }, []);

  useEffect(() => {
    if (isPaused) return;
    const interval = setInterval(nextSlide, 5500);
    return () => clearInterval(interval);
  }, [nextSlide, isPaused]);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
    setIsHoverOrFocusPaused(true);
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const touchEndX = e.changedTouches[0].clientX;
    const diff = touchStartX.current - touchEndX;

    if (Math.abs(diff) > 40) {
      if (diff > 0) {
        nextSlide();
      } else {
        prevSlide();
      }
    }
    touchStartX.current = null;
    setIsHoverOrFocusPaused(false);
  };

  const handleBlurCapture = (e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsHoverOrFocusPaused(false);
    }
  };

  const currentSlide = slides[currentIndex];
  const IconComponent = currentSlide.icon;

  return (
    <section className="w-full py-2.5 sm:py-3">
      <div className="container px-3 sm:px-4">
        <div
          role="region"
          aria-roledescription="carousel"
          aria-label="Featured Volkitz collections"
          className="relative w-full overflow-hidden rounded-xl sm:rounded-2xl border border-border/80 bg-slate-950 shadow-sm min-h-[212px] sm:min-h-[248px] md:min-h-[272px] lg:min-h-[300px]"
          onMouseEnter={() => setIsHoverOrFocusPaused(true)}
          onMouseLeave={() => setIsHoverOrFocusPaused(false)}
          onFocusCapture={() => setIsHoverOrFocusPaused(true)}
          onBlurCapture={handleBlurCapture}
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          {/* Slides */}
          <AnimatePresence mode="wait">
            <motion.div
              key={currentSlide.id}
              initial={prefersReducedMotion ? false : { opacity: 0, x: 12 }}
              animate={{ opacity: 1, x: 0 }}
              exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: -12 }}
              transition={{ duration: prefersReducedMotion ? 0 : 0.3 }}
              className="absolute inset-0 flex flex-col justify-center px-4 pb-12 pt-5 sm:px-14 sm:py-8 md:px-16"
            >
              {/* Background */}
              {currentSlide.bgType === "image" && currentSlide.bgImage ? (
                <div className="absolute inset-0 z-0">
                  <img
                    src={currentSlide.bgImage}
                    alt=""
                    aria-hidden="true"
                    className="h-full w-full object-cover"
                  />
                  <div className="absolute inset-0 bg-gradient-to-r from-slate-950/95 via-slate-950/80 to-slate-950/45" />
                </div>
              ) : (
                <div
                  className={`absolute inset-0 z-0 bg-gradient-to-r ${currentSlide.gradientClass}`}
                />
              )}

              {/* Subtle Decorative Icon */}
              <div
                aria-hidden="true"
                className="absolute right-4 sm:right-12 top-1/2 -translate-y-1/2 opacity-[0.08] sm:opacity-15 pointer-events-none text-primary-light"
              >
                <IconComponent className="h-28 w-28 sm:h-44 sm:w-44" />
              </div>

              {/* Content */}
              <div className="relative z-10 max-w-xl text-white">
                <div className="inline-flex items-center gap-1.5 rounded-full bg-white/10 border border-white/20 px-2.5 py-0.5 text-[11px] sm:text-xs font-medium text-primary-light mb-2 backdrop-blur-sm">
                  <IconComponent className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{currentSlide.badge}</span>
                </div>

                <h2 className="font-heading text-lg sm:text-2xl lg:text-[2rem] font-bold leading-snug tracking-[-0.015em] text-white">
                  {currentSlide.title}
                </h2>

                <p className="mt-1.5 text-xs sm:text-sm md:text-base text-white/85 leading-relaxed max-w-md">
                  {currentSlide.subtitle}
                </p>

                <div className="mt-3 sm:mt-4">
                  <Button
                    asChild
                    size="sm"
                    className="h-10 px-4 text-xs sm:text-sm font-semibold bg-primary text-primary-foreground hover:bg-[hsl(var(--primary-dark))] shadow-sm"
                  >
                    <Link to={currentSlide.ctaLink} className="inline-flex items-center gap-1.5">
                      <span>{currentSlide.ctaText}</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Link>
                  </Button>
                </div>
              </div>
            </motion.div>
          </AnimatePresence>

          {/* Desktop Arrow Controls */}
          <button
            type="button"
            onClick={prevSlide}
            aria-label="Previous slide"
            className="hidden sm:flex absolute left-3 top-1/2 -translate-y-1/2 z-20 h-9 w-9 md:h-10 md:w-10 items-center justify-center rounded-full bg-slate-950/60 text-white border border-white/15 backdrop-blur-sm hover:bg-slate-950/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white transition-colors"
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={nextSlide}
            aria-label="Next slide"
            className="hidden sm:flex absolute right-3 top-1/2 -translate-y-1/2 z-20 h-9 w-9 md:h-10 md:w-10 items-center justify-center rounded-full bg-slate-950/60 text-white border border-white/15 backdrop-blur-sm hover:bg-slate-950/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white transition-colors"
          >
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </button>

          {/* Bottom Controls: Pagination Dots + Pause/Play */}
          <div className="absolute bottom-0.5 sm:bottom-1.5 left-1/2 -translate-x-1/2 z-20 flex items-center gap-0.5">
            {slides.map((slide, idx) => (
              <button
                key={slide.id}
                type="button"
                onClick={() => setCurrentIndex(idx)}
                aria-label={`Go to slide ${idx + 1}: ${slide.title}`}
                aria-current={idx === currentIndex ? "true" : undefined}
                className="flex min-h-[40px] min-w-[36px] sm:min-w-[40px] items-center justify-center px-1.5 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <span
                  aria-hidden="true"
                  className={`block h-1.5 rounded-full transition-all ${
                    idx === currentIndex
                      ? "w-6 bg-primary-light"
                      : "w-1.5 bg-white/55 hover:bg-white/85"
                  }`}
                />
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setIsUserPaused((prev) => !prev)}
            disabled={Boolean(prefersReducedMotion)}
            aria-pressed={isUserPaused}
            aria-label={
              prefersReducedMotion
                ? "Carousel auto-rotation disabled due to reduced motion preference"
                : isUserPaused
                  ? "Play hero carousel"
                  : "Pause hero carousel"
            }
            className="absolute bottom-0.5 right-2 sm:bottom-1.5 sm:right-3 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-slate-950/60 text-white border border-white/15 backdrop-blur-sm hover:bg-slate-950/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-60 disabled:cursor-default transition-colors"
          >
            {isUserPaused || prefersReducedMotion ? (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </section>
  );
};

export default PromoCarousel;
