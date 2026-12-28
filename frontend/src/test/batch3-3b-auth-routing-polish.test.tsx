import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import Auth from "@/pages/Auth";
import AuthCallback from "@/pages/Callback";
import ResetPassword from "@/pages/ResetPassword";
import NotFound from "@/pages/NotFound";
import Footer from "@/components/Footer";
import About from "@/pages/About";
import HelpCenter from "@/pages/HelpCenter";
import PromoCarousel from "@/components/PromoCarousel";

const frontendRoot = path.resolve(__dirname, "../..");

const mockSignIn = vi.fn();
const mockSignUp = vi.fn();
const mockResetPassword = vi.fn();
const mockUpdatePassword = vi.fn();
const mockGetSession = vi.fn();
const mockToast = vi.fn();

const mockAuthState = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  loading: false,
  isAdmin: false,
  isSuperAdmin: false,
  isPasswordRecovery: false,
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getSession: (...args: unknown[]) => mockGetSession(...args),
      getClaims: vi.fn().mockResolvedValue({ data: null, error: null }),
    },
  },
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    user: mockAuthState.user,
    loading: mockAuthState.loading,
    isAdmin: mockAuthState.isAdmin,
    isSuperAdmin: mockAuthState.isSuperAdmin,
    isPasswordRecovery: mockAuthState.isPasswordRecovery,
    signIn: mockSignIn,
    signUp: mockSignUp,
    resetPassword: mockResetPassword,
    updatePassword: mockUpdatePassword,
  }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

