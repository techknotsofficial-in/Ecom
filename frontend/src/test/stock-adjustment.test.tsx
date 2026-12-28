import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import StockAdjustmentDialog from "@/components/admin/StockAdjustmentDialog";
import InventoryAuditHistory from "@/components/admin/InventoryAuditHistory";
import {
  POSTGRES_INT_MAX,
  UNCERTAIN_ADJUSTMENT_TTL_MS,
  getUncertainAdjustmentStorageKey,
  isAdjustProductStockResult,
  isValidIdempotencyKey,
  mapInventoryAdjustmentError,
  persistUncertainAdjustment,
  restoreUncertainAdjustment,
  validateAbsoluteAdjustment,
  validateAdjustmentReason,
  validateRelativeAdjustment,
} from "@/lib/inventoryAdjustments";

const mockSpies = vi.hoisted(() => ({
  rpcSpy: vi.fn(),
  toastSpy: vi.fn(),
  fromSpy: vi.fn(),
  auditInsertSpy: vi.fn(),
  auditUpdateSpy: vi.fn(),
  auditDeleteSpy: vi.fn(),
  auditUpsertSpy: vi.fn(),
  auditOrderCalls: [] as Array<{ col: string; ascending: boolean }>,
  auditRangeCalls: [] as Array<[number, number]>,
  latestStockToReturn: 17,
  latestStockError: null as { message: string } | null,
  auditRows: [] as Array<Record<string, unknown>>,
  auditCount: 0,
  auditError: null as { message: string } | null,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockSpies.toastSpy }),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    rpc: mockSpies.rpcSpy,
    from: mockSpies.fromSpy,
  },
}));

function activateTab(tabElement: HTMLElement) {
  fireEvent.mouseDown(tabElement, { button: 0 });
  fireEvent.click(tabElement);
}

