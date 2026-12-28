import { useState, useEffect, useRef, useCallback } from "react";
import { useNavigate, Link } from "react-router-dom";
import {
  AlertCircle,
  ArrowLeft,
  Banknote,
  CheckCircle2,
  CreditCard,
  Info,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useCart } from "@/contexts/CartContext";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import { useToast } from "@/hooks/use-toast";
import { formatINR } from "@/components/ProductCard";
import { validateIndianPhone } from "@/lib/phone";
import {
  CREATE_ORDER_PENDING_ERROR,
  fetchWithTimeout,
  IDEMPOTENCY_CONFLICT_ERROR,
  parseCheckoutJsonResponse,
  VERIFICATION_UNCERTAIN_ERROR,
} from "@/lib/checkoutResponse";
import { motion } from "framer-motion";

const rawBackendUrl = import.meta.env.VITE_BACKEND_URL || "";
const BACKEND_URL = rawBackendUrl.endsWith("/") ? rawBackendUrl.slice(0, -1) : rawBackendUrl;
const RAZORPAY_SCRIPT_SRC = "https://checkout.razorpay.com/v1/checkout.js";
const CHECKOUT_IDEMPOTENCY_STORAGE_KEY = "volkitz_checkout_idempotency_v1";
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]{16,128}$/;

function generateCheckoutIdempotencyKey(): string {
  return typeof window !== "undefined" && typeof window.crypto?.randomUUID === "function"
    ? `chk_${window.crypto.randomUUID()}`
    : `chk_${Date.now()}_${Math.random().toString(36).slice(2, 14)}`;
}

type PaymentMethod = "cod" | "upi" | "card";
type RazorpaySdkStatus = "loading" | "ready" | "error";

type Address = {
  full_name: string;
  phone: string;
  address_line: string;
  city: string;
  state: string;
  pincode: string;
};

type AddressFieldErrors = Partial<Record<keyof Address, string>>;

interface PendingVerificationPayload {
  readonly razorpay_order_id: string;
  readonly razorpay_payment_id: string;
  readonly razorpay_signature: string;
  readonly internalOrderId: string;
}

interface OrderConfirmationSummary {
  orderNumber: string;
  paymentMode: "cod" | "prepaid";
  itemCount: number;
  total: number;
  city: string;
  state: string;
  pincode: string;
}

interface CreateOrderResponse extends Record<string, unknown> {
  success: boolean;
  internalOrderId?: string;
  orderNumber?: string;
  razorpayOrder?: {
    id: string;
    amount: number;
  };
}

interface VerifyPaymentResponse extends Record<string, unknown> {
  success: boolean;
  orderNumber?: string;
}

interface OrderStatusResponse extends Record<string, unknown> {
  success: boolean;
  found: boolean;
  orderNumber: string | null;
  orderStatus: string | null;
  paymentState: string | null;
  providerCaptureDetected?: boolean;
  message?: string;
}

interface RazorpayHandlerResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

interface RazorpayInstance {
  open: () => void;
  on: (event: string, callback: () => void) => void;
}

type RazorpayConstructor = new (options: Record<string, unknown>) => RazorpayInstance;

function getRazorpayConstructor(): RazorpayConstructor | null {
  const candidate = (window as unknown as { Razorpay?: unknown }).Razorpay;
  return typeof candidate === "function" ? (candidate as RazorpayConstructor) : null;
}

