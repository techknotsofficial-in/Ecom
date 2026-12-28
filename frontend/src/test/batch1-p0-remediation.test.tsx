import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Footer from "@/components/Footer";
import Hero from "@/components/Hero";
import ResetPassword from "@/pages/ResetPassword";
import Checkout from "@/pages/Checkout";
import Cart from "@/pages/Cart";
import { CartProvider, useCart } from "@/contexts/CartContext";
import {
  calculateCartTotal,
  parseStoredCart,
  reconcileCartWithProducts,
} from "@/lib/cart";
import { validateIndianPhone } from "@/lib/phone";
import type { Product } from "@/types/product";

const mockProductsIn = vi.fn();
const mockProfilesMaybeSingle = vi.fn();
const mockToast = vi.fn();
const mockUseAuth = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "products") {
        return {
          select: () => ({
            in: (...args: unknown[]) => mockProductsIn(...args),
          }),
        };
      }
      if (table === "profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => mockProfilesMaybeSingle(),
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: () => Promise.resolve({ data: [], error: null }),
        }),
      };
    },
    auth: {
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
      getSession: vi.fn().mockResolvedValue({ data: { session: null } }),
    },
  },
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => mockUseAuth(),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

const baseProduct: Product = {
  id: "prod-1",
  name: "ESP32 DevKit V1",
  slug: "esp32-devkit-v1",
  description: "Dual-core Wi-Fi & BLE board",
  price: 499,
  original_price: 599,
  category_id: "cat-1",
  image_url: "/esp32.png",
  images: null,
  badge: "new",
  rating: 4.5,
  reviews_count: 10,
  stock: 10,
  is_active: true,
  is_featured: true,
  specifications: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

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

function CartProbe() {
  const { items, totalPrice, hasBlockingIssues, itemIssues, revalidationError } = useCart();
  return (
    <div>
      <span data-testid="item-count">{items.length}</span>
      <span data-testid="total-price">{totalPrice}</span>
      <span data-testid="blocking">{String(hasBlockingIssues)}</span>
      <span data-testid="reval-error">{revalidationError ?? ""}</span>
      <span data-testid="issue-reasons">
        {Object.values(itemIssues).map((i) => i.reason).join(",")}
      </span>
    </div>
  );
}

describe("Batch 1 — P0-1 WCAG contrast design tokens", () => {
  it("meets WCAG AA (>= 4.5:1) for light and dark primary, muted, destructive, and badge tokens", () => {
    const cssPath = path.resolve(process.cwd(), "src/index.css");
    const css = fs.readFileSync(cssPath, "utf8");
    const rootBlock = css.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? "";
    const darkBlock = css.match(/\.dark\s*\{([\s\S]*?)\}/)?.[1] ?? "";

    const lightPrimary = hslToRgb(parseCssHsl(rootBlock, "primary"));
    const lightPrimaryFg = hslToRgb(parseCssHsl(rootBlock, "primary-foreground"));
    const lightBg = hslToRgb(parseCssHsl(rootBlock, "background"));
    const lightCard = hslToRgb(parseCssHsl(rootBlock, "card"));
    const lightMuted = hslToRgb(parseCssHsl(rootBlock, "muted"));
    const lightMutedFg = hslToRgb(parseCssHsl(rootBlock, "muted-foreground"));
    const lightDestructive = hslToRgb(parseCssHsl(rootBlock, "destructive"));
    const lightDestructiveFg = hslToRgb(parseCssHsl(rootBlock, "destructive-foreground"));
    const lightBadgeNew = hslToRgb(parseCssHsl(rootBlock, "badge-new"));
    const lightBadgeSale = hslToRgb(parseCssHsl(rootBlock, "badge-sale"));

    expect(contrastRatio(lightPrimaryFg, lightPrimary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightPrimary, lightCard)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightPrimary, lightBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightMutedFg, lightMuted)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightMutedFg, lightBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightDestructiveFg, lightDestructive)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio([255, 255, 255], lightBadgeNew)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio([255, 255, 255], lightBadgeSale)).toBeGreaterThanOrEqual(4.5);

    const darkPrimary = hslToRgb(parseCssHsl(darkBlock, "primary"));
    const darkPrimaryFg = hslToRgb(parseCssHsl(darkBlock, "primary-foreground"));
    const darkCard = hslToRgb(parseCssHsl(darkBlock, "card"));
    const darkMutedFg = hslToRgb(parseCssHsl(darkBlock, "muted-foreground"));
    const darkDestructive = hslToRgb(parseCssHsl(darkBlock, "destructive"));
    const darkDestructiveFg = hslToRgb(parseCssHsl(darkBlock, "destructive-foreground"));

    expect(contrastRatio(darkPrimaryFg, darkPrimary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkPrimary, darkCard)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkMutedFg, darkCard)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkDestructiveFg, darkDestructive)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("Batch 1 — P0-2 Checkout Indian phone validation & accessibility", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockUseAuth.mockReturnValue({
      user: { id: "user-1", email: "buyer@volkitz.in" },
      loading: false,
      isPasswordRecovery: false,
    });
    mockProfilesMaybeSingle.mockResolvedValue({ data: null, error: null });
    mockProductsIn.mockResolvedValue({ data: [baseProduct], error: null });
  });

  it("normalizes valid Indian phone formats and rejects malformed inputs", () => {
    expect(validateIndianPhone("9876543210")).toEqual({ valid: true, normalized: "9876543210" });
    expect(validateIndianPhone("98765 43210")).toEqual({ valid: true, normalized: "9876543210" });
    expect(validateIndianPhone("+91 98765 43210")).toEqual({ valid: true, normalized: "9876543210" });
    expect(validateIndianPhone("+919876543210")).toEqual({ valid: true, normalized: "9876543210" });
    expect(validateIndianPhone("91 9876543210")).toEqual({ valid: true, normalized: "9876543210" });
    expect(validateIndianPhone("09876543210")).toEqual({ valid: true, normalized: "9876543210" });

    expect(validateIndianPhone("").valid).toBe(false);
    expect(validateIndianPhone("   ").valid).toBe(false);
    expect(validateIndianPhone("98765").valid).toBe(false);
    expect(validateIndianPhone("+91 98765").valid).toBe(false);
    expect(validateIndianPhone("+1 555 123 4567").valid).toBe(false);
    expect(validateIndianPhone("98765abcde").valid).toBe(false);
    expect(validateIndianPhone("0000000000").valid).toBe(false);
    expect(validateIndianPhone("9876543210987").valid).toBe(false);
  });

  it("exposes accessible tel attributes and inline aria-invalid error without duplicate toast", async () => {
    window.localStorage.setItem(
      "cart",
      JSON.stringify([{ product: baseProduct, quantity: 1 }])
    );

    render(
      <MemoryRouter>
        <CartProvider>
          <Checkout />
        </CartProvider>
      </MemoryRouter>
    );

    const phoneInput = await screen.findByLabelText(/^Phone \*/i);
    expect(phoneInput).toHaveAttribute("type", "tel");
    expect(phoneInput).toHaveAttribute("autocomplete", "tel");
    expect(phoneInput).toHaveAttribute("aria-invalid", "false");

    fireEvent.change(screen.getByLabelText(/Full Name/i), { target: { value: "Ravi Kumar" } });
    fireEvent.change(screen.getByLabelText(/Full Address/i), { target: { value: "10 Anna Salai" } });
    fireEvent.change(screen.getByLabelText(/City/i), { target: { value: "Chennai" } });
    fireEvent.change(screen.getByLabelText(/State/i), { target: { value: "Tamil Nadu" } });
    fireEvent.change(screen.getByLabelText(/Pincode/i), { target: { value: "600001" } });

    // Invalid phone shows inline accessible error and no duplicate toast
    fireEvent.change(phoneInput, { target: { value: "+91 12345" } });
    fireEvent.blur(phoneInput);

    expect(phoneInput).toHaveAttribute("aria-invalid", "true");
    expect(phoneInput).toHaveAttribute("aria-describedby", "checkout-phone-error");
    expect(screen.getByRole("alert")).toHaveTextContent(/valid 10-digit Indian phone number/i);

    fireEvent.click(screen.getByRole("button", { name: /Place Order/i }));
    expect(mockToast).not.toHaveBeenCalled();

    // Valid +91 formatted number clears inline error immediately
    fireEvent.change(phoneInput, { target: { value: "+91 98765 43210" } });
    expect(phoneInput).toHaveAttribute("aria-invalid", "false");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("Batch 1 — P0-3 Footer sensors category link", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockUseAuth.mockReturnValue({
      user: null,
      loading: false,
      isPasswordRecovery: false,
    });
  });

  it("links Sensors & Modules to the existing sensors-acuators slug", () => {
    render(
      <MemoryRouter>
        <CartProvider>
          <Footer />
        </CartProvider>
      </MemoryRouter>
    );

    const link = screen.getByRole("link", { name: /Sensors & Modules/i });
    expect(link).toHaveAttribute("href", "/products?category=sensors-acuators");
  });
});

