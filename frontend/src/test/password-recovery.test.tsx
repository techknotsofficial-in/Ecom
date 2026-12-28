import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import Auth from "@/pages/Auth";
import ResetPassword from "@/pages/ResetPassword";
import ProtectedRoute from "@/components/ProtectedRoute";

const mockResetPasswordForEmail = vi.fn();
const mockUpdateUser = vi.fn();
const mockGetSession = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockSignOut = vi.fn();
const mockToast = vi.fn();
const mockFrom = vi.fn();

type AuthCallback = (event: string, session: { user: { id: string; email?: string } } | null) => void;
let capturedAuthCallback: AuthCallback | null = null;

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      onAuthStateChange: (cb: AuthCallback) => {
        capturedAuthCallback = cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      },
      getSession: (...args: unknown[]) => mockGetSession(...args),
      resetPasswordForEmail: (...args: unknown[]) => mockResetPasswordForEmail(...args),
      updateUser: (...args: unknown[]) => mockUpdateUser(...args),
      signOut: (...args: unknown[]) => mockSignOut(...args),
      signInWithPassword: (...args: unknown[]) => mockSignInWithPassword(...args),
      signUp: vi.fn(),
    },
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}));

function RecoveryTestProbe() {
  const { resetPassword, signIn, signOut, isPasswordRecovery, isAdmin, user } = useAuth();
  return (
    <div>
      <span data-testid="recovery-flag">{String(isPasswordRecovery)}</span>
      <span data-testid="admin-flag">{String(isAdmin)}</span>
      <span data-testid="user-id">{user?.id ?? "none"}</span>
      <button type="button" onClick={() => resetPassword("user@volkitz.in")}>
        Trigger Reset Email
      </button>
      <button type="button" onClick={() => signIn("user@volkitz.in", "password123")}>
        Trigger Sign In
      </button>
      <button type="button" onClick={() => signOut()}>
        Sign Out Probe
      </button>
    </div>
  );
}

