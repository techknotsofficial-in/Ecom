import { useEffect, useRef, useState } from "react";
import { MapPin, Pencil, Trash2, Plus, Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  hasSavedAddress,
  validateProfilePincode,
  type AddressFormValues,
} from "./types";

interface SavedAddressSectionProps {
  initialValues: AddressFormValues;
  saving: boolean;
  onSave: (values: AddressFormValues) => Promise<{ ok: boolean; error?: string }>;
  onRemove: () => Promise<{ ok: boolean; error?: string }>;
}

const SavedAddressSection = ({
  initialValues,
  saving,
  onSave,
  onRemove,
}: SavedAddressSectionProps) => {
  const savedExists = hasSavedAddress(initialValues);
  const [isEditing, setIsEditing] = useState(false);
  const [address, setAddress] = useState(initialValues.address);
  const [city, setCity] = useState(initialValues.city);
  const [state, setState] = useState(initialValues.state);
  const [pincode, setPincode] = useState(initialValues.pincode);
  const [pincodeError, setPincodeError] = useState<string | null>(null);
  const [addressError, setAddressError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [removing, setRemoving] = useState(false);

  const addressRef = useRef<HTMLInputElement | null>(null);
  const pincodeRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setAddress(initialValues.address);
    setCity(initialValues.city);
    setState(initialValues.state);
    setPincode(initialValues.pincode);
    setPincodeError(null);
    setAddressError(null);
  }, [initialValues.address, initialValues.city, initialValues.state, initialValues.pincode]);

  const startEditing = () => {
    setAddress(initialValues.address);
    setCity(initialValues.city);
    setState(initialValues.state);
    setPincode(initialValues.pincode);
    setPincodeError(null);
    setAddressError(null);
    setFeedback(null);
    setIsEditing(true);
  };

  const cancelEditing = () => {
    setAddress(initialValues.address);
    setCity(initialValues.city);
    setState(initialValues.state);
    setPincode(initialValues.pincode);
    setPincodeError(null);
    setAddressError(null);
    setIsEditing(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    const trimmedAddress = address.trim();
    const trimmedCity = city.trim();
    const trimmedState = state.trim();
    const trimmedPincode = pincode.trim();

    const nextAddressError =
      !trimmedAddress && !trimmedCity && !trimmedState && !trimmedPincode
        ? "Enter a street address or city before saving, or cancel to keep it empty."
        : null;
    const nextPinError = validateProfilePincode(trimmedPincode);

    setAddressError(nextAddressError);
    setPincodeError(nextPinError);

    if (nextAddressError) {
      addressRef.current?.focus();
      return;
    }
    if (nextPinError) {
      pincodeRef.current?.focus();
      return;
    }

    const res = await onSave({
      address: trimmedAddress,
      city: trimmedCity,
      state: trimmedState,
      pincode: trimmedPincode,
    });

    if (res.ok) {
      setIsEditing(false);
      setFeedback({ type: "success", message: "Shipping address saved." });
    } else {
      setFeedback({
        type: "error",
        message: res.error || "Could not save your shipping address. Please try again.",
      });
    }
  };

  const handleConfirmRemove = async () => {
    setRemoving(true);
    setFeedback(null);
    const res = await onRemove();
    setRemoving(false);
    if (res.ok) {
      setIsEditing(false);
      setFeedback({ type: "success", message: "Saved shipping address removed." });
    } else {
      setFeedback({
        type: "error",
        message: res.error || "Could not remove your saved address. Please try again.",
      });
    }
  };

  return (
    <section
      aria-labelledby="saved-address-heading"
      className="rounded-2xl border border-border/90 bg-card shadow-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 px-5 py-4 sm:px-6">
        <div>
          <h2 id="saved-address-heading" className="font-heading text-lg font-bold text-foreground">
            Saved Shipping Address
          </h2>
          <p className="mt-1 text-sm text-muted-foreground max-w-prose">
            Your account stores one shipping address, which automatically prefills checkout. You can enter a different delivery address during checkout for any order.
          </p>
        </div>
        {savedExists && !isEditing && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={startEditing}
            className="h-9 gap-1.5"
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Edit address</span>
          </Button>
        )}
      </div>

      <div className="space-y-4 p-5 sm:p-6">
        {feedback && (
          <div
            role="status"
            aria-live="polite"
            className={
              feedback.type === "success"
                ? "flex items-start gap-2.5 rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-sm text-[hsl(var(--primary-dark))]"
                : "flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
            }
          >
            {feedback.type === "success" ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{feedback.message}</span>
          </div>
        )}

        {isEditing ? (
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="address-street">Street address</Label>
              <Input
                ref={addressRef}
                id="address-street"
                type="text"
                autoComplete="street-address"
                maxLength={300}
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                  if (addressError) setAddressError(null);
                }}
                placeholder="House no., building, street, landmark"
                aria-invalid={Boolean(addressError)}
                aria-describedby={addressError ? "address-street-error" : undefined}
                className="h-11 sm:h-10"
              />
              {addressError && (
                <p id="address-street-error" role="alert" className="text-xs font-medium text-destructive">
                  {addressError}
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="address-city">City</Label>
                <Input
                  id="address-city"
                  type="text"
                  autoComplete="address-level2"
                  maxLength={100}
                  value={city}
                  onChange={(e) => {
                    setCity(e.target.value);
                    if (addressError) setAddressError(null);
                  }}
                  placeholder="Chennai"
                  className="h-11 sm:h-10"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="address-state">State</Label>
                <Input
                  id="address-state"
                  type="text"
                  autoComplete="address-level1"
                  maxLength={100}
                  value={state}
                  onChange={(e) => {
                    setState(e.target.value);
                    if (addressError) setAddressError(null);
                  }}
                  placeholder="Tamil Nadu"
                  className="h-11 sm:h-10"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="address-pincode">Pincode</Label>
                <Input
                  ref={pincodeRef}
                  id="address-pincode"
                  type="text"
                  inputMode="numeric"
                  autoComplete="postal-code"
                  maxLength={10}
                  value={pincode}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setPincode(nextVal);
                    if (addressError) setAddressError(null);
                    if (pincodeError) setPincodeError(validateProfilePincode(nextVal));
                  }}
                  onBlur={() => {
                    if (pincode.trim()) setPincodeError(validateProfilePincode(pincode));
                  }}
                  placeholder="600001"
                  aria-invalid={Boolean(pincodeError)}
                  aria-describedby={pincodeError ? "address-pincode-error" : undefined}
                  className="h-11 tabular-nums sm:h-10"
                />
                {pincodeError && (
                  <p id="address-pincode-error" role="alert" className="text-xs font-medium text-destructive">
                    {pincodeError}
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-col-reverse gap-2 border-t border-border/70 pt-4 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={cancelEditing}
                disabled={saving}
                className="h-10 sm:h-9"
              >
                Cancel
              </Button>
              <Button type="submit" disabled={saving} className="h-10 sm:h-9">
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                {saving ? "Saving..." : "Save address"}
              </Button>
            </div>
          </form>
        ) : savedExists ? (
          <div className="rounded-xl border border-border bg-muted/25 p-4 sm:p-5">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                  <MapPin className="h-5 w-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-foreground">Checkout prefill address</p>
                    <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-[hsl(var(--primary-dark))]">
                      Saved
                    </span>
                  </div>
                  {initialValues.address.trim() && (
                    <p className="text-sm text-foreground leading-relaxed break-words">
                      {initialValues.address.trim()}
                    </p>
                  )}
                  <p className="text-sm text-muted-foreground">
                    {[initialValues.city.trim(), initialValues.state.trim()].filter(Boolean).join(", ")}
                    {initialValues.pincode.trim() ? (
                      <span className="tabular-nums">
                        {initialValues.city.trim() || initialValues.state.trim() ? " — " : ""}
                        {initialValues.pincode.trim()}
                      </span>
                    ) : null}
                  </p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={removing || saving}
                      className="h-9 gap-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Remove</span>
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent className="w-[calc(100%-2rem)] rounded-xl">
                    <AlertDialogHeader>
                      <AlertDialogTitle>Remove saved shipping address?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This clears your saved shipping address from your profile. Past orders keep their own delivery records, and you can add an address again anytime.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={handleConfirmRemove}
                        className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      >
                        {removing ? "Removing..." : "Remove address"}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/25 px-4 py-10 text-center">
            <MapPin className="mb-3 h-9 w-9 text-muted-foreground/50" aria-hidden="true" />
            <p className="text-sm font-semibold text-foreground">No saved shipping address</p>
            <p className="mt-1 max-w-sm text-xs text-muted-foreground leading-relaxed">
              Save your delivery address once to speed up checkout for future component orders.
            </p>
            <Button type="button" size="sm" onClick={startEditing} className="mt-4 h-9 gap-1.5">
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Add shipping address</span>
            </Button>
          </div>
        )}
      </div>
    </section>
  );
};

export default SavedAddressSection;