describe("inventoryAdjustments pure helpers", () => {
  it("validates relative increase, decrease, zero rejection, negative stock, and integer overflow", () => {
    expect(validateRelativeAdjustment("20", "add", 10)).toEqual({
      valid: true,
      quantity: 20,
      signedDelta: 20,
      projectedStock: 30,
    });

    expect(validateRelativeAdjustment("5", "remove", 10)).toEqual({
      valid: true,
      quantity: 5,
      signedDelta: -5,
      projectedStock: 5,
    });

    expect(validateRelativeAdjustment("0", "add", 10).valid).toBe(false);
    expect(validateRelativeAdjustment("15", "remove", 10).valid).toBe(false);
    expect(validateRelativeAdjustment("1", "add", POSTGRES_INT_MAX).valid).toBe(false);
  });

  it("validates absolute stock corrections and reasons", () => {
    expect(validateAbsoluteAdjustment("0", 12)).toEqual({
      valid: true,
      targetStock: 0,
      delta: -12,
    });
    expect(validateAbsoluteAdjustment("-1", 12).valid).toBe(false);
    expect(validateAbsoluteAdjustment("10", null).valid).toBe(false);
    expect(validateAdjustmentReason("  ab  ").valid).toBe(false);
    expect(validateAdjustmentReason("  Cycle count  ")).toEqual({
      valid: true,
      trimmed: "Cycle count",
    });
  });

  it("validates modified, zero-delta, idempotent replay, and rejects malformed RPC JSONB responses", () => {
    expect(
      isAdjustProductStockResult({
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-1",
        product_id: "prod-1",
        previous_stock: 10,
        new_stock: 30,
        delta: 20,
        adjustment_type: "relative",
      })
    ).toBe(true);

    expect(
      isAdjustProductStockResult({
        success: true,
        modified: false,
        idempotent_replay: true,
        adjustment_id: null,
        product_id: "prod-1",
        previous_stock: 10,
        new_stock: 10,
        delta: 0,
        adjustment_type: "absolute",
      })
    ).toBe(true);

    expect(isAdjustProductStockResult(null)).toBe(false);
    expect(isAdjustProductStockResult({ success: false })).toBe(false);
    expect(
      isAdjustProductStockResult({
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-1",
        product_id: "prod-1",
        previous_stock: -1,
        new_stock: 10,
        delta: 11,
        adjustment_type: "relative",
      })
    ).toBe(false);
  });

  it("sanitizes errors, keeps ambiguous SQLSTATEs (40003, 53300, 58030, XX000, unknown) uncertain, and unlocks only allowlisted definitive rejections", () => {
    const denied = mapInventoryAdjustmentError({
      code: "42501",
      message: "ACCESS_DENIED: Administrator privileges are required; SELECT * FROM pg_roles",
    });
    expect(denied.code).toBe("ACCESS_DENIED");
    expect(denied.isUncertainOutcome).toBe(false);
    expect(denied.message).not.toContain("pg_roles");

    const insufficient = mapInventoryAdjustmentError({
      code: "22023",
      message: "INSUFFICIENT_STOCK: below zero",
    });
    expect(insufficient.isUncertainOutcome).toBe(false);

    const invalidQty = mapInventoryAdjustmentError({
      code: "22023",
      message: "INVALID_QUANTITY: zero disallowed",
    });
    expect(invalidQty.isUncertainOutcome).toBe(false);

    for (const uncertainSqlState of ["40003", "53300", "58030", "XX000", "99Z99"]) {
      const mapped = mapInventoryAdjustmentError({
        code: uncertainSqlState,
        message: 'internal detail: relation "public.inventory_adjustment_requests" failed',
      });
      expect(mapped.isUncertainOutcome).toBe(true);
      expect(mapped.message).not.toContain("inventory_adjustment_requests");
      expect(mapped.message).not.toContain("relation");
    }

    const arbitraryCode = mapInventoryAdjustmentError({
      code: "UPSTREAM_PROXY_ERR",
      message: "Upstream gateway failed unpredictably",
    });
    expect(arbitraryCode.isUncertainOutcome).toBe(true);

    const pgrstConn = mapInventoryAdjustmentError({
      code: "PGRST000",
      message: "Database connection unavailable",
    });
    expect(pgrstConn.isTransportError).toBe(true);
    expect(pgrstConn.isUncertainOutcome).toBe(true);

    // Narrowed PostgREST classification: response-processing & unknown PGRST codes stay uncertain
    for (const uncertainPgrst of ["PGRST111", "PGRST116", "PGRST100", "PGRST999"]) {
      const mapped = mapInventoryAdjustmentError({
        code: uncertainPgrst,
        message: "PostgREST response or unknown error",
      });
      expect(mapped.isUncertainOutcome).toBe(true);
    }

    // Verified strictly pre-execution schema-cache and JWT middleware codes unlock cleanly
    for (const preExecPgrst of ["PGRST202", "PGRST203", "PGRST301", "PGRST302", "PGRST303"]) {
      const mapped = mapInventoryAdjustmentError({
        code: preExecPgrst,
        message: "Pre-execution PostgREST rejection",
      });
      expect(mapped.isUncertainOutcome).toBe(false);
    }
  });

  it("retains expired persisted uncertain records for locked reconciliation and rejects corrupted or mismatched actor payloads", () => {
    window.sessionStorage.clear();
    const record = {
      version: 1 as const,
      actorUserId: "admin-1",
      product: { id: "prod-1", name: "ESP32 DevKit", slug: "esp32-devkit", stock: 17 },
      request: {
        key: "11111111-1111-4111-8111-111111111111",
        payload: {
          p_product_id: "prod-1",
          p_adjustment_type: "relative" as const,
          p_quantity: 20,
          p_reason: "Supplier delivery",
          p_expected_stock: null,
          p_idempotency_key: "11111111-1111-4111-8111-111111111111",
        },
        signature: JSON.stringify({
          p_product_id: "prod-1",
          p_adjustment_type: "relative",
          p_quantity: 20,
          p_reason: "Supplier delivery",
          p_expected_stock: null,
        }),
      },
      lastErrorMessage: "Connection interrupted",
      createdAt: 1_000_000,
      updatedAt: 1_000_000,
    };

    expect(persistUncertainAdjustment(record)).toEqual({ ok: true });
    const expiredResult = restoreUncertainAdjustment("admin-1", 1_000_000 + UNCERTAIN_ADJUSTMENT_TTL_MS + 1);
    expect(expiredResult.status).toBe("expired");
    expect(expiredResult.isExpired).toBe(true);
    expect(expiredResult.record).toEqual(record);
    // Record must NOT be deleted on TTL expiry
    expect(window.sessionStorage.getItem(getUncertainAdjustmentStorageKey("admin-1"))).not.toBeNull();

    window.sessionStorage.setItem(getUncertainAdjustmentStorageKey("admin-2"), JSON.stringify(record));
    const mismatch = restoreUncertainAdjustment("admin-2", 1_000_500);
    expect(mismatch.status).toBe("error");
    if (mismatch.status === "error") {
      expect(mismatch.reason).toBe("actor_mismatch");
    }

    window.sessionStorage.setItem(getUncertainAdjustmentStorageKey("admin-3"), "{not-valid-json");
    const corrupted = restoreUncertainAdjustment("admin-3", 1_000_500);
    expect(corrupted.status).toBe("error");
    if (corrupted.status === "error") {
      expect(corrupted.reason).toBe("corrupted");
    }
  });
});

