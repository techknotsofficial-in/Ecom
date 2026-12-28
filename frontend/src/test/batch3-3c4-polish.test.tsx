import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AnnouncementMarquee from "@/components/AnnouncementMarquee";
import PromoCarousel from "@/components/PromoCarousel";
import ProductCard from "@/components/ProductCard";
import AccountOverview from "@/components/account/AccountOverview";
import SecuritySection from "@/components/account/SecuritySection";
import Products from "@/pages/Products";

const mockHooks = vi.hoisted(() => ({
  products: [] as Array<Record<string, unknown>>,
  categories: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/hooks/useProducts", () => ({
  useProducts: () => ({
    data: mockHooks.products,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({
    data: mockHooks.categories,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => ({
    addItem: vi.fn(),
  }),
}));

describe("Batch 3.3C.4 — Final Frontend Polish", () => {
  beforeEach(() => {
    mockHooks.products = [];
    mockHooks.categories = [];
  });

  it("ensures mobile touch targets >= 40px on AnnouncementMarquee and PromoCarousel", () => {
    render(
      <MemoryRouter>
        <AnnouncementMarquee />
        <PromoCarousel />
      </MemoryRouter>
    );

    const marqueePause = screen.getByRole("button", { name: "Pause announcements" });
    expect(marqueePause.className).toContain("h-10 w-10");

    const carouselPause = screen.getByRole("button", { name: /Pause hero carousel/i });
    expect(carouselPause.className).toContain("h-10 w-10");

    const dots = screen.getAllByRole("button", { name: /Go to slide/i });
    dots.forEach((dot) => {
      expect(dot.className).toContain("min-h-[40px]");
    });

    const cta = screen.getByRole("link", { name: /Shop Components/i });
    expect(cta.className).toContain("h-10");
  });

  it("renders ProductCard immediately visible (no opacity-0) with strict 2-line description clamp", () => {
    const { container } = render(
      <MemoryRouter>
        <ProductCard
          product={{
            id: "p-1",
            name: "ESP32 DevKit V1",
            slug: "esp32-devkit-v1",
            description: "Line one two three four five six seven eight nine ten eleven twelve.",
            price: 449,
            original_price: 599,
            category_id: "cat-1",
            image_url: null,
            images: null,
            badge: "new",
            rating: 4.5,
            reviews_count: 10,
            stock: 5,
            is_active: true,
            is_featured: false,
            specifications: null,
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-01T00:00:00Z",
          }}
        />
      </MemoryRouter>
    );

    const cardRoot = container.firstChild as HTMLElement;
    expect(cardRoot.style.opacity).not.toBe("0");

    const desc = container.querySelector("p");
    expect(desc?.className).toContain("line-clamp-2");
    expect(desc?.className).toContain("overflow-hidden");
    expect(desc?.className).toContain("max-h-[2.7em]");
  });

  it("standardizes AccountOverview and SecuritySection secondary action buttons to h-10", () => {
    render(
      <MemoryRouter>
        <AccountOverview
          profile={{
            full_name: "",
            phone: "",
            address: "",
            city: "",
            state: "",
            pincode: "",
            avatar_url: null,
            created_at: null,
          }}
          email="qa@example.invalid"
          orders={[]}
          onNavigateSection={vi.fn()}
          onOpenOrder={vi.fn()}
        />
        <SecuritySection
          email="qa@example.invalid"
          onSendPasswordReset={vi.fn()}
          onSignOut={vi.fn()}
          signingOut={false}
          isStagingMode={false}
          revokingSessions={false}
          onRevokeAllSessions={vi.fn()}
        />
      </MemoryRouter>
    );

    expect(screen.getByRole("link", { name: "Browse Products" }).className).toContain("h-10");
    expect(screen.getByRole("button", { name: "Edit personal info" }).className).toContain("h-10");
    expect(screen.getByRole("button", { name: "Add shipping address" }).className).toContain("h-10");
    const signOutBtn = screen.getByRole("button", { name: "Sign Out" });
    expect(signOutBtn.className).toContain("h-10");
    expect(signOutBtn.className).not.toContain("sm:h-9");
  });

  it("shows readable category heading for known slug when catalog is empty and avoids leaking UUIDs", () => {
    const first = render(
      <MemoryRouter initialEntries={["/products?category=sensors-acuators"]}>
        <Products />
      </MemoryRouter>
    );
    expect(screen.getByRole("heading", { level: 1, name: "Sensors & Actuators" })).toBeInTheDocument();
    first.unmount();

    const second = render(
      <MemoryRouter initialEntries={["/products"]}>
        <Products />
      </MemoryRouter>
    );
    expect(screen.getByRole("heading", { level: 1, name: "All Products" })).toBeInTheDocument();
    second.unmount();

    render(
      <MemoryRouter initialEntries={["/products?category=550e8400-e29b-41d4-a716-446655440000"]}>
        <Products />
      </MemoryRouter>
    );
    expect(screen.getByRole("heading", { level: 1, name: "Products" })).toBeInTheDocument();
  });
});
