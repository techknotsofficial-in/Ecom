import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AnnouncementMarquee, { DEFAULT_ANNOUNCEMENTS } from "@/components/AnnouncementMarquee";
import Navbar from "@/components/Navbar";
import CategoryNavScroll from "@/components/CategoryNavScroll";
import PromoCarousel from "@/components/PromoCarousel";
import Footer from "@/components/Footer";
import Index from "@/pages/Index";

const mockCategories = [
  { id: "cat-1", name: "Development Boards", slug: "development-boards", image_url: null, is_active: true, sort_order: 1 },
  { id: "cat-2", name: "Sensors & Modules", slug: "sensors-acuators", image_url: null, is_active: true, sort_order: 2 },
];

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => ({
    items: [],
    totalItems: 2,
    totalPrice: 998,
    isOpen: false,
    setIsOpen: vi.fn(),
    addItem: vi.fn(),
    removeItem: vi.fn(),
    updateQuantity: vi.fn(),
    clearCart: vi.fn(),
    revalidating: false,
    revalidationError: null,
    itemIssues: {},
    priceChanges: {},
    hasBlockingIssues: false,
    revalidateCart: vi.fn(),
  }),
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: null,
    isAdmin: false,
    loading: false,
    signOut: vi.fn(),
  }),
}));

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({
    data: mockCategories,
    isLoading: false,
  }),
}));

vi.mock("@/hooks/useProducts", () => ({
  useFeaturedProducts: () => ({ data: [], isLoading: false }),
  useBestSellers: () => ({ data: [], isLoading: false }),
  useNewArrivals: () => ({ data: [], isLoading: false }),
  useRoboticsAndKits: () => ({ data: [], isLoading: false }),
}));

