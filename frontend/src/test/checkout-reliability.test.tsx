import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Checkout from "@/pages/Checkout";
import {
  CREATE_ORDER_PENDING_ERROR,
  IDEMPOTENCY_CONFLICT_ERROR,
  parseCheckoutJsonResponse,
} from "@/lib/checkoutResponse";

const CHECKOUT_KEY = "volkitz_checkout_idempotency_v1";

interface RazorpayMockOptions {
  handler: (response: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) => void;
}

type RazorpayMockWindow = Window & {
  Razorpay?: new (options: RazorpayMockOptions) => { open: () => void; on: () => void };
};

const mockToast = vi.hoisted(() => vi.fn());
const mockClearCart = vi.hoisted(() => vi.fn());
const mockRevalidateCart = vi.hoisted(() => vi.fn());
const mockGetSession = vi.hoisted(() => vi.fn());

const mockItems = [
  {
    product: {
      id: "prod_1",
      name: "ESP32 Dev Board",
      slug: "esp32-dev-board",
      price: 500,
      original_price: null,
      image_url: "https://example.com/esp32.jpg",
      category_id: "c1",
      description: "IoT board",
      rating: 4.5,
      reviews_count: 10,
      badge: null,
      images: [],
      specifications: null,
      is_featured: false,
      is_active: true,
      stock: 10,
      created_at: "",
      updated_at: "",
    },
    quantity: 2,
  },
];

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: mockGetSession,
      onAuthStateChange: vi.fn().mockReturnValue({
        data: { subscription: { unsubscribe: vi.fn() } },
      }),
    },
  },
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user_rel_1", email: "buyer@example.test" },
    session: { access_token: "mock_jwt_token" },
    loading: false,
  }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => ({
    items: mockItems,
    totalItems: 2,
    totalPrice: 1000,
    isOpen: false,
    cartLoaded: true,
    revalidating: false,
    revalidationError: null,
    itemIssues: {},
    priceChanges: {},
    hasBlockingIssues: false,
    clearCart: mockClearCart,
    revalidateCart: mockRevalidateCart,
  }),
  CartProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const mockPostalLookup = () =>
  jsonResponse([
    {
      Status: "Success",
      PostOffice: [{ District: "Bangalore", State: "Karnataka" }],
    },
  ]);

