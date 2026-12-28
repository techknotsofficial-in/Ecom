import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import InventoryManagement from "@/pages/admin/InventoryManagement";
import ProtectedRoute from "@/components/ProtectedRoute";
import {
  UNCERTAIN_ADJUSTMENT_TTL_MS,
  getUncertainAdjustmentStorageKey,
  persistUncertainAdjustment,
  restoreUncertainAdjustment,
} from "@/lib/inventoryAdjustments";

const mockAuth = vi.hoisted(() => ({
  user: { id: "admin-1" } as { id: string } | null,
  loading: false,
  isAdmin: true,
  isSuperAdmin: false,
}));

const mockState = vi.hoisted(() => ({
  products: [
    {
      id: "p1",
      name: "ESP32 DevKit",
      slug: "esp32-devkit",
      category_id: "c1",
      stock: 25,
      is_active: true,
      image_url: null,
    },
    {
      id: "p2",
      name: "DHT22 Sensor",
      slug: "dht22-sensor",
      category_id: "c2",
      stock: 4,
      is_active: true,
      image_url: null,
    },
    {
      id: "p3",
      name: "Servo Motor SG90",
      slug: "servo-sg90",
      category_id: "c2",
      stock: 0,
      is_active: false,
      image_url: null,
    },
  ],
  categories: [
    { id: "c1", name: "Boards", slug: "boards" },
    { id: "c2", name: "Sensors & Actuators", slug: "sensors" },
  ],
  auditFetchCount: 0,
  rpcMock: vi.fn(),
  toastSpy: vi.fn(),
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => mockAuth,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockState.toastSpy }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: mockState.rpcMock,
    from: vi.fn((table: string) => {
      if (table === "products") {
        return {
          select: vi.fn((cols?: string) => {
            if (cols === "stock") {
              return {
                eq: vi.fn((_col: string, id: string) => ({
                  single: vi.fn().mockResolvedValue({
                    data: { stock: mockState.products.find((p) => p.id === id)?.stock ?? 0 },
                    error: null,
                  }),
                })),
              };
            }
            return {
              order: vi.fn(() => ({
                range: vi.fn().mockResolvedValue({ data: mockState.products, error: null }),
              })),
            };
          }),
        };
      }
      if (table === "inventory_audit_log") {
        mockState.auditFetchCount += 1;
        return {
          select: vi.fn(() => ({
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            range: vi.fn().mockResolvedValue({ data: [], count: 0, error: null }),
          })),
        };
      }
      return {
        select: vi.fn(() => ({
          order: vi.fn().mockResolvedValue({ data: mockState.categories, error: null }),
        })),
      };
    }),
  },
}));

function activateTab(tabElement: HTMLElement) {
  fireEvent.mouseDown(tabElement, { button: 0 });
  fireEvent.click(tabElement);
}

