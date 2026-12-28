import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Info,
  Loader2,
  Lock,
  Minus,
  Plus,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import {
  POSTGRES_INT_MAX,
  REASON_MAX_LENGTH,
  REASON_MIN_LENGTH,
  UNCERTAIN_ADJUSTMENT_TTL_MS,
  buildAdjustmentSignature,
  clearPersistedUncertainAdjustment,
  formatSignedDelta,
  formatStockTransition,
  generateIdempotencyKey,
  isAdjustProductStockResult,
  mapInventoryAdjustmentError,
  persistUncertainAdjustment,
  restoreUncertainAdjustment,
  validateAbsoluteAdjustment,
  validateAdjustmentReason,
  validateRelativeAdjustment,
  type AdjustProductStockArgs,
  type AdjustProductStockResult,
  type AdjustmentDirection,
  type AdjustmentType,
  type PendingAdjustmentRequest,
  type UncertainStockAdjustmentRecord,
} from "@/lib/inventoryAdjustments";

export interface StockAdjustmentTargetProduct {
  id: string;
  name: string;
  slug: string;
  stock: number;
}

interface StockAdjustmentDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  product: StockAdjustmentTargetProduct | null;
  onAdjustmentSuccess: (result: AdjustProductStockResult) => Promise<void> | void;
  onStaleStockDetected?: (productId: string, latestStock: number) => Promise<void> | void;
  actorUserId?: string | null;
  uncertainRecord?: UncertainStockAdjustmentRecord | null;
  onUncertainRecordChange?: (record: UncertainStockAdjustmentRecord | null) => void;
  persistenceError?: string | null;
  isUncertainExpired?: boolean;
}

type DialogStep = "edit" | "confirm" | "submitting" | "uncertain" | "refresh_error";

const UNAUTHENTICATED_MSG =
  "Authenticated administrator session is required before submitting stock adjustments.";
const MALFORMED_RESPONSE_UNCERTAIN_MSG =
  "Received an unexpected response format from the stock adjustment service. Because the change may have already been committed, click Retry Same Request to safely confirm without duplicating changes.";
const POST_SUCCESS_REFRESH_ERROR_MSG =
  "The stock adjustment succeeded in the database, but the displayed inventory data could not be refreshed automatically. Please reload the page to view updated totals.";

