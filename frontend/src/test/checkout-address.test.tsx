import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import Checkout from "@/pages/Checkout";

const mockClearCart = vi.fn();
const mockToast = vi.fn();
const mockFrom = vi.fn();

vi.mock("@/contexts/CartContext", () => ({
  useCart: () => ({
    items: [
      {
        product: {
          id: "prod-1",
          name: "ESP32 DevKit V1",
          slug: "esp32-devkit-v1",
          price: 499,
          image_url: "/esp32.png",
          stock: 10,
        },
        quantity: 1,
      },
    ],
    cartLoaded: true,
    totalPrice: 499,
    clearCart: mockClearCart,
  }),
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: { id: "user-123", email: "buyer@volkitz.in" },
    session: { access_token: "token-123" },
    loading: false,
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    from: (...args: unknown[]) => mockFrom(...args),
    auth: {
      getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: "token-123" } } }),
    },
  },
}));

vi.mock("@/components/Navbar", () => ({ default: () => <div data-testid="navbar" /> }));
vi.mock("@/components/Footer", () => ({ default: () => <div data-testid="footer" /> }));

function mockProfileResponse(data: Record<string, unknown> | null) {
  mockFrom.mockReturnValue({
    select: vi.fn().mockReturnValue({
      eq: vi.fn().mockReturnValue({
        maybeSingle: vi.fn().mockResolvedValue({ data, error: null }),
      }),
    }),
  });
}