const fillValidAddress = async (container: HTMLElement, methodLabel?: string) => {
  const inputs = container.querySelectorAll("input");
  fireEvent.change(inputs[0], { target: { value: "Test Buyer" } });
  fireEvent.change(inputs[1], { target: { value: "9876543210" } });
  fireEvent.change(container.querySelector("textarea")!, {
    target: { value: "10 Maker Street" },
  });
  fireEvent.change(inputs[4], { target: { value: "560001" } });

  await waitFor(() => {
    expect(screen.getByDisplayValue("Bangalore")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Karnataka")).toBeInTheDocument();
  });

  if (methodLabel) {
    fireEvent.click(screen.getByText(methodLabel));
  }
};

const getHeaderIdempotencyKey = (init?: RequestInit): string => {
  const headers = init?.headers as Record<string, string> | undefined;
  return headers?.["Idempotency-Key"] || "";
};

describe("Checkout reliability patch", () => {
  const originalFetch = global.fetch;
  const origKey = import.meta.env.VITE_RAZORPAY_KEY_ID;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({
      data: { session: { access_token: "mock_jwt_token" } },
      error: null,
    });
    window.sessionStorage.clear();
    (window as RazorpayMockWindow).Razorpay = undefined;
    import.meta.env.VITE_RAZORPAY_KEY_ID = "rzp_test_rel";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    global.fetch = originalFetch;
    import.meta.env.VITE_RAZORPAY_KEY_ID = origKey;
  });

  it("parseCheckoutJsonResponse treats HTTP 202 and 409 as safe non-success errors", async () => {
    const r202 = await parseCheckoutJsonResponse(
      jsonResponse({ success: true, message: "INTERNAL_PENDING_DETAIL" }, 202),
      "fallback"
    );
    expect(r202.ok).toBe(false);
    expect(r202.status).toBe(202);
    expect(r202.errorMessage).toBe(CREATE_ORDER_PENDING_ERROR);
    expect(r202.errorMessage).not.toContain("INTERNAL_PENDING_DETAIL");

    const r409 = await parseCheckoutJsonResponse(
      jsonResponse({ success: false, message: "RAW_SQL_CONFLICT" }, 409),
      "fallback"
    );
    expect(r409.ok).toBe(false);
    expect(r409.status).toBe(409);
    expect(r409.errorMessage).toBe(IDEMPOTENCY_CONFLICT_ERROR);
    expect(r409.errorMessage).not.toContain("RAW_SQL_CONFLICT");
  });

  it("handles HTTP 202 on POST /create-order without clearing cart, key, or confirming order", async () => {
    const sentKeys: string[] = [];
    const mockOpen = vi.fn();
    (window as RazorpayMockWindow).Razorpay = vi.fn().mockImplementation(() => ({
      open: mockOpen,
      on: vi.fn(),
    }));

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        sentKeys.push(getHeaderIdempotencyKey(init));
        return Promise.resolve(
          jsonResponse({ success: true, internalOrderId: "ord-pending-1" }, 202)
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container, "UPI Payment");
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(CREATE_ORDER_PENDING_ERROR);
    });

    expect(screen.getByRole("link", { name: /check your orders page/i })).toHaveAttribute(
      "href",
      "/dashboard?tab=orders"
    );
    expect(screen.queryByRole("heading", { name: /order confirmed/i })).not.toBeInTheDocument();
    expect(mockClearCart).not.toHaveBeenCalled();
    expect(mockOpen).not.toHaveBeenCalled();

    const stored = JSON.parse(window.sessionStorage.getItem(CHECKOUT_KEY) || "{}");
    expect(stored.key).toBe(sentKeys[0]);
    expect(sentKeys[0]).toMatch(/^[A-Za-z0-9:_-]{16,128}$/);
  });

  it("handles HTTP 409 safely without rotating or clearing the existing idempotency key", async () => {
    const sentKeys: string[] = [];
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        sentKeys.push(getHeaderIdempotencyKey(init));
        return Promise.resolve(
          jsonResponse(
            { success: false, code: "IDEMPOTENCY_KEY_CONFLICT", message: "SECRET_INTERNAL_CONFLICT" },
            409
          )
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(IDEMPOTENCY_CONFLICT_ERROR);
    });

    expect(screen.getByRole("alert")).not.toHaveTextContent("SECRET_INTERNAL_CONFLICT");
    expect(screen.getByRole("link", { name: /check your orders page/i })).toHaveAttribute(
      "href",
      "/dashboard?tab=orders"
    );
    expect(mockClearCart).not.toHaveBeenCalled();

    // Retry reuses the exact same key (never rotates or clears on 409)
    const keyAfterFirst = JSON.parse(window.sessionStorage.getItem(CHECKOUT_KEY) || "{}").key;
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(sentKeys).toHaveLength(2);
    });

    expect(sentKeys[0]).toBe(keyAfterFirst);
    expect(sentKeys[1]).toBe(sentKeys[0]);
  });

  it("preserves and reuses the same idempotency key after a timeout (AbortError)", async () => {
    const sentKeys: string[] = [];
    let attempt = 0;

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        attempt += 1;
        sentKeys.push(getHeaderIdempotencyKey(init));
        if (attempt === 1) {
          return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
        }
        return Promise.resolve(
          jsonResponse({ success: true, orderNumber: "ORD-COD-RETRY-1" })
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/timed out/i);
    });

    expect(screen.getByRole("link", { name: /check your orders page/i })).toHaveAttribute(
      "href",
      "/dashboard?tab=orders"
    );
    expect(mockClearCart).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(CHECKOUT_KEY)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /order confirmed/i })).toBeInTheDocument();
    });

    expect(sentKeys).toHaveLength(2);
    expect(sentKeys[1]).toBe(sentKeys[0]);
    expect(window.sessionStorage.getItem(CHECKOUT_KEY)).toBeNull();
    expect(mockClearCart).toHaveBeenCalledTimes(1);
  });

  it("warns when sessionStorage fails and still reuses the same in-memory key across retries", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("SecurityError", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });

    const sentKeys: string[] = [];
    let attempt = 0;

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        attempt += 1;
        sentKeys.push(getHeaderIdempotencyKey(init));
        if (attempt === 1) {
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        return Promise.resolve(
          jsonResponse({ success: true, orderNumber: "ORD-COD-MEM-1" })
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(/session storage is unavailable/i);
    });
    expect(screen.getByRole("status")).toHaveTextContent(/do not refresh/i);

    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /order confirmed/i })).toBeInTheDocument();
    });

    expect(sentKeys).toHaveLength(2);
    expect(sentKeys[0]).toMatch(/^[A-Za-z0-9:_-]{16,128}$/);
    expect(sentKeys[1]).toBe(sentKeys[0]);
  });

  it("reuses the same in-memory key when only sessionStorage.setItem fails", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    });

    const sentKeys: string[] = [];
    let attempt = 0;

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        attempt += 1;
        sentKeys.push(getHeaderIdempotencyKey(init));
        if (attempt === 1) {
          return Promise.resolve(jsonResponse({ success: false }, 503));
        }
        return Promise.resolve(
          jsonResponse({ success: true, orderNumber: "ORD-COD-SETFAIL-1" })
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(/session storage is unavailable/i);
    });

    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /order confirmed/i })).toBeInTheDocument();
    });

    expect(sentKeys).toHaveLength(2);
    expect(sentKeys[1]).toBe(sentKeys[0]);
  });

  it("completes COD checkout, sends matching header/body key, and clears storage on confirmation", async () => {
    let headerKey = "";
    let bodyKey = "";

    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        headerKey = getHeaderIdempotencyKey(init);
        bodyKey = JSON.parse(String(init?.body || "{}")).idempotencyKey;
        return Promise.resolve(jsonResponse({ success: true, orderNumber: "ORD-COD-OK" }));
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container);
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /order confirmed/i })).toBeInTheDocument();
    });

    expect(headerKey).toMatch(/^[A-Za-z0-9:_-]{16,128}$/);
    expect(bodyKey).toBe(headerKey);
    expect(window.sessionStorage.getItem(CHECKOUT_KEY)).toBeNull();
    expect(mockClearCart).toHaveBeenCalledTimes(1);
  });

  it("keeps key until prepaid /checkout/verify succeeds and clears storage only after confirmation", async () => {
    let capturedOptions: RazorpayMockOptions | null = null;
    (window as RazorpayMockWindow).Razorpay = vi.fn().mockImplementation((opts: RazorpayMockOptions) => {
      capturedOptions = opts;
      return { open: vi.fn(), on: vi.fn() };
    });

    let headerKey = "";
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("postalpincode.in")) return Promise.resolve(mockPostalLookup());
      if (url.includes("/create-order")) {
        headerKey = getHeaderIdempotencyKey(init);
        return Promise.resolve(
          jsonResponse({
            success: true,
            orderNumber: "ORD-PREPAID-OK",
            internalOrderId: "int-prepaid-1",
            razorpayOrder: { id: "order_rzp_1", amount: 100000 },
          })
        );
      }
      if (url.includes("/checkout/verify")) {
        return Promise.resolve(
          jsonResponse({ success: true, orderNumber: "ORD-PREPAID-OK" })
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    const { container } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await fillValidAddress(container, "UPI Payment");
    fireEvent.click(screen.getByRole("button", { name: /place order/i }));

    await waitFor(() => {
      expect(capturedOptions).not.toBeNull();
    });

    // Key must still be stored before verification completes
    const storedBeforeVerify = JSON.parse(window.sessionStorage.getItem(CHECKOUT_KEY) || "{}");
    expect(storedBeforeVerify.key).toBe(headerKey);

    capturedOptions!.handler({
      razorpay_order_id: "order_rzp_1",
      razorpay_payment_id: "pay_rzp_1",
      razorpay_signature: "sig_rzp_1",
    });

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /payment verified & order confirmed/i })
      ).toBeInTheDocument();
    });

    expect(window.sessionStorage.getItem(CHECKOUT_KEY)).toBeNull();
    expect(mockClearCart).toHaveBeenCalledTimes(1);
  });

  it("recovers finalized order status on refresh without fabricated zero totals", async () => {
    window.sessionStorage.setItem(
      CHECKOUT_KEY,
      JSON.stringify({
        scope: JSON.stringify({ userId: "user_rel_1", paymentMethod: "prepaid" }),
        key: "chk_recovered_finalized_1234",
      })
    );

    const statusCalls: string[] = [];
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes("/checkout/order-status")) {
        statusCalls.push(getHeaderIdempotencyKey(init));
        return Promise.resolve(
          jsonResponse({
            success: true,
            found: true,
            orderNumber: "VE-REC-99",
            orderStatus: "processing",
            paymentState: "captured",
            providerCaptureDetected: false,
          })
        );
      }
      return Promise.resolve(new Response("", { status: 404 }));
    });

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: /payment verified & order confirmed/i })
      ).toBeInTheDocument();
    });

    expect(statusCalls).toEqual(["chk_recovered_finalized_1234"]);
    expect(screen.getByText("VE-REC-99")).toBeInTheDocument();
    expect(screen.queryByText(/total amount/i)).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem(CHECKOUT_KEY)).toBeNull();
    expect(mockClearCart).toHaveBeenCalledTimes(1);
  });

  it("locks checkout on refresh when providerCaptureDetected is true and ignores other users' keys", async () => {
    window.sessionStorage.setItem(
      CHECKOUT_KEY,
      JSON.stringify({
        scope: JSON.stringify({ userId: "other_user", paymentMethod: "prepaid" }),
        key: "chk_other_user_key_123456",
      })
    );

    const fetchSpy = vi.fn().mockResolvedValue(
      jsonResponse({
        success: true,
        found: true,
        orderNumber: "VE-CAP-1",
        orderStatus: "pending",
        paymentState: "unpaid",
        providerCaptureDetected: true,
      })
    );
    global.fetch = fetchSpy;

    const { unmount } = render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(fetchSpy).not.toHaveBeenCalled();
    unmount();

    window.sessionStorage.setItem(
      CHECKOUT_KEY,
      JSON.stringify({
        scope: JSON.stringify({ userId: "user_rel_1", paymentMethod: "prepaid" }),
        key: "chk_own_user_capture_1234",
      })
    );

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/payment received — under review/i);
    });
    expect(screen.getByRole("button", { name: /check orders before reordering/i })).toBeDisabled();
    expect(window.sessionStorage.getItem(CHECKOUT_KEY)).toContain("chk_own_user_capture_1234");
    expect(mockClearCart).not.toHaveBeenCalled();
  });
});