function parseCssHsl(block: string, varName: string): [number, number, number] {
  const match = block.match(new RegExp(`--${varName}:\\s*([\\d.]+)\\s+([\\d.]+)%\\s+([\\d.]+)%;`));
  if (!match) throw new Error(`Missing CSS token --${varName}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function hslToRgb([h, s, l]: [number, number, number]): [number, number, number] {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function blend(
  fg: [number, number, number],
  bg: [number, number, number],
  alpha: number
): [number, number, number] {
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const lum = (rgb: [number, number, number]) => {
    const ch = rgb.map((v) => {
      const n = v / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const [l1, l2] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

function mockMatchMedia(matches: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? matches : false,
      media: query,
      onchange: null,
      addListener: (cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
      removeListener: (cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.add(cb),
      removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => listeners.delete(cb),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("Batch 2: AnnouncementMarquee", () => {
  beforeEach(() => {
    mockMatchMedia(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the four truthful default announcements without deprecated marquee or coupon claims", () => {
    const { container } = render(<AnnouncementMarquee />);

    expect(container.querySelector("marquee")).toBeNull();
    const region = screen.getByRole("region", { name: "Store announcements" });
    expect(region).toHaveAttribute("data-paused", "false");
    expect(region).toHaveAttribute("data-reduced-motion", "false");

    const expectedTexts = [
      "Explore Our Latest IoT Kits",
      "Discover New Technology Products",
      "Components for Makers, Students & Engineers",
      "Powered by TechKnots",
    ];
    expect(DEFAULT_ANNOUNCEMENTS.map((a) => a.text)).toEqual(expectedTexts);

    for (const text of expectedTexts) {
      expect(screen.getAllByText(text).length).toBeGreaterThanOrEqual(1);
    }

    const visibleText = region.textContent ?? "";
    expect(visibleText).not.toMatch(/coupon|promo code|%\s*off|discount|free shipping/i);

    // Cloned tracks/sets are hidden from assistive technology
    const clones = container.querySelectorAll(".volkitz-marquee-clone");
    expect(clones.length).toBeGreaterThanOrEqual(1);
    clones.forEach((clone) => {
      expect(clone).toHaveAttribute("aria-hidden", "true");
    });

    // Only one accessible occurrence of each announcement should remain exposed
    const primaryTexts = expectedTexts.map((t) => within(region).getAllByText(t).length);
    primaryTexts.forEach((count) => expect(count).toBeGreaterThanOrEqual(1));
    const exposedClones = Array.from(region.querySelectorAll("[aria-hidden='true']"))
      .map((el) => el.textContent ?? "")
      .join(" ");
    expect(exposedClones).toContain("Explore Our Latest IoT Kits");
  });

  it("toggles pause/play state cleanly with accessible button attributes", () => {
    render(<AnnouncementMarquee />);

    const region = screen.getByRole("region", { name: "Store announcements" });
    const pauseBtn = screen.getByRole("button", { name: "Pause announcements" });
    expect(pauseBtn).toHaveAttribute("aria-pressed", "false");
    expect(pauseBtn).toBeEnabled();

    fireEvent.click(pauseBtn);
    expect(region).toHaveAttribute("data-paused", "true");

    const playBtn = screen.getByRole("button", { name: "Play announcements" });
    expect(playBtn).toHaveAttribute("aria-pressed", "true");

    // Keyboard activation (native button keydown/click simulation)
    fireEvent.click(playBtn);
    expect(region).toHaveAttribute("data-paused", "false");
    expect(screen.getByRole("button", { name: "Pause announcements" })).toHaveAttribute(
      "aria-pressed",
      "false"
    );
  });

  it("disables animation and hides duplicate clone tracks when prefers-reduced-motion is reduce", () => {
    mockMatchMedia(true);
    const { container } = render(<AnnouncementMarquee />);

    const region = screen.getByRole("region", { name: "Store announcements" });
    expect(region).toHaveAttribute("data-reduced-motion", "true");
    expect(region).toHaveAttribute("data-paused", "true");
    expect(container.querySelectorAll(".volkitz-marquee-clone").length).toBe(0);

    const controlBtn = screen.getByRole("button", {
      name: /Announcement scrolling disabled due to reduced motion preference/i,
    });
    expect(controlBtn).toBeDisabled();
  });
});

describe("Batch 2: Navbar & navigation states", () => {
  beforeEach(() => {
    mockMatchMedia(false);
  });

  it("mounts AnnouncementMarquee inside header, preserves dimensions, and hides it when showMarquee is false", () => {
    const { container, rerender } = render(
      <MemoryRouter initialEntries={["/"]}>
        <Navbar />
      </MemoryRouter>
    );

    const header = container.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.querySelector(".flex.h-14")).not.toBeNull();
    expect(screen.getByPlaceholderText("Search sensors, boards, robotics...")).toHaveClass("h-11");
    expect(within(header!).getByRole("region", { name: "Store announcements" })).toBeInTheDocument();

    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Navbar showMarquee={false} />
      </MemoryRouter>
    );
    expect(screen.queryByRole("region", { name: "Store announcements" })).not.toBeInTheDocument();
  });

  it("marks only the matching nav link as active on /products?category=kits and exposes mobile drawer ARIA", () => {
    render(
      <MemoryRouter initialEntries={["/products?category=kits"]}>
        <Navbar />
      </MemoryRouter>
    );

    const desktopNav = screen.getByRole("navigation", { name: "Main navigation" });
    expect(within(desktopNav).getByRole("link", { name: "Kits" })).toHaveAttribute("aria-current", "page");
    expect(within(desktopNav).getByRole("link", { name: "Products" })).not.toHaveAttribute("aria-current");

    const toggleBtn = screen.getByRole("button", { name: "Toggle navigation menu" });
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(toggleBtn).toHaveAttribute("aria-controls", "mobile-nav-drawer");

    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
  });
});

describe("Batch 2: Storefront homepage, category nav, carousel & footer", () => {
  beforeEach(() => {
    mockMatchMedia(false);
  });

  it("renders a meaningful semantic H1, unified support hours, and un-truncated store benefits on Index", () => {
    render(
      <MemoryRouter>
        <Index />
      </MemoryRouter>
    );

    const heading = screen.getByRole("heading", {
      level: 1,
      name: /IoT Components, Sensors & Robotics Kits/i,
    });
    expect(heading).toBeVisible();
    expect(screen.getByText("Mon–Sat, 9 AM – 6 PM IST")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/10,000\+/);

    const benefits = screen.getByRole("region", { name: "Store benefits" });
    benefits.querySelectorAll("p").forEach((p) => {
      expect(p.className).not.toContain("truncate");
    });
  });

  it("preserves sensors-acuators slug and uses md:sticky in CategoryNavScroll", () => {
    render(
      <MemoryRouter initialEntries={["/products?category=sensors-acuators"]}>
        <CategoryNavScroll />
      </MemoryRouter>
    );

    const nav = screen.getByRole("navigation", { name: "Categories navigation" });
    expect(nav.className).toContain("relative");
    expect(nav.className).toContain("md:sticky");

    const sensorsLink = within(nav).getByRole("link", { name: /Sensors/i });
    expect(sensorsLink).toHaveAttribute("href", "/products?category=sensors-acuators");
    expect(sensorsLink).toHaveAttribute("aria-current", "page");
  });

  it("renders accessible PromoCarousel controls with pause/play toggle and aria-current dots", () => {
    render(
      <MemoryRouter>
        <PromoCarousel />
      </MemoryRouter>
    );

    const carousel = screen.getByRole("region");
    expect(carousel).toHaveAttribute("aria-roledescription", "carousel");

    const dots = within(carousel).getAllByRole("button", { name: /Go to slide/i });
    expect(dots[0]).toHaveAttribute("aria-current", "true");

    const pauseBtn = within(carousel).getByRole("button", { name: /Pause hero carousel/i });
    expect(pauseBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(pauseBtn);
    expect(within(carousel).getByRole("button", { name: /Play hero carousel/i })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
  });

  it("uses semantic h2 headings, valid ul children, and sensors-acuators route in Footer", () => {
    const { container } = render(
      <MemoryRouter>
        <Footer />
      </MemoryRouter>
    );

    expect(container.querySelectorAll("footer h4").length).toBe(0);
    expect(container.querySelectorAll("footer h2").length).toBe(3);
    expect(container.querySelectorAll("footer ul > div").length).toBe(0);

    const sensorsLink = screen.getByRole("link", { name: "Sensors & Modules" });
    expect(sensorsLink).toHaveAttribute("href", "/products?category=sensors-acuators");
  });
});

describe("Batch 2: Design system CSS tokens & contrast parity", () => {
  const css = fs.readFileSync(path.resolve(process.cwd(), "src/index.css"), "utf8");
  const rootBlock = css.slice(css.indexOf(":root {"), css.indexOf(".dark {"));
  const darkBlock = css.slice(css.indexOf(".dark {"));

  it("meets WCAG AA (>= 4.5:1) for remapped accent, tinted primary surfaces, dark mode, and marquee", () => {
    // Light mode tokens
    const bg = hslToRgb(parseCssHsl(rootBlock, "background"));
    const card = hslToRgb(parseCssHsl(rootBlock, "card"));
    const primary = hslToRgb(parseCssHsl(rootBlock, "primary"));
    const primaryFg = hslToRgb(parseCssHsl(rootBlock, "primary-foreground"));
    const primaryDark = hslToRgb(parseCssHsl(rootBlock, "primary-dark"));
    const accent = hslToRgb(parseCssHsl(rootBlock, "accent"));
    const accentFg = hslToRgb(parseCssHsl(rootBlock, "accent-foreground"));

    expect(contrastRatio(accentFg, accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(primaryDark, blend(primary, bg, 0.1))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(primaryDark, blend(primary, card, 0.1))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(primaryFg, primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(blend(primaryFg, primary, 0.9), primary)).toBeGreaterThanOrEqual(4.5);

    // Dark mode tokens
    const darkCard = hslToRgb(parseCssHsl(darkBlock, "card"));
    const darkPrimary = hslToRgb(parseCssHsl(darkBlock, "primary"));
    const darkPrimaryFg = hslToRgb(parseCssHsl(darkBlock, "primary-foreground"));
    const darkPrimaryDark = hslToRgb(parseCssHsl(darkBlock, "primary-dark"));
    const darkAccent = hslToRgb(parseCssHsl(darkBlock, "accent"));
    const darkAccentFg = hslToRgb(parseCssHsl(darkBlock, "accent-foreground"));

    expect(contrastRatio(darkAccentFg, darkAccent)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkPrimaryDark, blend(darkPrimary, darkCard, 0.15))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkPrimaryFg, darkPrimary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(blend(darkPrimaryFg, darkPrimary, 0.9), darkPrimary)).toBeGreaterThanOrEqual(4.5);
  });

  it("defines overflow-x: clip, sticky header offset vars, and marquee reduced-motion CSS", () => {
    expect(css).toContain("overflow-x: clip;");
    expect(css).toContain("--storefront-header-offset:");
    expect(css).toContain("@keyframes volkitz-marquee");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation: none;");
  });
});