describe("Batch 3.3B — Auth, Routing & Storefront Polish", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthState.user = null;
    mockAuthState.loading = false;
    mockAuthState.isPasswordRecovery = false;
    mockSignIn.mockResolvedValue({ error: null });
    mockSignUp.mockResolvedValue({ error: null });
    mockResetPassword.mockResolvedValue({ error: null });
    mockUpdatePassword.mockResolvedValue({ error: null });
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("FE-01 & FE-04 — Route code splitting & legacy cleanup", () => {
    it("lazy-loads admin routes and BulkProductImportDialog while keeping Hero for tests", () => {
      const appSource = fs.readFileSync(path.join(frontendRoot, "src/App.tsx"), "utf8");
      expect(appSource).toContain('lazy(() => import("./pages/admin/AdminLayout"))');
      expect(appSource).toContain('lazy(() => import("./pages/admin/ProductsManagement"))');
      expect(appSource).toContain("<Suspense");

      const pmSource = fs.readFileSync(
        path.join(frontendRoot, "src/pages/admin/ProductsManagement.tsx"),
        "utf8"
      );
      expect(pmSource).toContain('import("@/components/admin/BulkProductImportDialog")');
      expect(pmSource).toContain("{bulkImportOpen && (");

      expect(fs.existsSync(path.join(frontendRoot, "src/components/CategorySection.tsx"))).toBe(false);
      expect(fs.existsSync(path.join(frontendRoot, "src/components/FeaturedProducts.tsx"))).toBe(false);
      expect(fs.existsSync(path.join(frontendRoot, "src/components/NavLink.tsx"))).toBe(false);
      expect(fs.existsSync(path.join(frontendRoot, "src/components/Hero.tsx"))).toBe(true);
    });
  });

  describe("FE-02, FE-03, FE-05, FE-06 & FE-07 — Storefront polish", () => {
    it("aligns Footer and HelpCenter payment copy and links View My Orders to /dashboard?tab=orders", () => {
      const { unmount } = render(
        <MemoryRouter>
          <Footer />
        </MemoryRouter>
      );
      expect(screen.queryByText(/net banking/i)).not.toBeInTheDocument();
      expect(screen.getByText(/prepaid via razorpay/i)).toBeInTheDocument();
      expect(screen.getByText("© 2026 Volkitz. All rights reserved.")).toBeInTheDocument();
      unmount();

      render(
        <MemoryRouter>
          <HelpCenter />
        </MemoryRouter>
      );
      expect(screen.queryByText(/net banking/i)).not.toBeInTheDocument();
      expect(screen.getByRole("link", { name: /view my orders/i })).toHaveAttribute(
        "href",
        "/dashboard?tab=orders"
      );
    });

    it("removes legacy IoT Haven branding from About while preserving legal disclosure in Terms", () => {
      render(
        <MemoryRouter>
          <About />
        </MemoryRouter>
      );
      expect(screen.queryByText(/iot haven/i)).not.toBeInTheDocument();

      const termsSource = fs.readFileSync(path.join(frontendRoot, "src/pages/Terms.tsx"), "utf8");
      expect(termsSource).toContain("operated under IoT Haven");
    });

    it("renders branded SPA NotFound page without raw anchor reload", () => {
      render(
        <MemoryRouter initialEntries={["/missing-page"]}>
          <Routes>
            <Route path="/" element={<div>Home View</div>} />
            <Route path="*" element={<NotFound />} />
          </Routes>
        </MemoryRouter>
      );
      expect(screen.getByRole("heading", { level: 1, name: "Page Not Found" })).toBeInTheDocument();
      const homeLink = screen.getByRole("link", { name: /return to home/i });
      fireEvent.click(homeLink);
      expect(screen.getByText("Home View")).toBeInTheDocument();
    });

    it("provides enlarged touch targets on PromoCarousel pagination dots", () => {
      render(
        <MemoryRouter>
          <PromoCarousel />
        </MemoryRouter>
      );
      const slideDot = screen.getByRole("button", { name: /go to slide 1/i });
      expect(slideDot.className).toContain("min-h-[40px]");
      expect(slideDot.className).toContain("min-w-[36px]");
    });
  });

  describe("FE-10 — Auth page validation, toggles, autofill & redirects", () => {
    it("supports password show/hide toggle, autocomplete, inline validation, and signup mismatch guard", async () => {
      render(
        <MemoryRouter>
          <Auth />
        </MemoryRouter>
      );

      const emailInput = screen.getByLabelText("Email");
      const passwordInput = screen.getByLabelText("Password");
      expect(emailInput).toHaveAttribute("autocomplete", "email");
      expect(passwordInput).toHaveAttribute("autocomplete", "current-password");
      expect(passwordInput).toHaveAttribute("type", "password");

      fireEvent.click(screen.getByRole("button", { name: "Show password" }));
      expect(passwordInput).toHaveAttribute("type", "text");
      fireEvent.click(screen.getByRole("button", { name: "Hide password" }));
      expect(passwordInput).toHaveAttribute("type", "password");

      // Empty login submit focuses email and shows inline alerts
      fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
      expect(emailInput).toHaveFocus();
      expect(emailInput).toHaveAttribute("aria-invalid", "true");
      expect(passwordInput).toHaveAttribute("aria-invalid", "true");
      expect(mockSignIn).not.toHaveBeenCalled();

      // Valid login calls signIn
      fireEvent.change(emailInput, { target: { value: "maker@volkitz.in" } });
      fireEvent.change(passwordInput, { target: { value: "secret123" } });
      fireEvent.click(screen.getByRole("button", { name: "Sign In" }));
      await waitFor(() => {
        expect(mockSignIn).toHaveBeenCalledWith("maker@volkitz.in", "secret123");
      });

      // Switch to register and test confirm password mismatch
      fireEvent.click(screen.getByRole("button", { name: "Sign Up" }));
      const nameInput = screen.getByLabelText("Full Name");
      const confirmInput = screen.getByLabelText("Confirm Password");
      expect(nameInput).toHaveAttribute("autocomplete", "name");
      expect(screen.getByLabelText("Password")).toHaveAttribute("autocomplete", "new-password");
      expect(confirmInput).toHaveAttribute("autocomplete", "new-password");

      fireEvent.change(nameInput, { target: { value: "Asha Maker" } });
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "asha@volkitz.in" } });
      fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password1" } });
      fireEvent.change(confirmInput, { target: { value: "password2" } });
      fireEvent.click(screen.getByRole("button", { name: "Create Account" }));

      expect(screen.getByRole("alert")).toHaveTextContent("Passwords do not match.");
      expect(confirmInput).toHaveAttribute("aria-invalid", "true");
      expect(mockSignUp).not.toHaveBeenCalled();

      // Matching passwords call signUp
      fireEvent.change(confirmInput, { target: { value: "password1" } });
      fireEvent.click(screen.getByRole("button", { name: "Create Account" }));
      await waitFor(() => {
        expect(mockSignUp).toHaveBeenCalledWith("asha@volkitz.in", "password1", "Asha Maker");
      });
    });

    it("preserves password recovery redirect when user is in recovery session", () => {
      mockAuthState.user = { id: "u1", email: "user@volkitz.in" };
      mockAuthState.isPasswordRecovery = true;

      render(
        <MemoryRouter initialEntries={["/auth"]}>
          <Routes>
            <Route path="/auth" element={<Auth />} />
            <Route path="/reset-password" element={<div>Reset View</div>} />
          </Routes>
        </MemoryRouter>
      );
      expect(screen.getByText("Reset View")).toBeInTheDocument();
    });
  });

  describe("FE-11 — AuthCallback branded states & error/timeout handling", () => {
    it("redirects to /dashboard when session exists and shows safe error on failure", async () => {
      mockGetSession.mockResolvedValueOnce({ data: { session: { user: { id: "u1" } } }, error: null });
      const { unmount } = render(
        <MemoryRouter initialEntries={["/auth/callback"]}>
          <Routes>
            <Route path="/auth/callback" element={<AuthCallback />} />
            <Route path="/dashboard" element={<div>Dashboard View</div>} />
          </Routes>
        </MemoryRouter>
      );
      await waitFor(() => {
        expect(screen.getByText("Dashboard View")).toBeInTheDocument();
      });
      unmount();

      mockGetSession.mockRejectedValueOnce(new Error("SENSITIVE_TOKEN_ERR"));
      render(
        <MemoryRouter initialEntries={["/auth/callback"]}>
          <Routes>
            <Route path="/auth/callback" element={<AuthCallback />} />
          </Routes>
        </MemoryRouter>
      );
      const alert = await screen.findByRole("alert");
      expect(alert).not.toHaveTextContent("SENSITIVE_TOKEN_ERR");
      expect(screen.getByRole("link", { name: /return to sign in/i })).toHaveAttribute(
        "href",
        "/auth"
      );
    });

    it("shows timeout message when getSession stalls", async () => {
      vi.useFakeTimers();
      mockGetSession.mockReturnValueOnce(new Promise(() => {}));

      render(
        <MemoryRouter initialEntries={["/auth/callback"]}>
          <AuthCallback />
        </MemoryRouter>
      );
      expect(screen.getByRole("heading", { level: 1, name: "Verifying your email..." })).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(10_500);
      });
      expect(screen.getByRole("alert")).toHaveTextContent(/taking longer than expected/i);
    });
  });

  describe("FE-12 — ResetPassword accessible toggles & ARIA error wiring", () => {
    it("toggles password visibility and attaches aria-invalid/aria-describedby on error", () => {
      mockAuthState.user = { id: "u1", email: "user@volkitz.in" };
      mockAuthState.isPasswordRecovery = true;

      render(
        <MemoryRouter>
          <ResetPassword />
        </MemoryRouter>
      );

      const newInput = screen.getByLabelText("New Password");
      const confirmInput = screen.getByLabelText("Confirm New Password");
      expect(newInput).toHaveAttribute("type", "password");
      expect(confirmInput).toHaveAttribute("type", "password");

      fireEvent.click(screen.getByRole("button", { name: "Show new password" }));
      expect(newInput).toHaveAttribute("type", "text");
      fireEvent.click(screen.getByRole("button", { name: "Show confirm new password" }));
      expect(confirmInput).toHaveAttribute("type", "text");

      fireEvent.change(newInput, { target: { value: "abc123" } });
      fireEvent.change(confirmInput, { target: { value: "xyz789" } });
      fireEvent.click(screen.getByRole("button", { name: "Update Password" }));

      expect(newInput).toHaveAttribute("aria-invalid", "true");
      expect(confirmInput).toHaveAttribute("aria-invalid", "true");
      expect(newInput).toHaveAttribute("aria-describedby", "reset-password-error");
      expect(confirmInput).toHaveAttribute("aria-describedby", "reset-password-error");
      expect(document.getElementById("reset-password-error")).toHaveAttribute("role", "alert");
    });
  });
});
