import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { CartProvider, useCart } from "@/contexts/CartContext";
import CartSheet from "@/components/CartSheet";
import ProductCard from "@/components/ProductCard";
import ProductDetail from "@/pages/ProductDetail";
import Products from "@/pages/Products";
import Cart from "@/pages/Cart";
import Index from "@/pages/Index";
import {
  useFeaturedProducts,
  useProductBySlug,
  useRoboticsAndKits,
} from "@/hooks/useProducts";
import { clampPage, parsePageParam } from "@/lib/pagination";
import {
  handleProductImageError,
  PRODUCT_IMAGE_PLACEHOLDER,
} from "@/lib/imageFallback";
import type { Product } from "@/types/product";

const mockToast = vi.fn();
const mockSupabaseFrom = vi.fn();

const mockUseProducts = vi.fn();
const mockUseCategories = vi.fn();
const mockUseProductBySlug = vi.fn();
const mockUseFeaturedProducts = vi.fn();
const mockUseBestSellers = vi.fn();
const mockUseNewArrivals = vi.fn();
const mockUseRoboticsAndKits = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (...args: unknown[]) => mockSupabaseFrom(...args),
  },
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

const actualHooksRef = vi.hoisted(() => ({
  useProductBySlug: undefined as typeof useProductBySlug | undefined,
  useFeaturedProducts: undefined as typeof useFeaturedProducts | undefined,
  useRoboticsAndKits: undefined as typeof useRoboticsAndKits | undefined,
}));

vi.mock("@/hooks/useProducts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useProducts")>();
  actualHooksRef.useProductBySlug = actual.useProductBySlug;
  actualHooksRef.useFeaturedProducts = actual.useFeaturedProducts;
  actualHooksRef.useRoboticsAndKits = actual.useRoboticsAndKits;
  return {
    ...actual,
    useProducts: (...args: unknown[]) => mockUseProducts(...args),
    useProductBySlug: (...args: Parameters<typeof useProductBySlug>) =>
      mockUseProductBySlug(...args),
    useFeaturedProducts: (...args: unknown[]) => mockUseFeaturedProducts(...args),
    useBestSellers: (...args: unknown[]) => mockUseBestSellers(...args),
    useNewArrivals: (...args: unknown[]) => mockUseNewArrivals(...args),
    useRoboticsAndKits: (...args: unknown[]) => mockUseRoboticsAndKits(...args),
  };
});

vi.mock("@/hooks/useCategories", () => ({
  useCategories: (...args: unknown[]) => mockUseCategories(...args),
}));

const activeProduct: Product = {
  id: "prod-active-1",
  name: "ESP32 DevKit V1",
  slug: "esp32-devkit-v1",
  description: "Dual-core Wi-Fi & Bluetooth board",
  price: 499,
  original_price: 599,
  category_id: "cat-boards",
  image_url: "https://example.invalid/esp32.png",
  images: null,
  badge: "new",
  rating: 4.6,
  reviews_count: 14,
  stock: 3,
  is_active: true,
  is_featured: true,
  specifications: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const inactiveProduct: Product = {
  ...activeProduct,
  id: "prod-inactive-1",
  name: "Retired Sensor Board",
  slug: "retired-sensor-board",
  is_active: false,
  stock: 12,
};

function createQueryWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{loc.pathname + loc.search}</div>;
}

beforeAll(() => {
  if (typeof window.IntersectionObserver === "undefined") {
    class MockIntersectionObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, "IntersectionObserver", {
      writable: true,
      value: MockIntersectionObserver,
    });
  }
  window.scrollTo = vi.fn();
});

describe("Batch 3.1A — B3-02 Buy Now & CartSheet suppression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockSupabaseFrom.mockReturnValue({
      select: () => ({
        in: () => Promise.resolve({ data: [activeProduct], error: null }),
      }),
    });
    mockUseProductBySlug.mockReturnValue({
      data: activeProduct,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    mockUseProducts.mockReturnValue({ data: [activeProduct], isLoading: false, isError: false, refetch: vi.fn() });
    mockUseCategories.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
  });

  it("opens CartSheet on normal Add to Cart, but suppresses CartSheet on Buy Now and reports stock capping", async () => {
    render(
      <MemoryRouter initialEntries={["/product/esp32-devkit-v1"]}>
        <CartProvider>
          <LocationProbe />
          <Routes>
            <Route path="/product/:id" element={<ProductDetail />} />
            <Route path="/checkout" element={<div>Checkout Route</div>} />
          </Routes>
          <CartSheet />
        </CartProvider>
      </MemoryRouter>
    );

    // Normal Add to Cart opens CartSheet
    const addButtons = screen.getAllByRole("button", { name: "Add to Cart" });
    fireEvent.click(addButtons[0]);
    expect(await screen.findByText(/Your Cart \(1\)/i)).toBeInTheDocument();

    // Close drawer, increase qty to 3, then Buy Now (1 already in cart + 3 requested > stock 3)
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByText(/Your Cart \(1\)/i)).not.toBeInTheDocument();
    });

    const incBtn = screen.getByRole("button", { name: "Increase quantity" });
    fireEvent.click(incBtn);
    fireEvent.click(incBtn);

    const buyButtons = screen.getAllByRole("button", { name: "Buy Now" });
    fireEvent.click(buyButtons[0]);

    expect(await screen.findByText("Checkout Route")).toBeInTheDocument();
    expect(screen.queryByText(/Your Cart \(1\)/i)).not.toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Cart quantity limited to available stock",
        description: expect.stringContaining("3 total"),
      })
    );
  });
});