const Checkout = () => {
  const navigate = useNavigate();
  const {
    items,
    totalPrice,
    clearCart,
    cartLoaded,
    revalidating = false,
    revalidationError = null,
    itemIssues = {},
    priceChanges = {},
    hasBlockingIssues = false,
    revalidateCart,
  } = useCart();
  const { user } = useAuth();
  const { toast } = useToast();

  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("cod");
  const [processing, setProcessing] = useState(false);
  const [orderPlaced, setOrderPlaced] = useState(false);
  const [orderNumber, setOrderNumber] = useState("");
  const [confirmationSummary, setConfirmationSummary] = useState<OrderConfirmationSummary | null>(null);
  const [pincodeStatusNote, setPincodeStatusNote] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<AddressFieldErrors>({});
  const [phoneTouched, setPhoneTouched] = useState(false);
  const [checkoutNotice, setCheckoutNotice] = useState<{
    tone: "error" | "info";
    title: string;
    message: string;
    showOrdersLink?: boolean;
  } | null>(null);
  const [storageUnavailable, setStorageUnavailable] = useState(false);
  const [recoveryReviewLock, setRecoveryReviewLock] = useState(false);
  const [razorpaySdkStatus, setRazorpaySdkStatus] = useState<RazorpaySdkStatus>(() =>
    typeof window !== "undefined" && getRazorpayConstructor() ? "ready" : "loading"
  );
  // Kept strictly in component memory — never persisted to localStorage or sessionStorage.
  const [pendingVerification, setPendingVerification] =
    useState<PendingVerificationPayload | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [retryingVerification, setRetryingVerification] = useState(false);

  const [address, setAddress] = useState<Address>({
    full_name: "",
    phone: "",
    address_line: "",
    city: "",
    state: "",
    pincode: "",
  });

  const isMountedRef = useRef(true);
  const submitInFlightRef = useRef(false);
  const verifyInFlightRef = useRef(false);
  const pendingVerificationRef = useRef<PendingVerificationPayload | null>(null);
  const inMemoryIdempotencyRef = useRef<{ scope: string; key: string } | null>(null);

  const fullNameInputRef = useRef<HTMLInputElement | null>(null);
  const phoneInputRef = useRef<HTMLInputElement | null>(null);
  const addressInputRef = useRef<HTMLTextAreaElement | null>(null);
  const cityInputRef = useRef<HTMLInputElement | null>(null);
  const stateInputRef = useRef<HTMLInputElement | null>(null);
  const pincodeInputRef = useRef<HTMLInputElement | null>(null);

  const dirtyFieldsRef = useRef<Set<keyof Address>>(new Set());
  const pincodeSeqRef = useRef(0);
  const latestPincodeRef = useRef("");
  const pincodeAbortRef = useRef<AbortController | null>(null);
  const manualCityEditedRef = useRef(false);
  const manualStateEditedRef = useRef(false);

  const effectiveTotalPrice =
    typeof totalPrice === "number" && Number.isFinite(totalPrice)
      ? totalPrice
      : items.reduce((sum, item) => sum + item.product.price * item.quantity, 0);
  const shipping = effectiveTotalPrice >= 999 ? 0 : 79;
  const grandTotal = effectiveTotalPrice + shipping;
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);
  const issueEntries = Object.entries(itemIssues);
  const priceChangeEntries = Object.entries(priceChanges);
  const isPrepaidSelected = paymentMethod !== "cod";

  useEffect(() => {
    if (items.length > 0 && revalidateCart) {
      void revalidateCart();
    }
    // Revalidate live product availability and price when entering checkout.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pincodeAbortRef.current?.abort();
    };
  }, []);

  const loadRazorpayScript = useCallback((forceReload = false) => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (getRazorpayConstructor()) {
      setRazorpaySdkStatus("ready");
      return;
    }

    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${RAZORPAY_SCRIPT_SRC}"]`
    );

    if (existing && !forceReload) {
      const handleLoad = () => {
        if (!isMountedRef.current) return;
        setRazorpaySdkStatus(getRazorpayConstructor() ? "ready" : "error");
      };
      const handleError = () => {
        if (!isMountedRef.current) return;
        setRazorpaySdkStatus("error");
      };
      existing.addEventListener("load", handleLoad, { once: true });
      existing.addEventListener("error", handleError, { once: true });
      return () => {
        existing.removeEventListener("load", handleLoad);
        existing.removeEventListener("error", handleError);
      };
    }

    if (existing && forceReload) {
      existing.remove();
    }

    setRazorpaySdkStatus("loading");
    const script = document.createElement("script");
    script.src = RAZORPAY_SCRIPT_SRC;
    script.async = true;

    const onLoad = () => {
      if (!isMountedRef.current) return;
      setRazorpaySdkStatus(getRazorpayConstructor() ? "ready" : "error");
    };
    const onError = () => {
      if (!isMountedRef.current) return;
      setRazorpaySdkStatus("error");
    };

    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });
    document.body.appendChild(script);

    return () => {
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    };
  }, []);

  useEffect(() => {
    return loadRazorpayScript(false);
  }, [loadRazorpayScript]);

  const fetchPincodeDetails = async (rawPincode: string) => {
    const cleaned = rawPincode.trim();
    latestPincodeRef.current = cleaned;
    const reqSeq = ++pincodeSeqRef.current;
    pincodeAbortRef.current?.abort();
    pincodeAbortRef.current = null;

    if (!/^\d{6}$/.test(cleaned)) {
      setPincodeStatusNote(null);
      return;
    }

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    pincodeAbortRef.current = controller;
    setPincodeStatusNote(null);

    try {
      const res = await fetch(
        `https://api.postalpincode.in/pincode/${cleaned}`,
        controller ? { signal: controller.signal } : undefined
      );
      if (res && typeof res.ok === "boolean" && !res.ok) {
        throw new Error(`Postal lookup failed (${res.status})`);
      }
      const data = await res.json();

      if (
        !isMountedRef.current ||
        reqSeq !== pincodeSeqRef.current ||
        latestPincodeRef.current !== cleaned
      ) {
        return;
      }

      if (Array.isArray(data) && data[0]?.Status === "Success" && data[0]?.PostOffice?.[0]) {
        const postOffice = data[0].PostOffice[0];
        const nextDistrict = typeof postOffice.District === "string" ? postOffice.District : "";
        const nextState = typeof postOffice.State === "string" ? postOffice.State : "";

        setAddress((prev) => {
          const updated = { ...prev };
          if (!manualCityEditedRef.current && nextDistrict) {
            updated.city = nextDistrict;
          }
          if (!manualStateEditedRef.current && nextState) {
            updated.state = nextState;
          }
          return updated;
        });
        setFieldErrors((prev) => {
          const next = { ...prev };
          if (!manualCityEditedRef.current && nextDistrict) delete next.city;
          if (!manualStateEditedRef.current && nextState) delete next.state;
          return next;
        });
        setPincodeStatusNote(null);
      } else {
        setPincodeStatusNote(
          "Could not auto-fill city/state for this pincode. You can enter them manually."
        );
      }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (
        !isMountedRef.current ||
        reqSeq !== pincodeSeqRef.current ||
        latestPincodeRef.current !== cleaned
      ) {
        return;
      }
      setPincodeStatusNote(
        "Postal lookup unavailable. Please enter your city and state manually."
      );
    }
  };

  // Prefill saved profile address without overwriting any fields already edited by the user
  useEffect(() => {
    const userId = user?.id;
    if (!userId || typeof supabase.from !== "function") return;

    let cancelled = false;
    const loadProfileAddress = async () => {
      try {
        const { data, error } = await supabase
          .from("profiles")
          .select("full_name, phone, address, city, state, pincode")
          .eq("user_id", userId)
          .maybeSingle();

        if (cancelled || !isMountedRef.current || error || !data) return;

        const profileAddress: Partial<Address> = {
          full_name: data.full_name || "",
          phone: data.phone || "",
          address_line: data.address || "",
          city: data.city || "",
          state: data.state || "",
          pincode: data.pincode || "",
        };

        setAddress((prev) => {
          const next = { ...prev };
          (Object.keys(profileAddress) as Array<keyof Address>).forEach((field) => {
            const candidate = profileAddress[field] ?? "";
            if (!dirtyFieldsRef.current.has(field) && !prev[field].trim() && candidate.trim()) {
              next[field] = candidate;
            }
          });
          return next;
        });

        const cleanPin = (profileAddress.pincode || "").trim();
        if (
          /^\d{6}$/.test(cleanPin) &&
          !dirtyFieldsRef.current.has("pincode") &&
          (!profileAddress.city?.trim() || !profileAddress.state?.trim())
        ) {
          void fetchPincodeDetails(cleanPin);
        }
      } catch {
        // Non-blocking: user can always enter shipping address manually
      }
    };

    void loadProfileAddress();
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const validateSingleField = (field: keyof Address, value: string): string | undefined => {
    const trimmed = value.trim();
    switch (field) {
      case "full_name":
        if (!trimmed) return "Full name is required.";
        if (trimmed.length < 2) return "Enter at least 2 characters for your full name.";
        return undefined;
      case "phone": {
        const check = validateIndianPhone(value);
        return check.valid ? undefined : check.error || "Enter a valid 10-digit Indian phone number.";
      }
      case "address_line":
        if (!trimmed) return "Full delivery address is required.";
        return undefined;
      case "city":
        if (!trimmed) return "City is required.";
        return undefined;
      case "state":
        if (!trimmed) return "State is required.";
        return undefined;
      case "pincode":
        if (!trimmed) return "Pincode is required.";
        if (!/^\d{6}$/.test(trimmed)) return "Pincode must be exactly 6 digits.";
        return undefined;
      default:
        return undefined;
    }
  };

  const handleAddressChange = (field: keyof Address, value: string) => {
    dirtyFieldsRef.current.add(field);
    if (field === "city") {
      manualCityEditedRef.current = true;
    } else if (field === "state") {
      manualStateEditedRef.current = true;
    }

    setAddress((prev) => ({ ...prev, [field]: value }));

    if (field === "phone") {
      if (phoneTouched || fieldErrors.phone) {
        const nextErr = validateSingleField("phone", value);
        setFieldErrors((prev) => {
          const next = { ...prev };
          if (nextErr) next.phone = nextErr;
          else delete next.phone;
          return next;
        });
      }
    } else if (fieldErrors[field]) {
      const nextErr = validateSingleField(field, value);
      setFieldErrors((prev) => {
        const next = { ...prev };
        if (nextErr) next[field] = nextErr;
        else delete next[field];
        return next;
      });
    }
  };

  const handleFieldBlur = (field: keyof Address) => {
    if (field === "phone") {
      setPhoneTouched(true);
      const err = validateSingleField("phone", address.phone);
      setFieldErrors((prev) => {
        const next = { ...prev };
        if (err) next.phone = err;
        else delete next.phone;
        return next;
      });
      return;
    }

    // Avoid premature errors on untouched empty non-phone fields
    if (!address[field].trim()) return;
    const err = validateSingleField(field, address[field]);
    if (err) {
      setFieldErrors((prev) => ({ ...prev, [field]: err }));
    }
  };

  const validateAddress = (): string | null => {
    const orderedFields: Array<{
      key: keyof Address;
      ref: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null>;
    }> = [
      { key: "full_name", ref: fullNameInputRef },
      { key: "phone", ref: phoneInputRef },
      { key: "address_line", ref: addressInputRef },
      { key: "city", ref: cityInputRef },
      { key: "state", ref: stateInputRef },
      { key: "pincode", ref: pincodeInputRef },
    ];

    const nextErrors: AddressFieldErrors = {};
    let firstInvalidRef: React.RefObject<HTMLInputElement | HTMLTextAreaElement | null> | null =
      null;

    for (const { key, ref } of orderedFields) {
      const err = validateSingleField(key, address[key]);
      if (err) {
        nextErrors[key] = err;
        if (!firstInvalidRef) firstInvalidRef = ref;
      }
    }

    setPhoneTouched(true);
    setFieldErrors(nextErrors);

    if (firstInvalidRef) {
      firstInvalidRef.current?.focus();
      return null;
    }

    const phoneCheck = validateIndianPhone(address.phone);
    return phoneCheck.valid && phoneCheck.normalized ? phoneCheck.normalized : null;
  };

  const clearCheckoutIdempotencyKey = useCallback(() => {
    inMemoryIdempotencyRef.current = null;
    try {
      window.sessionStorage.removeItem(CHECKOUT_IDEMPOTENCY_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }, []);

  const resolveCheckoutIdempotencyKey = useCallback(
    (attemptScope: string): { key: string; persisted: boolean } => {
      let storageAccessFailed = false;
      let storedEntry: { scope?: string; key?: string } | null = null;

      try {
        const storedRaw = window.sessionStorage.getItem(CHECKOUT_IDEMPOTENCY_STORAGE_KEY);
        if (storedRaw) {
          try {
            const parsed = JSON.parse(storedRaw) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              storedEntry = parsed as { scope?: string; key?: string };
            }
          } catch {
            storedEntry = null;
          }
        }
      } catch {
        storageAccessFailed = true;
      }

      if (
        !storageAccessFailed &&
        storedEntry?.scope === attemptScope &&
        typeof storedEntry.key === "string" &&
        IDEMPOTENCY_KEY_PATTERN.test(storedEntry.key)
      ) {
        inMemoryIdempotencyRef.current = { scope: attemptScope, key: storedEntry.key };
        return { key: storedEntry.key, persisted: true };
      }

      // Reuse the in-memory key for the same scope if sessionStorage is unavailable or failed to write.
      const key =
        inMemoryIdempotencyRef.current?.scope === attemptScope &&
        IDEMPOTENCY_KEY_PATTERN.test(inMemoryIdempotencyRef.current.key)
          ? inMemoryIdempotencyRef.current.key
          : generateCheckoutIdempotencyKey();

      inMemoryIdempotencyRef.current = { scope: attemptScope, key };

      if (storageAccessFailed) {
        return { key, persisted: false };
      }

      try {
        window.sessionStorage.setItem(
          CHECKOUT_IDEMPOTENCY_STORAGE_KEY,
          JSON.stringify({ scope: attemptScope, key })
        );
        return { key, persisted: true };
      } catch {
        return { key, persisted: false };
      }
    },
    []
  );

  // On mount/reload, safely check if a stored attempt key for the current user already created or captured an order.
  useEffect(() => {
    const userId = user?.id;
    if (!userId || !BACKEND_URL || orderPlaced || pendingVerificationRef.current) return;

    let storedKey = "";
    try {
      const storedRaw = window.sessionStorage.getItem(CHECKOUT_IDEMPOTENCY_STORAGE_KEY);
      if (!storedRaw) return;
      const parsedStored = JSON.parse(storedRaw) as { scope?: string; key?: string };
      if (
        typeof parsedStored?.key !== "string" ||
        !IDEMPOTENCY_KEY_PATTERN.test(parsedStored.key) ||
        typeof parsedStored?.scope !== "string"
      ) {
        return;
      }
      const parsedScope = JSON.parse(parsedStored.scope) as { userId?: string };
      if (parsedScope?.userId !== userId) return;
      storedKey = parsedStored.key;
    } catch {
      return;
    }

    let cancelled = false;
    const recoverOrderStatus = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        if (cancelled || !isMountedRef.current || !session?.access_token) return;

        const statusRes = await fetchWithTimeout(`${BACKEND_URL}/checkout/order-status`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${session.access_token}`,
            "Idempotency-Key": storedKey,
          },
        });
        const parsed = await parseCheckoutJsonResponse<OrderStatusResponse>(statusRes);
        if (cancelled || !isMountedRef.current || !parsed.ok || !parsed.data?.found) return;

        const { orderNumber: recoveredOrderNumber, orderStatus, paymentState, providerCaptureDetected } =
          parsed.data;
        const finalizedStatuses = ["processing", "confirmed", "shipped", "delivered", "completed"];

        if (
          recoveredOrderNumber &&
          orderStatus &&
          finalizedStatuses.includes(orderStatus) &&
          (paymentState === "captured" || paymentState === "cod_pending" || paymentState === "cod_collected")
        ) {
          setOrderNumber(recoveredOrderNumber);
          setConfirmationSummary({
            orderNumber: recoveredOrderNumber,
            paymentMode: paymentState === "captured" ? "prepaid" : "cod",
            itemCount: 0,
            total: 0,
            city: "",
            state: "",
            pincode: "",
          });
          clearCheckoutIdempotencyKey();
          setOrderPlaced(true);
          clearCart();
          return;
        }

        if (
          providerCaptureDetected ||
          orderStatus === "payment_review" ||
          paymentState === "refund_required" ||
          paymentState === "refund_initiated" ||
          paymentState === "refund_failed"
        ) {
          setRecoveryReviewLock(true);
          setCheckoutNotice({
            tone: "error",
            title: "Payment Received — Under Review",
            message:
              "Your payment was received or is under review. Please do not make another payment. Check your Orders page for updates.",
            showOrdersLink: true,
          });
        }
      } catch {
        // Non-blocking: leave existing idempotency key untouched so manual retry remains safe.
      }
    };

    void recoverOrderStatus();
    return () => {
      cancelled = true;
    };
  }, [user?.id, orderPlaced, clearCheckoutIdempotencyKey, clearCart]);

  const runPaymentVerification = async (
    frozenPayload: PendingVerificationPayload,
    summarySnapshot: Omit<OrderConfirmationSummary, "orderNumber">
  ) => {
    if (verifyInFlightRef.current) return;
    verifyInFlightRef.current = true;
    setRetryingVerification(true);
    setVerificationError(null);
    setCheckoutNotice(null);

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) {
        setVerificationError(
          "Your sign-in session expired before we could confirm your payment. Please sign in again and contact support with the payment reference below. Do not make another payment."
        );
        return;
      }

      const verifyRes = await fetchWithTimeout(`${BACKEND_URL}/checkout/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          razorpay_order_id: frozenPayload.razorpay_order_id,
          razorpay_payment_id: frozenPayload.razorpay_payment_id,
          razorpay_signature: frozenPayload.razorpay_signature,
          internalOrderId: frozenPayload.internalOrderId,
        }),
      });

      if (verifyRes.status === 202) {
        const reviewMsg =
          "Your payment was received and safely recorded, but your order is under review. Please do not make another payment. Check your Orders page or contact support with the reference below.";
        setVerificationError(reviewMsg);
        toast({
          title: "Payment Received — Under Review",
          description: "Do not make another payment. Our team is reviewing your order.",
          variant: "destructive",
        });
        return;
      }

      const parsed = await parseCheckoutJsonResponse<VerifyPaymentResponse>(
        verifyRes,
        VERIFICATION_UNCERTAIN_ERROR
      );

      if (!parsed.ok || !parsed.data?.orderNumber) {
        setVerificationError(VERIFICATION_UNCERTAIN_ERROR);
        toast({
          title: "Payment Verification Pending",
          description: "Could not confirm payment yet. Please do not make another payment.",
          variant: "destructive",
        });
        return;
      }

      pendingVerificationRef.current = null;
      setPendingVerification(null);
      setVerificationError(null);
      setOrderNumber(parsed.data.orderNumber);
      setConfirmationSummary({
        ...summarySnapshot,
        orderNumber: parsed.data.orderNumber,
      });
      clearCheckoutIdempotencyKey();
      setOrderPlaced(true);
      clearCart();
    } catch {
      setVerificationError(VERIFICATION_UNCERTAIN_ERROR);
      toast({
        title: "Payment Verification Pending",
        description: "Could not confirm payment yet. Please do not make another payment.",
        variant: "destructive",
      });
    } finally {
      verifyInFlightRef.current = false;
      setRetryingVerification(false);
      setProcessing(false);
    }
  };

  const confirmationSnapshotRef = useRef<Omit<OrderConfirmationSummary, "orderNumber">>({
    paymentMode: "cod",
    itemCount: 0,
    total: 0,
    city: "",
    state: "",
    pincode: "",
  });

  const handleRetryVerification = () => {
    const frozenPayload = pendingVerificationRef.current;
    if (!frozenPayload || verifyInFlightRef.current) return;
    void runPaymentVerification(frozenPayload, confirmationSnapshotRef.current);
  };

  const placeOrder = async () => {
    if (
      submitInFlightRef.current ||
      processing ||
      revalidating ||
      retryingVerification ||
      pendingVerificationRef.current ||
      recoveryReviewLock
    ) {
      return;
    }

    setCheckoutNotice(null);

    if (!user) {
      toast({
        title: "Please login",
        description: "You need to be logged in to place an order.",
        variant: "destructive",
      });
      navigate("/auth");
      return;
    }

    if (hasBlockingIssues) {
      toast({
        title: "Cart needs attention",
        description:
          "Please remove unavailable items or adjust quantities in your cart before placing an order.",
        variant: "destructive",
      });
      return;
    }

    const normalizedPhone = validateAddress();
    if (!normalizedPhone) return;
    if (items.length === 0) return;

    // Prepaid preflight: validate gateway config & SDK readiness BEFORE creating any backend order.
    let razorpayKey = "";
    let RazorpayCtor: RazorpayConstructor | null = null;
    if (paymentMethod !== "cod") {
      const rawKey = import.meta.env.VITE_RAZORPAY_KEY_ID;
      if (!rawKey || typeof rawKey !== "string" || !rawKey.trim()) {
        const message =
          "Online payment is temporarily unavailable. Please choose Cash on Delivery or contact customer support.";
        setCheckoutNotice({
          tone: "error",
          title: "Payment Gateway Unavailable",
          message,
        });
        toast({
          title: "Payment Gateway Unavailable",
          description: message,
          variant: "destructive",
        });
        return;
      }

      RazorpayCtor = getRazorpayConstructor();
      if (!RazorpayCtor) {
        setRazorpaySdkStatus("error");
        const message =
          "The payment gateway could not load. Please retry loading it, refresh the page, or choose Cash on Delivery.";
        setCheckoutNotice({
          tone: "error",
          title: "Payment Gateway Error",
          message,
        });
        toast({
          title: "Payment Gateway Error",
          description: message,
          variant: "destructive",
        });
        return;
      }
      razorpayKey = rawKey.trim();
    }

    submitInFlightRef.current = true;
    setProcessing(true);
    let modalOpened = false;

    const summarySnapshot: Omit<OrderConfirmationSummary, "orderNumber"> = {
      paymentMode: paymentMethod === "cod" ? "cod" : "prepaid",
      itemCount,
      total: grandTotal,
      city: address.city.trim(),
      state: address.state.trim(),
      pincode: address.pincode.trim(),
    };
    confirmationSnapshotRef.current = summarySnapshot;

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) {
        const message = "Your session has expired. Please sign in again to place your order.";
        setCheckoutNotice({ tone: "error", title: "Sign-in Required", message });
        toast({ title: "Sign-in Required", description: message, variant: "destructive" });
        return;
      }

      const normalizedItems = items.map((item) => ({
        productId: item.product.id,
        quantity: item.quantity,
      }));
      const normalizedShippingAddress = {
        full_name: address.full_name.trim(),
        phone: normalizedPhone,
        address_line: address.address_line.trim(),
        city: address.city.trim(),
        state: address.state.trim(),
        pincode: address.pincode.trim(),
      };
      const normalizedPaymentMethod = paymentMethod === "cod" ? "cod" : "prepaid";
      const attemptScope = JSON.stringify({
        userId: user.id,
        paymentMethod: normalizedPaymentMethod,
        items: [...normalizedItems].sort((a, b) => a.productId.localeCompare(b.productId)),
        shippingAddress: normalizedShippingAddress,
      });
      const { key: idempotencyKey, persisted: idempotencyPersisted } =
        resolveCheckoutIdempotencyKey(attemptScope);
      setStorageUnavailable(!idempotencyPersisted);

      const payload = {
        items: normalizedItems,
        couponCode: null,
        shippingAddress: normalizedShippingAddress,
        paymentMethod: normalizedPaymentMethod,
        idempotencyKey,
      };

      const createRes = await fetchWithTimeout(`${BACKEND_URL}/create-order`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.access_token}`,
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      if (createRes.status === 202) {
        setCheckoutNotice({
          tone: "error",
          title: "Order Pending Review",
          message: CREATE_ORDER_PENDING_ERROR,
          showOrdersLink: true,
        });
        toast({
          title: "Order Pending Review",
          description: CREATE_ORDER_PENDING_ERROR,
          variant: "destructive",
        });
        return;
      }

      if (createRes.status === 409) {
        setCheckoutNotice({
          tone: "error",
          title: "Order Conflict Detected",
          message: IDEMPOTENCY_CONFLICT_ERROR,
          showOrdersLink: true,
        });
        toast({
          title: "Order Conflict Detected",
          description: IDEMPOTENCY_CONFLICT_ERROR,
          variant: "destructive",
        });
        return;
      }

      const parsedCreate = await parseCheckoutJsonResponse<CreateOrderResponse>(
        createRes,
        "We could not initialize your order right now. Please try again."
      );

      if (!parsedCreate.ok || !parsedCreate.data) {
        const message =
          parsedCreate.errorMessage ||
          "We could not initialize your order right now. Please try again.";
        setCheckoutNotice({ tone: "error", title: "Unable to Place Order", message });
        toast({
          title: "Unable to Place Order",
          description: message,
          variant: "destructive",
        });
        return;
      }

      const createData = parsedCreate.data;

      if (paymentMethod === "cod") {
        if (!createData.orderNumber) {
          const message =
            "We could not confirm your order number. Please check your Orders page before placing another order.";
          setCheckoutNotice({
            tone: "error",
            title: "Order Confirmation Pending",
            message,
            showOrdersLink: true,
          });
          toast({ title: "Order Confirmation Pending", description: message, variant: "destructive" });
          return;
        }
        setOrderNumber(createData.orderNumber);
        setConfirmationSummary({ ...summarySnapshot, orderNumber: createData.orderNumber });
        clearCheckoutIdempotencyKey();
        setOrderPlaced(true);
        clearCart();
        return;
      }

      if (
        !RazorpayCtor ||
        !createData.internalOrderId ||
        !createData.razorpayOrder?.id ||
        typeof createData.razorpayOrder.amount !== "number"
      ) {
        const message =
          "Online payment could not be initialized. Please try again or choose Cash on Delivery.";
        setCheckoutNotice({ tone: "error", title: "Payment Gateway Error", message });
        toast({ title: "Payment Gateway Error", description: message, variant: "destructive" });
        return;
      }

      const internalOrderId = createData.internalOrderId;
      const options: Record<string, unknown> = {
        key: razorpayKey,
        amount: createData.razorpayOrder.amount,
        currency: "INR",
        name: "Volkitz IoT",
        description: "Order Payment",
        order_id: createData.razorpayOrder.id,
        handler: (response: RazorpayHandlerResponse) => {
          const frozenPayload: PendingVerificationPayload = Object.freeze({
            razorpay_order_id: response.razorpay_order_id,
            razorpay_payment_id: response.razorpay_payment_id,
            razorpay_signature: response.razorpay_signature,
            internalOrderId,
          });
          pendingVerificationRef.current = frozenPayload;
          setPendingVerification(frozenPayload);
          void runPaymentVerification(frozenPayload, summarySnapshot);
        },
        modal: {
          ondismiss: () => {
            setProcessing(false);
            if (!pendingVerificationRef.current) {
              setCheckoutNotice({
                tone: "info",
                title: "Payment Cancelled",
                message:
                  "The payment window was closed before completing payment. No payment was verified. You can try again or choose Cash on Delivery.",
              });
            }
          },
        },
        theme: { color: "#4c7664" },
      };

      const rzp = new RazorpayCtor(options);
      rzp.on("payment.failed", () => {
        const safeMessage =
          "Your payment could not be completed. No charge was confirmed. You can try again or choose Cash on Delivery.";
        setProcessing(false);
        setCheckoutNotice({
          tone: "error",
          title: "Payment Failed",
          message: safeMessage,
        });
        toast({
          title: "Payment Failed",
          description: safeMessage,
          variant: "destructive",
        });
      });

      rzp.open();
      modalOpened = true;
    } catch (err: unknown) {
      const isTimeout = err instanceof DOMException && err.name === "AbortError";
      const message = isTimeout
        ? "The request timed out. Please check your Orders page before trying again."
        : "We could not reach the checkout service. Please check your connection and try again.";
      setCheckoutNotice({
        tone: "error",
        title: "Checkout Failed",
        message,
        showOrdersLink: true,
      });
      toast({
        title: "Checkout Failed",
        description: message,
        variant: "destructive",
      });
    } finally {
      submitInFlightRef.current = false;
      if (!modalOpened) {
        setProcessing(false);
      }
    }
  };

  if (!cartLoaded) {
    return (
      <main className="py-20 text-center">
        <Loader2 className="mx-auto animate-spin h-6 w-6" aria-hidden="true" />
        <p className="mt-2 text-muted-foreground">Loading cart...</p>
      </main>
    );
  }

  if (items.length === 0 && !orderPlaced) {
    return (
      <main className="py-20">
        <div className="container text-center">
          <h1 className="mb-4 font-heading text-2xl font-bold">No items in cart</h1>
          <Button asChild className="h-10">
            <Link to="/products">Browse Products</Link>
          </Button>
        </div>
      </main>
    );
  }

  if (orderPlaced) {
    const isCod = confirmationSummary?.paymentMode === "cod";
    return (
      <main className="py-14 sm:py-20">
        <div className="container max-w-lg px-4">
          <div className="rounded-2xl border border-border bg-card p-6 sm:p-8 text-center shadow-sm">
            <motion.div
              initial={{ scale: 0.7, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              transition={{ type: "spring", duration: 0.45 }}
            >
              <CheckCircle2 className="mx-auto mb-4 h-16 w-16 text-primary" aria-hidden="true" />
            </motion.div>
            <h1 className="mb-2 font-heading text-2xl sm:text-3xl font-bold text-foreground">
              {isCod ? "Order Confirmed" : "Payment Verified & Order Confirmed"}
            </h1>
            <p className="mb-4 text-sm text-muted-foreground leading-relaxed">
              {isCod
                ? "Your Cash on Delivery order has been confirmed. Pay at your doorstep when it arrives."
                : "Your payment has been verified and your order is now being processed."}
            </p>
            <p className="mb-6 rounded-lg border border-border bg-muted/40 px-4 py-2 font-mono text-base sm:text-lg font-bold text-[hsl(var(--primary-dark))] break-all">
              {orderNumber}
            </p>

            {confirmationSummary && (
              <dl className="mb-6 space-y-2 rounded-xl border border-border/70 bg-muted/25 p-4 text-left text-sm">
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Payment method</dt>
                  <dd className="font-medium text-foreground">
                    {isCod ? "Cash on Delivery" : "Prepaid (Razorpay Verified)"}
                  </dd>
                </div>
                {confirmationSummary.itemCount > 0 && (
                  <>
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Items</dt>
                      <dd className="font-medium tabular-nums text-foreground">
                        {confirmationSummary.itemCount}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Total amount</dt>
                      <dd className="font-bold tabular-nums text-foreground">
                        {formatINR(confirmationSummary.total)}
                      </dd>
                    </div>
                  </>
                )}
                {(confirmationSummary.city || confirmationSummary.pincode) && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Delivering to</dt>
                    <dd className="font-medium text-right text-foreground">
                      {[confirmationSummary.city, confirmationSummary.state]
                        .filter(Boolean)
                        .join(", ")}
                      {confirmationSummary.pincode ? ` — ${confirmationSummary.pincode}` : ""}
                    </dd>
                  </div>
                )}
              </dl>
            )}

            <div className="flex flex-col gap-3 sm:flex-row sm:justify-center">
              <Button asChild className="h-10">
                <Link to="/dashboard?tab=orders">Track Order</Link>
              </Button>
              <Button variant="outline" asChild className="h-10">
                <Link to="/products">Continue Shopping</Link>
              </Button>
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="py-8 md:py-12 w-full overflow-x-clip">
      <div className="container max-w-4xl">
        <Link
          to="/cart"
          className="mb-6 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary transition-colors"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Back to Cart
        </Link>
        <h1 className="mb-6 sm:mb-8 font-heading text-2xl sm:text-[1.75rem] font-semibold tracking-[-0.01em]">Checkout</h1>

        {pendingVerification && (
          <div
            role="alert"
            className="mb-6 rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 sm:p-5 text-sm text-amber-900 dark:text-amber-200 space-y-3"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
              <div className="space-y-1">
                <p className="font-semibold">Payment verification pending</p>
                <p className="text-xs sm:text-sm leading-relaxed">
                  {verificationError || VERIFICATION_UNCERTAIN_ERROR}
                </p>
                <p className="text-xs leading-relaxed">
                  Reference ID:{" "}
                  <span className="font-mono font-semibold break-all">
                    {pendingVerification.razorpay_payment_id}
                  </span>
                  . Keep this page open while retrying verification. If it still fails, contact{" "}
                  <a href="mailto:support@volkitz.in" className="font-semibold underline">
                    support@volkitz.in
                  </a>{" "}
                  with this reference ID before placing any new order.
                </p>
              </div>
            </div>
            <Button
              type="button"
              onClick={handleRetryVerification}
              disabled={retryingVerification}
              className="h-10 gap-2"
            >
              {retryingVerification ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{retryingVerification ? "Verifying payment..." : "Retry Verification"}</span>
            </Button>
          </div>
        )}

        {storageUnavailable && (
          <div
            role="status"
            className="mb-6 flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-300"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-semibold">Do not refresh this page</p>
              <p className="text-xs sm:text-sm leading-relaxed">
                Browser session storage is unavailable. Duplicate submissions are protected only
                while this tab stays open — refreshing or closing the page will not preserve your
                current checkout attempt.
              </p>
            </div>
          </div>
        )}

        {!pendingVerification && checkoutNotice && (
          <div
            role={checkoutNotice.tone === "error" ? "alert" : "status"}
            className={
              checkoutNotice.tone === "error"
                ? "mb-6 flex items-start gap-2.5 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
                : "mb-6 flex items-start gap-2.5 rounded-xl border border-border bg-muted/40 p-4 text-sm text-foreground"
            }
          >
            {checkoutNotice.tone === "error" ? (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            )}
            <div className="space-y-0.5">
              <p className="font-semibold">{checkoutNotice.title}</p>
              <p className="text-xs sm:text-sm leading-relaxed">{checkoutNotice.message}</p>
              {checkoutNotice.showOrdersLink && (
                <Link
                  to="/dashboard?tab=orders"
                  className="mt-1 inline-block text-xs font-semibold underline"
                >
                  Check your Orders page
                </Link>
              )}
            </div>
          </div>
        )}

        {revalidationError && (
          <div
            role="alert"
            className="mb-6 flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm text-amber-800 dark:text-amber-300 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {revalidationError} Final stock and price verification still runs when your order is
                placed.
              </span>
            </div>
            {revalidateCart && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void revalidateCart()}
                disabled={revalidating}
                className="h-9 shrink-0"
              >
                <RefreshCw
                  className={`mr-1.5 h-3.5 w-3.5 ${revalidating ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                Retry Check
              </Button>
            )}
          </div>
        )}

        {hasBlockingIssues && (
          <div
            role="alert"
            className="mb-6 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive space-y-2"
          >
            <div className="flex items-start gap-2 font-semibold">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Update your cart before placing this order</span>
            </div>
            <ul className="list-disc pl-6 space-y-1 text-xs">
              {issueEntries.map(([productId, issue]) => {
                const matched = items.find((i) => i.product.id === productId);
                return (
                  <li key={productId}>
                    <strong>{matched?.product.name || "Item"}:</strong> {issue.message}
                  </li>
                );
              })}
            </ul>
            <Button asChild variant="outline" size="sm" className="mt-1 h-9">
              <Link to="/cart">Return to Cart</Link>
            </Button>
          </div>
        )}

        {!hasBlockingIssues && priceChangeEntries.length > 0 && (
          <div
            role="status"
            className="mb-6 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-800 dark:text-amber-300 space-y-1"
          >
            <p className="font-semibold">Some item prices were updated to current store pricing:</p>
            <ul className="list-disc pl-5 space-y-0.5">
              {priceChangeEntries.map(([productId, change]) => {
                const matched = items.find((i) => i.product.id === productId);
                return (
                  <li key={productId}>
                    <strong>{matched?.product.name || "Item"}:</strong>{" "}
                    {formatINR(change.previousPrice)} → {formatINR(change.currentPrice)}
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-5">
          {/* Left: Form */}
          <div className="min-w-0 lg:col-span-3 space-y-6">
            {/* Shipping Address */}
            <fieldset
              disabled={Boolean(pendingVerification)}
              className="rounded-xl border border-border bg-card p-5 sm:p-6 min-w-0"
            >
              <legend className="px-1 font-heading text-lg font-bold text-foreground">
                Shipping Address
              </legend>
              <div className="mt-3 space-y-4 min-w-0">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="checkout-full-name">Full Name *</Label>
                    <Input
                      ref={fullNameInputRef}
                      id="checkout-full-name"
                      autoComplete="name"
                      maxLength={100}
                      value={address.full_name}
                      onChange={(e) => handleAddressChange("full_name", e.target.value)}
                      onBlur={() => handleFieldBlur("full_name")}
                      aria-invalid={Boolean(fieldErrors.full_name)}
                      aria-describedby={
                        fieldErrors.full_name ? "checkout-full-name-error" : undefined
                      }
                      className={
                        fieldErrors.full_name
                          ? "h-11 sm:h-10 border-destructive focus-visible:ring-destructive"
                          : "h-11 sm:h-10"
                      }
                    />
                    {fieldErrors.full_name && (
                      <p
                        id="checkout-full-name-error"
                        role="alert"
                        className="text-xs font-medium text-destructive"
                      >
                        {fieldErrors.full_name}
                      </p>
                    )}
                  </div>
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="checkout-phone">Phone *</Label>
                    <Input
                      ref={phoneInputRef}
                      id="checkout-phone"
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      maxLength={20}
                      value={address.phone}
                      onChange={(e) => handleAddressChange("phone", e.target.value)}
                      onBlur={() => handleFieldBlur("phone")}
                      placeholder="+91 98765 43210"
                      aria-invalid={Boolean(fieldErrors.phone)}
                      aria-describedby={
                        fieldErrors.phone ? "checkout-phone-error" : "checkout-phone-hint"
                      }
                      className={
                        fieldErrors.phone
                          ? "h-11 sm:h-10 border-destructive focus-visible:ring-destructive"
                          : "h-11 sm:h-10"
                      }
                    />
                    {fieldErrors.phone ? (
                      <p
                        id="checkout-phone-error"
                        role="alert"
                        className="text-xs font-medium text-destructive"
                      >
                        {fieldErrors.phone}
                      </p>
                    ) : (
                      <p id="checkout-phone-hint" className="text-xs text-muted-foreground">
                        10-digit Indian number (with or without +91).
                      </p>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="checkout-address">Full Address *</Label>
                  <textarea
                    ref={addressInputRef}
                    id="checkout-address"
                    autoComplete="street-address"
                    maxLength={300}
                    className={`w-full min-h-[90px] rounded-md border bg-background px-3 py-2 text-base sm:text-sm focus:outline-none focus:ring-2 ${
                      fieldErrors.address_line
                        ? "border-destructive focus:ring-destructive"
                        : "border-input focus:ring-ring"
                    }`}
                    placeholder="Flat / Door No, Street Name, Area, Landmark"
                    value={address.address_line}
                    onChange={(e) => handleAddressChange("address_line", e.target.value)}
                    onBlur={() => handleFieldBlur("address_line")}
                    aria-invalid={Boolean(fieldErrors.address_line)}
                    aria-describedby={
                      fieldErrors.address_line ? "checkout-address-error" : undefined
                    }
                  />
                  {fieldErrors.address_line && (
                    <p
                      id="checkout-address-error"
                      role="alert"
                      className="text-xs font-medium text-destructive"
                    >
                      {fieldErrors.address_line}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="checkout-city">City *</Label>
                    <Input
                      ref={cityInputRef}
                      id="checkout-city"
                      autoComplete="address-level2"
                      maxLength={100}
                      value={address.city}
                      onChange={(e) => handleAddressChange("city", e.target.value)}
                      onBlur={() => handleFieldBlur("city")}
                      placeholder="Enter city"
                      aria-invalid={Boolean(fieldErrors.city)}
                      aria-describedby={fieldErrors.city ? "checkout-city-error" : undefined}
                      className={
                        fieldErrors.city
                          ? "h-11 sm:h-10 border-destructive focus-visible:ring-destructive"
                          : "h-11 sm:h-10"
                      }
                    />
                    {fieldErrors.city && (
                      <p
                        id="checkout-city-error"
                        role="alert"
                        className="text-xs font-medium text-destructive"
                      >
                        {fieldErrors.city}
                      </p>
                    )}
                  </div>
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="checkout-state">State *</Label>
                    <Input
                      ref={stateInputRef}
                      id="checkout-state"
                      autoComplete="address-level1"
                      maxLength={100}
                      value={address.state}
                      onChange={(e) => handleAddressChange("state", e.target.value)}
                      onBlur={() => handleFieldBlur("state")}
                      placeholder="Enter state"
                      aria-invalid={Boolean(fieldErrors.state)}
                      aria-describedby={fieldErrors.state ? "checkout-state-error" : undefined}
                      className={
                        fieldErrors.state
                          ? "h-11 sm:h-10 border-destructive focus-visible:ring-destructive"
                          : "h-11 sm:h-10"
                      }
                    />
                    {fieldErrors.state && (
                      <p
                        id="checkout-state-error"
                        role="alert"
                        className="text-xs font-medium text-destructive"
                      >
                        {fieldErrors.state}
                      </p>
                    )}
                  </div>
                  <div className="min-w-0 space-y-2">
                    <Label htmlFor="checkout-pincode">Pincode *</Label>
                    <Input
                      ref={pincodeInputRef}
                      id="checkout-pincode"
                      inputMode="numeric"
                      autoComplete="postal-code"
                      maxLength={6}
                      value={address.pincode}
                      onChange={(e) => {
                        const value = e.target.value;
                        handleAddressChange("pincode", value);
                        void fetchPincodeDetails(value);
                      }}
                      onBlur={() => handleFieldBlur("pincode")}
                      placeholder="560001"
                      aria-invalid={Boolean(fieldErrors.pincode)}
                      aria-describedby={
                        fieldErrors.pincode ? "checkout-pincode-error" : undefined
                      }
                      className={
                        fieldErrors.pincode
                          ? "h-11 sm:h-10 tabular-nums border-destructive focus-visible:ring-destructive"
                          : "h-11 sm:h-10 tabular-nums"
                      }
                    />
                    {fieldErrors.pincode && (
                      <p
                        id="checkout-pincode-error"
                        role="alert"
                        className="text-xs font-medium text-destructive"
                      >
                        {fieldErrors.pincode}
                      </p>
                    )}
                  </div>
                </div>

                {pincodeStatusNote && (
                  <p className="text-xs text-muted-foreground" role="status">
                    {pincodeStatusNote}
                  </p>
                )}
              </div>
            </fieldset>

            {/* Payment Method */}
            <fieldset
              disabled={Boolean(pendingVerification)}
              className="rounded-xl border border-border bg-card p-5 sm:p-6 min-w-0"
            >
              <legend className="px-1 font-heading text-lg font-bold text-foreground">
                Payment Method
              </legend>
              <RadioGroup
                value={paymentMethod}
                onValueChange={(v) => setPaymentMethod(v as PaymentMethod)}
                className="mt-3 space-y-3"
              >
                <label
                  className={`flex cursor-pointer items-center gap-4 rounded-xl border p-4 transition-colors ${
                    paymentMethod === "cod"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <RadioGroupItem value="cod" />
                  <Banknote className="h-5 w-5 text-primary shrink-0" aria-hidden="true" />
                  <div>
                    <p className="font-medium">Cash on Delivery</p>
                    <p className="text-xs text-muted-foreground">
                      Pay when you receive your order
                    </p>
                  </div>
                </label>

                <label
                  className={`flex cursor-pointer items-center gap-4 rounded-xl border p-4 transition-colors ${
                    paymentMethod === "upi"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <RadioGroupItem value="upi" />
                  <Smartphone className="h-5 w-5 text-primary shrink-0" aria-hidden="true" />
                  <div>
                    <p className="font-medium">UPI Payment</p>
                    <p className="text-xs text-muted-foreground">
                      Google Pay, PhonePe, Paytm etc.
                    </p>
                  </div>
                </label>

                <label
                  className={`flex cursor-pointer items-center gap-4 rounded-xl border p-4 transition-colors ${
                    paymentMethod === "card"
                      ? "border-primary bg-primary/5"
                      : "border-border hover:bg-muted/50"
                  }`}
                >
                  <RadioGroupItem value="card" />
                  <CreditCard className="h-5 w-5 text-primary shrink-0" aria-hidden="true" />
                  <div>
                    <p className="font-medium">Credit / Debit Card</p>
                    <p className="text-xs text-muted-foreground">Visa, Mastercard, RuPay</p>
                  </div>
                </label>
              </RadioGroup>

              {isPrepaidSelected && razorpaySdkStatus === "error" && (
                <div
                  role="alert"
                  className="mt-4 flex flex-col gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive sm:flex-row sm:items-center sm:justify-between"
                >
                  <span>
                    Payment gateway script failed to load. Online payments are blocked until it
                    loads. You can retry or select Cash on Delivery.
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => loadRazorpayScript(true)}
                    className="h-9 shrink-0 text-foreground"
                  >
                    Retry loading gateway
                  </Button>
                </div>
              )}
            </fieldset>
          </div>

          {/* Right: Summary */}
          <div className="min-w-0 lg:col-span-2">
            <section
              aria-labelledby="checkout-summary-heading"
              className="min-w-0 sticky top-[calc(var(--storefront-header-offset)+1rem)] rounded-xl border border-border bg-card p-5 sm:p-6"
            >
              <h2 id="checkout-summary-heading" className="mb-4 font-heading text-lg font-bold">
                Order Summary
              </h2>
              <div className="space-y-3 text-sm">
                {items.map((item) => (
                  <div key={item.product.id} className="flex min-w-0 justify-between gap-2">
                    <span className="min-w-0 flex-1 text-muted-foreground truncate">
                      {item.product.name} × {item.quantity}
                    </span>
                    <span className="font-medium shrink-0 tabular-nums">
                      {formatINR(item.product.price * item.quantity)}
                    </span>
                  </div>
                ))}
                <div className="border-t border-border pt-3">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Subtotal</span>
                    <span className="font-medium tabular-nums">
                      {formatINR(effectiveTotalPrice)}
                    </span>
                  </div>
                  <div className="flex justify-between mt-1">
                    <span className="text-muted-foreground">Shipping</span>
                    <span className="font-medium tabular-nums">
                      {shipping === 0 ? (
                        <span className="text-[hsl(var(--primary-dark))]">FREE</span>
                      ) : (
                        formatINR(shipping)
                      )}
                    </span>
                  </div>
                </div>
                <div className="border-t border-border pt-3">
                  <div className="flex justify-between">
                    <span className="font-heading font-bold">Total</span>
                    <span className="font-heading text-xl font-bold tabular-nums">
                      {formatINR(grandTotal)}
                    </span>
                  </div>
                </div>
              </div>
              <Button
                className="mt-6 h-11 w-full"
                size="lg"
                onClick={placeOrder}
                disabled={
                  processing ||
                  revalidating ||
                  hasBlockingIssues ||
                  retryingVerification ||
                  Boolean(pendingVerification) ||
                  recoveryReviewLock
                }
              >
                {processing ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    Processing...
                  </>
                ) : revalidating ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    Verifying availability...
                  </>
                ) : pendingVerification ? (
                  "Resolve Pending Verification Above"
                ) : recoveryReviewLock ? (
                  "Check Orders Before Reordering"
                ) : (
                  `Place Order — ${formatINR(grandTotal)}`
                )}
              </Button>
              <p className="mt-3 text-center text-xs text-muted-foreground flex items-center justify-center gap-1">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{" "}
                {paymentMethod === "cod"
                  ? "Cash on Delivery: pay at your doorstep upon delivery."
                  : "Payments are securely processed through Razorpay."}
              </p>
            </section>
          </div>
        </div>
      </div>
    </main>
  );
};

export default Checkout;
