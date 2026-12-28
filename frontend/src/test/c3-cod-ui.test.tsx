import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import OrdersSection from "@/components/account/OrdersSection";
import OrdersManagement from "@/pages/admin/OrdersManagement";
import ProductsManagement from "@/pages/admin/ProductsManagement";

const mockState = vi.hoisted(() => {
  vi.stubEnv("VITE_BACKEND_URL", "https://api.example.test");
  return {
    toastSpy: vi.fn(),
    getSessionSpy: vi.fn(),
    productsSelect: vi.fn(),
    productsUpdateEq: vi.fn(),
    productsDeleteEq: vi.fn(),
    categoriesSelect: vi.fn(),
    ordersSelect: vi.fn(),
    orderItemsSelect: vi.fn(),
  };
});

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockState.toastSpy }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: () => mockState.getSessionSpy(),
    },
    from: vi.fn((table: string) => {
      if (table === "orders") {
        const chain = {
          select: () => chain,
          eq: () => chain,
          ilike: () => chain,
          order: () => ({
            range: () => mockState.ordersSelect(),
          }),
        };
        return chain;
      }
      if (table === "order_items") {
        return {
          select: () => ({
            eq: () => mockState.orderItemsSelect(),
          }),
        };
      }
      if (table === "products") {
        const chain = {
          select: () => chain,
          ilike: () => chain,
          order: () => ({
            range: () => mockState.productsSelect(),
          }),
          update: () => ({ eq: mockState.productsUpdateEq }),
          delete: () => ({ eq: mockState.productsDeleteEq }),
        };
        return chain;
      }
      if (table === "categories") {
        return {
          select: () => mockState.categoriesSelect(),
        };
      }
      return {};
    }),
  },
}));

describe("C-3 COD UI & product deletion guard", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.getSessionSpy.mockResolvedValue({ data: { session: { access_token: "adm-tok" } } });
    mockState.categoriesSelect.mockResolvedValue({ data: [], error: null });
    mockState.orderItemsSelect.mockResolvedValue({
      data: [{ id: "oi-1", product_name: "ESP32", quantity: 1, total: 499 }],
      error: null,
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("OrdersSection shows separate fulfillment and COD payment badges without duplicate Delivered milestone", () => {
    render(
      <MemoryRouter>
        <OrdersSection
          orders={[
            {
              id: "ord-1",
              order_number: "VE-20261223-000001",
              status: "delivered",
              payment_state: "cod_collected",
              cod_collected_at: "2026-12-23T12:00:00Z",
              subtotal: 499,
              discount: 0,
              shipping: 79,
              total: 578,
              coupon_code: null,
              shipping_address: null,
              notes: "Payment: COD",
              created_at: "2026-12-20T10:00:00Z",
            },
          ]}
          selectedOrderId="ord-1"
          trackingByOrder={{
            "ord-1": [
              { id: "t1", order_id: "ord-1", status: "confirmed", description: "COD order placed and confirmed", tracking_id: null, created_at: "2026-12-20T10:00:00Z" },
              { id: "t2", order_id: "ord-1", status: "delivered", description: "Delivered to customer", tracking_id: null, created_at: "2026-12-22T10:00:00Z" },
            ],
          }}
          trackingLoadingId={null}
          trackingErrors={{}}
          onToggleOrder={() => {}}
          onRetryTracking={() => {}}
        />
      </MemoryRouter>
    );

    expect(screen.getByLabelText("Order status: Delivered")).toBeInTheDocument();
    expect(screen.getByLabelText("Payment status: COD Collected")).toBeInTheDocument();
    expect(screen.getByText("Cash Collected")).toBeInTheDocument();
    // Only one delivered tracking event heading
    const deliveredMatches = screen.getAllByText(/^delivered$/i);
    expect(deliveredMatches.length).toBe(2); // 1 status badge + 1 single tracking timeline item
  });

  it("OrdersManagement displays COD Pending badge and submits Record Cash Collected to backend", async () => {
    vi.stubEnv("VITE_BACKEND_URL", "https://api.example.test");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        outcome: "collected",
        payment_state: "cod_collected",
        cod_collected_at: "2026-12-23T14:00:00Z",
        cod_collection_reference: "REM-77",
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    mockState.ordersSelect.mockResolvedValue({
      data: [
        {
          id: "ord-cod",
          order_number: "VE-COD-1",
          created_at: "2026-12-21T10:00:00Z",
          total: 578,
          status: "delivered",
          payment_state: "cod_pending",
        },
      ],
      count: 1,
      error: null,
    });

    render(<OrdersManagement />);
    await waitFor(() => expect(screen.getByText("COD Pending")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "View order VE-COD-1" }));
    await waitFor(() => expect(screen.getByText("Record COD Cash Collection")).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(/Collection \/ Remittance Reference/i), {
      target: { value: "REM-77" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Record Cash Collected/i }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.example.test/admin/orders/ord-cod/cod-collected",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ collectionReference: "REM-77", notes: null }),
        })
      )
    );
    await waitFor(() => expect(screen.getByText("Ref: REM-77")).toBeInTheDocument());
  });

  it("ProductsManagement surfaces PRODUCT_IN_USE delete error and supports Deactivate Instead", async () => {
    mockState.productsSelect.mockResolvedValue({
      data: [
        {
          id: "prod-1",
          name: "ESP32 DevKit",
          slug: "esp32-devkit",
          description: null,
          price: 499,
          original_price: null,
          stock: 10,
          category_id: null,
          image_url: null,
          is_active: true,
          is_featured: false,
          badge: null,
        },
      ],
      count: 1,
      error: null,
    });
    mockState.productsDeleteEq.mockResolvedValue({
      error: { code: "23503", message: "PRODUCT_IN_USE: cannot delete" },
    });
    mockState.productsUpdateEq.mockResolvedValue({ error: null });

    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    await waitFor(() => expect(screen.getByText("ESP32 DevKit")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Delete ESP32 DevKit" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete Product" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Delete Product" }));
    await waitFor(() =>
      expect(mockState.toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Product cannot be deleted",
          variant: "destructive",
        })
      )
    );

    fireEvent.click(screen.getByRole("button", { name: "Deactivate Instead" }));
    await waitFor(() => expect(mockState.productsUpdateEq).toHaveBeenCalledWith("id", "prod-1"));
  });
});