describe("Batch 3.1A — B3-03 Inactive product protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("queries is_active = true in useProductBySlug", async () => {
    const eqCalls: Array<[string, unknown]> = [];
    const chain = {
      select: () => chain,
      eq: (col: string, val: unknown) => {
        eqCalls.push([col, val]);
        return chain;
      },
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
    };
    mockSupabaseFrom.mockReturnValue(chain);

    const { result } = renderHook(() => actualHooksRef.useProductBySlug!("retired-sensor-board"), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(eqCalls).toContainEqual(["slug", "retired-sensor-board"]);
    expect(eqCalls).toContainEqual(["is_active", true]);
    expect(result.current.data).toBeNull();
  });

  it("blocks purchasing inactive products on ProductDetail, ProductCard, and CartContext.addItem", () => {
    mockUseProductBySlug.mockReturnValue({
      data: inactiveProduct,
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    mockUseProducts.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    mockUseCategories.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });

    render(
      <MemoryRouter initialEntries={["/product/retired-sensor-board"]}>
        <CartProvider>
          <ProductDetail />
        </CartProvider>
      </MemoryRouter>
    );

    expect(screen.getByRole("heading", { name: "Product Unavailable" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add to Cart" })).not.toBeInTheDocument();

    const Probe = () => {
      const { addItem, items } = useCart();
      return (
        <div>
          <button type="button" onClick={() => addItem(inactiveProduct)}>
            Force Add Inactive
          </button>
          <span data-testid="cart-count">{items.length}</span>
        </div>
      );
    };

    render(
      <MemoryRouter>
        <CartProvider>
          <ProductCard product={inactiveProduct} />
          <Probe />
        </CartProvider>
      </MemoryRouter>
    );

    const cardBtn = screen.getByRole("button", { name: /Retired Sensor Board is unavailable/i });
    expect(cardBtn).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Force Add Inactive" }));
    expect(screen.getByTestId("cart-count")).toHaveTextContent("0");
  });
});

describe("Batch 3.1A — B3-04 Listing & detail error states", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("renders a distinct retryable error state on Products when products query fails", () => {
    const refetchProducts = vi.fn();
    mockUseProducts.mockReturnValue({
      data: [],
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: refetchProducts,
    });
    mockUseCategories.mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });

    render(
      <MemoryRouter initialEntries={["/products"]}>
        <CartProvider>
          <Products />
        </CartProvider>
      </MemoryRouter>
    );

    expect(screen.getByRole("heading", { name: "Unable to load products" })).toBeInTheDocument();
    expect(screen.queryByText("No products found")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchProducts).toHaveBeenCalledTimes(1);
  });

  it("renders a distinct retryable error state on ProductDetail when slug query fails", () => {
    const refetchDetail = vi.fn();
    mockUseProductBySlug.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: refetchDetail,
    });
    mockUseProducts.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    mockUseCategories.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });

    render(
      <MemoryRouter initialEntries={["/product/esp32-devkit-v1"]}>
        <CartProvider>
          <Routes>
            <Route path="/product/:id" element={<ProductDetail />} />
          </Routes>
        </CartProvider>
      </MemoryRouter>
    );

    expect(screen.getByRole("heading", { name: "Unable to Load Product" })).toBeInTheDocument();
    expect(screen.queryByText("Product Not Found")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchDetail).toHaveBeenCalledTimes(1);
  });
});

