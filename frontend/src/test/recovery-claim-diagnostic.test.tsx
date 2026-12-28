import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import ResetPassword from "@/pages/ResetPassword";

const mockGetClaims = vi.fn();
const mockUseAuth = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getClaims: (...args: unknown[]) => mockGetClaims(...args),
    },
  },
}));

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => mockUseAuth(),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: vi.fn(),
  }),
}));

describe("Phase 4G.7.2.4.4 Temporary Staging Recovery Claim Diagnostic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseAuth.mockReturnValue({
      user: { id: "secret-user-uuid-1", email: "hidden@volkitz.in" },
      loading: false,
      isPasswordRecovery: true,
      updatePassword: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not run or render outside staging mode", async () => {
    vi.stubEnv("MODE", "production");

    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    expect(screen.queryByTestId("staging-recovery-claim-diagnostic")).not.toBeInTheDocument();
    expect(mockGetClaims).not.toHaveBeenCalled();
  });

  it("does not call getClaims when isPasswordRecovery is false even in staging mode", async () => {
    vi.stubEnv("MODE", "staging");
    mockUseAuth.mockReturnValue({
      user: null,
      loading: false,
      isPasswordRecovery: false,
      updatePassword: vi.fn(),
    });

    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    expect(screen.queryByTestId("staging-recovery-claim-diagnostic")).not.toBeInTheDocument();
    expect(mockGetClaims).not.toHaveBeenCalled();
  });

  it("renders only hasClaims, errorName, role, and sanitized amr method names in staging mode", async () => {
    vi.stubEnv("MODE", "staging");
    mockGetClaims.mockResolvedValueOnce({
      data: {
        claims: {
          sub: "secret-user-uuid-1",
          email: "hidden@volkitz.in",
          role: "authenticated",
          amr: [
            { method: "recovery", timestamp: 1700000000 },
            "password",
            { method: "" },
            42,
          ],
          access_token: "secret-access-token",
          refresh_token: "secret-refresh-token",
        },
        signature: "secret-jwt-signature",
      },
      error: null,
    });

    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    const box = await screen.findByTestId("staging-recovery-claim-diagnostic");
    await waitFor(() => {
      expect(box).toHaveTextContent("true");
      expect(box).toHaveTextContent("authenticated");
      expect(box).toHaveTextContent('["recovery","password","malformed","malformed"]');
    });

    expect(box).not.toHaveTextContent("secret-user-uuid-1");
    expect(box).not.toHaveTextContent("hidden@volkitz.in");
    expect(box).not.toHaveTextContent("1700000000");
    expect(box).not.toHaveTextContent("secret-access-token");
    expect(box).not.toHaveTextContent("secret-refresh-token");
    expect(box).not.toHaveTextContent("secret-jwt-signature");
  });

  it("displays errorName without leaking error message details when getClaims fails", async () => {
    vi.stubEnv("MODE", "staging");
    const err = new Error("Sensitive token detail");
    err.name = "AuthInvalidJwtError";
    mockGetClaims.mockResolvedValueOnce({
      data: null,
      error: err,
    });

    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    const box = await screen.findByTestId("staging-recovery-claim-diagnostic");
    await waitFor(() => {
      expect(box).toHaveTextContent("AuthInvalidJwtError");
      expect(box).toHaveTextContent("false");
    });
    expect(box).not.toHaveTextContent("Sensitive token detail");
  });

  it("renders null when amr is null and rejects non-string role values", async () => {
    vi.stubEnv("MODE", "staging");
    mockGetClaims.mockResolvedValueOnce({
      data: {
        claims: {
          role: 12345,
          amr: null,
        },
      },
      error: null,
    });

    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    const box = await screen.findByTestId("staging-recovery-claim-diagnostic");
    await waitFor(() => {
      const values = Array.from(box.querySelectorAll("dd")).map((el) => el.textContent);
      expect(values).toEqual(["true", "null", "null", "null"]);
    });
  });

  it("normalizes non-array amr values and array-typed role values safely", async () => {
    vi.stubEnv("MODE", "staging");
    mockGetClaims.mockResolvedValueOnce({
      data: {
        claims: {
          role: ["authenticated"],
          amr: { method: "recovery" },
        },
      },
      error: null,
    });

    render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    const box = await screen.findByTestId("staging-recovery-claim-diagnostic");
    await waitFor(() => {
      const values = Array.from(box.querySelectorAll("dd")).map((el) => el.textContent);
      expect(values).toEqual(["true", "null", "null", '["malformed"]']);
    });
  });

  it("cancels pending getClaims updates cleanly after unmount", async () => {
    vi.stubEnv("MODE", "staging");
    let resolveClaims!: (value: { data: { claims: Record<string, unknown> }; error: null }) => void;
    mockGetClaims.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveClaims = resolve;
      })
    );
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const { unmount } = render(
        <MemoryRouter>
          <ResetPassword />
        </MemoryRouter>
      );

      expect(screen.getByText("Inspecting recovery claims...")).toBeInTheDocument();
      expect(mockGetClaims).toHaveBeenCalledTimes(1);

      unmount();

      await act(async () => {
        resolveClaims({
          data: {
            claims: {
              role: "authenticated",
              amr: ["recovery"],
            },
          },
          error: null,
        });
      });

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("does not re-invoke getClaims on repeated renders or same-user object replacement", async () => {
    vi.stubEnv("MODE", "staging");
    mockGetClaims.mockResolvedValue({
      data: {
        claims: {
          role: "authenticated",
          amr: ["recovery"],
        },
      },
      error: null,
    });

    const { rerender } = render(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    const box = await screen.findByTestId("staging-recovery-claim-diagnostic");
    await waitFor(() => {
      expect(box).toHaveTextContent('["recovery"]');
    });
    expect(mockGetClaims).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("New Password"), {
      target: { value: "NewPass123!" },
    });
    expect(mockGetClaims).toHaveBeenCalledTimes(1);

    mockUseAuth.mockReturnValue({
      user: { id: "secret-user-uuid-1", email: "hidden@volkitz.in", updated_at: "2026-12-18T11:20:00Z" },
      loading: false,
      isPasswordRecovery: true,
      updatePassword: vi.fn(),
    });

    rerender(
      <MemoryRouter>
        <ResetPassword />
      </MemoryRouter>
    );

    await waitFor(() => {
      expect(screen.getByTestId("staging-recovery-claim-diagnostic")).toHaveTextContent('["recovery"]');
    });
    expect(mockGetClaims).toHaveBeenCalledTimes(1);
  });
});