describe("F-04 Password recovery lifecycle & security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    capturedAuthCallback = null;
    mockGetSession.mockResolvedValue({ data: { session: null } });
    mockResetPasswordForEmail.mockResolvedValue({ error: null });
    mockUpdateUser.mockResolvedValue({ error: null });
    mockSignInWithPassword.mockResolvedValue({ error: null });
    mockSignOut.mockResolvedValue({ error: null });
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ data: [], error: null }),
      }),
    });
  });

  it("configures resetPasswordForEmail redirectTo /reset-password", async () => {
    render(
      <MemoryRouter>
        <AuthProvider>
          <RecoveryTestProbe />
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(mockGetSession).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByText("Trigger Reset Email"));

    await waitFor(() => {
      expect(mockResetPasswordForEmail).toHaveBeenCalledWith("user@volkitz.in", {
        redirectTo: `${window.location.origin}/reset-password`,
      });
    });
  });

  it("handles initial getSession before PASSWORD_RECOVERY event as well as PASSWORD_RECOVERY before getSession", async () => {
    let resolveInitial!: (value: { data: { session: null } }) => void;
    mockGetSession.mockReturnValueOnce(
      new Promise((res) => {
        resolveInitial = res;
      })
    );

    const { unmount } = render(
      <MemoryRouter>
        <AuthProvider>
          <RecoveryTestProbe />
        </AuthProvider>
      </MemoryRouter>
    );

    expect(capturedAuthCallback).not.toBeNull();
    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "user-early-rec" } });
    });

    await act(async () => {
      resolveInitial({ data: { session: null } });
    });

    await waitFor(() => {
      expect(screen.getByTestId("user-id")).toHaveTextContent("user-early-rec");
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("true");
    });

    unmount();
    window.sessionStorage.clear();

    // Reverse order: getSession resolves first with session, then PASSWORD_RECOVERY fires
    mockGetSession.mockResolvedValueOnce({
      data: { session: { user: { id: "user-late-rec" } } },
    });

    render(
      <MemoryRouter>
        <AuthProvider>
          <RecoveryTestProbe />
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user-id")).toHaveTextContent("user-late-rec");
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("false");
    });

    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "user-late-rec" } });
    });

    expect(screen.getByTestId("recovery-flag")).toHaveTextContent("true");
  });

  it("survives page reload within the same browser session and still blocks ordinary sessions after clear", async () => {
    const firstRender = render(
      <MemoryRouter initialEntries={["/reset-password"]}>
        <AuthProvider>
          <ResetPassword />
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => expect(capturedAuthCallback).not.toBeNull());
    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "user-reload-1" } });
    });

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Set New Password/i })).toBeInTheDocument();
    });

    firstRender.unmount();

    // Simulated reload: INITIAL_SESSION / getSession restores the same user without re-emitting PASSWORD_RECOVERY
    mockGetSession.mockResolvedValueOnce({
      data: { session: { user: { id: "user-reload-1" } } },
    });

    const secondRender = render(
      <MemoryRouter initialEntries={["/reset-password"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Home Destination</div>} />
            <Route path="/reset-password" element={<ResetPassword />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Set New Password/i })).toBeInTheDocument();
    });

    secondRender.unmount();
    window.sessionStorage.clear();

    // Ordinary authenticated user on reload must NOT access /reset-password
    mockGetSession.mockResolvedValueOnce({
      data: { session: { user: { id: "user-normal-1" } } },
    });

    render(
      <MemoryRouter initialEntries={["/reset-password"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Home Destination</div>} />
            <Route path="/reset-password" element={<ResetPassword />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Home Destination")).toBeInTheDocument();
    });
  });

  it("blocks protected customer and admin routes while password recovery is pending and unlocks after update", async () => {
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ data: [{ role: "admin" }], error: null }),
      }),
    });

    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Home Destination</div>} />
            <Route path="/auth" element={<Auth />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route
              path="/dashboard"
              element={
                <ProtectedRoute>
                  <div>User Dashboard</div>
                </ProtectedRoute>
              }
            />
            <Route
              path="/admin"
              element={
                <ProtectedRoute requireAdmin>
                  <div>Admin Dashboard</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => expect(capturedAuthCallback).not.toBeNull());

    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "admin-rec-1" } });
    });

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Set New Password/i })).toBeInTheDocument();
    });
    expect(screen.queryByText("Admin Dashboard")).not.toBeInTheDocument();

    // Reject whitespace-only, short, and mismatched passwords
    const newPasswordInput = screen.getByLabelText("New Password");
    const confirmPasswordInput = screen.getByLabelText("Confirm New Password");

    fireEvent.change(newPasswordInput, { target: { value: "      " } });
    fireEvent.change(confirmPasswordInput, { target: { value: "      " } });
    fireEvent.click(screen.getByRole("button", { name: /Update Password/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/empty or whitespace only/i);
    expect(mockUpdateUser).not.toHaveBeenCalled();

    fireEvent.change(newPasswordInput, { target: { value: "12345" } });
    fireEvent.change(confirmPasswordInput, { target: { value: "12345" } });
    fireEvent.click(screen.getByRole("button", { name: /Update Password/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/at least 6 characters/i);
    expect(mockUpdateUser).not.toHaveBeenCalled();

    fireEvent.change(newPasswordInput, { target: { value: "secret123" } });
    fireEvent.change(confirmPasswordInput, { target: { value: "secret999" } });
    fireEvent.click(screen.getByRole("button", { name: /Update Password/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/do not match/i);
    expect(mockUpdateUser).not.toHaveBeenCalled();

    // Failed update keeps recovery active
    mockUpdateUser.mockResolvedValueOnce({ error: { message: "Password should be different" } });
    fireEvent.change(confirmPasswordInput, { target: { value: "secret123" } });
    fireEvent.click(screen.getByRole("button", { name: /Update Password/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Password should be different");
    });
    expect(screen.getByRole("heading", { name: /Set New Password/i })).toBeInTheDocument();

    // Successful update clears recovery state cleanly and navigates home
    mockUpdateUser.mockResolvedValueOnce({ error: null });
    fireEvent.click(screen.getByRole("button", { name: /Update Password/i }));

    await waitFor(() => {
      expect(screen.getByText("Home Destination")).toBeInTheDocument();
    });
  });

  it("redirects ordinary authenticated users away from /reset-password and blocks expired/unauthenticated sessions", async () => {
    // Expired session clears stale recovery marker cleanly
    window.sessionStorage.setItem(
      "volkitz:pending_password_recovery",
      JSON.stringify({ userId: "expired-user" })
    );
    mockGetSession.mockResolvedValueOnce({ data: { session: null } });

    const expiredRender = render(
      <MemoryRouter initialEntries={["/reset-password"]}>
        <AuthProvider>
          <Routes>
            <Route path="/auth" element={<div>Sign In Page</div>} />
            <Route path="/reset-password" element={<ResetPassword />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /Invalid or Expired Recovery Link/i })).toBeInTheDocument();
    });
    expect(screen.getByRole("link", { name: /Return to Sign In/i })).toHaveAttribute("href", "/auth");
    expect(window.sessionStorage.getItem("volkitz:pending_password_recovery")).toBeNull();

    expiredRender.unmount();

    // Ordinary signed-in user must be redirected off /reset-password
    mockGetSession.mockResolvedValueOnce({
      data: { session: { user: { id: "normal-user", email: "buyer@volkitz.in" } } },
    });

    render(
      <MemoryRouter initialEntries={["/reset-password"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Home Destination</div>} />
            <Route path="/reset-password" element={<ResetPassword />} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByText("Home Destination")).toBeInTheDocument();
    });
    expect(screen.queryByRole("heading", { name: /Set New Password/i })).not.toBeInTheDocument();
  });

  it("clears recovery state on user switching, explicit sign-in, and explicit sign-out while preserving admin role hydration", async () => {
    mockFrom.mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ data: [{ role: "admin" }], error: null }),
      }),
    });

    render(
      <MemoryRouter>
        <AuthProvider>
          <RecoveryTestProbe />
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => expect(capturedAuthCallback).not.toBeNull());

    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "admin-1" } });
    });

    await waitFor(() => {
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("true");
      expect(screen.getByTestId("admin-flag")).toHaveTextContent("true");
    });

    // Switching users clears pending recovery flag
    await act(async () => {
      capturedAuthCallback!("SIGNED_IN", { user: { id: "other-user" } });
    });

    await waitFor(() => {
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("false");
      expect(screen.getByTestId("user-id")).toHaveTextContent("other-user");
    });

    // Explicit sign-in also clears pending recovery if re-entered for same user
    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "other-user" } });
    });
    expect(screen.getByTestId("recovery-flag")).toHaveTextContent("true");

    fireEvent.click(screen.getByText("Trigger Sign In"));
    await waitFor(() => {
      expect(mockSignInWithPassword).toHaveBeenCalled();
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("false");
    });

    // Explicit sign-out clears recovery + user + admin role
    await act(async () => {
      capturedAuthCallback!("PASSWORD_RECOVERY", { user: { id: "admin-1" } });
    });
    await waitFor(() => {
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("true");
      expect(screen.getByTestId("admin-flag")).toHaveTextContent("true");
    });

    fireEvent.click(screen.getByText("Sign Out Probe"));
    await waitFor(() => {
      expect(screen.getByTestId("user-id")).toHaveTextContent("none");
      expect(screen.getByTestId("recovery-flag")).toHaveTextContent("false");
      expect(screen.getByTestId("admin-flag")).toHaveTextContent("false");
    });
  });
});