describe("Batch 3.1A — B3-05 Pagination clamping", () => {
  it("parses and clamps all invalid URL page edge cases and zero-item datasets", () => {
    expect(parsePageParam(null)).toBe(1);
    expect(parsePageParam("")).toBe(1);
    expect(parsePageParam("1")).toBe(1);
    expect(parsePageParam("0")).toBe(1);
    expect(parsePageParam("-2")).toBe(1);
    expect(parsePageParam("1.5")).toBe(1);
    expect(parsePageParam("abc")).toBe(1);
    expect(parsePageParam("999")).toBe(999);

    expect(clampPage("999", 0, 12)).toEqual({
      requestedPage: 999,
      safePage: 1,
      totalPages: 0,
      startIndex: 0,
      endIndex: 12,
    });

    expect(clampPage("999", 25, 12)).toEqual({
      requestedPage: 999,
      safePage: 3,
      totalPages: 3,
      startIndex: 24,
      endIndex: 36,
    });

    expect(clampPage("-2", 25, 12).startIndex).toBe(0);
    expect(clampPage("1.5", 25, 12).safePage).toBe(1);
  });

  it("normalizes out-of-range ?page=999 while preserving search and category params", async () => {
    const manyProducts = Array.from({ length: 15 }, (_, idx) => ({
      ...activeProduct,
      id: `p-${idx}`,
      slug: `p-${idx}`,
      name: `ESP32 Item ${idx + 1}`,
    }));
    mockUseProducts.mockReturnValue({
      data: manyProducts,
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    mockUseCategories.mockReturnValue({
      data: [{ id: "cat-boards", name: "Boards", slug: "boards", image_url: null, is_active: true }],
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });

    render(
      <MemoryRouter initialEntries={["/products?category=boards&search=ESP32&page=999"]}>
        <CartProvider>
          <LocationProbe />
          <Products />
        </CartProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      const loc = screen.getByTestId("location-probe").textContent ?? "";
      expect(loc).toContain("category=boards");
      expect(loc).toContain("search=ESP32");
      expect(loc).toContain("page=2");
    });
    expect(screen.getByText(/Page 2 of 2/i)).toBeInTheDocument();
  });
});

describe("Batch 3.1A — B3-10 & B3-11 Hooks and homepage errors", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns empty list in useRoboticsAndKits when no category IDs match instead of querying all products", async () => {
    mockSupabaseFrom.mockImplementation((table: string) => {
      if (table === "categories") {
        return {
          select: () => ({
            in: () => Promise.resolve({ data: [], error: null }),
          }),
        };
      }
      throw new Error(`Unexpected unfiltered query against ${table}`);
    });

    const { result } = renderHook(() => actualHooksRef.useRoboticsAndKits!(), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it("throws featuredError in useFeaturedProducts instead of hiding it behind fallback query", async () => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      limit: () => Promise.resolve({ data: null, error: new Error("db unavailable") }),
    };
    mockSupabaseFrom.mockReturnValue(chain);

    const { result } = renderHook(() => actualHooksRef.useFeaturedProducts!(), {
      wrapper: createQueryWrapper(),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });

  it("renders homepage retry UI for a failed section without breaking unrelated sections", () => {
    const refetchFeatured = vi.fn();
    mockUseCategories.mockReturnValue({ data: [], isLoading: false });
    mockUseFeaturedProducts.mockReturnValue({
      data: [],
      isLoading: false,
      isError: true,
      isFetching: false,
      refetch: refetchFeatured,
    });
    mockUseBestSellers.mockReturnValue({
      data: [activeProduct],
      isLoading: false,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    mockUseNewArrivals.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
    mockUseRoboticsAndKits.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });

    render(
      <MemoryRouter>
        <CartProvider>
          <Index />
        </CartProvider>
      </MemoryRouter>
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/featured products/i);
    expect(screen.getByText("ESP32 DevKit V1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(refetchFeatured).toHaveBeenCalledTimes(1);
  });
});

describe("Batch 3.1A — B3-13 Broken image fallback", () => {
  it("swaps broken image src to /placeholder.svg once and prevents infinite error loops", () => {
    const img = document.createElement("img");
    img.setAttribute("src", "https://example.invalid/broken.png");

    handleProductImageError({ currentTarget: img } as React.SyntheticEvent<HTMLImageElement>);
    expect(img.getAttribute("src")).toBe(PRODUCT_IMAGE_PLACEHOLDER);
    expect(img.dataset.fallbackApplied).toBe("true");

    // Second failure (placeholder itself fails) must terminate cleanly without changing src
    img.onerror = vi.fn();
    handleProductImageError({ currentTarget: img } as React.SyntheticEvent<HTMLImageElement>);
    expect(img.onerror).toBeNull();
    expect(img.getAttribute("src")).toBe(PRODUCT_IMAGE_PLACEHOLDER);
  });

  it("applies fallback handler on ProductCard and Cart thumbnails", () => {
    window.localStorage.setItem(
      "cart",
      JSON.stringify([{ product: activeProduct, quantity: 1 }])
    );

    mockSupabaseFrom.mockReturnValue({
      select: () => ({
        in: () => Promise.resolve({ data: [activeProduct], error: null }),
      }),
    });

    const { unmount } = render(
      <MemoryRouter>
        <CartProvider>
          <ProductCard product={activeProduct} />
        </CartProvider>
      </MemoryRouter>
    );

    const cardImg = screen.getByRole("img", { name: activeProduct.name });
    fireEvent.error(cardImg);
    expect(cardImg.getAttribute("src")).toBe(PRODUCT_IMAGE_PLACEHOLDER);
    unmount();

    render(
      <MemoryRouter>
        <CartProvider>
          <Cart />
        </CartProvider>
      </MemoryRouter>
    );

    const cartImg = screen.getByRole("img", { name: activeProduct.name });
    fireEvent.error(cartImg);
    expect(cartImg.getAttribute("src")).toBe(PRODUCT_IMAGE_PLACEHOLDER);
  });
});