function deferredResponse<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Checkout F-01 & F-03 remediation", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockProfileResponse(null);
    global.fetch = vi.fn();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("F-01: displays COD wording for Cash on Delivery and Razorpay notice only for prepaid methods", async () => {
    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    expect(screen.getByText(/Cash on Delivery: pay at your doorstep upon delivery\./i)).toBeInTheDocument();
    expect(screen.queryByText(/Payments are securely processed through Razorpay\./i)).not.toBeInTheDocument();
    expect(screen.queryByText(/dummy checkout/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/UPI Payment/i));
    expect(screen.getByText(/Payments are securely processed through Razorpay\./i)).toBeInTheDocument();
    expect(screen.queryByText(/Cash on Delivery: pay at your doorstep upon delivery\./i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(/Credit \/ Debit Card/i));
    expect(screen.getByText(/Payments are securely processed through Razorpay\./i)).toBeInTheDocument();

    fireEvent.click(screen.getByText(/Cash on Delivery/i));
    expect(screen.getByText(/Cash on Delivery: pay at your doorstep upon delivery\./i)).toBeInTheDocument();
    expect(screen.queryByText(/Payments are securely processed through Razorpay\./i)).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mockFrom).toHaveBeenCalledWith("profiles");
    });
  });

  it("F-03: keeps City and State inputs editable from initial render", async () => {
    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;

    expect(cityInput).not.toHaveAttribute("readonly");
    expect(stateInput).not.toHaveAttribute("readonly");

    fireEvent.change(cityInput, { target: { value: "Bengaluru" } });
    fireEvent.change(stateInput, { target: { value: "Karnataka" } });

    expect(cityInput.value).toBe("Bengaluru");
    expect(stateInput.value).toBe("Karnataka");

    await waitFor(() => {
      expect(mockFrom).toHaveBeenCalled();
    });
  });

  it("F-03: autofills City and State when a valid 6-digit pincode resolves and fields are unedited", async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          Status: "Success",
          PostOffice: [{ District: "Chennai", State: "Tamil Nadu" }],
        },
      ],
    });

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const pincodeInput = screen.getByLabelText(/Pincode/i) as HTMLInputElement;
    fireEvent.change(pincodeInput, { target: { value: "600001" } });

    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;

    await waitFor(() => {
      expect(cityInput.value).toBe("Chennai");
      expect(stateInput.value).toBe("Tamil Nadu");
    });
  });

  it("F-03: shows clear manual-entry guidance when pincode lookup fails", async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Network error"));

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const pincodeInput = screen.getByLabelText(/Pincode/i);
    fireEvent.change(pincodeInput, { target: { value: "600099" } });

    await waitFor(() => {
      expect(screen.getByText(/Please enter your city and state manually/i)).toBeInTheDocument();
    });

    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;
    fireEvent.change(cityInput, { target: { value: "Coimbatore" } });
    fireEvent.change(stateInput, { target: { value: "Tamil Nadu" } });

    expect(cityInput.value).toBe("Coimbatore");
    expect(stateInput.value).toBe("Tamil Nadu");
  });

  it("F-03: prevents late pincode response from overwriting manually edited City/State", async () => {
    const pendingLookup = deferredResponse<{ ok: boolean; json: () => Promise<unknown> }>();
    (global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(pendingLookup.promise);

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const pincodeInput = screen.getByLabelText(/Pincode/i);
    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;

    fireEvent.change(pincodeInput, { target: { value: "600001" } });
    fireEvent.change(cityInput, { target: { value: "Mysuru" } });
    fireEvent.change(stateInput, { target: { value: "Karnataka" } });

    pendingLookup.resolve({
      ok: true,
      json: async () => [
        {
          Status: "Success",
          PostOffice: [{ District: "Chennai", State: "Tamil Nadu" }],
        },
      ],
    });

    await waitFor(() => {
      expect(screen.queryByText(/looking up pincode/i)).not.toBeInTheDocument();
    });

    expect(cityInput.value).toBe("Mysuru");
    expect(stateInput.value).toBe("Karnataka");
  });

  it("F-03: discards out-of-order stale pincode responses", async () => {
    const firstLookup = deferredResponse<{ ok: boolean; json: () => Promise<unknown> }>();
    const secondLookup = deferredResponse<{ ok: boolean; json: () => Promise<unknown> }>();

    (global.fetch as ReturnType<typeof vi.fn>)
      .mockReturnValueOnce(firstLookup.promise)
      .mockReturnValueOnce(secondLookup.promise);

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const pincodeInput = screen.getByLabelText(/Pincode/i);
    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;

    fireEvent.change(pincodeInput, { target: { value: "600001" } });
    fireEvent.change(pincodeInput, { target: { value: "110001" } });

    secondLookup.resolve({
      ok: true,
      json: async () => [
        {
          Status: "Success",
          PostOffice: [{ District: "New Delhi", State: "Delhi" }],
        },
      ],
    });

    await waitFor(() => {
      expect(cityInput.value).toBe("New Delhi");
      expect(stateInput.value).toBe("Delhi");
    });

    firstLookup.resolve({
      ok: true,
      json: async () => [
        {
          Status: "Success",
          PostOffice: [{ District: "Chennai", State: "Tamil Nadu" }],
        },
      ],
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(cityInput.value).toBe("New Delhi");
    expect(stateInput.value).toBe("Delhi");
  });

  it("F-03: prefills blank address fields from saved profile without overwriting user-edited fields", async () => {
    const profileDeferred = deferredResponse<{ data: Record<string, unknown> | null; error: null }>();
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockReturnValue(profileDeferred.promise),
        }),
      }),
    });

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const fullNameInput = screen.getByLabelText(/Full Name/i) as HTMLInputElement;
    const phoneInput = screen.getByLabelText(/^Phone \*/i) as HTMLInputElement;
    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;
    const addressLineInput = screen.getByLabelText(/Full Address/i) as HTMLTextAreaElement;
    const pincodeInput = screen.getByLabelText(/Pincode/i) as HTMLInputElement;

    // User already typed a custom name and city before profile resolves
    fireEvent.change(fullNameInput, { target: { value: "Typed Name" } });
    fireEvent.change(cityInput, { target: { value: "Typed City" } });

    profileDeferred.resolve({
      data: {
        full_name: "Saved Name",
        phone: "9988776655",
        address: "42 MG Road",
        city: "Saved City",
        state: "Maharashtra",
        pincode: "400001",
      },
      error: null,
    });

    await waitFor(() => {
      expect(phoneInput.value).toBe("9988776655");
    });

    expect(fullNameInput.value).toBe("Typed Name");
    expect(cityInput.value).toBe("Typed City");
    expect(stateInput.value).toBe("Maharashtra");
    expect(addressLineInput.value).toBe("42 MG Road");
    expect(pincodeInput.value).toBe("400001");
  });

  it("F-03: preserves City and State manually entered before typing a 6-digit pincode", async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          Status: "Success",
          PostOffice: [{ District: "Chennai", State: "Tamil Nadu" }],
        },
      ],
    });

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const cityInput = screen.getByLabelText(/City/i) as HTMLInputElement;
    const stateInput = screen.getByLabelText(/State/i) as HTMLInputElement;
    const pincodeInput = screen.getByLabelText(/Pincode/i) as HTMLInputElement;

    fireEvent.change(cityInput, { target: { value: "Madurai" } });
    fireEvent.change(stateInput, { target: { value: "Tamil Nadu" } });
    fireEvent.change(pincodeInput, { target: { value: "600001" } });

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "https://api.postalpincode.in/pincode/600001",
        expect.anything()
      );
    });

    expect(cityInput.value).toBe("Madurai");
    expect(stateInput.value).toBe("Tamil Nadu");
  });

  it("F-03: invalidates pending lookup and suppresses stale errors when pincode becomes shorter than 6 digits", async () => {
    const failedLookup = deferredResponse<never>();
    (global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(failedLookup.promise);

    render(
      <MemoryRouter>
        <Checkout />
      </MemoryRouter>
    );

    const pincodeInput = screen.getByLabelText(/Pincode/i) as HTMLInputElement;
    fireEvent.change(pincodeInput, { target: { value: "600001" } });
    fireEvent.change(pincodeInput, { target: { value: "60000" } });

    failedLookup.reject(new Error("Network failure on abandoned pincode"));
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.queryByText(/Postal lookup unavailable/i)).not.toBeInTheDocument();
  });
});
