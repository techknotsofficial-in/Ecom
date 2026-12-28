import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import UserDashboard from "@/pages/UserDashboard";

const mockProfileMaybeSingle = vi.fn();
const mockOrdersOrder = vi.fn();
const mockTrackingOrder = vi.fn();
const mockProfileUpdateEq = vi.fn();
const mockProfileUpdate = vi.fn((_payload: unknown) => ({ eq: mockProfileUpdateEq }));
const mockSignOut = vi.fn();
const mockResetPassword = vi.fn();
const mockRevokeAllSessions = vi.fn();
const mockToast = vi.fn();

const mockUser = {
  id: "user-123",
  email: "arjun@volkitz.in",
  created_at: "2026-04-10T00:00:00Z",
};

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (table: string) => {
      if (table === "profiles") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => mockProfileMaybeSingle(),
            }),
          }),
          update: (payload: unknown) => mockProfileUpdate(payload),
        };
      }
      if (table === "orders") {
        return {
          select: () => ({
            eq: () => ({
              order: () => mockOrdersOrder(),
            }),
          }),
        };
      }
      if (table === "order_tracking") {
        return {
          select: () => ({
            eq: () => ({
              order: () => mockTrackingOrder(),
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
  },
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mockUser,
    signOut: mockSignOut,
    resetPassword: mockResetPassword,
    revokeAllSessions: mockRevokeAllSessions,
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

const sampleProfile = {
  id: "prof-1",
  user_id: "user-123",
  full_name: "Arjun Kumar",
  phone: "9876543210",
  address: "42 Anna Salai, Teynampet",
  city: "Chennai",
  state: "Tamil Nadu",
  pincode: "600018",
  avatar_url: null,
  created_at: "2026-04-10T00:00:00Z",
};

const sampleOrders = [
  {
    id: "ord-1",
    order_number: "VK-2026-1001",
    status: "shipped",
    subtotal: 1200,
    discount: 0,
    shipping: 0,
    total: 1200,
    coupon_code: null,
    shipping_address: {
      full_name: "Arjun Kumar",
      phone: "9876543210",
      address_line: "42 Anna Salai",
      city: "Chennai",
      state: "Tamil Nadu",
      pincode: "600018",
    },
    notes: null,
    created_at: "2026-11-12T10:00:00Z",
  },
  {
    id: "ord-2",
    order_number: "VK-2026-1002",
    status: "delivered",
    subtotal: 499,
    discount: 0,
    shipping: 79,
    total: 578,
    coupon_code: null,
    shipping_address: null,
    notes: null,
    created_at: "2026-10-01T10:00:00Z",
  },
  {
    id: "ord-3",
    order_number: "VK-2026-1003",
    status: "pending",
    subtotal: 300,
    discount: 0,
    shipping: 79,
    total: 379,
    coupon_code: null,
    shipping_address: null,
    notes: null,
    created_at: "2026-09-15T10:00:00Z",
  },
  {
    id: "ord-4",
    order_number: "VK-2026-1004",
    status: "cancelled",
    subtotal: 250,
    discount: 0,
    shipping: 79,
    total: 329,
    coupon_code: null,
    shipping_address: null,
    notes: null,
    created_at: "2026-08-02T10:00:00Z",
  },
];

function renderDashboard(initialEntry = "/dashboard") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Routes>
        <Route path="/dashboard" element={<UserDashboard />} />
        <Route path="/auth" element={<div>Auth Page</div>} />
        <Route path="/" element={<div>Home Page</div>} />
        <Route path="/products" element={<div>Products Page</div>} />
      </Routes>
    </MemoryRouter>
  );
}

describe("Batch 2.5: Customer Profile Redesign (UserDashboard)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProfileMaybeSingle.mockResolvedValue({ data: sampleProfile, error: null });
    mockOrdersOrder.mockResolvedValue({ data: sampleOrders, error: null });
    mockTrackingOrder.mockResolvedValue({
      data: [
        {
          id: "trk-1",
          order_id: "ord-1",
          status: "shipped",
          description: "Dispatched via courier",
          tracking_id: "SR-998877",
          created_at: "2026-11-13T12:00:00Z",
        },
      ],
      error: null,
    });
    mockProfileUpdateEq.mockResolvedValue({ error: null });
    mockSignOut.mockResolvedValue(undefined);
    mockResetPassword.mockResolvedValue({ error: null });
    mockRevokeAllSessions.mockResolvedValue({ error: null });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("renders identity header with initials fallback, real member-since date, and top 3 orders without fake badges", async () => {
    renderDashboard();

    const heading = await screen.findByRole("heading", { level: 1, name: "Arjun Kumar" });
    expect(heading).toBeVisible();
    expect(screen.getByText("AK")).toBeInTheDocument();
    expect(screen.getByText(/Member since Apr 2026/i)).toBeInTheDocument();

    // Overview caps recent orders to 3
    expect(screen.getByText("VK-2026-1001")).toBeInTheDocument();
    expect(screen.getByText("VK-2026-1002")).toBeInTheDocument();
    expect(screen.getByText("VK-2026-1003")).toBeInTheDocument();
    expect(screen.queryByText("VK-2026-1004")).not.toBeInTheDocument();

    // No invented membership tiers or verification badges
    expect(document.body.textContent).not.toMatch(/Gold Member|Verified Account|Loyalty Points/i);
  });

  it("falls back to initials if avatar_url fails to load", async () => {
    mockProfileMaybeSingle.mockResolvedValueOnce({
      data: { ...sampleProfile, avatar_url: "https://example.invalid/avatar.png" },
      error: null,
    });

    renderDashboard();

    const img = await screen.findByRole("img", { name: "Arjun Kumar profile photo" });
    fireEvent.error(img);
    expect(screen.getByText("AK")).toBeInTheDocument();
  });

  it("validates Indian phone on Personal Information, preserves read-only email, discards edits, and saves normalized phone", async () => {
    renderDashboard("/dashboard?tab=profile");

    const emailInput = await screen.findByLabelText(/Email address/i);
    expect(emailInput).toHaveAttribute("readonly");
    expect(emailInput).toHaveValue("arjun@volkitz.in");

    const phoneInput = screen.getByLabelText(/Phone number/i);
    fireEvent.change(phoneInput, { target: { value: "+1 555 123 4567" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Indian/i);
    expect(phoneInput).toHaveAttribute("aria-invalid", "true");
    expect(mockProfileUpdate).not.toHaveBeenCalled();

    // Discard restores saved value
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(phoneInput).toHaveValue("9876543210");
    expect(phoneInput).toHaveAttribute("aria-invalid", "false");

    // Valid +91 phone normalizes and saves
    fireEvent.change(phoneInput, { target: { value: "+91 98765 11111" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(mockProfileUpdate).toHaveBeenCalledWith({
        full_name: "Arjun Kumar",
        phone: "9876511111",
      });
      expect(mockProfileUpdateEq).toHaveBeenCalledWith("user_id", "user-123");
    });
    expect(await screen.findByText("Personal information saved.")).toBeInTheDocument();
  });

  it("manages Saved Shipping Address with pincode validation and AlertDialog removal confirmation", async () => {
    renderDashboard("/dashboard?tab=address");

    expect(await screen.findByText("42 Anna Salai, Teynampet")).toBeInTheDocument();
    expect(screen.getByText(/stores one shipping address/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Edit address/i }));
    const pincodeInput = screen.getByLabelText(/Pincode/i);
    fireEvent.change(pincodeInput, { target: { value: "6000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/6-digit Indian pincode/i);
    expect(pincodeInput).toHaveAttribute("aria-invalid", "true");
    expect(mockProfileUpdate).not.toHaveBeenCalled();

    fireEvent.change(pincodeInput, { target: { value: "600020" } });
    fireEvent.click(screen.getByRole("button", { name: "Save address" }));

    await waitFor(() => {
      expect(mockProfileUpdate).toHaveBeenCalledWith({
        address: "42 Anna Salai, Teynampet",
        city: "Chennai",
        state: "Tamil Nadu",
        pincode: "600020",
      });
    });

    // Removal opens AlertDialog confirmation
    fireEvent.click(await screen.findByRole("button", { name: /Remove/i }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Remove saved shipping address?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove address" }));

    await waitFor(() => {
      expect(mockProfileUpdate).toHaveBeenLastCalledWith({
        address: null,
        city: null,
        state: null,
        pincode: null,
      });
    });
  });

  it("opens Order Details & Tracking from Overview, renders breakdown + tracking ID, and retries on tracking error", async () => {
    mockTrackingOrder.mockResolvedValueOnce({ data: null, error: new Error("timeout") });

    renderDashboard();

    const detailButtons = await screen.findAllByRole("button", { name: "View details" });
    fireEvent.click(detailButtons[0]);

    // Navigates to Orders tab and shows error with Retry
    expect(await screen.findByRole("heading", { name: "Order History" })).toBeInTheDocument();
    expect(await screen.findByText(/Unable to load tracking updates right now/i)).toBeInTheDocument();
    expect(screen.getByText("42 Anna Salai")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/SR-998877/)).toBeInTheDocument();
    expect(screen.getByText("Dispatched via courier")).toBeInTheDocument();
  });

  it("handles Security password reset and gates global session revocation strictly to staging mode", async () => {
    vi.stubEnv("MODE", "production");
    const { unmount } = renderDashboard("/dashboard?tab=security");

    expect(await screen.findByRole("heading", { name: "Account Security" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Revoke All Staging Sessions/i })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    await waitFor(() => {
      expect(mockResetPassword).toHaveBeenCalledWith("arjun@volkitz.in");
    });
    expect(
      await screen.findByText(/Password reset instructions have been sent/i)
    ).toBeInTheDocument();

    unmount();

    vi.stubEnv("MODE", "staging");
    renderDashboard("/dashboard?tab=security");
    const revokeBtn = await screen.findByRole("button", {
      name: /Revoke All Staging Sessions \(Global Sign Out\)/i,
    });
    fireEvent.click(revokeBtn);

    await waitFor(() => {
      expect(mockRevokeAllSessions).toHaveBeenCalledTimes(1);
    });
    expect(await screen.findByText("Auth Page")).toBeInTheDocument();
  });

  it("shows empty states cleanly when user has no orders and no saved address", async () => {
    mockProfileMaybeSingle.mockResolvedValueOnce({
      data: { ...sampleProfile, address: null, city: null, state: null, pincode: null },
      error: null,
    });
    mockOrdersOrder.mockResolvedValueOnce({ data: [], error: null });

    renderDashboard();

    expect(await screen.findByText("No orders placed yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Browse Products" })).toHaveAttribute("href", "/products");
    expect(screen.getByText(/No shipping address saved yet/i)).toBeInTheDocument();
  });

  it("shows an error alert with Retry when both profile and orders fail to load", async () => {
    mockProfileMaybeSingle.mockResolvedValueOnce({ data: null, error: new Error("network") });
    mockOrdersOrder.mockResolvedValueOnce({ data: null, error: new Error("network") });

    renderDashboard();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Could not load your account details/i);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(mockProfileMaybeSingle).toHaveBeenCalledTimes(2);
    });
  });
});
