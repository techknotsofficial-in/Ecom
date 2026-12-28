import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import Dashboard from "@/pages/admin/Dashboard";
import ProductsManagement from "@/pages/admin/ProductsManagement";
import CategoriesManagement from "@/pages/admin/CategoriesManagement";
import OrdersManagement from "@/pages/admin/OrdersManagement";
import UsersManagement from "@/pages/admin/UsersManagement";
import CouponsManagement from "@/pages/admin/CouponsManagement";
import AdminLayout from "@/pages/admin/AdminLayout";
import InventoryAuditHistory from "@/components/admin/InventoryAuditHistory";
import ImageUpload from "@/components/ImageUpload";

const mockState = vi.hoisted(() => ({
  toastSpy: vi.fn(),
  rpcSpy: vi.fn(),
  auth: {
    user: { id: "super-1" } as { id: string } | null,
    isAdmin: true,
    isSuperAdmin: true,
    loading: false,
  },
  handlers: {
    productsSelect: vi.fn(),
    productsInsert: vi.fn(),
    productsUpdate: vi.fn(),
    productsUpdateEq: vi.fn(),
    productsDeleteEq: vi.fn(),
    categoriesSelect: vi.fn(),
    categoriesDeleteEq: vi.fn(),
    ordersSelect: vi.fn(),
    orderItemsSelect: vi.fn(),
    profilesSelect: vi.fn(),
    rolesSelect: vi.fn(),
    couponsSelect: vi.fn(),
    couponsInsert: vi.fn(),
    couponsUpdate: vi.fn(),
    couponsUpdateEq: vi.fn(),
    couponsDeleteEq: vi.fn(),
    auditSelect: vi.fn(),
  },
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockState.toastSpy }),
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => mockState.auth,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: (...args: unknown[]) => mockState.rpcSpy(...args),
    storage: {
      from: vi.fn(() => ({
        upload: vi.fn().mockResolvedValue({ error: null }),
        getPublicUrl: vi.fn(() => ({ data: { publicUrl: "https://example.com/new.png" } })),
      })),
    },
    from: vi.fn((table: string) => {
      if (table === "products") {
        return {
          select: (...selectArgs: unknown[]) => {
            // Dashboard head count query
            if (selectArgs[1] && (selectArgs[1] as { head?: boolean }).head) {
              return mockState.handlers.productsSelect("head");
            }
            const chain = {
              ilike: () => chain,
              order: () => ({
                range: () => mockState.handlers.productsSelect("list"),
              }),
            };
            return chain;
          },
          insert: (payload: unknown) => mockState.handlers.productsInsert(payload),
          update: (payload: unknown) => {
            mockState.handlers.productsUpdate(payload);
            return { eq: mockState.handlers.productsUpdateEq };
          },
          delete: () => ({ eq: mockState.handlers.productsDeleteEq }),
        };
      }

      if (table === "categories") {
        return {
          select: () => ({
            order: () => mockState.handlers.categoriesSelect(),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(mockState.handlers.categoriesSelect()).then(onFulfilled, onRejected),
          }),
          insert: vi.fn().mockResolvedValue({ error: null }),
          update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
          delete: () => ({ eq: mockState.handlers.categoriesDeleteEq }),
        };
      }

      if (table === "orders") {
        return {
          select: (...selectArgs: unknown[]) => {
            if (selectArgs[1] && (selectArgs[1] as { head?: boolean }).head) {
              const res = mockState.handlers.ordersSelect("head");
              return Object.assign(Promise.resolve(res), {
                eq: () => Promise.resolve(mockState.handlers.ordersSelect("pending")),
              });
            }
            if (selectArgs[0] === "total") {
              return {
                in: () => Promise.resolve(mockState.handlers.ordersSelect("revenue")),
              };
            }
            const chain = {
              eq: () => chain,
              ilike: () => chain,
              order: () => ({
                limit: () => Promise.resolve(mockState.handlers.ordersSelect("recent")),
                range: () => Promise.resolve(mockState.handlers.ordersSelect("list")),
              }),
            };
            return chain;
          },
          update: vi.fn(() => ({ eq: vi.fn().mockResolvedValue({ error: null }) })),
        };
      }

      if (table === "order_items") {
        return {
          select: () => ({
            eq: () => Promise.resolve(mockState.handlers.orderItemsSelect()),
          }),
        };
      }

      if (table === "profiles") {
        return {
          select: (...selectArgs: unknown[]) => {
            if (selectArgs[1] && (selectArgs[1] as { head?: boolean }).head) {
              return Promise.resolve(mockState.handlers.profilesSelect("head"));
            }
            const chain = {
              ilike: () => chain,
              order: () => ({
                range: () => Promise.resolve(mockState.handlers.profilesSelect("list")),
              }),
            };
            return chain;
          },
        };
      }

      if (table === "user_roles") {
        return {
          select: () => ({
            in: () => Promise.resolve(mockState.handlers.rolesSelect()),
          }),
        };
      }

      if (table === "coupons") {
        return {
          select: () => ({
            order: () => Promise.resolve(mockState.handlers.couponsSelect()),
          }),
          insert: (payload: unknown) => mockState.handlers.couponsInsert(payload),
          update: (payload: unknown) => {
            mockState.handlers.couponsUpdate(payload);
            return { eq: mockState.handlers.couponsUpdateEq };
          },
          delete: () => ({ eq: mockState.handlers.couponsDeleteEq }),
        };
      }

      if (table === "inventory_audit_log") {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              order: () => chain,
              range: () => Promise.resolve(mockState.handlers.auditSelect()),
            };
            return chain;
          },
        };
      }

      return {};
    }),
  },
}));

