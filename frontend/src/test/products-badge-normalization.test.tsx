import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ProductsManagement from "@/pages/admin/ProductsManagement";
import { normalizeProductBadge } from "@/lib/productBadges";

const mockInsert = vi.fn();
const mockUpdateEq = vi.fn();
const mockUpdate = vi.fn((_payload: Record<string, unknown>) => ({ eq: mockUpdateEq }));
const mockToast = vi.fn();

const mockProducts = [
  {
    id: "prod-1",
    name: "Sensor Module",
    slug: "sensor-module",
    description: "Reliable sensor",
    price: 250,
    original_price: 300,
    stock: 15,
    category_id: "cat-1",
    image_url: "https://example.com/sensor.png",
    is_active: true,
    is_featured: false,
    badge: "new",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    rating: 4.5,
    reviews_count: 2,
    specs: null,
  },
  {
    id: "prod-2",
    name: "Relay Board",
    slug: "relay-board",
    description: "4-channel relay",
    price: 350,
    original_price: null,
    stock: 20,
    category_id: "cat-1",
    image_url: null,
    is_active: true,
    is_featured: false,
    badge: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    rating: 4.2,
    reviews_count: 1,
    specs: null,
  },
];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "products") {
        return {
          select: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              range: vi.fn().mockResolvedValue({
                data: mockProducts,
                count: mockProducts.length,
                error: null,
              }),
            }),
          }),
          insert: (...args: unknown[]) => mockInsert(...args),
          update: (payload: Record<string, unknown>) => mockUpdate(payload),
          delete: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
        };
      }
      if (table === "categories") {
        return {
          select: vi.fn().mockResolvedValue({
            data: [{ id: "cat-1", name: "Sensors", slug: "sensors" }],
            error: null,
          }),
        };
      }
      return {
        select: vi.fn().mockResolvedValue({ data: [], error: null }),
      };
    },
    storage: {
      from: () => ({
        upload: vi.fn().mockResolvedValue({ data: { path: "img.png" }, error: null }),
        getPublicUrl: vi.fn().mockReturnValue({ data: { publicUrl: "https://example.com/img.png" } }),
      }),
    },
  },
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

vi.mock("@/components/admin/BulkProductImportDialog", () => ({
  default: () => null,
}));

describe("ProductsManagement F-09 badge normalization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockInsert.mockResolvedValue({ error: null });
    mockUpdateEq.mockResolvedValue({ error: null });
  });

  it("normalizeProductBadge maps none and empty values to null while preserving real badges", () => {
    expect(normalizeProductBadge("none")).toBeNull();
    expect(normalizeProductBadge("  none  ")).toBeNull();
    expect(normalizeProductBadge("")).toBeNull();
    expect(normalizeProductBadge("   ")).toBeNull();
    expect(normalizeProductBadge(null)).toBeNull();
    expect(normalizeProductBadge(undefined)).toBeNull();
    expect(normalizeProductBadge("bestseller")).toBe("bestseller");
    expect(normalizeProductBadge(" new ")).toBe("new");
  });

  it("sends badge: null when creating a new product with default None badge", async () => {
    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Sensor Module")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Add Product/i }));
    fireEvent.change(screen.getByLabelText(/Name \*/i), {
      target: { value: "Nano Every" },
    });
    fireEvent.change(screen.getByLabelText(/^Price\b/i), {
      target: { value: "399" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Create Product/i }));

    await waitFor(() => {
      expect(mockInsert).toHaveBeenCalledTimes(1);
    });

    const [insertedPayload] = mockInsert.mock.calls[0];
    expect(insertedPayload.badge).toBeNull();
    expect(insertedPayload.stock).toBe(0);
  });

  it("preserves badge: null on update and still excludes stock from metadata update", async () => {
    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Relay Board")).toBeInTheDocument();
    });

    // Click Edit on the second product row (Relay Board with badge: null)
    const editButtons = screen.getAllByRole("button", { name: /Edit/i });
    fireEvent.click(editButtons[1]);

    fireEvent.click(screen.getByRole("button", { name: /Update Product/i }));

    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    const [updatedPayload] = mockUpdate.mock.calls[0];
    expect(updatedPayload.badge).toBeNull();
    expect("stock" in updatedPayload).toBe(false);
    expect(mockUpdateEq).toHaveBeenCalledWith("id", "prod-2");
  });

  it("clears an existing badge when changed back to None on edit", async () => {
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }

    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Sensor Module")).toBeInTheDocument();
    });

    // Click Edit on first product row (Sensor Module with badge: "new")
    const editButtons = screen.getAllByRole("button", { name: /Edit/i });
    fireEvent.click(editButtons[0]);

    // Badge select is the second combobox in the product modal (after Category)
    const comboboxes = screen.getAllByRole("combobox");
    fireEvent.click(comboboxes[1]);
    fireEvent.click(await screen.findByRole("option", { name: "None" }));

    fireEvent.click(screen.getByRole("button", { name: /Update Product/i }));

    await waitFor(() => {
      expect(mockUpdate).toHaveBeenCalledTimes(1);
    });

    const [updatedPayload] = mockUpdate.mock.calls[0];
    expect(updatedPayload.badge).toBeNull();
    expect("stock" in updatedPayload).toBe(false);
    expect(mockUpdateEq).toHaveBeenCalledWith("id", "prod-1");
  });
});