const StockAdjustmentDialog = ({
  open,
  onOpenChange,
  product,
  onAdjustmentSuccess,
  onStaleStockDetected,
  actorUserId,
  uncertainRecord: controlledUncertainRecord,
  onUncertainRecordChange,
  persistenceError: controlledPersistenceError = null,
  isUncertainExpired: controlledUncertainExpired = false,
}: StockAdjustmentDialogProps) => {
  const { toast } = useToast();
  const isControlledUncertain = onUncertainRecordChange !== undefined;
  const effectivePersistenceActor =
    actorUserId === undefined ? null : actorUserId?.trim() || null;

  const [internalUncertainState, setInternalUncertainState] = useState<{
    record: UncertainStockAdjustmentRecord | null;
    error: string | null;
    isExpired: boolean;
  }>(() => {
    if (isControlledUncertain || actorUserId === undefined) {
      return { record: null, error: null, isExpired: false };
    }
    if (!effectivePersistenceActor) {
      return { record: null, error: UNAUTHENTICATED_MSG, isExpired: false };
    }
    const restored = restoreUncertainAdjustment(effectivePersistenceActor);
    if (restored.status === "restored") {
      return { record: restored.record, error: null, isExpired: false };
    }
    if (restored.status === "expired") {
      return { record: restored.record, error: null, isExpired: true };
    }
    if (restored.status === "error") {
      return { record: null, error: restored.message, isExpired: false };
    }
    return { record: null, error: null, isExpired: false };
  });

  const activeUncertainRecord = isControlledUncertain
    ? (controlledUncertainRecord ?? null)
    : internalUncertainState.record;
  const activePersistenceError = isControlledUncertain
    ? controlledPersistenceError
    : internalUncertainState.error;
  const effectiveIsExpired =
    Boolean(activeUncertainRecord) &&
    (controlledUncertainExpired ||
      internalUncertainState.isExpired ||
      Date.now() - activeUncertainRecord.createdAt > UNCERTAIN_ADJUSTMENT_TTL_MS);

  const [mode, setMode] = useState<AdjustmentType>("relative");
  const [direction, setDirection] = useState<AdjustmentDirection>("add");
  const [relativeQtyInput, setRelativeQtyInput] = useState("");
  const [absoluteTargetInput, setAbsoluteTargetInput] = useState("");
  const [reason, setReason] = useState("");
  const [expectedStockSnapshot, setExpectedStockSnapshot] = useState<number | null>(null);
  const [step, setStep] = useState<DialogStep>("edit");

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isRefreshingStock, setIsRefreshingStock] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [persistenceWarning, setPersistenceWarning] = useState<string | null>(null);
  const [postSuccessRefreshError, setPostSuccessRefreshError] = useState<string | null>(null);
  const [staleStockNotice, setStaleStockNotice] = useState<{
    previousSnapshot: number;
    latestStock: number;
  } | null>(null);
  const [staleRefreshError, setStaleRefreshError] = useState<string | null>(null);

  const isMountedRef = useRef(true);
  const submittingRef = useRef(false);
  const pendingRequestRef = useRef<PendingAdjustmentRequest | null>(null);
  const wasOpenRef = useRef(false);
  const prevProductIdRef = useRef<string | null>(null);
  const actorUserIdRef = useRef(actorUserId);
  const prevActorPropRef = useRef(actorUserId);
  const sessionGenRef = useRef(0);
  const refreshSeqRef = useRef(0);

  if (prevActorPropRef.current !== actorUserId) {
    prevActorPropRef.current = actorUserId;
    actorUserIdRef.current = actorUserId;
    sessionGenRef.current += 1;
    submittingRef.current = false;
    pendingRequestRef.current = null;
  }

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      sessionGenRef.current += 1;
    };
  }, []);

  // Reset transient component submission UI immediately if actorUserId switches while open.
  useEffect(() => {
    setIsSubmitting(false);
    setIsRefreshingStock(false);
    setSubmitError(null);
    setPostSuccessRefreshError(null);
    setStaleStockNotice(null);
    setStaleRefreshError(null);
    if (!activeUncertainRecord) {
      setStep("edit");
    }
  }, [actorUserId]); // eslint-disable-line react-hooks/exhaustive-deps

  const commitUncertainRecord = useCallback(
    (nextRecord: UncertainStockAdjustmentRecord | null) => {
      if (isControlledUncertain) {
        onUncertainRecordChange?.(nextRecord);
        return;
      }

      if (actorUserId !== undefined) {
        if (nextRecord) {
          const persisted = persistUncertainAdjustment(nextRecord);
          setPersistenceWarning("message" in persisted ? persisted.message : null);
        } else if (effectivePersistenceActor) {
          clearPersistedUncertainAdjustment(effectivePersistenceActor);
          setPersistenceWarning(null);
        }
      }

      setInternalUncertainState((prev) => ({
        ...prev,
        record: nextRecord,
        isExpired:
          nextRecord !== null &&
          Date.now() - nextRecord.createdAt > UNCERTAIN_ADJUSTMENT_TTL_MS,
      }));
    },
    [isControlledUncertain, onUncertainRecordChange, actorUserId, effectivePersistenceActor]
  );

  // In standalone mode with scoped actorUserId, re-evaluate restored state if authenticated user changes.
  useEffect(() => {
    if (isControlledUncertain || actorUserId === undefined) return;
    pendingRequestRef.current = null;

    if (!effectivePersistenceActor) {
      setInternalUncertainState({ record: null, error: UNAUTHENTICATED_MSG, isExpired: false });
      return;
    }

    const restored = restoreUncertainAdjustment(effectivePersistenceActor);
    if (restored.status === "restored") {
      setInternalUncertainState({ record: restored.record, error: null, isExpired: false });
      return;
    }
    if (restored.status === "expired") {
      setInternalUncertainState({ record: restored.record, error: null, isExpired: true });
      return;
    }
    if (restored.status === "error") {
      setInternalUncertainState({ record: null, error: restored.message, isExpired: false });
      return;
    }
    setInternalUncertainState({ record: null, error: null, isExpired: false });
  }, [isControlledUncertain, actorUserId, effectivePersistenceActor]);

  // Keep locked uncertain display synced when restoring or reopening without flickering during initial submit.
  useEffect(() => {
    if (!activeUncertainRecord) return;
    const payload = activeUncertainRecord.request.payload;
    setMode(payload.p_adjustment_type === "absolute" ? "absolute" : "relative");
    if (payload.p_adjustment_type === "relative") {
      setDirection(payload.p_quantity < 0 ? "remove" : "add");
      setRelativeQtyInput(String(Math.abs(payload.p_quantity)));
      setAbsoluteTargetInput("");
    } else {
      setAbsoluteTargetInput(String(payload.p_quantity));
      setRelativeQtyInput("");
    }
    setReason(payload.p_reason);
    setExpectedStockSnapshot(
      payload.p_expected_stock !== null
        ? payload.p_expected_stock
        : activeUncertainRecord.product.stock
    );
    pendingRequestRef.current = activeUncertainRecord.request;
    setPostSuccessRefreshError(null);
    if (!submittingRef.current) {
      setStep("uncertain");
      if (activeUncertainRecord.lastErrorMessage) {
        setSubmitError(activeUncertainRecord.lastErrorMessage);
      }
    }
  }, [activeUncertainRecord]);

  useEffect(() => {
    const justOpened = !wasOpenRef.current && open;
    wasOpenRef.current = open;

    if (!open) {
      submittingRef.current = false;
      // Preserve pending uncertain state across dialog close; only clear uncommitted form drafts.
      if (!activeUncertainRecord) {
        prevProductIdRef.current = product?.id ?? null;
        pendingRequestRef.current = null;
        setPostSuccessRefreshError(null);
      }
      return;
    }

    if (activeUncertainRecord) {
      // Never reset form tracking or overwrite prevProductIdRef while locked to an earlier product.
      return;
    }

    const nextProductId = product?.id ?? null;
    const productChangedSinceUnlock =
      prevProductIdRef.current !== null && prevProductIdRef.current !== nextProductId;
    prevProductIdRef.current = nextProductId;

    if (!product || (!justOpened && !productChangedSinceUnlock)) {
      return;
    }

    setMode("relative");
    setDirection("add");
    setRelativeQtyInput("");
    setAbsoluteTargetInput("");
    setReason("");
    setExpectedStockSnapshot(product.stock);
    setStep("edit");
    setIsSubmitting(false);
    setIsRefreshingStock(false);
    setSubmitError(null);
    setPersistenceWarning(null);
    setPostSuccessRefreshError(null);
    setStaleStockNotice(null);
    setStaleRefreshError(null);
    submittingRef.current = false;
    pendingRequestRef.current = null;
  }, [open, product, activeUncertainRecord]);

  const effectiveProduct = activeUncertainRecord ? activeUncertainRecord.product : product;
  const currentKnownStock = expectedStockSnapshot ?? effectiveProduct?.stock ?? 0;

  const reasonValidation = useMemo(() => validateAdjustmentReason(reason), [reason]);

  const relativeValidation = useMemo(
    () => validateRelativeAdjustment(relativeQtyInput, direction, currentKnownStock),
    [relativeQtyInput, direction, currentKnownStock]
  );

  const absoluteValidation = useMemo(
    () => validateAbsoluteAdjustment(absoluteTargetInput, expectedStockSnapshot),
    [absoluteTargetInput, expectedStockSnapshot]
  );

  const candidateRequest = useMemo(() => {
    if (!effectiveProduct || !reasonValidation.valid) return null;

    if (mode === "relative") {
      if (!relativeValidation.valid || relativeValidation.signedDelta === undefined || relativeValidation.projectedStock === undefined) {
        return null;
      }
      const signature = buildAdjustmentSignature({
        productId: effectiveProduct.id,
        adjustmentType: "relative",
        quantity: relativeValidation.signedDelta,
        reason: reasonValidation.trimmed,
        expectedStock: null,
      });
      return {
        adjustmentType: "relative" as const,
        quantity: relativeValidation.signedDelta,
        expectedStock: null,
        previousStock: currentKnownStock,
        projectedStock: relativeValidation.projectedStock,
        delta: relativeValidation.signedDelta,
        reason: reasonValidation.trimmed,
        signature,
      };
    }

    if (
      !absoluteValidation.valid ||
      absoluteValidation.targetStock === undefined ||
      absoluteValidation.delta === undefined ||
      expectedStockSnapshot === null
    ) {
      return null;
    }

    const signature = buildAdjustmentSignature({
      productId: effectiveProduct.id,
      adjustmentType: "absolute",
      quantity: absoluteValidation.targetStock,
      reason: reasonValidation.trimmed,
      expectedStock: expectedStockSnapshot,
    });
    return {
      adjustmentType: "absolute" as const,
      quantity: absoluteValidation.targetStock,
      expectedStock: expectedStockSnapshot,
      previousStock: expectedStockSnapshot,
      projectedStock: absoluteValidation.targetStock,
      delta: absoluteValidation.delta,
      reason: reasonValidation.trimmed,
      signature,
    };
  }, [
    effectiveProduct,
    mode,
    reasonValidation,
    relativeValidation,
    absoluteValidation,
    currentKnownStock,
    expectedStockSnapshot,
  ]);

  const clearTransientErrorOnEdit = useCallback(() => {
    setSubmitError(null);
  }, []);

  const refreshLatestProductStock = useCallback(
    async (targetProductId?: string): Promise<number | null> => {
      const lookupId = targetProductId ?? effectiveProduct?.id;
      if (!lookupId) return null;
      const capturedActor = actorUserIdRef.current;
      const capturedSessionGen = sessionGenRef.current;
      const capturedRefreshSeq = ++refreshSeqRef.current;
      const isCurrentRefresh = () =>
        isMountedRef.current &&
        actorUserIdRef.current === capturedActor &&
        sessionGenRef.current === capturedSessionGen &&
        refreshSeqRef.current === capturedRefreshSeq;

      setIsRefreshingStock(true);
      setStaleRefreshError(null);

      try {
        const { data, error } = await supabase
          .from("products")
          .select("stock")
          .eq("id", lookupId)
          .single();

        if (!isCurrentRefresh()) return null;

        if (error || !data || typeof data.stock !== "number" || !Number.isInteger(data.stock) || data.stock < 0) {
          setStaleRefreshError(
            "Could not fetch the latest stock count for this product. Please refresh stock before submitting."
          );
          return null;
        }

        const latestStock = data.stock;
        setExpectedStockSnapshot(latestStock);
        pendingRequestRef.current = null;
        await onStaleStockDetected?.(lookupId, latestStock);
        if (!isCurrentRefresh()) return null;
        return latestStock;
      } catch {
        if (!isCurrentRefresh()) return null;
        setStaleRefreshError(
          "Unable to contact the server while refreshing product stock. Please try again."
        );
        return null;
      } finally {
        if (isCurrentRefresh()) {
          setIsRefreshingStock(false);
        }
      }
    },
    [effectiveProduct, onStaleStockDetected]
  );

  const handleProceedToConfirm = () => {
    if (activeUncertainRecord || activePersistenceError || actorUserId === null) return;
    if (!candidateRequest || staleRefreshError || !product) return;
    setSubmitError(null);

    if (
      !pendingRequestRef.current ||
      pendingRequestRef.current.signature !== candidateRequest.signature
    ) {
      const key = generateIdempotencyKey();
      const payload: AdjustProductStockArgs = {
        p_product_id: product.id,
        p_adjustment_type: candidateRequest.adjustmentType,
        p_quantity: candidateRequest.quantity,
        p_reason: candidateRequest.reason,
        p_expected_stock: candidateRequest.expectedStock,
        p_idempotency_key: key,
      };
      pendingRequestRef.current = {
        key,
        payload,
        signature: candidateRequest.signature,
      };
    }

    setStep("confirm");
  };

  const handleConfirmSubmit = async () => {
    if (submittingRef.current) return;
    if (actorUserId === null) {
      setSubmitError(UNAUTHENTICATED_MSG);
      return;
    }

    const targetProduct = activeUncertainRecord ? activeUncertainRecord.product : product;
    if (!targetProduct) return;

    if (!activeUncertainRecord && (activePersistenceError || !candidateRequest)) {
      return;
    }

    const capturedActorProp = actorUserId;
    const capturedStorageActor = effectivePersistenceActor;
    const capturedSessionGen = sessionGenRef.current;
    const isStillCurrentSession = () =>
      isMountedRef.current &&
      actorUserIdRef.current === capturedActorProp &&
      sessionGenRef.current === capturedSessionGen;

    const isRetryFromUncertain = Boolean(activeUncertainRecord);
    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError(null);
    if (!isRetryFromUncertain) {
      setStep("submitting");
    }

    try {
      let activePending: PendingAdjustmentRequest;
      if (activeUncertainRecord) {
        // Locked uncertain path: strictly reuse exact original request and key.
        activePending = activeUncertainRecord.request;
      } else {
        const candidate = candidateRequest!;
        let existing = pendingRequestRef.current;
        if (!existing || existing.signature !== candidate.signature) {
          const key = generateIdempotencyKey();
          const payload: AdjustProductStockArgs = {
            p_product_id: targetProduct.id,
            p_adjustment_type: candidate.adjustmentType,
            p_quantity: candidate.quantity,
            p_reason: candidate.reason,
            p_expected_stock: candidate.expectedStock,
            p_idempotency_key: key,
          };
          existing = {
            key,
            payload,
            signature: candidate.signature,
          };
          pendingRequestRef.current = existing;
        }
        activePending = existing;
      }

      const now = Date.now();
      const lockedRecord: UncertainStockAdjustmentRecord = activeUncertainRecord
        ? { ...activeUncertainRecord, updatedAt: now }
        : {
            version: 1,
            actorUserId: effectivePersistenceActor ?? "__standalone__",
            product: {
              id: targetProduct.id,
              name: targetProduct.name,
              slug: targetProduct.slug,
              stock: targetProduct.stock,
            },
            request: activePending,
            lastErrorMessage: "",
            createdAt: now,
            updatedAt: now,
          };

      // Persist immediately before dispatch so tab refresh mid-flight retains the key.
      commitUncertainRecord(lockedRecord);

      let rpcResult: AdjustProductStockResult | null = null;

      try {
        const { data, error } = await supabase.rpc("adjust_product_stock", activePending.payload);

        if (error) {
          const parsed = mapInventoryAdjustmentError(error);

          if (parsed.isUncertainOutcome) {
            const updatedRecord: UncertainStockAdjustmentRecord = {
              ...lockedRecord,
              lastErrorMessage: parsed.message,
              updatedAt: Date.now(),
            };
            if (!isStillCurrentSession()) {
              // Stale actor/session: keep original actor's storage isolated & preserved, never touch new session UI.
              if (capturedStorageActor) {
                persistUncertainAdjustment(updatedRecord);
              }
              return;
            }
            commitUncertainRecord(updatedRecord);
            setStep("uncertain");
            setSubmitError(parsed.message);
            return;
          }

          // Definitive rejection: clean up only the submitting actor's record.
          if (!isStillCurrentSession()) {
            if (capturedStorageActor) {
              clearPersistedUncertainAdjustment(capturedStorageActor);
            }
            return;
          }

          commitUncertainRecord(null);
          pendingRequestRef.current = null;

          if (parsed.isConcurrencyConflict) {
            if (product?.id !== targetProduct.id) {
              // Parent switched to a different product while locked; effect resets cleanly for new product.
              return;
            }
            const oldSnapshot = activePending.payload.p_expected_stock ?? currentKnownStock;
            setExpectedStockSnapshot(null);
            setStep("edit");
            setSubmitError(parsed.message);

            const latestStock = await refreshLatestProductStock(targetProduct.id);
            if (!isStillCurrentSession()) return;
            if (latestStock !== null) {
              setStaleStockNotice({
                previousSnapshot: oldSnapshot,
                latestStock,
              });
            }
            return;
          }

          if (parsed.isIdempotencyConflict) {
            setStep("edit");
            setSubmitError(parsed.message);
            return;
          }

          setStep("confirm");
          setSubmitError(parsed.message);
          return;
        }

        if (!isAdjustProductStockResult(data)) {
          // Malformed response may reflect an already-committed RPC: preserve exact key & payload.
          const updatedRecord: UncertainStockAdjustmentRecord = {
            ...lockedRecord,
            lastErrorMessage: MALFORMED_RESPONSE_UNCERTAIN_MSG,
            updatedAt: Date.now(),
          };
          if (!isStillCurrentSession()) {
            if (capturedStorageActor) {
              persistUncertainAdjustment(updatedRecord);
            }
            return;
          }
          commitUncertainRecord(updatedRecord);
          setStep("uncertain");
          setSubmitError(MALFORMED_RESPONSE_UNCERTAIN_MSG);
          return;
        }

        rpcResult = data;
        if (!isStillCurrentSession()) {
          // RPC definitely succeeded for captured actor: clear only captured actor's storage without touching new UI.
          if (capturedStorageActor) {
            clearPersistedUncertainAdjustment(capturedStorageActor);
          }
          return;
        }
        commitUncertainRecord(null);
        pendingRequestRef.current = null;
      } catch (err: unknown) {
        const parsed = mapInventoryAdjustmentError(err);
        if (parsed.isUncertainOutcome) {
          const updatedRecord: UncertainStockAdjustmentRecord = {
            ...lockedRecord,
            lastErrorMessage: parsed.message,
            updatedAt: Date.now(),
          };
          if (!isStillCurrentSession()) {
            if (capturedStorageActor) {
              persistUncertainAdjustment(updatedRecord);
            }
            return;
          }
          commitUncertainRecord(updatedRecord);
          setStep("uncertain");
        } else {
          if (!isStillCurrentSession()) {
            if (capturedStorageActor) {
              clearPersistedUncertainAdjustment(capturedStorageActor);
            }
            return;
          }
          commitUncertainRecord(null);
          pendingRequestRef.current = null;
          setStep("confirm");
        }
        setSubmitError(parsed.message);
        return;
      }

      // Phase 2: Post-RPC UI refresh isolated from RPC uncertainty handling and stale actor switches.
      try {
        if (!rpcResult.modified) {
          toast({
            title: "No Stock Change",
            description: `Stock remains at ${rpcResult.new_stock} units. No audit entry was recorded.`,
          });
        } else if (rpcResult.idempotent_replay) {
          toast({
            title: "Adjustment Already Applied",
            description: `${targetProduct.name}: ${formatStockTransition(
              rpcResult.previous_stock,
              rpcResult.new_stock
            )} (${formatSignedDelta(rpcResult.delta)}) — replayed safely without duplicate mutation.`,
          });
        } else {
          toast({
            title: "Stock Adjusted",
            description: `${targetProduct.name}: ${formatStockTransition(
              rpcResult.previous_stock,
              rpcResult.new_stock
            )} (${formatSignedDelta(rpcResult.delta)}).`,
          });
        }

        await onAdjustmentSuccess(rpcResult);
        if (!isStillCurrentSession()) return;
        onOpenChange(false);
      } catch {
        if (!isStillCurrentSession()) return;
        setPostSuccessRefreshError(POST_SUCCESS_REFRESH_ERROR_MSG);
        setStep("refresh_error");
        toast({
          variant: "destructive",
          title: "Display Refresh Failed",
          description: POST_SUCCESS_REFRESH_ERROR_MSG,
        });
      }
    } finally {
      if (isStillCurrentSession()) {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    }
  };

  if (!effectiveProduct && !activePersistenceError && !postSuccessRefreshError) return null;

  const trimmedReasonLen = reason.trim().length;
  const displayStep: DialogStep =
    step === "submitting" && isSubmitting
      ? "submitting"
      : activeUncertainRecord
        ? "uncertain"
        : postSuccessRefreshError
          ? "refresh_error"
          : step === "uncertain" || step === "submitting"
            ? "edit"
            : step;
  const canProceed =
    !activeUncertainRecord &&
    !activePersistenceError &&
    actorUserId !== null &&
    Boolean(candidateRequest) &&
    !staleRefreshError &&
    !isRefreshingStock;

  const lockedPayload = activeUncertainRecord?.request.payload ?? null;
  const lockedDelta =
    lockedPayload === null
      ? 0
      : lockedPayload.p_adjustment_type === "relative"
        ? lockedPayload.p_quantity
        : lockedPayload.p_quantity - (lockedPayload.p_expected_stock ?? 0);
  const lockedBaseStock =
    lockedPayload === null
      ? 0
      : lockedPayload.p_adjustment_type === "relative"
        ? (activeUncertainRecord?.product.stock ?? 0)
        : (lockedPayload.p_expected_stock ?? 0);
  const lockedProjectedStock =
    lockedPayload === null
      ? 0
      : lockedPayload.p_adjustment_type === "relative"
        ? lockedBaseStock + lockedPayload.p_quantity
        : lockedPayload.p_quantity;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (isSubmitting) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Adjust Inventory Stock</DialogTitle>
          <DialogDescription>
            {effectiveProduct
              ? (
                <>
                  {effectiveProduct.name} (<span className="font-mono">{effectiveProduct.slug}</span>)
                </>
              )
              : "Inventory adjustment status"}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {effectiveProduct && (
            <div className="flex items-center justify-between rounded-lg border border-border bg-muted/40 px-3.5 py-2.5 text-sm">
              <span className="text-muted-foreground">
                {mode === "absolute" ? "Expected Current Stock Snapshot" : "Current Stock"}
              </span>
              <span className="font-mono text-base font-bold">
                {expectedStockSnapshot === null ? "Unavailable" : `${expectedStockSnapshot} units`}
              </span>
            </div>
          )}

          {activePersistenceError && !activeUncertainRecord && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              {activePersistenceError}
            </div>
          )}

          {staleStockNotice && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-1">
                  <p className="font-semibold">Concurrent stock change detected</p>
                  <p>
                    Previous snapshot: <span className="font-mono font-semibold">{staleStockNotice.previousSnapshot}</span>{" "}
                    → Latest database stock:{" "}
                    <span className="font-mono font-semibold">{staleStockNotice.latestStock}</span>. Review your
                    target count and confirm again to submit with a new request key.
                  </p>
                </div>
              </div>
            </div>
          )}

          {staleRefreshError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-2">
              <p>{staleRefreshError}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void refreshLatestProductStock()}
                disabled={isRefreshingStock || isSubmitting}
              >
                {isRefreshingStock ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                )}
                Refresh Current Stock
              </Button>
            </div>
          )}

          {displayStep === "submitting" ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-2.5 text-sm">
                <div className="flex items-center gap-2 font-semibold">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>Submitting Stock Adjustment</span>
                </div>
                <div className="grid grid-cols-2 gap-y-1.5 text-xs">
                  <span className="text-muted-foreground">Mode</span>
                  <span className="font-medium">
                    {candidateRequest?.adjustmentType === "relative"
                      ? "Relative (+/-)"
                      : "Exact Stock Correction"}
                  </span>

                  <span className="text-muted-foreground">
                    {candidateRequest?.adjustmentType === "relative"
                      ? "Current → Projected"
                      : "Expected Current → Target"}
                  </span>
                  <span className="font-mono font-semibold">
                    {candidateRequest
                      ? `${formatStockTransition(
                          candidateRequest.previousStock,
                          candidateRequest.projectedStock
                        )} (${formatSignedDelta(candidateRequest.delta)})`
                      : "-"}
                  </span>

                  <span className="text-muted-foreground">Reason</span>
                  <span className="break-words">{candidateRequest?.reason}</span>
                </div>
              </div>

              <DialogFooter>
                <Button type="button" disabled={true}>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Submitting...
                </Button>
              </DialogFooter>
            </div>
          ) : displayStep === "uncertain" && activeUncertainRecord ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200 space-y-1.5">
                <div className="flex items-center gap-2 font-semibold">
                  <Lock className="h-4 w-4 shrink-0" />
                  <span>
                    {effectiveIsExpired
                      ? "Expired Unconfirmed Request — Reconciliation Required"
                      : "Unconfirmed Request Locked"}
                  </span>
                </div>
                <p>
                  {effectiveIsExpired
                    ? "More than 24 hours have elapsed without confirmation. Elapsed time does not mean the adjustment failed—the database may have already committed it. Editing and other product adjustments remain locked until you verify or retry this original request with its original key."
                    : "Editing, switching adjustment modes, and starting other product adjustments are locked until this request resolves. Retrying reuses the exact original idempotency key so the database cannot apply duplicate changes."}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-2.5 text-sm">
                <div className="flex items-center gap-2 font-semibold">
                  <AlertTriangle className="h-4 w-4 text-amber-500" />
                  <span>Pending Stock Adjustment Details</span>
                </div>
                <div className="grid grid-cols-2 gap-y-1.5 text-xs">
                  <span className="text-muted-foreground">Product</span>
                  <span className="font-medium">
                    {activeUncertainRecord.product.name} (
                    <span className="font-mono">{activeUncertainRecord.product.slug}</span>)
                  </span>

                  <span className="text-muted-foreground">Mode</span>
                  <span className="font-medium">
                    {lockedPayload?.p_adjustment_type === "relative"
                      ? "Relative (+/-)"
                      : "Exact Stock Correction"}
                  </span>

                  <span className="text-muted-foreground">
                    {lockedPayload?.p_adjustment_type === "relative"
                      ? "Original → Projected"
                      : "Expected Current → Target"}
                  </span>
                  <span className="font-mono font-semibold">
                    {`${formatStockTransition(lockedBaseStock, lockedProjectedStock)} (${formatSignedDelta(
                      lockedDelta
                    )})`}
                  </span>

                  <span className="text-muted-foreground">Reason</span>
                  <span className="break-words">{lockedPayload?.p_reason}</span>

                  <span className="text-muted-foreground">Started At</span>
                  <span className="font-mono">
                    {new Date(activeUncertainRecord.createdAt).toLocaleString()}
                  </span>

                  <span className="text-muted-foreground">Request Key</span>
                  <span className="font-mono break-all">{activeUncertainRecord.request.key}</span>
                </div>
              </div>

              {persistenceWarning && (
                <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
                  {persistenceWarning}
                </div>
              )}

              {(submitError || activeUncertainRecord.lastErrorMessage) && (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                  {submitError || activeUncertainRecord.lastErrorMessage}
                </div>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  onClick={() => void handleConfirmSubmit()}
                  disabled={isSubmitting}
                >
                  {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Retry Same Request
                </Button>
              </DialogFooter>
            </div>
          ) : displayStep === "refresh_error" ? (
            <div className="space-y-4">
              <div className="rounded-lg border border-amber-500/50 bg-amber-500/10 p-3.5 text-xs text-amber-900 dark:text-amber-200 space-y-1.5">
                <div className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                  <span>Stock Adjustment Applied</span>
                </div>
                <p>{postSuccessRefreshError}</p>
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  onClick={() => {
                    setPostSuccessRefreshError(null);
                    setStep("edit");
                    onOpenChange(false);
                  }}
                >
                  Close
                </Button>
              </DialogFooter>
            </div>
          ) : displayStep === "edit" ? (
            <>
              <Tabs
                value={mode}
                onValueChange={(nextMode) => {
                  setMode(nextMode as AdjustmentType);
                  clearTransientErrorOnEdit();
                }}
              >
                <TabsList className="grid w-full grid-cols-2">
                  <TabsTrigger value="relative" disabled={isSubmitting || Boolean(activePersistenceError)}>
                    Relative (+/-)
                  </TabsTrigger>
                  <TabsTrigger value="absolute" disabled={isSubmitting || Boolean(activePersistenceError)}>
                    Exact Count
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="relative" className="space-y-4 pt-2">
                  <div className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">Adjustment Direction</Label>
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        type="button"
                        variant={direction === "add" ? "default" : "outline"}
                        disabled={isSubmitting || Boolean(activePersistenceError)}
                        onClick={() => {
                          setDirection("add");
                          clearTransientErrorOnEdit();
                        }}
                      >
                        <Plus className="mr-1.5 h-4 w-4" />
                        Add Stock
                      </Button>
                      <Button
                        type="button"
                        variant={direction === "remove" ? "destructive" : "outline"}
                        disabled={isSubmitting || Boolean(activePersistenceError)}
                        onClick={() => {
                          setDirection("remove");
                          clearTransientErrorOnEdit();
                        }}
                      >
                        <Minus className="mr-1.5 h-4 w-4" />
                        Remove Stock
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="relative-stock-qty">Quantity *</Label>
                    <Input
                      id="relative-stock-qty"
                      type="number"
                      min={1}
                      max={POSTGRES_INT_MAX}
                      step={1}
                      disabled={isSubmitting || Boolean(activePersistenceError)}
                      placeholder="Enter positive whole number (e.g. 20)"
                      value={relativeQtyInput}
                      onChange={(e) => {
                        setRelativeQtyInput(e.target.value);
                        clearTransientErrorOnEdit();
                      }}
                    />
                    {relativeQtyInput.trim() !== "" && !relativeValidation.valid && (
                      <p className="text-xs text-destructive">{relativeValidation.error}</p>
                    )}
                  </div>

                  {relativeValidation.valid && relativeValidation.projectedStock !== undefined && (
                    <div className="flex items-center justify-between rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
                      <span className="text-muted-foreground">Projected Stock</span>
                      <span className="flex items-center gap-1.5 font-mono font-semibold">
                        {currentKnownStock}
                        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
                        {relativeValidation.projectedStock} ({formatSignedDelta(relativeValidation.signedDelta!)})
                      </span>
                    </div>
                  )}
                </TabsContent>

                <TabsContent value="absolute" className="space-y-4 pt-2">
                  <div className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 p-2.5 text-xs text-muted-foreground">
                    <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                    <p>
                      Exact stock corrections submit your current stock snapshot ({expectedStockSnapshot ?? "N/A"}).
                      The database rejects the update if checkout or another admin modifies stock beforehand.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="absolute-target-stock">Target Physical Stock Count *</Label>
                    <Input
                      id="absolute-target-stock"
                      type="number"
                      min={0}
                      max={POSTGRES_INT_MAX}
                      step={1}
                      disabled={isSubmitting || Boolean(activePersistenceError)}
                      placeholder={
                        expectedStockSnapshot !== null ? `Current: ${expectedStockSnapshot}` : "Enter exact stock"
                      }
                      value={absoluteTargetInput}
                      onChange={(e) => {
                        setAbsoluteTargetInput(e.target.value);
                        clearTransientErrorOnEdit();
                      }}
                    />
                    {absoluteTargetInput.trim() !== "" && !absoluteValidation.valid && (
                      <p className="text-xs text-destructive">{absoluteValidation.error}</p>
                    )}
                  </div>

                  {absoluteValidation.valid &&
                    absoluteValidation.targetStock !== undefined &&
                    expectedStockSnapshot !== null && (
                      <div className="flex items-center justify-between rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
                        <span className="text-muted-foreground">Expected Current → Target</span>
                        <span className="flex items-center gap-1.5 font-mono font-semibold">
                          {expectedStockSnapshot}
                          <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
                          {absoluteValidation.targetStock} ({formatSignedDelta(absoluteValidation.delta!)})
                        </span>
                      </div>
                    )}
                </TabsContent>
              </Tabs>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="adjustment-reason">Reason *</Label>
                  <span className="text-xs text-muted-foreground">
                    {trimmedReasonLen}/{REASON_MAX_LENGTH}
                  </span>
                </div>
                <Textarea
                  id="adjustment-reason"
                  rows={3}
                  maxLength={REASON_MAX_LENGTH}
                  disabled={isSubmitting || Boolean(activePersistenceError)}
                  placeholder="Explain why stock is being adjusted (e.g. Received supplier shipment #PO-104 or physical cycle count reconciliation)"
                  value={reason}
                  onChange={(e) => {
                    setReason(e.target.value);
                    clearTransientErrorOnEdit();
                  }}
                />
                {reason !== "" && !reasonValidation.valid && (
                  <p className="text-xs text-destructive">
                    {reasonValidation.error} (minimum {REASON_MIN_LENGTH} non-whitespace characters)
                  </p>
                )}
              </div>

              {submitError && (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                  {submitError}
                </div>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                  Cancel
                </Button>
                <Button type="button" onClick={handleProceedToConfirm} disabled={!canProceed}>
                  Review Adjustment
                </Button>
              </DialogFooter>
            </>
          ) : (
            <div className="space-y-4">
              <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-2.5 text-sm">
                <div className="flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="h-4 w-4 text-primary" />
                  <span>Confirm Stock Adjustment</span>
                </div>
                <div className="grid grid-cols-2 gap-y-1.5 text-xs">
                  <span className="text-muted-foreground">Mode</span>
                  <span className="font-medium">
                    {candidateRequest?.adjustmentType === "relative"
                      ? "Relative (+/-)"
                      : "Exact Stock Correction"}
                  </span>

                  <span className="text-muted-foreground">
                    {candidateRequest?.adjustmentType === "relative"
                      ? "Current → Projected"
                      : "Expected Current → Target"}
                  </span>
                  <span className="font-mono font-semibold">
                    {candidateRequest
                      ? `${formatStockTransition(
                          candidateRequest.previousStock,
                          candidateRequest.projectedStock
                        )} (${formatSignedDelta(candidateRequest.delta)})`
                      : "-"}
                  </span>

                  <span className="text-muted-foreground">Reason</span>
                  <span className="break-words">{candidateRequest?.reason}</span>
                </div>
                {candidateRequest?.delta === 0 && candidateRequest.adjustmentType === "absolute" && (
                  <p className="text-xs text-muted-foreground pt-1">
                    Target equals expected stock (delta 0): the server will record no stock change or audit entry.
                  </p>
                )}
              </div>

              {submitError && (
                <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
                  {submitError}
                </div>
              )}

              <DialogFooter className="gap-2 sm:gap-0">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setStep("edit");
                    clearTransientErrorOnEdit();
                  }}
                  disabled={isSubmitting}
                >
                  Back to Edit
                </Button>
                <Button
                  type="button"
                  onClick={() => void handleConfirmSubmit()}
                  disabled={isSubmitting || !candidateRequest || Boolean(activePersistenceError)}
                >
                  {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Confirm & Apply
                </Button>
              </DialogFooter>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default StockAdjustmentDialog;
