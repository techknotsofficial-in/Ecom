import type { Json } from "@/integrations/supabase/types";

export type AccountSectionId = "overview" | "profile" | "address" | "orders" | "security";

export interface ProfileData {
  full_name: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  avatar_url: string | null;
  created_at: string | null;
}

export interface ProfileFormValues {
  full_name: string;
  phone: string;
}

export interface AddressFormValues {
  address: string;
  city: string;
  state: string;
  pincode: string;
}

export interface CustomerOrder {
  id: string;
  order_number: string;
  status: string;
  payment_state?: string | null;
  cod_collected_at?: string | null;
  cod_collection_reference?: string | null;
  subtotal: number;
  discount: number | null;
  shipping: number | null;
  total: number;
  coupon_code: string | null;
  shipping_address: Json | null;
  notes: string | null;
  created_at: string;
}

export interface OrderTrackingEvent {
  id: string;
  order_id: string;
  status: string;
  description: string | null;
  tracking_id: string | null;
  created_at: string;
}

export interface ShippingAddressSnapshot {
  full_name?: string;
  phone?: string;
  address_line?: string;
  address?: string;
  city?: string;
  state?: string;
  pincode?: string;
}

export const ACCOUNT_SECTIONS: ReadonlyArray<{ id: AccountSectionId; label: string; shortLabel: string }> = [
  { id: "overview", label: "Overview", shortLabel: "Overview" },
  { id: "profile", label: "Personal Information", shortLabel: "Profile" },
  { id: "address", label: "Saved Address", shortLabel: "Address" },
  { id: "orders", label: "Orders", shortLabel: "Orders" },
  { id: "security", label: "Security", shortLabel: "Security" },
];

export const ORDER_STATUS_STYLES: Record<string, string> = {
  pending: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  payment_review: "bg-amber-500/15 text-amber-900 dark:text-amber-200",
  confirmed: "bg-primary/10 text-[hsl(var(--primary-dark))]",
  processing: "bg-primary/10 text-[hsl(var(--primary-dark))]",
  shipped: "bg-primary/15 text-[hsl(var(--primary-dark))]",
  delivered: "bg-primary/20 text-[hsl(var(--primary-dark))]",
  cancelled: "bg-destructive/10 text-destructive",
  failed_stock: "bg-destructive/10 text-destructive",
  failed_coupon: "bg-destructive/10 text-destructive",
  failed_order_items: "bg-destructive/10 text-destructive",
};

export const ORDER_STATUS_LABELS: Record<string, string> = {
  pending: "Pending",
  payment_review: "Payment Review",
  confirmed: "Confirmed",
  processing: "Processing",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
  failed_stock: "Out of Stock",
  failed_coupon: "Coupon Error",
  failed_order_items: "Order Error",
};

export const PAYMENT_STATE_STYLES: Record<string, string> = {
  unpaid: "bg-muted text-muted-foreground",
  cod_pending: "bg-amber-500/15 text-amber-900 dark:text-amber-200",
  cod_collected: "bg-primary/15 text-[hsl(var(--primary-dark))]",
  captured: "bg-primary/15 text-[hsl(var(--primary-dark))]",
  refund_required: "bg-amber-500/15 text-amber-900 dark:text-amber-200",
  refund_initiated: "bg-slate-500/15 text-slate-800 dark:text-slate-200",
  refund_completed: "bg-primary/10 text-[hsl(var(--primary-dark))]",
  refund_failed: "bg-destructive/10 text-destructive",
  voided: "bg-muted text-muted-foreground",
  unverified_historical: "bg-muted text-muted-foreground",
};

export const PAYMENT_STATE_LABELS: Record<string, string> = {
  unpaid: "Unpaid",
  cod_pending: "COD Pending",
  cod_collected: "COD Collected",
  captured: "Paid",
  refund_required: "Refund Pending",
  refund_initiated: "Refund Initiated",
  refund_completed: "Refunded",
  refund_failed: "Refund Failed",
  voided: "Voided",
  unverified_historical: "Legacy Order",
};

export function getDisplayName(fullName: string, email?: string | null): string {
  const trimmed = fullName.trim();
  if (trimmed) return trimmed;
  if (email) {
    const localPart = email.split("@")[0]?.trim();
    if (localPart) return localPart;
  }
  return "Volkitz Customer";
}

export function getInitials(name: string, email?: string | null): string {
  const source = name.trim() || email?.split("@")[0]?.trim() || "VC";
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function formatAccountDate(isoDate?: string | null): string | null {
  if (!isoDate) return null;
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}

export function formatOrderDate(isoDate: string): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return isoDate;
  return parsed.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

export function hasSavedAddress(profile: Pick<ProfileData, "address" | "city" | "state" | "pincode">): boolean {
  return Boolean(
    profile.address.trim() ||
      profile.city.trim() ||
      profile.state.trim() ||
      profile.pincode.trim()
  );
}

export function parseShippingAddress(raw: Json | null): ShippingAddressSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const pick = (key: string): string | undefined =>
    typeof record[key] === "string" && record[key].trim() ? (record[key] as string).trim() : undefined;

  const snapshot: ShippingAddressSnapshot = {
    full_name: pick("full_name"),
    phone: pick("phone"),
    address_line: pick("address_line"),
    address: pick("address"),
    city: pick("city"),
    state: pick("state"),
    pincode: pick("pincode"),
  };

  if (Object.values(snapshot).every((val) => !val)) return null;
  return snapshot;
}

export function validateProfilePincode(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{6}$/.test(trimmed)) {
    return "Enter a valid 6-digit Indian pincode.";
  }
  return null;
}

export function isValidAccountSection(value: string | null): value is AccountSectionId {
  return ACCOUNT_SECTIONS.some((s) => s.id === value);
}