describe("InventoryManagement Dashboard & Integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    mockState.rpcMock.mockReset();
    mockAuth.user = { id: "admin-1" };
    mockAuth.loading = false;
    mockAuth.isAdmin = true;
    mockAuth.isSuperAdmin = false;
    mockState.auditFetchCount = 0;
    mockState.products = [
      {
        id: "p1",
        name: "ESP32 DevKit",
        slug: "esp32-devkit",
        category_id: "c1",
        stock: 25,
        is_active: true,
        image_url: null,
      },
      {
        id: "p2",
        name: "DHT22 Sensor",
        slug: "dht22-sensor",
        category_id: "c2",
        stock: 4,
        is_active: true,
        image_url: null,
      },
      {
        id: "p3",
        name: "Servo Motor SG90",
        slug: "servo-sg90",
        category_id: "c2",
        stock: 0,
        is_active: false,
        image_url: null,
      },
    ];
  });

  it("renders summary metrics, stock health indicators, search, and low-stock filtering", async () => {
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();
    expect(screen.getByText("DHT22 Sensor")).toBeInTheDocument();
    expect(screen.getByText("Servo Motor SG90")).toBeInTheDocument();

    expect(screen.getByText("In Stock")).toBeInTheDocument();
    expect(screen.getByText("Low Stock")).toBeInTheDocument();
    expect(screen.getByText("Out of Stock")).toBeInTheDocument();

    const lowStockSwitch = screen.getByRole("switch");
    fireEvent.click(lowStockSwitch);

    await waitFor(() => {
      expect(screen.queryByText("ESP32 DevKit")).not.toBeInTheDocument();
    });
    expect(screen.getByText("DHT22 Sensor")).toBeInTheDocument();
    expect(screen.getByText("Servo Motor SG90")).toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText(/search by product name or slug/i);
    fireEvent.change(searchInput, { target: { value: "dht22" } });

    await waitFor(() => {
      expect(screen.queryByText("Servo Motor SG90")).not.toBeInTheDocument();
    });
    expect(screen.getByText("DHT22 Sensor")).toBeInTheDocument();
  });

  it("reloads inventory, updates KPI totals, refreshes audit history, and invalidates only products queries after modified adjustment", async () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    mockState.rpcMock.mockImplementationOnce(async () => {
      mockState.products = mockState.products.map((p) =>
        p.id === "p1" ? { ...p, stock: 45 } : p
      );
      return {
        data: {
          success: true,
          modified: true,
          idempotent_replay: false,
          adjustment_id: "audit-1",
          product_id: "p1",
          previous_stock: 25,
          new_stock: 45,
          delta: 20,
          adjustment_type: "relative",
        },
        error: null,
      };
    });

    render(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();
    const auditBefore = mockState.auditFetchCount;

    fireEvent.click(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" }));

    fireEvent.change(await screen.findByLabelText(/quantity \*/i), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Restocked from supplier shipment" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["products"] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["categories"] });
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: ["orders"] });

    // Stock column & total units KPI updated (45 + 4 + 0 = 49)
    await waitFor(() => {
      expect(screen.getByText("49")).toBeInTheDocument();
    });

    // Switch to Audit History tab and verify refreshTrigger triggered fresh load
    activateTab(screen.getByRole("tab", { name: /audit history/i }));
    await waitFor(() => {
      expect(mockState.auditFetchCount).toBeGreaterThan(auditBefore);
    });
  });

  it("does not invalidate products or refresh audit history on zero-delta response", async () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    mockState.rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        modified: false,
        idempotent_replay: false,
        adjustment_id: null,
        product_id: "p2",
        previous_stock: 4,
        new_stock: 4,
        delta: 0,
        adjustment_type: "absolute",
      },
      error: null,
    });

    render(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByText("DHT22 Sensor")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" }));
    activateTab(await screen.findByRole("tab", { name: /exact count/i }));

    fireEvent.change(screen.getByLabelText(/target physical stock count \*/i), {
      target: { value: "4" },
    });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Physical cycle count matches" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(mockState.toastSpy).toHaveBeenCalledWith(
        expect.objectContaining({ title: "No Stock Change" })
      );
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mockState.auditFetchCount).toBe(0);
  });

  it("blocks non-admin users from accessing /admin/inventory via ProtectedRoute", () => {
    mockAuth.user = { id: "customer-1" };
    mockAuth.isAdmin = false;

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/admin/inventory"]}>
          <Routes>
            <Route path="/" element={<div>Storefront Home</div>} />
            <Route
              path="/admin/inventory"
              element={
                <ProtectedRoute requireAdmin>
                  <InventoryManagement />
                </ProtectedRoute>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );

    expect(screen.getByText("Storefront Home")).toBeInTheDocument();
    expect(screen.queryByText("Inventory Management")).not.toBeInTheDocument();
  });

  it("blocks product switching on uncertain timeout, restores across dialog close/reopen and simulated page refresh, and prevents a different user from executing it", async () => {
    const queryClient = new QueryClient();
    mockState.rpcMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(async () => {
        mockState.products = mockState.products.map((p) =>
          p.id === "p1" ? { ...p, stock: 45 } : p
        );
        return {
          data: {
            success: true,
            modified: true,
            idempotent_replay: true,
            adjustment_id: "audit-restored-1",
            product_id: "p1",
            previous_stock: 25,
            new_stock: 45,
            delta: 20,
            adjustment_type: "relative",
          },
          error: null,
        };
      });

    const view = render(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" }));
    fireEvent.change(await screen.findByLabelText(/quantity \*/i), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Lost response shipment" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    expect(await screen.findByText(/unconfirmed request locked/i)).toBeInTheDocument();
    const firstSubmittedPayload = mockState.rpcMock.mock.calls[0][1];

    // Closing dialog preserves pending state in parent + sessionStorage and locks other products
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    await waitFor(() => {
      expect(screen.queryByText(/unconfirmed request locked/i)).not.toBeInTheDocument();
    });

    expect(screen.getByText(/unconfirmed stock adjustment pending/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Adjust stock for Servo Motor SG90" })).toBeDisabled();

    // Reopening dialog restores exact locked uncertain state
    fireEvent.click(screen.getByRole("button", { name: /resume & retry request/i }));
    expect(await screen.findByText(/unconfirmed request locked/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /back to edit/i })).not.toBeInTheDocument();

    // Simulate full unmount / page refresh under a DIFFERENT authenticated user (admin-2)
    view.unmount();
    mockAuth.user = { id: "admin-2" };

    const admin2View = render(
      <QueryClientProvider client={new QueryClient()}>
        <InventoryManagement />
      </QueryClientProvider>
    );
    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();
    expect(screen.queryByText(/unconfirmed request locked/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/unconfirmed stock adjustment pending/i)).not.toBeInTheDocument();
    expect(mockState.rpcMock).toHaveBeenCalledTimes(1);

    // Return to original admin (admin-1) after page refresh: exact request restores from sessionStorage
    admin2View.unmount();
    mockAuth.user = { id: "admin-1" };

    render(
      <QueryClientProvider client={new QueryClient()}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByText(/unconfirmed request locked/i)).toBeInTheDocument();
    expect(screen.getAllByText(firstSubmittedPayload.p_idempotency_key).length).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByRole("button", { name: /retry same request/i }));
    await waitFor(() => {
      expect(mockState.rpcMock).toHaveBeenCalledTimes(2);
    });

    expect(mockState.rpcMock.mock.calls[1][1]).toEqual(firstSubmittedPayload);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" })).toBeEnabled();
    });
    expect(window.sessionStorage.length).toBe(0);
  });

  it("fails closed without permitting adjustments when sessionStorage is unavailable", async () => {
    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new Error("SecurityError: storage blocked");
      });

    try {
      render(
        <QueryClientProvider client={new QueryClient()}>
          <InventoryManagement />
        </QueryClientProvider>
      );

      expect(await screen.findByText(/stock adjustments locked/i)).toBeInTheDocument();
      expect(await screen.findByRole("button", { name: "Adjust stock for ESP32 DevKit" })).toBeDisabled();
      expect(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" })).toBeDisabled();
    } finally {
      getItemSpy.mockRestore();
    }
  });

  it("retains expired (>24h) unresolved request in locked reconciliation state, prevents adjusting other products, and retries exact original payload", async () => {
    const originalPayload = {
      p_product_id: "p1",
      p_adjustment_type: "relative" as const,
      p_quantity: 15,
      p_reason: "Aged shipment reconciliation",
      p_expected_stock: null,
      p_idempotency_key: "22222222-2222-4222-8222-222222222222",
    };

    const staleCreatedAt = Date.now() - UNCERTAIN_ADJUSTMENT_TTL_MS - 60_000;
    persistUncertainAdjustment({
      version: 1,
      actorUserId: "admin-1",
      product: { id: "p1", name: "ESP32 DevKit", slug: "esp32-devkit", stock: 25 },
      request: {
        key: originalPayload.p_idempotency_key,
        payload: originalPayload,
        signature: JSON.stringify({
          p_product_id: "p1",
          p_adjustment_type: "relative",
          p_quantity: 15,
          p_reason: "Aged shipment reconciliation",
          p_expected_stock: null,
        }),
      },
      lastErrorMessage: "Connection interrupted",
      createdAt: staleCreatedAt,
      updatedAt: staleCreatedAt,
    });

    mockState.rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        modified: true,
        idempotent_replay: true,
        adjustment_id: "audit-expired-reconcile",
        product_id: "p1",
        previous_stock: 25,
        new_stock: 40,
        delta: 15,
        adjustment_type: "relative",
      },
      error: null,
    });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(
      await screen.findByText(/expired unconfirmed request — reconciliation required/i)
    ).toBeInTheDocument();
    expect(screen.getByText(/elapsed time does not mean the adjustment failed/i)).toBeInTheDocument();
    expect(screen.getAllByText(originalPayload.p_idempotency_key).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: /back to edit/i })).not.toBeInTheDocument();

    // Dismiss modal momentarily to verify table-level locks and persistent reconciliation banner
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(
      screen.getByText(/expired unconfirmed adjustment — reconciliation required/i)
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Adjust stock for Servo Motor SG90" })).toBeDisabled();

    // Reopen via banner and retry exact original key and payload
    fireEvent.click(screen.getByRole("button", { name: /resume & retry request/i }));
    fireEvent.click(await screen.findByRole("button", { name: /retry same request/i }));
    await waitFor(() => {
      expect(mockState.rpcMock).toHaveBeenCalledTimes(1);
    });
    expect(mockState.rpcMock.mock.calls[0][1]).toEqual(originalPayload);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" })).toBeEnabled();
    });
    expect(window.sessionStorage.getItem(getUncertainAdjustmentStorageKey("admin-1"))).toBeNull();
  });

  it("enforces local auth defense-in-depth across loading, missing user, non-admin, admin, and super_admin", async () => {
    // 1. Auth loading
    mockAuth.loading = true;
    mockAuth.user = null;
    mockAuth.isAdmin = false;
    mockAuth.isSuperAdmin = false;

    const queryClient = new QueryClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByRole("button", { name: "Adjust stock for ESP32 DevKit" })).toBeDisabled();
    expect(screen.getByText(/verifying administrator authentication/i)).toBeInTheDocument();

    // 2. Loaded but missing user
    mockAuth.loading = false;
    mockAuth.user = null;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );
    expect(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" })).toBeDisabled();

    // 3. Loaded customer (non-admin)
    mockAuth.user = { id: "customer-1" };
    mockAuth.isAdmin = false;
    mockAuth.isSuperAdmin = false;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );
    expect(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" })).toBeDisabled();
    expect(screen.getByText(/administrator privileges are required/i)).toBeInTheDocument();

    // 4. Super Admin inherits admin adjustment access cleanly
    mockAuth.user = { id: "super-1" };
    mockAuth.isAdmin = false;
    mockAuth.isSuperAdmin = true;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" })).toBeEnabled();
    });

    // 5. Standard admin also enabled
    mockAuth.user = { id: "admin-1" };
    mockAuth.isAdmin = true;
    mockAuth.isSuperAdmin = false;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" })).toBeEnabled();
    });
  });

  it("ignores stale pending InventoryManagement RPC callbacks after actor switch and cleans up or preserves only original actor storage", async () => {
    let resolveActorASuccess!: (val: unknown) => void;
    mockState.rpcMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveActorASuccess = resolve;
        })
    );

    const queryClient = new QueryClient();
    const view = render(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Adjust stock for ESP32 DevKit" }));
    fireEvent.change(await screen.findByLabelText(/quantity \*/i), { target: { value: "6" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), { target: { value: "Mid-flight switch" } });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    // Storage record was persisted for admin-1 prior to dispatch
    expect(restoreUncertainAdjustment("admin-1").status).toBe("restored");

    // Switch to admin-2 while admin-1's RPC is still in flight
    mockAuth.user = { id: "admin-2" };
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <InventoryManagement />
      </QueryClientProvider>
    );

    expect(screen.queryByText(/unconfirmed stock adjustment pending/i)).not.toBeInTheDocument();

    // Now admin-1's pending RPC resolves definitively -> cleans ONLY admin-1 storage without mutating admin-2 UI
    resolveActorASuccess({
      data: {
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-late-a",
        product_id: "p1",
        previous_stock: 25,
        new_stock: 31,
        delta: 6,
        adjustment_type: "relative",
      },
      error: null,
    });

    await waitFor(() => {
      expect(restoreUncertainAdjustment("admin-1").status).toBe("none");
    });
    expect(screen.queryByText(/unconfirmed stock adjustment pending/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Adjust stock for DHT22 Sensor" })).toBeEnabled();
  });

  it("discards stale out-of-order loadInventory responses after unmount without unhandled errors", async () => {
    let resolveSlowProducts!: (val: unknown) => void;
    const origFrom = vi.mocked(
      (await import("@/integrations/supabase/client")).supabase.from
    );
    origFrom.mockImplementationOnce(() => ({
      select: vi.fn(() => ({
        order: vi.fn(() => ({
          range: vi.fn(
            () =>
              new Promise((resolve) => {
                resolveSlowProducts = resolve;
              })
          ),
        })),
      })),
    }));

    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const view = render(
        <QueryClientProvider client={new QueryClient()}>
          <InventoryManagement />
        </QueryClientProvider>
      );

      view.unmount();
      resolveSlowProducts({ data: mockState.products, error: null });
      await Promise.resolve();
      expect(consoleErrSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it("triggers a fresh loadInventory on actor switch and prevents overlapping out-of-order results from overwriting current actor state", async () => {
    let resolveLoad1!: (val: unknown) => void;
    let resolveLoad2!: (val: unknown) => void;
    let callCount = 0;

    const origFrom = vi.mocked(
      (await import("@/integrations/supabase/client")).supabase.from
    );
    const defaultFromImpl = origFrom.getMockImplementation();

    origFrom.mockImplementation((table: string) => {
      if (table === "products") {
        callCount += 1;
        const currentCall = callCount;
        return {
          select: vi.fn(() => ({
            order: vi.fn(() => ({
              range: vi.fn(
                () =>
                  new Promise((resolve) => {
                    if (currentCall === 1) resolveLoad1 = resolve;
                    else resolveLoad2 = resolve;
                  })
              ),
            })),
          })),
        };
      }
      return {
        select: vi.fn(() => ({
          order: vi.fn().mockResolvedValue({ data: mockState.categories, error: null }),
        })),
      };
    });

    try {
      const queryClient = new QueryClient();
      const view = render(
        <QueryClientProvider client={queryClient}>
          <InventoryManagement />
        </QueryClientProvider>
      );

      // Load #1 started for admin-1; switch to admin-2 while Load #1 is still pending
      expect(callCount).toBe(1);
      mockAuth.user = { id: "admin-2" };
      view.rerender(
        <QueryClientProvider client={queryClient}>
          <InventoryManagement />
        </QueryClientProvider>
      );

      await waitFor(() => {
        expect(callCount).toBe(2);
      });

      // Resolve Load #2 (admin-2) FIRST with fresh product
      resolveLoad2({
        data: [
          {
            id: "p-fresh",
            name: "Fresh Actor2 Product",
            slug: "fresh-actor2",
            category_id: "c1",
            stock: 88,
            is_active: true,
            image_url: null,
          },
        ],
        error: null,
      });

      expect(await screen.findByText("Fresh Actor2 Product")).toBeInTheDocument();

      // Now Load #1 (admin-1) resolves LATE out-of-order with stale product -> must be discarded
      resolveLoad1({
        data: [
          {
            id: "p-stale",
            name: "Stale Actor1 Product",
            slug: "stale-actor1",
            category_id: "c1",
            stock: 11,
            is_active: true,
            image_url: null,
          },
        ],
        error: null,
      });

      await Promise.resolve();
      await Promise.resolve();
      expect(screen.getByText("Fresh Actor2 Product")).toBeInTheDocument();
      expect(screen.queryByText("Stale Actor1 Product")).not.toBeInTheDocument();
    } finally {
      if (defaultFromImpl) {
        origFrom.mockImplementation(defaultFromImpl);
      }
    }
  });
});
