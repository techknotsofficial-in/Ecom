import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { Session, User } from "@supabase/supabase-js";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import ProtectedRoute from "@/components/ProtectedRoute";

type AuthListener = (event: string, session: Session | null) => void | Promise<void>;

interface RoleQueryResult {
  data: Array<{ role: string }> | null;
  error: Error | null;
}

const mockState = vi.hoisted(() => ({
  listeners: [] as AuthListener[],
  getSessionMock: vi.fn(),
  signOutMock: vi.fn(),
  roleQueryHandler: vi.fn<(userId: string) => Promise<RoleQueryResult>>(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      onAuthStateChange: vi.fn((cb: AuthListener) => {
        mockState.listeners.push(cb);
        return {
          data: {
            subscription: {
              unsubscribe: vi.fn(() => {
                mockState.listeners = mockState.listeners.filter((l) => l !== cb);
              }),
            },
          },
        };
      }),
      getSession: mockState.getSessionMock,
      signOut: mockState.signOutMock,
      signUp: vi.fn(),
      signInWithPassword: vi.fn(),
      resetPasswordForEmail: vi.fn(),
    },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn((_col: string, userId: string) => mockState.roleQueryHandler(userId)),
      })),
    })),
  },
}));

function makeSession(userId: string, email: string): Session {
  const user = { id: userId, email } as User;
  return {
    access_token: `token-${userId}`,
    refresh_token: `refresh-${userId}`,
    expires_in: 3600,
    token_type: "bearer",
    user,
  } as Session;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const AuthProbe = () => {
  const { user, loading, isAdmin, isSuperAdmin, signOut } = useAuth();
  return (
    <div>
      <span data-testid="user-id">{user?.id ?? "none"}</span>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="is-admin">{String(isAdmin)}</span>
      <span data-testid="is-super-admin">{String(isSuperAdmin)}</span>
      <button type="button" onClick={() => void signOut()}>
        Sign Out
      </button>
    </div>
  );
};

describe("AuthContext role hydration & race protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.listeners = [];
    mockState.signOutMock.mockResolvedValue({ error: null });
    mockState.getSessionMock.mockResolvedValue({ data: { session: null }, error: null });
  });

  it("hydrates initial Super Admin session before clearing loading", async () => {
    const deferred = createDeferred<RoleQueryResult>();
    mockState.roleQueryHandler.mockImplementation(() => deferred.promise);
    const superSession = makeSession("super-1", "owner@example.com");
    mockState.getSessionMock.mockResolvedValue({ data: { session: superSession }, error: null });

    render(
      <AuthProvider>
        <AuthProbe />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("user-id")).toHaveTextContent("super-1");
    });

    // Role hydration has not resolved yet -> loading must stay true
    expect(screen.getByTestId("loading")).toHaveTextContent("true");
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");

    await act(async () => {
      deferred.resolve({ data: [{ role: "super_admin" }], error: null });
    });

    await waitFor(() => {
      expect(screen.getByTestId("loading")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("is-admin")).toHaveTextContent("true");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("true");
  });

  it("does not redirect away from /admin during direct refresh while roles are loading", async () => {
    const deferred = createDeferred<RoleQueryResult>();
    mockState.roleQueryHandler.mockImplementation(() => deferred.promise);
    const superSession = makeSession("super-1", "owner@example.com");

    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Storefront Home</div>} />
            <Route
              path="/admin"
              element={
                <ProtectedRoute requireAdmin>
                  <div>Admin Dashboard Content</div>
                </ProtectedRoute>
              }
            />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await act(async () => {
      for (const listener of mockState.listeners) {
        await listener("INITIAL_SESSION", superSession);
      }
      await new Promise((r) => setTimeout(r, 10));
    });

    // While role query is pending, user must remain on loading view and NOT be redirected home
    expect(screen.queryByText("Storefront Home")).not.toBeInTheDocument();
    expect(screen.queryByText("Admin Dashboard Content")).not.toBeInTheDocument();

    await act(async () => {
      deferred.resolve({ data: [{ role: "admin" }, { role: "super_admin" }], error: null });
    });

    expect(await screen.findByText("Admin Dashboard Content")).toBeInTheDocument();
    expect(screen.queryByText("Storefront Home")).not.toBeInTheDocument();
  });

  it("preserves admin and Super Admin state across same-user TOKEN_REFRESHED events", async () => {
    const initialDeferred = createDeferred<RoleQueryResult>();
    const refreshDeferred = createDeferred<RoleQueryResult>();
    let callCount = 0;
    mockState.roleQueryHandler.mockImplementation(() => {
      callCount += 1;
      return callCount === 1 ? initialDeferred.promise : refreshDeferred.promise;
    });

    const superSession = makeSession("super-1", "owner@example.com");

    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Storefront Home</div>} />
            <Route
              path="/admin"
              element={
                <ProtectedRoute requireAdmin>
                  <div>Admin Dashboard Content</div>
                  <AuthProbe />
                </ProtectedRoute>
              }
            />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    );

    await act(async () => {
      for (const listener of mockState.listeners) {
        await listener("INITIAL_SESSION", superSession);
      }
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      initialDeferred.resolve({ data: [{ role: "super_admin" }], error: null });
    });

    expect(await screen.findByText("Admin Dashboard Content")).toBeInTheDocument();
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("true");

    // Emit same-user TOKEN_REFRESHED while second role query is pending
    await act(async () => {
      for (const listener of mockState.listeners) {
        await listener("TOKEN_REFRESHED", makeSession("super-1", "owner@example.com"));
      }
      await new Promise((r) => setTimeout(r, 10));
    });

    // Must not clear roles, set loading=true, or redirect away from /admin
    expect(screen.getByText("Admin Dashboard Content")).toBeInTheDocument();
    expect(screen.queryByText("Storefront Home")).not.toBeInTheDocument();
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
    expect(screen.getByTestId("is-admin")).toHaveTextContent("true");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("true");

    await act(async () => {
      refreshDeferred.resolve({ data: [{ role: "super_admin" }], error: null });
    });

    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("true");
  });

  it("discards stale role query results when switching accounts mid-flight", async () => {
    const userADeferred = createDeferred<RoleQueryResult>();
    const userBDeferred = createDeferred<RoleQueryResult>();

    mockState.roleQueryHandler.mockImplementation((userId: string) => {
      if (userId === "user-a") return userADeferred.promise;
      return userBDeferred.promise;
    });

    render(
      <AuthProvider>
        <AuthProbe />
      </AuthProvider>
    );

    await act(async () => {
      for (const listener of mockState.listeners) {
        await listener("SIGNED_IN", makeSession("user-a", "a@example.com"));
      }
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(screen.getByTestId("user-id")).toHaveTextContent("user-a");
    expect(screen.getByTestId("loading")).toHaveTextContent("true");

    // Switch to user-b BEFORE user-a role query resolves
    await act(async () => {
      for (const listener of mockState.listeners) {
        await listener("SIGNED_IN", makeSession("user-b", "b@example.com"));
      }
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(screen.getByTestId("user-id")).toHaveTextContent("user-b");
    expect(screen.getByTestId("loading")).toHaveTextContent("true");
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");

    // Stale user-a Super Admin response resolves late -> must be ignored
    await act(async () => {
      userADeferred.resolve({ data: [{ role: "super_admin" }, { role: "admin" }], error: null });
    });

    expect(screen.getByTestId("loading")).toHaveTextContent("true");
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");

    // Now user-b customer response resolves
    await act(async () => {
      userBDeferred.resolve({ data: [{ role: "user" }], error: null });
    });

    await waitFor(() => {
      expect(screen.getByTestId("loading")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");
  });

  it("clears state and ignores pending role hydration on logout", async () => {
    const deferred = createDeferred<RoleQueryResult>();
    mockState.roleQueryHandler.mockImplementation(() => deferred.promise);

    render(
      <AuthProvider>
        <AuthProbe />
      </AuthProvider>
    );

    await act(async () => {
      for (const listener of mockState.listeners) {
        await listener("SIGNED_IN", makeSession("super-1", "owner@example.com"));
      }
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(screen.getByTestId("loading")).toHaveTextContent("true");

    await act(async () => {
      screen.getByRole("button", { name: "Sign Out" }).click();
    });

    await waitFor(() => {
      expect(screen.getByTestId("loading")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("user-id")).toHaveTextContent("none");
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");

    // Pending query completes after sign out -> must remain cleared
    await act(async () => {
      deferred.resolve({ data: [{ role: "super_admin" }], error: null });
    });

    expect(screen.getByTestId("user-id")).toHaveTextContent("none");
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("loading")).toHaveTextContent("false");
  });

  it("resets role flags and clears loading when role query fails", async () => {
    mockState.roleQueryHandler.mockRejectedValue(new Error("Network error"));
    const session = makeSession("user-err", "err@example.com");
    mockState.getSessionMock.mockResolvedValue({ data: { session }, error: null });

    render(
      <MemoryRouter initialEntries={["/admin"]}>
        <AuthProvider>
          <Routes>
            <Route path="/" element={<div>Storefront Home</div>} />
            <Route
              path="/admin"
              element={
                <ProtectedRoute requireAdmin>
                  <div>Admin Dashboard Content</div>
                </ProtectedRoute>
              }
            />
          </Routes>
          <AuthProbe />
        </AuthProvider>
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId("loading")).toHaveTextContent("false");
    });
    expect(screen.getByTestId("is-admin")).toHaveTextContent("false");
    expect(screen.getByTestId("is-super-admin")).toHaveTextContent("false");
    expect(screen.getByText("Storefront Home")).toBeInTheDocument();
  });
});