describe("StockAdjustmentDialog component", () => {
  const baseProduct = {
    id: "prod-1",
    name: "ESP32 DevKit",
    slug: "esp32-devkit",
    stock: 17,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    mockSpies.rpcSpy.mockReset();
    mockSpies.latestStockToReturn = 17;
    mockSpies.latestStockError = null;
    mockSpies.fromSpy.mockImplementation((table: string) => {
      if (table === "products") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn().mockImplementation(async () => {
                if (mockSpies.latestStockError) {
                  return { data: null, error: mockSpies.latestStockError };
                }
                return { data: { stock: mockSpies.latestStockToReturn }, error: null };
              }),
            })),
          })),
        };
      }
      return {};
    });
  });

  it("submits relative add and remove payloads with null p_expected_stock and valid UUID idempotency key", async () => {
    mockSpies.rpcSpy.mockResolvedValue({
      data: {
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-1",
        product_id: "prod-1",
        previous_stock: 17,
        new_stock: 12,
        delta: -5,
        adjustment_type: "relative",
      },
      error: null,
    });

    const onSuccess = vi.fn();
    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={onSuccess}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /remove stock/i }));
    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "  Damaged units removed  " },
    });

    expect(screen.getByText(/\(-5\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(1);
    });

    const [rpcName, payload] = mockSpies.rpcSpy.mock.calls[0];
    expect(rpcName).toBe("adjust_product_stock");
    expect(payload.p_product_id).toBe("prod-1");
    expect(payload.p_adjustment_type).toBe("relative");
    expect(payload.p_quantity).toBe(-5);
    expect(payload.p_reason).toBe("Damaged units removed");
    expect(payload.p_expected_stock).toBeNull();
    expect(isValidIdempotencyKey(payload.p_idempotency_key)).toBe(true);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("handles exact correction CONCURRENT_STOCK_MODIFIED without auto-retry, preserves inputs, refreshes stock, and rotates key on reconfirmation", async () => {
    mockSpies.latestStockToReturn = 12;
    mockSpies.rpcSpy
      .mockResolvedValueOnce({
        data: null,
        error: { code: "40001", message: "CONCURRENT_STOCK_MODIFIED: Expected stock 17 but current stock is 12" },
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          modified: true,
          idempotent_replay: false,
          adjustment_id: "audit-2",
          product_id: "prod-1",
          previous_stock: 12,
          new_stock: 30,
          delta: 18,
          adjustment_type: "absolute",
        },
        error: null,
      });

    const onStale = vi.fn();
    const onSuccess = vi.fn();
    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={onSuccess}
        onStaleStockDetected={onStale}
      />
    );

    activateTab(screen.getByRole("tab", { name: /exact count/i }));
    fireEvent.change(screen.getByLabelText(/target physical stock count \*/i), {
      target: { value: "30" },
    });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Physical audit correction" },
    });

    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(screen.getByText(/concurrent stock change detected/i)).toBeInTheDocument();
    });

    // Never auto-retries
    expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(1);
    expect(onStale).toHaveBeenCalledWith("prod-1", 12);

    // Preserves inputs and updates expected snapshot
    expect(screen.getByLabelText(/target physical stock count \*/i)).toHaveValue(30);
    expect(screen.getByLabelText(/reason \*/i)).toHaveValue("Physical audit correction");
    expect(screen.getByText("12 units")).toBeInTheDocument();

    // User must explicitly review & confirm again -> new idempotency key
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(2);
    });

    const firstPayload = mockSpies.rpcSpy.mock.calls[0][1];
    const secondPayload = mockSpies.rpcSpy.mock.calls[1][1];
    expect(firstPayload.p_expected_stock).toBe(17);
    expect(secondPayload.p_expected_stock).toBe(12);
    expect(secondPayload.p_idempotency_key).not.toBe(firstPayload.p_idempotency_key);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it("locks workflow on network timeout, removes Back to Edit and inputs, preserves exact key and all RPC args across consecutive timeouts, and unlocks after replay", async () => {
    mockSpies.rpcSpy
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new Error("Request timed out after 30000ms"))
      .mockResolvedValueOnce({
        data: {
          success: true,
          modified: true,
          idempotent_replay: true,
          adjustment_id: "audit-replay-1",
          product_id: "prod-1",
          previous_stock: 17,
          new_stock: 37,
          delta: 20,
          adjustment_type: "relative",
        },
        error: null,
      });

    const onOpenChange = vi.fn();
    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={onOpenChange}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-1"
      />
    );

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Supplier delivery" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    // Timeout #1: enters locked uncertain state
    expect(await screen.findByText(/unconfirmed request locked/i)).toBeInTheDocument();
    const retryBtn1 = screen.getByRole("button", { name: /retry same request/i });

    // Back to Edit, inputs, direction controls, and mode tabs must be unavailable
    expect(screen.queryByRole("button", { name: /back to edit/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: /exact count/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add stock/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/quantity \*/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/reason \*/i)).not.toBeInTheDocument();

    // Retry #1 -> Timeout #2 (consecutive timeout must preserve exact same request & lock)
    fireEvent.click(retryBtn1);
    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText(/unconfirmed request locked/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /back to edit/i })).not.toBeInTheDocument();

    // Retry #2 -> Replay resolution
    fireEvent.click(screen.getByRole("button", { name: /retry same request/i }));
    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(3);
    });

    const firstPayload = mockSpies.rpcSpy.mock.calls[0][1];
    const retry1Payload = mockSpies.rpcSpy.mock.calls[1][1];
    const retry2Payload = mockSpies.rpcSpy.mock.calls[2][1];
    expect(retry1Payload).toEqual(firstPayload);
    expect(retry2Payload).toEqual(firstPayload);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("preserves exact pending request across gateway errors (502, 503, 504, PGRST000), aborted fetches, and connection resets", async () => {
    const ambiguousCases: Array<unknown> = [
      { status: 502, message: "Bad Gateway" },
      { status: 503, message: "Service Unavailable" },
      { code: "504", status: 504, message: "Gateway Timeout" },
      { code: "PGRST000", message: "Database connection failed" },
      new DOMException("The operation was aborted.", "AbortError"),
      { code: "ECONNRESET", message: "socket hang up" },
    ];

    for (const simulatedError of ambiguousCases) {
      window.sessionStorage.clear();
      mockSpies.rpcSpy.mockReset();

      if (simulatedError instanceof Error || simulatedError instanceof DOMException) {
        mockSpies.rpcSpy.mockRejectedValueOnce(simulatedError);
      } else {
        mockSpies.rpcSpy.mockResolvedValueOnce({ data: null, error: simulatedError });
      }
      mockSpies.rpcSpy.mockResolvedValueOnce({
        data: {
          success: true,
          modified: true,
          idempotent_replay: false,
          adjustment_id: "audit-ok",
          product_id: "prod-1",
          previous_stock: 17,
          new_stock: 22,
          delta: 5,
          adjustment_type: "relative",
        },
        error: null,
      });

      const { unmount } = render(
        <StockAdjustmentDialog
          open={true}
          onOpenChange={vi.fn()}
          product={baseProduct}
          onAdjustmentSuccess={vi.fn()}
          actorUserId="admin-1"
        />
      );

      fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "5" } });
      fireEvent.change(screen.getByLabelText(/reason \*/i), {
        target: { value: "Cycle count reconciliation" },
      });
      fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
      fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

      const retryBtn = await screen.findByRole("button", { name: /retry same request/i });
      expect(screen.queryByRole("button", { name: /back to edit/i })).not.toBeInTheDocument();

      fireEvent.click(retryBtn);
      await waitFor(() => {
        expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(2);
      });
      expect(mockSpies.rpcSpy.mock.calls[1][1]).toEqual(mockSpies.rpcSpy.mock.calls[0][1]);
      unmount();
    }
  });

  it("isolates post-RPC success from onAdjustmentSuccess() refresh failure without re-entering uncertain state", async () => {
    mockSpies.rpcSpy.mockResolvedValueOnce({
      data: {
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-refresh-err",
        product_id: "prod-1",
        previous_stock: 17,
        new_stock: 27,
        delta: 10,
        adjustment_type: "relative",
      },
      error: null,
    });

    const failingRefresh = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={failingRefresh}
        actorUserId="admin-1"
      />
    );

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Restock before refresh check" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(screen.getByText(/stock adjustment succeeded in the database/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /retry same request/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/unconfirmed request locked/i)).not.toBeInTheDocument();
    expect(window.sessionStorage.length).toBe(0);
  });

  it("clears pending uncertain lock after definitive SQL rejection and allows a new adjustment afterward", async () => {
    mockSpies.rpcSpy
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        data: null,
        error: { code: "22023", message: "INSUFFICIENT_STOCK: cannot go below zero" },
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          modified: true,
          idempotent_replay: false,
          adjustment_id: "audit-after-reject",
          product_id: "prod-1",
          previous_stock: 17,
          new_stock: 12,
          delta: -5,
          adjustment_type: "relative",
        },
        error: null,
      });

    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-1"
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /remove stock/i }));
    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Write-off batch" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    // Locked after timeout
    const retryBtn = await screen.findByRole("button", { name: /retry same request/i });
    fireEvent.click(retryBtn);

    // Definitive rejection clears lock and re-enables Back to Edit
    await waitFor(() => {
      expect(screen.getByText(/drop below zero/i)).toBeInTheDocument();
    });
    expect(window.sessionStorage.length).toBe(0);

    const backBtn = screen.getByRole("button", { name: /back to edit/i });
    fireEvent.click(backBtn);

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(3);
    });
    expect(mockSpies.rpcSpy.mock.calls[2][1].p_quantity).toBe(-5);
    expect(mockSpies.rpcSpy.mock.calls[2][1].p_idempotency_key).not.toBe(
      mockSpies.rpcSpy.mock.calls[0][1].p_idempotency_key
    );
  });

  it("rotates idempotency key when edited or when IDEMPOTENCY_KEY_REUSED is returned", async () => {
    mockSpies.rpcSpy
      .mockResolvedValueOnce({
        data: null,
        error: { code: "22023", message: "IDEMPOTENCY_KEY_REUSED: payload mismatch" },
      })
      .mockResolvedValueOnce({
        data: {
          success: true,
          modified: true,
          idempotent_replay: false,
          adjustment_id: "audit-new",
          product_id: "prod-1",
          previous_stock: 17,
          new_stock: 27,
          delta: 10,
          adjustment_type: "relative",
        },
        error: null,
      });

    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "20" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Supplier delivery" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(screen.getByText(/fresh submission key has been prepared/i)).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(2);
    });
    expect(mockSpies.rpcSpy.mock.calls[1][1].p_quantity).toBe(10);
    expect(mockSpies.rpcSpy.mock.calls[1][1].p_idempotency_key).not.toBe(
      mockSpies.rpcSpy.mock.calls[0][1].p_idempotency_key
    );
  });

  it("prevents duplicate RPC submissions while in flight and preserves pending request on malformed responses", async () => {
    let resolveRpc!: (val: unknown) => void;
    mockSpies.rpcSpy
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRpc = resolve;
          })
      )
      .mockResolvedValueOnce({
        data: {
          success: true,
          modified: true,
          idempotent_replay: true,
          adjustment_id: "audit-malformed-recovered",
          product_id: "prod-1",
          previous_stock: 17,
          new_stock: 22,
          delta: 5,
          adjustment_type: "relative",
        },
        error: null,
      });

    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-1"
      />
    );

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Double click test" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));

    const confirmBtn = screen.getByRole("button", { name: /confirm & apply/i });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(1);

    resolveRpc({ data: { unexpected: true }, error: null });

    await waitFor(() => {
      expect(screen.getByText(/unexpected response format/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /back to edit/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /retry same request/i }));
    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(2);
    });
    expect(mockSpies.rpcSpy.mock.calls[1][1]).toEqual(mockSpies.rpcSpy.mock.calls[0][1]);
  });

  it("shows submitting UI without uncertain flicker during normal in-flight RPC and switches to locked uncertain only on ambiguous failure", async () => {
    let resolveRpc!: (val: unknown) => void;
    mockSpies.rpcSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        })
    );

    const onOpenChange = vi.fn();
    render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={onOpenChange}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-1"
      />
    );

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "8" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Submitting spinner check" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    expect(screen.getByText(/submitting stock adjustment/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /submitting\.\.\./i })).toBeDisabled();
    expect(screen.queryByText(/unconfirmed request locked/i)).not.toBeInTheDocument();

    resolveRpc({
      data: {
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-no-flicker",
        product_id: "prod-1",
        previous_stock: 17,
        new_stock: 25,
        delta: 8,
        adjustment_type: "relative",
      },
      error: null,
    });

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(screen.queryByText(/unconfirmed request locked/i)).not.toBeInTheDocument();
  });

  it("ignores stale pending RPC and onAdjustmentSuccess callbacks when actor switches mid-flight while preserving old actor storage", async () => {
    let rejectActorARpc!: (err: unknown) => void;
    mockSpies.rpcSpy.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectActorARpc = reject;
        })
    );

    const onOpenChange = vi.fn();
    const { rerender, unmount } = render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={onOpenChange}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-1"
      />
    );

    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "In flight switch test" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    const actorAPayload = mockSpies.rpcSpy.mock.calls[0][1];

    // Switch actor while Actor A's RPC is still pending
    rerender(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={onOpenChange}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-2"
      />
    );

    // Resolve Actor A's RPC with ambiguous timeout -> Actor B remains clean & unlocked, Actor A storage preserved
    rejectActorARpc(new TypeError("Failed to fetch"));
    await waitFor(() => {
      expect(screen.queryByText(/submitting stock adjustment/i)).not.toBeInTheDocument();
    });

    expect(screen.queryByText(/unconfirmed request locked/i)).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    const restoredA = restoreUncertainAdjustment("admin-1");
    expect(restoredA.status).toBe("restored");
    expect(restoredA.record?.request.payload).toEqual(actorAPayload);
    unmount();

    // Also verify stale onAdjustmentSuccess rejection after actor switch does not mutate Actor B
    let rejectRefreshA!: (err: unknown) => void;
    const onSuccessA = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectRefreshA = reject;
        })
    );
    mockSpies.rpcSpy.mockResolvedValueOnce({
      data: {
        success: true,
        modified: true,
        idempotent_replay: false,
        adjustment_id: "audit-b",
        product_id: "prod-1",
        previous_stock: 17,
        new_stock: 20,
        delta: 3,
        adjustment_type: "relative",
      },
      error: null,
    });

    const refreshView = render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={onOpenChange}
        product={baseProduct}
        onAdjustmentSuccess={onSuccessA}
        actorUserId="admin-b1"
      />
    );
    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Actor B fresh adjust" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(onSuccessA).toHaveBeenCalledTimes(1);
    });

    refreshView.rerender(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={onOpenChange}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-b2"
      />
    );

    rejectRefreshA(new Error("Refresh failed late"));
    await Promise.resolve();
    expect(screen.queryByText(/display refresh failed/i)).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    // Verify stale refreshLatestProductStock() after actor switch or unmount does not invoke onStaleStockDetected
    refreshView.unmount();
    let resolveStaleLookup!: (val: unknown) => void;
    mockSpies.fromSpy.mockImplementationOnce((table: string) => {
      if (table === "products") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn(
                () =>
                  new Promise((resolve) => {
                    resolveStaleLookup = resolve;
                  })
              ),
            })),
          })),
        };
      }
      return {};
    });
    mockSpies.rpcSpy.mockResolvedValueOnce({
      data: null,
      error: { code: "40001", message: "CONCURRENT_STOCK_MODIFIED: stale" },
    });

    const onStaleSpy = vi.fn();
    const staleView = render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        onStaleStockDetected={onStaleSpy}
        actorUserId="admin-c1"
      />
    );
    activateTab(screen.getByRole("tab", { name: /exact count/i }));
    fireEvent.change(screen.getByLabelText(/target physical stock count \*/i), {
      target: { value: "22" },
    });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Stale stock lookup race" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    await waitFor(() => {
      expect(mockSpies.fromSpy).toHaveBeenCalledWith("products");
    });

    staleView.unmount();
    resolveStaleLookup({ data: { stock: 9 }, error: null });
    await Promise.resolve();
    expect(onStaleSpy).not.toHaveBeenCalled();
  });

  it("resets cleanly to product B after a definitive rejection unlocks an uncertain request for product A when product prop changed mid-lock", async () => {
    const productB = {
      id: "prod-2",
      name: "BME280 Sensor",
      slug: "bme280-sensor",
      stock: 50,
    };

    mockSpies.rpcSpy
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({
        data: null,
        error: { code: "22023", message: "INSUFFICIENT_STOCK: cannot go below zero" },
      });

    const { rerender } = render(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={baseProduct}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-standalone-switch"
      />
    );

    fireEvent.click(screen.getByRole("button", { name: /remove stock/i }));
    fireEvent.change(screen.getByLabelText(/quantity \*/i), { target: { value: "9" } });
    fireEvent.change(screen.getByLabelText(/reason \*/i), {
      target: { value: "Write-off for product A" },
    });
    fireEvent.click(screen.getByRole("button", { name: /review adjustment/i }));
    fireEvent.click(screen.getByRole("button", { name: /confirm & apply/i }));

    expect(await screen.findByText(/unconfirmed request locked/i)).toBeInTheDocument();
    const lockedPayloadA = mockSpies.rpcSpy.mock.calls[0][1];

    // Standalone parent switches product prop to product B while product A is uncertain
    rerender(
      <StockAdjustmentDialog
        open={true}
        onOpenChange={vi.fn()}
        product={productB}
        onAdjustmentSuccess={vi.fn()}
        actorUserId="admin-standalone-switch"
      />
    );

    // Must remain locked on product A; retrying sends exact original product A key & payload
    expect(screen.getAllByText(/esp32-devkit/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/bme280-sensor/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /retry same request/i }));
    await waitFor(() => {
      expect(mockSpies.rpcSpy).toHaveBeenCalledTimes(2);
    });
    expect(mockSpies.rpcSpy.mock.calls[1][1]).toEqual(lockedPayloadA);

    // After definitive rejection unlocks product A, UI cleanly resets to product B's fresh edit form
    await waitFor(() => {
      expect(screen.getByText(/bme280-sensor/i)).toBeInTheDocument();
    });
    expect(screen.getByText("50 units")).toBeInTheDocument();
    expect(screen.getByLabelText(/quantity \*/i)).toHaveValue(null);
    expect(screen.getByLabelText(/reason \*/i)).toHaveValue("");
    expect(screen.queryByDisplayValue("Write-off for product A")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /review adjustment/i })).toBeDisabled();
  });
});