describe("Batch 1 — P0-4 ResetPassword styling remediation", () => {
  it("renders valid card/brand styling without broken legacy classes", () => {
    mockUseAuth.mockReturnValue({
      user: { id: "rec-1", email: "user@volkitz.in" },
      loading: false,
      isPasswordRecovery: true,
      updatePassword: vi.fn(),
    });

    const { container } = render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    expect(container.querySelector("main")).not.toBeNull();
    expect(container.innerHTML).not.toContain("bg-grid");
    expect(container.innerHTML).not.toContain("glass-strong");
    expect(container.innerHTML).not.toContain("glow-cyan-sm");
    expect(container.querySelector(".bg-card")).not.toBeNull();
    expect(screen.getByText("kitz")).toBeInTheDocument();
    expect(screen.queryByText("ITZ")).not.toBeInTheDocument();
  });
});

describe("Batch 1 — P0-5 CartContext safe parsing & stale snapshot revalidation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockUseAuth.mockReturnValue({
      user: { id: "user-1", email: "buyer@volkitz.in" },
      loading: false,
      isPasswordRecovery: false,
    });
    mockProfilesMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  it("handles malformed JSON and unexpected localStorage structures safely", () => {
    expect(parseStoredCart("{bad json")).toEqual({ items: [], hadInvalidData: true });
    expect(parseStoredCart(JSON.stringify({ not: "an array" }))).toEqual({
      items: [],
      hadInvalidData: true,
    });
    expect(parseStoredCart(JSON.stringify("hello"))).toEqual({
      items: [],
      hadInvalidData: true,
    });
    expect(
      parseStoredCart(
        JSON.stringify([
          null,
          { product: { id: "x", name: "Bad", slug: "bad", price: -10, stock: 5 }, quantity: 1 },
          { product: baseProduct, quantity: 0 },
          { product: baseProduct, quantity: 1.5 },
          { product: baseProduct, quantity: 2 },
          { product: baseProduct, quantity: 1 },
        ])
      )
    ).toEqual({
      items: [{ product: baseProduct, quantity: 3 }],
      hadInvalidData: true,
    });
  });

  it("does not crash CartProvider when localStorage has corrupted JSON", () => {
    window.localStorage.setItem("cart", "{not-valid-json");

    render(
      <MemoryRouter>
        <CartProvider>
          <CartProbe />
        </CartProvider>
      </MemoryRouter>
    );

    expect(screen.getByTestId("item-count")).toHaveTextContent("0");
    expect(screen.getByTestId("total-price")).toHaveTextContent("0");
    expect(screen.getByTestId("blocking")).toHaveTextContent("false");
  });

  it("reconciles stale price, inactive product, and insufficient stock", () => {
    const staleItems = [
      { product: { ...baseProduct, id: "p-price", price: 100, stock: 5 }, quantity: 2 },
      { product: { ...baseProduct, id: "p-inactive", price: 250, stock: 5 }, quantity: 1 },
      { product: { ...baseProduct, id: "p-low", price: 300, stock: 10 }, quantity: 4 },
      { product: { ...baseProduct, id: "p-missing", price: 150, stock: 5 }, quantity: 1 },
    ];

    const latest: Product[] = [
      { ...baseProduct, id: "p-price", price: 180, stock: 5, is_active: true },
      { ...baseProduct, id: "p-inactive", price: 250, stock: 5, is_active: false },
      { ...baseProduct, id: "p-low", price: 300, stock: 2, is_active: true },
    ];

    const res = reconcileCartWithProducts(staleItems, latest);

    expect(res.priceChanges["p-price"]).toEqual({ previousPrice: 100, currentPrice: 180 });
    expect(res.itemIssues["p-inactive"]?.reason).toBe("inactive");
    expect(res.itemIssues["p-low"]?.reason).toBe("insufficient_stock");
    expect(res.itemIssues["p-missing"]?.reason).toBe("unavailable");

    // Excludes inactive + unavailable items, uses updated server price (180*2 + 300*4 = 1560)
    expect(calculateCartTotal(res.items, res.itemIssues)).toBe(1560);
  });

  it("updates cart totals from latest server price and blocks checkout on inactive/insufficient stock", async () => {
    window.localStorage.setItem(
      "cart",
      JSON.stringify([{ product: { ...baseProduct, price: 499, stock: 10 }, quantity: 3 }])
    );

    mockProductsIn.mockResolvedValueOnce({
      data: [{ ...baseProduct, price: 650, stock: 2, is_active: true }],
      error: null,
    });

    render(
      <MemoryRouter>
        <CartProvider>
          <Cart />
        </CartProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/Price updated from ₹499 to ₹650/i)).toBeInTheDocument();
      expect(screen.getByText(/Only 2 in stock/i)).toBeInTheDocument();
    });
    expect(mockProductsIn).toHaveBeenCalledTimes(1);

    // Latest server price total: 650 * 3 = 1,950
    expect(screen.getAllByText(/₹1,950/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Resolve Cart Issues to Checkout/i })).toBeDisabled();

    // Reducing quantity to available stock clears blocking issue
    fireEvent.click(screen.getByLabelText(/Decrease quantity of ESP32 DevKit V1/i));

    await waitFor(() => {
      expect(screen.queryByText(/Only 2 in stock/i)).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: /Proceed to Checkout/i })).toHaveAttribute("href", "/checkout");
    });
  });

  it("blocks Checkout Place Order when live product is inactive", async () => {
    window.localStorage.setItem(
      "cart",
      JSON.stringify([{ product: { ...baseProduct, is_active: true }, quantity: 1 }])
    );

    mockProductsIn.mockResolvedValueOnce({
      data: [{ ...baseProduct, is_active: false }],
      error: null,
    });

    render(
      <MemoryRouter>
        <CartProvider>
          <Checkout />
        </CartProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText(/Update your cart before placing this order/i)).toBeInTheDocument();
    });
    expect(mockProductsIn).toHaveBeenCalledTimes(1);

    expect(screen.getByRole("button", { name: /Place Order/i })).toBeDisabled();
  });
});

describe("Batch 1 — P0-6 Truthful promotional copy (no unverified discounts/coupons)", () => {
  it("removes the unverified 30% Off claim from Hero", () => {
    render(
      <MemoryRouter>
        <Hero />
      </MemoryRouter>
    );

    expect(screen.queryByText(/30% off/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/coupon/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Explore Our Latest IoT Kits/i)).toBeInTheDocument();
  });
});
