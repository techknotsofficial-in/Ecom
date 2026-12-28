import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Checkout from "@/pages/Checkout";

// Mock Supabase
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: vi.fn().mockResolvedValue({
        data: { session: { access_token: "mock_jwt_token_123" } },
        error: null,
      }),
      onAuthStateChange: vi.fn().mockReturnValue({
        data: { subscription: { unsubscribe: vi.fn() } },
      }),
    },
  },
}));

// Mock AuthContext
const mockUser = { id: "user_123", email: "test@example.com" };
vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mockUser,
    session: { access_token: "mock_jwt_token_123" },
    loading: false,
  }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Mock CartContext
let mockItems = [
  {
    product: {
      id: "prod_1",
      name: "ESP32 Dev Board",
      price: 499,
      image_url: "https://example.com/esp32.jpg",
      stock: 10,
    },
    quantity: 2,
  },
];
const mockClearCart = vi.fn();

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => ({
    items: mockItems,
    clearCart: mockClearCart,
    cartLoaded: true,
  }),
  CartProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Mock Toast
const mockToast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

describe("Checkout Modal Lifecycle & Processing State", () => {
  const createJsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  beforeEach(() => {
    vi.clearAllMocks();
    (window as any).Razorpay = undefined;
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (typeof url === "string" && url.includes("postalpincode.in")) {
        return Promise.resolve(
          createJsonResponse([
            {
              Status: "Success",
              PostOffice: [{ District: "Bangalore", State: "Karnataka" }],
            },
          ])
        );
      }
      return Promise.resolve(
        createJsonResponse({
          success: true,
          orderNumber: "ORD-MOCK-999",
          internalOrderId: "int-mock-999",
          razorpayOrder: { id: "order_rzp_mock", amount: 99800 },
        })
      );
    });
  });

  const fillValidAddress = async (container: HTMLElement) => {
    const inputs = container.querySelectorAll("input");
    // input 0: Full Name, input 1: Phone
    fireEvent.change(inputs[0], { target: { value: "John Doe" } });
    fireEvent.change(inputs[1], { target: { value: "9876543210" } });
    const textarea = container.querySelector("textarea");
    if (textarea) {
      fireEvent.change(textarea, { target: { value: "123 Tech Street, Indiranagar" } });
    }
    // input 4: Pincode (last input in address form)
    if (inputs.length >= 5) {
      fireEvent.change(inputs[4], { target: { value: "560001" } });
    }

    // Wait for postal pincode API to populate City and State
    await waitFor(() => {
      expect(screen.getByDisplayValue("Bangalore")).toBeInTheDocument();
      expect(screen.getByDisplayValue("Karnataka")).toBeInTheDocument();
    });

    // Select Prepaid (UPI) payment method
    fireEvent.click(screen.getByText("UPI Payment"));
  };

  it("1. Rejects prepaid checkout gracefully when VITE_RAZORPAY_KEY_ID is missing", async () => {
    const origKey = import.meta.env.VITE_RAZORPAY_KEY_ID;
    import.meta.env.VITE_RAZORPAY_KEY_ID = "";

    try {
      const { container } = render(
        <MemoryRouter>
          <Checkout />
        </MemoryRouter>
      );

      await fillValidAddress(container);

      const placeOrderBtn = screen.getByRole("button", { name: /place order/i });
      fireEvent.click(placeOrderBtn);

      await waitFor(() => {
        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "Payment Gateway Unavailable",
            variant: "destructive",
          })
        );
      });

      // Processing state must be reset so button is re-enabled
      expect(placeOrderBtn).not.toBeDisabled();
    } finally {
      import.meta.env.VITE_RAZORPAY_KEY_ID = origKey;
    }
  });

  it("2. Rejects prepaid checkout gracefully when Razorpay SDK script is not loaded", async () => {
    import.meta.env.VITE_RAZORPAY_KEY_ID = "rzp_test_valid_key";
    (window as any).Razorpay = undefined;

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);

    const placeOrderBtn = screen.getByRole("button", { name: /place order/i });
    fireEvent.click(placeOrderBtn);

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Payment Gateway Error",
          variant: "destructive",
        })
      );
    });

    // SDK preflight must block /create-order so no orphan pending order is created
    const createOrderCalls = vi
      .mocked(global.fetch)
      .mock.calls.filter(([url]) => typeof url === "string" && url.includes("/create-order"));
    expect(createOrderCalls).toHaveLength(0);

    expect(placeOrderBtn).not.toBeDisabled();
  });

  it("3. Keeps button disabled while modal is open, and resets processing on modal dismissal", async () => {
    import.meta.env.VITE_RAZORPAY_KEY_ID = "rzp_test_valid_key";

    let modalConfig: any = null;

    const mockOpen = vi.fn();
    const mockOn = vi.fn();

    (window as any).Razorpay = vi.fn().mockImplementation((options: any) => {
      modalConfig = options;
      return {
        open: mockOpen,
        on: mockOn,
      };
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);

    const placeOrderBtn = screen.getByRole("button", { name: /place order/i });
    fireEvent.click(placeOrderBtn);

    await waitFor(() => {
      expect(mockOpen).toHaveBeenCalled();
    });

    // While modal is open, processing is true and button is disabled
    expect(screen.getByRole("button", { name: /processing/i })).toBeDisabled();

    // Trigger modal dismissal (user closed Razorpay popup)
    modalConfig.modal.ondismiss();

    // Processing must be reset to false and button re-enabled
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /place order/i })).not.toBeDisabled();
    });
  });

  it("4. Resets processing state when payment.failed event is emitted", async () => {
    import.meta.env.VITE_RAZORPAY_KEY_ID = "rzp_test_valid_key";

    let onFailedCallback: any = null;

    (window as any).Razorpay = vi.fn().mockImplementation(() => {
      return {
        open: vi.fn(),
        on: (event: string, cb: any) => {
          if (event === "payment.failed") onFailedCallback = cb;
        },
      };
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);

    const placeOrderBtn = screen.getByRole("button", { name: /place order/i });
    fireEvent.click(placeOrderBtn);

    await waitFor(() => {
      expect(onFailedCallback).not.toBeNull();
    });

    // Gateway declines payment
    onFailedCallback({ error: { description: "Card declined by bank" } });

    const safeMessage =
      "Your payment could not be completed. No charge was confirmed. You can try again or choose Cash on Delivery.";

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Payment Failed",
          description: safeMessage,
        })
      );
    });

    // Raw gateway description must not be exposed in UI or toast
    expect(screen.getByRole("alert")).toHaveTextContent(safeMessage);
    expect(screen.queryByText(/Card declined by bank/i)).not.toBeInTheDocument();

    expect(screen.getByRole("button", { name: /place order/i })).not.toBeDisabled();
  });
});