describe("InventoryAuditHistory component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpies.auditOrderCalls = [];
    mockSpies.auditRangeCalls = [];
    mockSpies.auditRows = [];
    mockSpies.auditCount = 0;
    mockSpies.auditError = null;

    mockSpies.fromSpy.mockImplementation(() => {
      const builder = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn((col: string, opts: { ascending: boolean }) => {
          mockSpies.auditOrderCalls.push({ col, ascending: opts.ascending });
          return builder;
        }),
        range: vi.fn(async (from: number, to: number) => {
          mockSpies.auditRangeCalls.push([from, to]);
          return {
            data: mockSpies.auditRows,
            count: mockSpies.auditCount,
            error: mockSpies.auditError,
          };
        }),
        insert: mockSpies.auditInsertSpy,
        update: mockSpies.auditUpdateSpy,
        delete: mockSpies.auditDeleteSpy,
        upsert: mockSpies.auditUpsertSpy,
      };
      return builder;
    });
  });

  it("renders sorted read-only audit records with deleted product and deleted actor snapshot fallbacks", async () => {
    mockSpies.auditRows = [
      {
        id: "log-1",
        product_id: null,
        product_slug: "legacy-sensor",
        product_name: "Legacy Sensor",
        actor_id: null,
        actor_name: "Former Admin",
        actor_email: "former@volkitz.test",
        adjustment_type: "relative",
        delta: -3,
        previous_stock: 10,
        new_stock: 7,
        reason: "Write-off",
        created_at: "2026-12-16T05:00:00Z",
      },
      {
        id: "log-2",
        product_id: "p1",
        product_slug: "esp32-devkit",
        product_name: "ESP32 DevKit",
        actor_id: "u1",
        actor_name: "Calvin",
        actor_email: "calvin@volkitz.test",
        adjustment_type: "absolute",
        delta: 15,
        previous_stock: 5,
        new_stock: 20,
        reason: "Cycle count",
        created_at: "2026-12-15T05:00:00Z",
      },
    ];
    mockSpies.auditCount = 2;

    render(<InventoryAuditHistory />);

    expect(await screen.findByText("Legacy Sensor")).toBeInTheDocument();
    expect(screen.getByText("Deleted Product")).toBeInTheDocument();
    expect(screen.getByText("Former Admin")).toBeInTheDocument();
    expect(screen.getByText("Removed Account")).toBeInTheDocument();
    expect(screen.getByText("-3")).toBeInTheDocument();
    expect(screen.getByText("10 → 7")).toBeInTheDocument();
    expect(screen.getByText("+15")).toBeInTheDocument();
    expect(screen.getByText("5 → 20")).toBeInTheDocument();

    expect(mockSpies.auditOrderCalls).toEqual([
      { col: "created_at", ascending: false },
      { col: "id", ascending: false },
    ]);
    expect(mockSpies.auditRangeCalls).toEqual([[0, 9]]);
    expect(mockSpies.auditInsertSpy).not.toHaveBeenCalled();
    expect(mockSpies.auditUpdateSpy).not.toHaveBeenCalled();
    expect(mockSpies.auditDeleteSpy).not.toHaveBeenCalled();
    expect(mockSpies.auditUpsertSpy).not.toHaveBeenCalled();
  });

  it("handles empty and error states safely", async () => {
    mockSpies.auditRows = [];
    mockSpies.auditCount = 0;

    const { rerender } = render(<InventoryAuditHistory refreshTrigger={0} />);
    expect(await screen.findByText(/no inventory audit records found/i)).toBeInTheDocument();

    mockSpies.auditError = { message: "permission denied for relation inventory_audit_log" };
    rerender(<InventoryAuditHistory refreshTrigger={1} />);

    expect(await screen.findByText(/unable to load inventory audit history/i)).toBeInTheDocument();
  });
});
