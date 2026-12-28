import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ProductsManagement from "@/pages/admin/ProductsManagement";

const mockSpies = vi.hoisted(() => ({
  insertSpy: vi.fn(),
  updateSpy: vi.fn(),
  updateEqSpy: vi.fn(),
  upsertSpy: vi.fn(),
  toastSpy: vi.fn(),
}));

const sampleProducts = [
  {
    id: "prod-1",
    name: "ESP32 DevKit",
    slug: "esp32-devkit",
    description: "Dual-core WiFi + BLE",
    price: 499,
    original_price: 599,
    category_id: "cat-1",
    image_url: null,
    stock: 17,
    is_active: true,
    is_featured: false,
    badge: "new",
    rating: 0,
    reviews_count: 0,
    created_at: "2026-12-01T00:00:00Z",
  },
];

const sampleCategories = [
  { id: "cat-1", name: "Boards", slug: "boards" },
];

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockSpies.toastSpy }),
}));

vi.mock("@/components/ImageUpload", () => ({
  default: ({ value }: { value: string }) => <div data-testid="image-upload">{value}</div>,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: vi.fn((table: string) => {
      if (table === "categories") {
        return {
          select: vi.fn().mockResolvedValue({ data: sampleCategories, error: null }),
        };
      }

      return {
        select: vi.fn(() => ({
          ilike: vi.fn().mockReturnThis(),
          order: vi.fn(() => ({
            range: vi.fn().mockResolvedValue({
              data: sampleProducts,
              count: sampleProducts.length,
              error: null,
            }),
          })),
        })),
        insert: mockSpies.insertSpy,
        update: vi.fn((payload: Record<string, unknown>) => {
          mockSpies.updateSpy(payload);
          return { eq: mockSpies.updateEqSpy };
        }),
        upsert: mockSpies.upsertSpy,
        delete: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
      };
    }),
  },
}));

describe("ProductsManagement — Stock Write-Path Protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpies.insertSpy.mockResolvedValue({ error: null });
    mockSpies.updateEqSpy.mockResolvedValue({ error: null });
  });

  it("renders stock read-only on edit and excludes stock from product UPDATE payload", async () => {
    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit ESP32 DevKit" }));

    const stockInput = await screen.findByLabelText(/current stock \(read-only\)/i);
    expect(stockInput).toBeDisabled();
    expect(stockInput).toHaveAttribute("readonly");
    expect(stockInput).toHaveValue(17);

    const inventoryLink = screen.getByRole("link", { name: /inventory management/i });
    expect(inventoryLink).toHaveAttribute("href", "/admin/inventory");

    fireEvent.change(screen.getByLabelText(/name \*/i), {
      target: { value: "ESP32 DevKit Rev2" },
    });
    fireEvent.change(screen.getByLabelText(/price \(₹\) \*/i), {
      target: { value: "599" },
    });

    fireEvent.click(screen.getByRole("button", { name: /update product/i }));

    await waitFor(() => {
      expect(mockSpies.updateSpy).toHaveBeenCalledTimes(1);
    });

    const updatePayload = mockSpies.updateSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(updatePayload.name).toBe("ESP32 DevKit Rev2");
    expect(updatePayload.price).toBe(599);
    expect("stock" in updatePayload).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(updatePayload, "stock")).toBe(false);
    expect(mockSpies.updateEqSpy).toHaveBeenCalledWith("id", "prod-1");
    expect(mockSpies.upsertSpy).not.toHaveBeenCalled();
  });

  it("allows setting initial stock when creating a new product via INSERT", async () => {
    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /add product/i }));

    const stockInput = await screen.findByLabelText(/initial stock/i);
    expect(stockInput).not.toBeDisabled();

    fireEvent.change(screen.getByLabelText(/name \*/i), {
      target: { value: "Lora Gateway" },
    });
    fireEvent.change(screen.getByLabelText(/price \(₹\) \*/i), {
      target: { value: "1499" },
    });
    fireEvent.change(stockInput, {
      target: { value: "35" },
    });

    fireEvent.click(screen.getByRole("button", { name: /create product/i }));

    await waitFor(() => {
      expect(mockSpies.insertSpy).toHaveBeenCalledTimes(1);
    });

    const insertPayload = mockSpies.insertSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(insertPayload.name).toBe("Lora Gateway");
    expect(insertPayload.slug).toBe("lora-gateway");
    expect(insertPayload.price).toBe(1499);
    expect(insertPayload.stock).toBe(35);
    expect(mockSpies.upsertSpy).not.toHaveBeenCalled();
  });

  it("rejects negative or fractional initial stock when creating a new product", async () => {
    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /add product/i }));
    fireEvent.change(screen.getByLabelText(/name \*/i), {
      target: { value: "Invalid Stock Item" },
    });
    fireEvent.change(screen.getByLabelText(/price \(₹\) \*/i), {
      target: { value: "199" },
    });
    fireEvent.change(await screen.findByLabelText(/initial stock/i), {
      target: { value: "-5" },
    });

    fireEvent.click(screen.getByRole("button", { name: /create product/i }));

    expect(mockSpies.insertSpy).not.toHaveBeenCalled();
    expect(mockSpies.toastSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Validation error",
        variant: "destructive",
      })
    );
  });
});
