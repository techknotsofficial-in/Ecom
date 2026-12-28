import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import ProductDetail from "@/pages/ProductDetail";

const mockUseProductBySlug = vi.fn();
const mockUseProducts = vi.fn();
const mockUseCategories = vi.fn();

vi.mock("@/hooks/useProducts", () => ({
  useProductBySlug: (...args: unknown[]) => mockUseProductBySlug(...args),
  useProducts: () => mockUseProducts(),
}));

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => mockUseCategories(),
}));

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => ({
    addToCart: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: vi.fn(),
  }),
}));

vi.mock("@/components/Navbar", () => ({ default: () => <div /> }));
vi.mock("@/components/Footer", () => ({ default: () => <div /> }));
vi.mock("@/components/ProductCard", () => ({
  default: () => <div />,
  formatINR: (amount: number) => `₹${amount}`,
}));
vi.mock("@/components/ProductReviews", () => ({ default: () => <div /> }));

const baseProduct = {
  id: "prod-1",
  name: "ESP32-S3 Dev Board",
  slug: "esp32-s3-dev-board",
  description: "Dual-core microcontroller board",
  price: 599,
  original_price: null,
  stock: 8,
  category_id: "11111111-1111-1111-1111-111111111111",
  image_url: "/esp32s3.png",
  badge: "none",
  rating: 4.8,
  reviews_count: 12,
  is_active: true,
  is_featured: false,
  specs: null,
  created_at: "2026-01-01T00:00:00Z",
};

describe("ProductDetail F-05 & badge normalization handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("F-05: resolves View Category link to category slug rather than category UUID", () => {
    mockUseProductBySlug.mockReturnValue({ data: baseProduct, isLoading: false });
    mockUseProducts.mockReturnValue({
      data: [
        baseProduct,
        {
          ...baseProduct,
          id: "prod-2",
          name: "ESP32-C3 Mini",
          slug: "esp32-c3-mini",
        },
      ],
    });
    mockUseCategories.mockReturnValue({
      data: [
        {
          id: "11111111-1111-1111-1111-111111111111",
          name: "Microcontrollers",
          slug: "microcontrollers",
        },
      ],
    });

    render(
      <MemoryRouter initialEntries={["/product/esp32-s3-dev-board"]}>
        <Routes>
          <Route path="/product/:id" element={<ProductDetail />} />
        </Routes>
      </MemoryRouter>
    );

    const viewCategoryLink = screen.getByRole("link", { name: /View Category/i });
    expect(viewCategoryLink).toHaveAttribute("href", "/products?category=microcontrollers");
    expect(viewCategoryLink.getAttribute("href")).not.toContain("11111111-1111");
    expect(screen.queryByText("none")).not.toBeInTheDocument();
  });

  it("F-05: falls back to /products when product category is missing or unresolved", () => {
    const missingCategoryProduct = {
      ...baseProduct,
      category_id: "99999999-9999-9999-9999-999999999999",
    };
    mockUseProductBySlug.mockReturnValue({
      data: missingCategoryProduct,
      isLoading: false,
    });
    mockUseProducts.mockReturnValue({
      data: [
        missingCategoryProduct,
        {
          ...missingCategoryProduct,
          id: "prod-2",
          name: "ESP32-C3 Mini",
          slug: "esp32-c3-mini",
        },
      ],
    });
    mockUseCategories.mockReturnValue({ data: [] });

    render(
      <MemoryRouter initialEntries={["/product/esp32-s3-dev-board"]}>
        <Routes>
          <Route path="/product/:id" element={<ProductDetail />} />
        </Routes>
      </MemoryRouter>
    );

    const viewCategoryLink = screen.getByRole("link", { name: /View Category/i });
    expect(viewCategoryLink).toHaveAttribute("href", "/products");
  });
});