describe("Batch 3.3C — Admin UX & Accessibility", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.clearAllMocks();
    mockState.auth.user = { id: "super-1" };
    mockState.auth.isSuperAdmin = true;
    mockState.rpcSpy.mockResolvedValue({ data: { error: "not available" }, error: { message: "missing" } });

    mockState.handlers.productsSelect.mockResolvedValue({
      data: [
        {
          id: "prod-1",
          name: "ESP32 DevKit",
          slug: "esp32-devkit-custom",
          description: "Dual-core board",
          price: 499,
          original_price: 599,
          category_id: "cat-1",
          image_url: null,
          stock: 10,
          is_active: true,
          is_featured: false,
          badge: null,
          rating: 0,
          reviews_count: 0,
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
      count: 1,
      error: null,
    });
    mockState.handlers.productsInsert.mockResolvedValue({ error: null });
    mockState.handlers.productsUpdateEq.mockResolvedValue({ error: null });
    mockState.handlers.productsDeleteEq.mockResolvedValue({ error: null });

    mockState.handlers.categoriesSelect.mockResolvedValue({
      data: [
        {
          id: "cat-1",
          name: "Sensors",
          slug: "sensors-acuators",
          description: "Modules and sensors",
          image_url: null,
          icon_name: null,
          display_order: 1,
          is_active: true,
          created_at: "2026-12-01T00:00:00Z",
        },
      ],
      error: null,
    });
    mockState.handlers.categoriesDeleteEq.mockResolvedValue({ error: null });

    mockState.handlers.ordersSelect.mockImplementation((kind: string) => {
      if (kind === "head" || kind === "pending") return { count: 2, error: null };
      if (kind === "revenue") return { data: [{ total: 1200 }], error: null };
      return {
        data: [
          {
            id: "ord-1",
            order_number: "VK-1001",
            created_at: "2026-12-10T00:00:00Z",
            total: 1200,
            status: "pending",
          },
        ],
        count: 1,
        error: null,
      };
    });
    mockState.handlers.orderItemsSelect.mockResolvedValue({ data: [], error: null });

    mockState.handlers.profilesSelect.mockImplementation((kind: string) => {
      if (kind === "head") return { count: 2, error: null };
      return {
        data: [
          {
            id: "prof-2",
            user_id: "admin-2",
            full_name: "Ada Admin",
            phone: null,
            city: "Bengaluru",
            state: "KA",
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
        count: 1,
        error: null,
      };
    });
    mockState.handlers.rolesSelect.mockResolvedValue({
      data: [{ user_id: "admin-2", role: "admin" }],
      error: null,
    });

    mockState.handlers.couponsSelect.mockResolvedValue({
      data: [
        {
          id: "coup-unlimited",
          code: "UNLIM10",
          description: null,
          discount_type: "percentage",
          discount_value: 10,
          min_order_amount: 0,
          max_uses: null,
          used_count: 3,
          is_active: true,
          valid_from: null,
          valid_until: null,
          created_at: "2026-12-01T00:00:00Z",
        },
        {
          id: "coup-zero",
          code: "ZERO50",
          description: null,
          discount_type: "fixed",
          discount_value: 50,
          min_order_amount: 0,
          max_uses: 0,
          used_count: 0,
          is_active: false,
          valid_from: null,
          valid_until: null,
          created_at: "2026-12-02T00:00:00Z",
        },
      ],
      error: null,
    });
    mockState.handlers.couponsInsert.mockResolvedValue({ error: null });
    mockState.handlers.couponsUpdateEq.mockResolvedValue({ error: null });
    mockState.handlers.couponsDeleteEq.mockResolvedValue({ error: null });

    mockState.handlers.auditSelect.mockResolvedValue({
      data: [],
      count: 0,
      error: null,
    });
  });

  it("FE-13: Dashboard shows retryable error instead of zeroed KPIs and recovers on Retry", async () => {
    mockState.handlers.productsSelect.mockResolvedValueOnce({ count: null, error: { message: "boom" } });

    render(<Dashboard />);

    expect(await screen.findByText(/failed to load dashboard data/i)).toBeInTheDocument();
    expect(screen.queryByText("No orders yet.")).not.toBeInTheDocument();

    mockState.handlers.productsSelect.mockResolvedValueOnce({ count: 5, error: null });
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(await screen.findByText("Total Revenue")).toBeInTheDocument();
    expect(screen.getByText("VK-1001")).toBeInTheDocument();
  });

  it("FE-13: OrdersManagement shows retryable error instead of empty state and recovers on Retry", async () => {
    mockState.handlers.ordersSelect.mockImplementationOnce(() => ({
      data: null,
      count: null,
      error: { message: "db error" },
    }));

    render(<OrdersManagement />);

    expect(await screen.findByText(/failed to load orders/i)).toBeInTheDocument();
    expect(screen.queryByText("No orders found.")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText("VK-1001")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "View order VK-1001" })).toBeInTheDocument();
  });

  it("FE-13 & FE-14: CategoriesManagement shows error+Retry on failure and uses AlertDialog for delete", async () => {
    mockState.handlers.categoriesSelect.mockResolvedValueOnce({
      data: null,
      error: { message: "timeout" },
    });
    const confirmSpy = vi.spyOn(window, "confirm");

    render(<CategoriesManagement />);

    expect(await screen.findByText(/failed to load categories/i)).toBeInTheDocument();
    expect(screen.queryByText(/no categories yet/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText("Sensors")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete Sensors" }));
    expect(await screen.findByText("Delete category?")).toBeInTheDocument();
    expect(screen.getByText(/become uncategorized/i)).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete Category" }));
    await waitFor(() => {
      expect(mockState.handlers.categoriesDeleteEq).toHaveBeenCalledWith("id", "cat-1");
    });
    confirmSpy.mockRestore();
  });

  it("FE-17 & FE-14: ProductsManagement preserves existing slug on edit, clears category, and confirms delete via AlertDialog", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    render(
      <MemoryRouter>
        <ProductsManagement />
      </MemoryRouter>
    );

    expect(await screen.findByText("ESP32 DevKit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit ESP32 DevKit" }));
    const nameInput = await screen.findByLabelText(/name \*/i);
    const slugInput = screen.getByLabelText("Slug");

    fireEvent.change(nameInput, { target: { value: "ESP32 DevKit Pro" } });
    expect(slugInput).toHaveValue("esp32-devkit-custom");

    // Clear category via accessible No Category option
    fireEvent.click(screen.getByLabelText("Category"));
    fireEvent.click(await screen.findByRole("option", { name: /no category \(uncategorized\)/i }));

    fireEvent.click(screen.getByRole("button", { name: /update product/i }));
    await waitFor(() => {
      expect(mockState.handlers.productsUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "ESP32 DevKit Pro",
          slug: "esp32-devkit-custom",
          category_id: null,
        })
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete ESP32 DevKit" }));
    expect(await screen.findByText("Delete product?")).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockState.handlers.productsDeleteEq).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete ESP32 DevKit" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete Product" }));
    await waitFor(() => {
      expect(mockState.handlers.productsDeleteEq).toHaveBeenCalledWith("id", "prod-1");
    });
    confirmSpy.mockRestore();
  });

  it("FE-18 & FE-14: CouponsManagement shows max_uses=0 accurately, validates usage limit, and confirms delete via AlertDialog", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    render(<CouponsManagement />);

    expect(await screen.findByText("3 / Unlimited")).toBeInTheDocument();
    expect(screen.getByText("0 / 0 (limit reached)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /add coupon/i }));
    fireEvent.change(await screen.findByLabelText(/code \*/i), { target: { value: "SAVE25" } });
    fireEvent.change(screen.getByLabelText(/value \*/i), { target: { value: "25" } });
    fireEvent.change(screen.getByLabelText(/max uses/i), { target: { value: "0" } });

    fireEvent.click(screen.getByRole("button", { name: /^create$/i }));
    expect(await screen.findByText(/immediately exhausted/i)).toBeInTheDocument();
    expect(mockState.handlers.couponsInsert).not.toHaveBeenCalled();

    // Percentage > 100 rejected
    fireEvent.change(screen.getByLabelText(/max uses/i), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/value \*/i), { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: /^create$/i }));
    expect(await screen.findByText(/cannot exceed 100%/i)).toBeInTheDocument();
    expect(mockState.handlers.couponsInsert).not.toHaveBeenCalled();

    // Valid unlimited coupon sends explicit null max_uses
    fireEvent.change(screen.getByLabelText(/value \*/i), { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(mockState.handlers.couponsInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "SAVE25",
          discount_value: 15,
          max_uses: null,
        })
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Delete coupon ZERO50" }));
    expect(await screen.findByText("Delete coupon?")).toBeInTheDocument();
    expect(confirmSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete Coupon" }));
    await waitFor(() => {
      expect(mockState.handlers.couponsDeleteEq).toHaveBeenCalledWith("id", "coup-zero");
    });
    confirmSpy.mockRestore();
  });

  it("FE-13 & FE-20: UsersManagement warns on role fetch error and confirms role changes via AlertDialog", async () => {
    mockState.handlers.rolesSelect.mockResolvedValueOnce({
      data: null,
      error: { message: "roles failed" },
    });

    render(<UsersManagement />);

    expect(await screen.findByText(/role data incomplete/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Make Admin" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByRole("button", { name: "Remove Admin" })).toBeEnabled();

    mockState.rpcSpy.mockResolvedValueOnce({
      data: { success: true, modified: true, message: "Role removed." },
      error: null,
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove Admin" }));
    expect(await screen.findByText("Remove Admin access?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mockState.rpcSpy).not.toHaveBeenCalledWith("manage_user_role", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: "Remove Admin" }));
    const dialogConfirmButtons = await screen.findAllByRole("button", { name: "Remove Admin" });
    fireEvent.click(dialogConfirmButtons[dialogConfirmButtons.length - 1]);

    await waitFor(() => {
      expect(mockState.rpcSpy).toHaveBeenCalledWith("manage_user_role", {
        p_target_user_id: "admin-2",
        p_role: "admin",
        p_action: "REVOKE",
      });
    });
  });

  it("FE-16: ImageUpload renders always-visible accessible Replace and Remove controls", () => {
    const onChange = vi.fn();
    render(<ImageUpload value="https://example.com/product.png" onChange={onChange} />);

    const replaceBtn = screen.getByRole("button", { name: "Replace product image" });
    const removeBtn = screen.getByRole("button", { name: "Remove product image" });

    expect(replaceBtn).toHaveAttribute("type", "button");
    expect(removeBtn).toHaveAttribute("type", "button");
    expect(replaceBtn.closest(".opacity-0")).toBeNull();
    expect(removeBtn.closest(".opacity-0")).toBeNull();

    fireEvent.click(removeBtn);
    expect(onChange).toHaveBeenCalledWith("");
  });

  it("FE-20: AdminLayout mobile buttons meet 44px sizing and InventoryAuditHistory upgrades error+badge UX", async () => {
    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <Routes>
          <Route path="/admin" element={<AdminLayout />}>
            <Route index element={<div>Admin Home</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );

    expect(screen.getByRole("button", { name: "Open admin menu" }).className).toContain("h-11 w-11");
    expect(screen.getByRole("button", { name: "Close admin menu" }).className).toContain("h-11 w-11");

    mockState.handlers.auditSelect.mockResolvedValueOnce({
      data: null,
      count: null,
      error: { message: "denied" },
    });
    render(<InventoryAuditHistory />);

    expect(await screen.findByText(/unable to load inventory audit history/i)).toBeInTheDocument();
    expect(screen.queryByText("No inventory audit records found.")).not.toBeInTheDocument();

    mockState.handlers.auditSelect.mockResolvedValueOnce({
      data: [
        {
          id: "aud-1",
          product_id: null,
          product_slug: "old-sensor",
          product_name: "Old Sensor",
          actor_id: null,
          actor_name: null,
          actor_email: null,
          adjustment_type: "relative",
          delta: -2,
          previous_stock: 5,
          new_stock: 3,
          reason: "Damaged",
          created_at: "2026-12-10T10:00:00Z",
        },
      ],
      count: 1,
      error: null,
    });

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    const deletedBadge = await screen.findByText("Deleted Product");
    const removedBadge = screen.getByText("Removed Account");
    expect(deletedBadge.className).toContain("text-xs");
    expect(removedBadge.className).toContain("text-xs");
  });
});
