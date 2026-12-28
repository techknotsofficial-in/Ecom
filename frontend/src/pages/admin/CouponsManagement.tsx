import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Plus, Pencil, Trash2, Loader2, AlertTriangle, RefreshCw, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useToast } from "@/hooks/use-toast";
import { formatINR } from "@/components/ProductCard";

interface CouponRow {
  id: string;
  code: string;
  description: string | null;
  discount_type: string;
  discount_value: number;
  min_order_amount: number;
  max_uses: number | null;
  used_count: number | null;
  is_active: boolean;
  valid_from: string | null;
  valid_until: string | null;
  created_at: string;
}

const emptyCoupon = {
  code: "",
  description: "",
  discount_type: "percentage",
  discount_value: 0,
  min_order_amount: 0,
  max_uses: null as number | null,
  is_active: true,
  valid_from: "",
  valid_until: "",
};

function formatCouponUsage(usedCount: number | null, maxUses: number | null): string {
  const used = usedCount ?? 0;
  if (maxUses === null || maxUses === undefined) {
    return `${used} / Unlimited`;
  }
  if (maxUses === 0) {
    return `${used} / 0 (limit reached)`;
  }
  return `${used} / ${maxUses}`;
}

const CouponsManagement = () => {
  const { toast } = useToast();
  const [coupons, setCoupons] = useState<CouponRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState(emptyCoupon);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<CouponRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  const fetchCoupons = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const { data, error } = await supabase.from("coupons").select("*").order("created_at", { ascending: false });
      if (error) {
        setLoadError("Unable to load coupons. Please try again.");
        return;
      }
      setCoupons((data as CouponRow[]) ?? []);
    } catch {
      setLoadError("Unable to load coupons. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchCoupons();
  }, [fetchCoupons]);

  const openCreate = () => {
    setEditing(null);
    setForm(emptyCoupon);
    setValidationError(null);
    setDialogOpen(true);
  };

  const openEdit = (c: CouponRow) => {
    setEditing(c.id);
    setValidationError(null);
    setForm({
      code: c.code,
      description: c.description || "",
      discount_type: c.discount_type,
      discount_value: c.discount_value,
      min_order_amount: c.min_order_amount,
      max_uses: c.max_uses,
      is_active: c.is_active,
      valid_from: c.valid_from ? c.valid_from.split("T")[0] : "",
      valid_until: c.valid_until ? c.valid_until.split("T")[0] : "",
    });
    setDialogOpen(true);
  };

  const validateForm = (): string | null => {
    if (!form.code.trim()) {
      return "Coupon code is required.";
    }
    if (!Number.isFinite(form.discount_value) || form.discount_value <= 0) {
      return "Discount value must be greater than 0.";
    }
    if (form.discount_type === "percentage" && form.discount_value > 100) {
      return "Percentage discount cannot exceed 100%.";
    }
    if (!Number.isFinite(form.min_order_amount) || form.min_order_amount < 0) {
      return "Minimum order amount cannot be negative.";
    }
    if (form.max_uses !== null) {
      if (!Number.isInteger(form.max_uses) || form.max_uses < 1) {
        return "Max Uses must be a positive whole number (1 or more). Leave blank for unlimited uses — 0 means immediately exhausted.";
      }
    }
    if (form.valid_from && form.valid_until && form.valid_until < form.valid_from) {
      return "Valid Until date cannot be earlier than Valid From date.";
    }
    return null;
  };

  const handleSave = async () => {
    const errorMessage = validateForm();
    if (errorMessage) {
      setValidationError(errorMessage);
      toast({ title: "Validation error", description: errorMessage, variant: "destructive" });
      return;
    }

    setValidationError(null);
    setSaving(true);
    const payload = {
      code: form.code.trim().toUpperCase(),
      description: form.description || null,
      discount_type: form.discount_type,
      discount_value: form.discount_value,
      min_order_amount: form.min_order_amount,
      // Explicit null = unlimited; never coerce 0 to null via ||.
      max_uses: form.max_uses,
      is_active: form.is_active,
      valid_from: form.valid_from ? new Date(form.valid_from).toISOString() : null,
      valid_until: form.valid_until ? new Date(form.valid_until).toISOString() : null,
    };

    const { error } = editing
      ? await supabase.from("coupons").update(payload).eq("id", editing)
      : await supabase.from("coupons").insert(payload);

    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: editing ? "Coupon updated" : "Coupon created" });
      setDialogOpen(false);
      void fetchCoupons();
    }
    setSaving(false);
  };

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    const { error } = await supabase.from("coupons").delete().eq("id", pendingDelete.id);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: "Coupon deleted" });
      setPendingDelete(null);
      void fetchCoupons();
    }
    setDeleting(false);
  };

  if (loading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center justify-center gap-2 py-20 text-muted-foreground"
      >
        <Loader2 className="h-5 w-5 animate-spin text-primary" aria-hidden="true" />
        <span>Loading coupons...</span>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] sm:text-2xl">Coupons</h1>
          <p className="text-muted-foreground">{loadError ? "Unable to load count" : `${coupons.length} coupons`}</p>
        </div>
        <Button type="button" onClick={openCreate}>
          <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
          Add Coupon
        </Button>
      </div>

      <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-border bg-muted/40 p-3.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
        <p>
          Customer coupon redemption remains disabled on the storefront until atomic backend enforcement is active. In the backend,{" "}
          <span className="font-mono text-foreground">max_uses = null</span> (blank) means unlimited uses, whereas{" "}
          <span className="font-mono text-foreground">max_uses = 0</span> allows zero redemptions.
        </p>
      </div>

      {loadError ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-5 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Failed to load coupons</p>
              <p className="mt-0.5 text-xs text-destructive/90">{loadError}</p>
            </div>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => void fetchCoupons()} className="shrink-0">
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50">
              <tr className="whitespace-nowrap">
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Code</th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Discount</th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Min Order</th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Usage</th>
                <th className="px-4 py-3 text-left font-medium text-muted-foreground">Status</th>
                <th className="px-4 py-3 text-right font-medium text-muted-foreground">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {coupons.map((c) => (
                <tr key={c.id} className="hover:bg-muted/30 whitespace-nowrap">
                  <td className="px-4 py-3 font-mono font-bold">{c.code}</td>
                  <td className="px-4 py-3">
                    {c.discount_type === "percentage" ? `${c.discount_value}%` : formatINR(c.discount_value)}
                  </td>
                  <td className="px-4 py-3">{c.min_order_amount > 0 ? formatINR(c.min_order_amount) : "—"}</td>
                  <td className="px-4 py-3">
                    <span className={c.max_uses === 0 ? "text-destructive font-medium" : undefined}>
                      {formatCouponUsage(c.used_count, c.max_uses)}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                      c.is_active ? "bg-primary/10 text-[hsl(var(--primary-dark))]" : "bg-muted text-muted-foreground"
                    }`}>
                      {c.is_active ? "Active" : "Inactive"}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Edit coupon ${c.code}`}
                        onClick={() => openEdit(c)}
                      >
                        <Pencil className="h-4 w-4" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Delete coupon ${c.code}`}
                        className="text-destructive"
                        onClick={() => setPendingDelete(c)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {coupons.length === 0 && (
                <tr className="whitespace-nowrap">
                  <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">No coupons yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Coupon" : "New Coupon"}</DialogTitle>
            <DialogDescription>
              Configure discount rules and validity dates. Leave Max Uses blank for unlimited redemptions.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            {validationError && (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive"
              >
                {validationError}
              </div>
            )}
            <div className="space-y-2">
              <Label htmlFor="coupon-code-input">Code *</Label>
              <Input
                id="coupon-code-input"
                value={form.code}
                onChange={(e) => {
                  setValidationError(null);
                  setForm({ ...form, code: e.target.value.toUpperCase() });
                }}
                placeholder="SAVE20"
                maxLength={50}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="coupon-description-input">Description</Label>
              <Input
                id="coupon-description-input"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                maxLength={200}
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="coupon-type-select">Type</Label>
                <Select
                  value={form.discount_type}
                  onValueChange={(v) => {
                    setValidationError(null);
                    setForm({ ...form, discount_type: v });
                  }}
                >
                  <SelectTrigger id="coupon-type-select">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="percentage">Percentage</SelectItem>
                    <SelectItem value="fixed">Fixed (₹)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="coupon-value-input">Value *</Label>
                <Input
                  id="coupon-value-input"
                  type="number"
                  min={0}
                  max={form.discount_type === "percentage" ? 100 : undefined}
                  value={form.discount_value}
                  onChange={(e) => {
                    setValidationError(null);
                    setForm({ ...form, discount_value: Number(e.target.value) });
                  }}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="coupon-min-order-input">Min Order (₹)</Label>
                <Input
                  id="coupon-min-order-input"
                  type="number"
                  min={0}
                  value={form.min_order_amount}
                  onChange={(e) => {
                    setValidationError(null);
                    setForm({ ...form, min_order_amount: Number(e.target.value) });
                  }}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="coupon-max-uses-input">Max Uses</Label>
                <Input
                  id="coupon-max-uses-input"
                  type="number"
                  min={1}
                  step={1}
                  aria-describedby="coupon-max-uses-help"
                  value={form.max_uses ?? ""}
                  onChange={(e) => {
                    setValidationError(null);
                    const raw = e.target.value.trim();
                    setForm({ ...form, max_uses: raw === "" ? null : Number(raw) });
                  }}
                  placeholder="Unlimited"
                />
                <p id="coupon-max-uses-help" className="text-xs text-muted-foreground">
                  Blank = unlimited. Enter 1 or higher to cap uses (0 is rejected because the backend treats 0 as exhausted).
                </p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="coupon-valid-from-input">Valid From</Label>
                <Input
                  id="coupon-valid-from-input"
                  type="date"
                  value={form.valid_from}
                  onChange={(e) => {
                    setValidationError(null);
                    setForm({ ...form, valid_from: e.target.value });
                  }}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="coupon-valid-until-input">Valid Until</Label>
                <Input
                  id="coupon-valid-until-input"
                  type="date"
                  value={form.valid_until}
                  onChange={(e) => {
                    setValidationError(null);
                    setForm({ ...form, valid_until: e.target.value });
                  }}
                />
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Switch
                id="coupon-active-switch"
                checked={form.is_active}
                onCheckedChange={(v) => setForm({ ...form, is_active: v })}
              />
              <Label htmlFor="coupon-active-switch">Active</Label>
            </div>
            <Button type="button" onClick={handleSave} className="w-full" disabled={saving}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {editing ? "Update" : "Create"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete coupon?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete coupon{" "}
              <span className="font-mono font-semibold text-foreground">{pendingDelete?.code}</span>?
              This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void confirmDelete();
              }}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              Delete Coupon
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default CouponsManagement;
