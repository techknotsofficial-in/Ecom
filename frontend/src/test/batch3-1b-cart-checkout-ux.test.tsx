import fs from "node:fs";
import path from "node:path";
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { parseCheckoutJsonResponse, VERIFICATION_UNCERTAIN_ERROR } from "@/lib/checkoutResponse";
import Checkout from "@/pages/Checkout";
import Cart from "@/pages/Cart";
import CartSheet from "@/components/CartSheet";
import TablePagination from "@/components/TablePagination";
import ProductCard from "@/components/ProductCard";
import Products from "@/pages/Products";

import type { Product, Category } from "@/types/product";
import type { CartItemIssue, CartPriceChange } from "@/lib/cart";

const frontendRoot = path.resolve(__dirname, "../..");

interface RazorpayMockOptions {
  theme?: { color?: string };
  handler: (response: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) => void;
}

type RazorpayMockWindow = Window & {
  Razorpay?: new (options: RazorpayMockOptions) => { open: () => void; on: () => void };
};

const makeProduct = (
  overrides: Partial<Product> & {
    id: string;
    name: string;
    slug: string;
    price: number;
    stock: number;
  }
): Product => ({
  original_price: null,
  image_url: "https://example.com/product.jpg",
  category_id: "c1",
  description: "Hardware component",
  rating: 4.5,
  reviews_count: 10,
  badge: null,
  images: [],
  specifications: null,
  is_featured: false,
  is_active: true,
  created_at: "",
  updated_at: "",
  ...overrides,
});

const mockCartState = vi.hoisted(() => ({
  items: [] as Array<{ product: Product; quantity: number }>,
  totalItems: 5,
  totalPrice: 1250,
  isOpen: false,
  cartLoaded: true,
  revalidating: false,
  revalidationError: null as string | null,
  itemIssues: {} as Record<string, CartItemIssue>,
  priceChanges: {} as Record<string, CartPriceChange>,
  hasBlockingIssues: false,
  addItem: vi.fn(),
  updateQuantity: vi.fn(),
  removeItem: vi.fn(),
  clearCart: vi.fn(),
  setIsOpen: vi.fn() as (open: boolean) => void,
  revalidateCart: vi.fn(),
}));

const mockToast = vi.hoisted(() => vi.fn());
const mockCatalogState = vi.hoisted(() => ({
  products: [] as Product[],
  categories: [] as Category[],
  productsLoading: false,
  categoriesLoading: false,
  productsError: false,
  categoriesError: false,
  refetchProducts: vi.fn(),
  refetchCategories: vi.fn(),
}));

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

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user_123", email: "test@example.com" },
    session: { access_token: "mock_jwt_token_123" },
    loading: false,
  }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => mockCartState,
  CartProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

vi.mock("@/hooks/useProducts", () => ({
  useProducts: () => ({
    data: mockCatalogState.products,
    isLoading: mockCatalogState.productsLoading,
    isError: mockCatalogState.productsError,
    isFetching: false,
    refetch: mockCatalogState.refetchProducts,
  }),
}));

vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({
    data: mockCatalogState.categories,
    isLoading: mockCatalogState.categoriesLoading,
    isError: mockCatalogState.categoriesError,
    isFetching: false,
    refetch: mockCatalogState.refetchCategories,
  }),
}));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const fillCheckoutAddress = async (container: HTMLElement, methodLabel?: string) => {
  const inputs = container.querySelectorAll("input");
  fireEvent.change(inputs[0], { target: { value: "Asha Maker" } });
  fireEvent.change(inputs[1], { target: { value: "+91 98765 43210" } });
  const textarea = container.querySelector("textarea")!;
  fireEvent.change(textarea, { target: { value: "42 Circuit Lane, Koramangala" } });
  fireEvent.change(inputs[4], { target: { value: "560034" } });

  await waitFor(() => {
    expect(screen.getByDisplayValue("Bangalore")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Karnataka")).toBeInTheDocument();
  });

  if (methodLabel) {
    fireEvent.click(screen.getByText(methodLabel));
  }
};

describe("Batch 3.1B — Cart, Checkout & Storefront UX", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    (window as RazorpayMockWindow).Razorpay = undefined;
    if (typeof globalThis.IntersectionObserver === "undefined") {
      class MockIntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      }
      globalThis.IntersectionObserver =
        MockIntersectionObserver as unknown as typeof IntersectionObserver;
    }
    mockCartState.items = [
      {
        product: makeProduct({
          id: "prod_1",
          name: "ESP32 Dev Board",
          slug: "esp32-dev-board",
          price: 400,
          original_price: 500,
          image_url: "https://example.com/esp32.jpg",
          stock: 10,
        }),
        quantity: 2,
      },
      {
        product: makeProduct({
          id: "prod_2",
          name: "DHT22 Sensor",
          slug: "dht22-sensor",
          price: 150,
          image_url: "https://example.com/dht22.jpg",
          stock: 8,
        }),
        quantity: 3,
      },
    ];
    mockCartState.totalItems = 5;
    mockCartState.totalPrice = 1250;
    mockCartState.isOpen = false;
    mockCartState.hasBlockingIssues = false;
    mockCartState.itemIssues = {};
    mockCartState.priceChanges = {};
    mockCartState.revalidationError = null;
    mockCatalogState.products = [];
    mockCatalogState.categories = [];
    mockCatalogState.productsError = false;
    mockCatalogState.categoriesError = false;

    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes("postalpincode.in")) {
        return Promise.resolve(
          jsonResponse([
            {
              Status: "Success",
              PostOffice: [{ District: "Bangalore", State: "Karnataka" }],
            },
          ])
        );
      }
      return Promise.resolve(
        jsonResponse({
          success: true,
          orderNumber: "ORD-B31B-100",
          internalOrderId: "int-mock-77",
          razorpayOrder: { id: "order_rzp_mock_77", amount: 125000 },
        })
      );
    });
  });

  afterEach(() => {
    document
      .querySelectorAll('script[src="https://checkout.razorpay.com/v1/checkout.js"]')
      .forEach((el) => el.remove());
  });

  describe("B3-06 — Safe response parsing & in-session verification retry", () => {
    it("rejects non-2xx HTML, empty, HTML 200, malformed JSON, and success:false without leaking backend text", async () => {
      const fallback = "Safe fallback message";

      const badGateway = new Response("<html><body>502 Bad Gateway INTERNAL_SECRET</body></html>", {
        status: 502,
      });
      const r1 = await parseCheckoutJsonResponse(badGateway, fallback);
      expect(r1.ok).toBe(false);
      expect(r1.errorMessage).not.toContain("INTERNAL_SECRET");

      const emptyRes = new Response("", { status: 200 });
      expect((await parseCheckoutJsonResponse(emptyRes, fallback)).ok).toBe(false);

      const htmlOk = new Response("<!doctype html><html>ok</html>", { status: 200 });
      expect((await parseCheckoutJsonResponse(htmlOk, fallback)).ok).toBe(false);

      const malformed = new Response("{not valid json", { status: 200 });
      expect((await parseCheckoutJsonResponse(malformed, fallback)).ok).toBe(false);

      const failPayload = jsonResponse({ success: false, error: "SECRET_INTERNAL_STACK" }, 200);
      const r5 = await parseCheckoutJsonResponse(failPayload, fallback);
      expect(r5.ok).toBe(false);
      expect(r5.errorMessage).toBe(fallback);
      expect(r5.errorMessage).not.toContain("SECRET_INTERNAL_STACK");

      const okPayload = jsonResponse({ success: true, orderNumber: "ORD-123" }, 200);
      const r6 = await parseCheckoutJsonResponse<{ success: boolean; orderNumber: string }>(
        okPayload,
        fallback
      );
      expect(r6.ok).toBe(true);
      expect(r6.data?.orderNumber).toBe("ORD-123");
    });

    it("retains frozen 4-field payload strictly in memory and retries ONLY /checkout/verify", async () => {
      const origKey = import.meta.env.VITE_RAZORPAY_KEY_ID;
      import.meta.env.VITE_RAZORPAY_KEY_ID = "rzp_test_b31b";

      let capturedOptions: RazorpayMockOptions | null = null;
      (window as RazorpayMockWindow).Razorpay = vi.fn().mockImplementation(
        (opts: RazorpayMockOptions) => {
          capturedOptions = opts;
          return { open: vi.fn(), on: vi.fn() };
        }
      );

      let verifyAttempt = 0;
      const verifyBodies: Array<Record<string, unknown>> = [];
      let createOrderCalls = 0;

      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (url.includes("postalpincode.in")) {
          return Promise.resolve(
            jsonResponse([
              {
                Status: "Success",
                PostOffice: [{ District: "Bangalore", State: "Karnataka" }],
              },
            ])
          );
        }
        if (url.includes("/create-order")) {
          createOrderCalls += 1;
          return Promise.resolve(
            jsonResponse({
              success: true,
              orderNumber: "ORD-B31B-100",
              internalOrderId: "int-mock-77",
              razorpayOrder: { id: "order_rzp_mock_77", amount: 125000 },
            })
          );
        }
        if (url.includes("/checkout/verify")) {
          verifyAttempt += 1;
          verifyBodies.push(JSON.parse(String(init?.body || "{}")));
          if (verifyAttempt === 1) {
            return Promise.resolve(new Response("<html>502</html>", { status: 502 }));
          }
          return Promise.resolve(
            jsonResponse({
              success: true,
              orderNumber: "ORD-B31B-VERIFIED",
            })
          );
        }
        return Promise.resolve(new Response("", { status: 404 }));
      });

      try {
        const { container } = render(
          <MemoryRouter>
            <Checkout />
          </MemoryRouter>
        );

        await fillCheckoutAddress(container, "UPI Payment");
        fireEvent.click(screen.getByRole("button", { name: /place order/i }));

        await waitFor(() => {
          expect(capturedOptions).not.toBeNull();
        });

        // B3-09: Razorpay theme must use brand primary #4c7664
        expect(capturedOptions.theme).toEqual({ color: "#4c7664" });

        capturedOptions.handler({
          razorpay_order_id: "order_rzp_mock_77",
          razorpay_payment_id: "pay_rzp_mock_42",
          razorpay_signature: "sig_mock_xyz",
        });

        await waitFor(() => {
          expect(screen.getByRole("alert")).toHaveTextContent(/Payment verification pending/i);
        });

        expect(screen.getByRole("alert")).toHaveTextContent("pay_rzp_mock_42");
        expect(screen.getByRole("alert")).toHaveTextContent(VERIFICATION_UNCERTAIN_ERROR);

        // Security: never persist verification payload or signature in browser storage
        const allStorage =
          JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
        expect(allStorage).not.toContain("pay_rzp_mock_42");
        expect(allStorage).not.toContain("sig_mock_xyz");
        expect(allStorage).not.toContain("int-mock-77");

        // New checkout attempts must stay blocked while verification is pending
        expect(screen.getByRole("button", { name: /resolve pending verification/i })).toBeDisabled();

        // Retry verification calls ONLY /checkout/verify with exact frozen 4 fields
        fireEvent.click(screen.getByRole("button", { name: /retry verification/i }));

        await waitFor(() => {
          expect(
            screen.getByRole("heading", { name: /Payment Verified & Order Confirmed/i })
          ).toBeInTheDocument();
        });

        expect(createOrderCalls).toBe(1);
        expect(verifyBodies).toHaveLength(2);
        expect(verifyBodies[0]).toEqual({
          razorpay_order_id: "order_rzp_mock_77",
          razorpay_payment_id: "pay_rzp_mock_42",
          razorpay_signature: "sig_mock_xyz",
          internalOrderId: "int-mock-77",
        });
        expect(verifyBodies[1]).toEqual(verifyBodies[0]);

        expect(screen.getByRole("link", { name: /track order/i })).toHaveAttribute(
          "href",
          "/dashboard?tab=orders"
        );
        expect(mockCartState.clearCart).toHaveBeenCalledTimes(1);
      } finally {
        import.meta.env.VITE_RAZORPAY_KEY_ID = origKey;
      }
    });
  });

  describe("B3-08 & B3-18 — Checkout inline validation & semantics", () => {
    it("shows accessible inline errors for all 6 fields, focuses first invalid, and clears on fix", async () => {
      const { container } = render(
        <MemoryRouter>
          <Checkout />
        </MemoryRouter>
      );

      // B3-18: semantic fieldsets & legends + summary section aria-labelledby
      expect(screen.getByRole("group", { name: "Shipping Address" })).toBeInTheDocument();
      expect(screen.getByRole("group", { name: "Payment Method" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Order Summary" })).toBeInTheDocument();

      // Exact Phone * label and responsive textarea font size
      expect(screen.getByLabelText("Phone *")).toBeInTheDocument();
      const textarea = container.querySelector("textarea")!;
      expect(textarea.className).toContain("text-base");
      expect(textarea.className).toContain("sm:text-sm");

      fireEvent.click(screen.getByRole("button", { name: /place order/i }));

      const fullName = screen.getByLabelText("Full Name *");
      const phone = screen.getByLabelText("Phone *");
      const address = screen.getByLabelText("Full Address *");
      const city = screen.getByLabelText("City *");
      const state = screen.getByLabelText("State *");
      const pincode = screen.getByLabelText("Pincode *");

      await waitFor(() => {
        expect(fullName).toHaveFocus();
      });

      for (const el of [fullName, phone, address, city, state, pincode]) {
        expect(el).toHaveAttribute("aria-invalid", "true");
        const descId = el.getAttribute("aria-describedby");
        expect(descId).toBeTruthy();
        expect(document.getElementById(descId!)).toHaveAttribute("role", "alert");
      }

      // Attributes check
      expect(fullName).toHaveAttribute("autocomplete", "name");
      expect(fullName).toHaveAttribute("maxlength", "100");
      expect(pincode).toHaveAttribute("inputmode", "numeric");
      expect(pincode).toHaveAttribute("maxlength", "6");

      // Error clears as user fixes field
      fireEvent.change(fullName, { target: { value: "Asha Maker" } });
      expect(fullName).toHaveAttribute("aria-invalid", "false");
    });

    it("distinguishes COD confirmation wording and allows COD even when Razorpay SDK fails", async () => {
      const { container } = render(
        <MemoryRouter>
          <Checkout />
        </MemoryRouter>
      );

      // Simulate Razorpay script load error
      const rzpScript = document.querySelector(
        'script[src="https://checkout.razorpay.com/v1/checkout.js"]'
      );
      expect(rzpScript).not.toBeNull();
      fireEvent.error(rzpScript!);

      await fillCheckoutAddress(container);
      // Select UPI first to confirm error banner + retry button appear
      fireEvent.click(screen.getByText("UPI Payment"));
      expect(
        screen.getByRole("button", { name: /retry loading gateway/i })
      ).toBeInTheDocument();

      // Switch back to COD: must succeed without Razorpay SDK
      fireEvent.click(screen.getByText("Cash on Delivery"));
      fireEvent.click(screen.getByRole("button", { name: /place order/i }));

      await waitFor(() => {
        expect(screen.getByRole("heading", { name: "Order Confirmed" })).toBeInTheDocument();
      });
      expect(screen.getByText("Cash on Delivery")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /track order/i })).toHaveAttribute(
        "href",
        "/dashboard?tab=orders"
      );
    });
  });

  describe("B3-12, B3-14 & B3-15 — CartSheet & Cart UX", () => {
    it("displays totalItems count, accurate View Cart CTA, h3 titles, and restores focus on Escape", async () => {
      const DrawerHarness = () => {
        const [open, setOpen] = React.useState(false);
        mockCartState.isOpen = open;
        mockCartState.setIsOpen = setOpen;
        return (
          <MemoryRouter>
            <button type="button" onClick={() => setOpen(true)}>
              Open Cart
            </button>
            <CartSheet />
          </MemoryRouter>
        );
      };

      render(<DrawerHarness />);
      const trigger = screen.getByRole("button", { name: "Open Cart" });
      trigger.focus();
      fireEvent.click(trigger);

      await waitFor(() => {
        expect(screen.getByText("Your Cart (5)")).toBeInTheDocument();
      });

      const viewCartLink = screen.getByRole("link", { name: "View Cart" });
      expect(viewCartLink).toHaveAttribute("href", "/cart");

      // Item titles use h3 under dialog h2 title
      expect(screen.getByRole("heading", { level: 2, name: /Your Cart \(5\)/ })).toBeInTheDocument();
      expect(screen.getByRole("heading", { level: 3, name: "ESP32 Dev Board" })).toBeInTheDocument();

      // Close button is 40x40px
      const closeBtn = screen.getByRole("button", { name: "Close" });
      expect(closeBtn.className).toContain("h-10");
      expect(closeBtn.className).toContain("w-10");

      // Escape closes drawer and restores focus to opener
      fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" });

      await waitFor(() => {
        expect(screen.queryByText("Your Cart (5)")).not.toBeInTheDocument();
      });
      await waitFor(() => {
        expect(trigger).toHaveFocus();
      });
    });

    it("requires explicit AlertDialog confirmation before clearing cart", async () => {
      mockCartState.totalPrice = 799; // below 999 so shipping note renders
      render(
        <MemoryRouter>
          <Cart />
        </MemoryRouter>
      );

      expect(screen.getByText("Free shipping on orders of ₹999 and above")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Clear Cart" }));

      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent(/5 items/i);

      // Cancel keeps items
      fireEvent.click(within(dialog).getByRole("button", { name: "Keep Items" }));
      expect(mockCartState.clearCart).not.toHaveBeenCalled();

      // Re-open and confirm clears cart
      fireEvent.click(screen.getByRole("button", { name: "Clear Cart" }));
      const dialog2 = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog2).getByRole("button", { name: "Clear Cart" }));
      expect(mockCartState.clearCart).toHaveBeenCalledTimes(1);
    });
  });

  describe("B3-17 — TablePagination accessibility", () => {
    it("disables Prev/Next without active hrefs and announces page state via aria-live", () => {
      const onPageChange = vi.fn();
      const { rerender } = render(
        <TablePagination currentPage={1} totalPages={5} onPageChange={onPageChange} />
      );

      const prevFirst = screen.getByRole("link", { name: "Go to previous page" });
      expect(prevFirst).toHaveAttribute("aria-disabled", "true");
      expect(prevFirst).toHaveAttribute("tabindex", "-1");
      expect(prevFirst).not.toHaveAttribute("href");
      fireEvent.click(prevFirst);
      expect(onPageChange).not.toHaveBeenCalled();

      const liveStatus = screen.getByText("Page 1 of 5");
      expect(liveStatus).toHaveAttribute("aria-live", "polite");

      rerender(<TablePagination currentPage={5} totalPages={5} onPageChange={onPageChange} />);
      const nextLast = screen.getByRole("link", { name: "Go to next page" });
      expect(nextLast).toHaveAttribute("aria-disabled", "true");
      expect(nextLast).toHaveAttribute("tabindex", "-1");
      expect(nextLast).not.toHaveAttribute("href");
    });
  });

  describe("B3-16, B3-18 & B3-19 — Products & ProductCard polish", () => {
    it("does not render solitary All category nav when 0 categories exist and hides duplicate Sort when sidebar is open", async () => {
      render(
        <MemoryRouter initialEntries={["/products"]}>
          <Products />
        </MemoryRouter>
      );

      expect(screen.queryByRole("navigation", { name: /Categories navigation/i })).not.toBeInTheDocument();

      // Toolbar sort container has lg:hidden while sidebar is open by default
      const sortTrigger = screen.getByRole("combobox", { name: "Sort products" });
      expect(sortTrigger.parentElement?.className).toContain("lg:hidden");

      // Open mobile filters sheet and verify h3 headings (no h4)
      fireEvent.click(screen.getByRole("button", { name: /^Filters$/i }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog.querySelectorAll("h4")).toHaveLength(0);
      expect(within(dialog).getByRole("heading", { level: 3, name: "Availability" })).toBeInTheDocument();
      expect(within(dialog).getByRole("heading", { level: 3, name: "Categories" })).toBeInTheDocument();
      expect(within(dialog).getByRole("heading", { level: 3, name: "Sort by" })).toBeInTheDocument();
    });

    it("shows discount percentage only once in ProductCard and avoids text-[10px]", () => {
      render(
        <MemoryRouter>
          <ProductCard
            product={makeProduct({
              id: "p1",
              name: "ESP32 DevKit",
              slug: "esp32-devkit",
              price: 400,
              original_price: 500,
              stock: 5,
              image_url: "https://example.com/esp32.jpg",
              description: "Wi-Fi & BLE board",
            })}
          />
        </MemoryRouter>
      );

      expect(screen.getByText("20% OFF")).toBeInTheDocument();
      expect(screen.queryByText(/\(20% off\)/i)).not.toBeInTheDocument();

      const addBtn = screen.getByRole("button", { name: /Add ESP32 DevKit to cart/i });
      expect(addBtn.className).toContain("h-10");

      for (const rel of [
        "src/pages/Products.tsx",
        "src/components/ProductCard.tsx",
        "src/pages/ProductDetail.tsx",
      ]) {
        const content = fs.readFileSync(path.join(frontendRoot, rel), "utf8");
        expect(content).not.toContain("text-[10px]");
      }
    });
  });

  describe("B3-20 — Shipping threshold copy consistency", () => {
    it("replaces misleading 'above ₹999' / 'over ₹999' strings across storefront files", () => {
      for (const rel of [
        "src/components/Footer.tsx",
        "src/pages/Index.tsx",
        "src/pages/HelpCenter.tsx",
        "src/pages/Cart.tsx",
        "src/pages/ProductDetail.tsx",
      ]) {
        const content = fs.readFileSync(path.join(frontendRoot, rel), "utf8");
        expect(content.toLowerCase()).not.toContain("above ₹999");
        expect(content.toLowerCase()).not.toContain("over ₹999");
      }
    });
  });

  describe("B3-22 — Volkitz favicon assets & HTML references", () => {
    it("references valid SVG/PNG favicons and apple-touch-icon while preserving og:image", () => {
      const html = fs.readFileSync(path.join(frontendRoot, "index.html"), "utf8");
      expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
      expect(html).toContain('<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png" />');
      expect(html).toContain('<link rel="icon" type="image/png" sizes="16x16" href="/favicon-16x16.png" />');
      expect(html).toContain('<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />');
      expect(html).toContain('<meta property="og:image" content="/favicon.png" />');
      expect(html).not.toContain('<link rel="icon" type="image/png" href="/favicon.png" />');

      for (const file of [
        "public/favicon.svg",
        "public/favicon-32x32.png",
        "public/favicon-16x16.png",
        "public/apple-touch-icon.png",
        "public/favicon.png",
      ]) {
        const full = path.join(frontendRoot, file);
        expect(fs.existsSync(full)).toBe(true);
        expect(fs.statSync(full).size).toBeGreaterThan(0);
      }

      const svg = fs.readFileSync(path.join(frontendRoot, "public/favicon.svg"), "utf8");
      expect(svg).toContain("#4c7664");
      expect(svg).not.toMatch(/<linearGradient|<radialGradient|<text/i);
    });
  });
});
