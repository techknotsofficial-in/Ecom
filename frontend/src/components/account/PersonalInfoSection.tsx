import { useEffect, useRef, useState } from "react";
import { Loader2, CheckCircle2, AlertCircle, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { validateIndianPhone } from "@/lib/phone";
import type { ProfileFormValues } from "./types";

interface PersonalInfoSectionProps {
  initialValues: ProfileFormValues;
  email?: string | null;
  saving: boolean;
  onSave: (values: ProfileFormValues) => Promise<{ ok: boolean; error?: string }>;
}

const PersonalInfoSection = ({
  initialValues,
  email,
  saving,
  onSave,
}: PersonalInfoSectionProps) => {
  const [fullName, setFullName] = useState(initialValues.full_name);
  const [phone, setPhone] = useState(initialValues.phone);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);

  const nameRef = useRef<HTMLInputElement | null>(null);
  const phoneRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setFullName(initialValues.full_name);
    setPhone(initialValues.phone);
    setPhoneError(null);
    setNameError(null);
  }, [initialValues.full_name, initialValues.phone]);

  const isDirty = fullName !== initialValues.full_name || phone !== initialValues.phone;

  const validateName = (value: string): string | null => {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed.length < 2) {
      return "Enter at least 2 characters for your full name.";
    }
    return null;
  };

  const validatePhoneOptional = (value: string): { error: string | null; normalized: string } => {
    const trimmed = value.trim();
    if (!trimmed) return { error: null, normalized: "" };
    const result = validateIndianPhone(trimmed);
    return {
      error: result.valid ? null : result.error || "Enter a valid 10-digit Indian phone number.",
      normalized: result.valid && result.normalized ? result.normalized : trimmed,
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    const nextNameError = validateName(fullName);
    const phoneResult = validatePhoneOptional(phone);

    setNameError(nextNameError);
    setPhoneError(phoneResult.error);

    if (nextNameError) {
      nameRef.current?.focus();
      return;
    }
    if (phoneResult.error) {
      phoneRef.current?.focus();
      return;
    }

    const res = await onSave({
      full_name: fullName.trim(),
      phone: phoneResult.normalized,
    });

    if (res.ok) {
      setFeedback({ type: "success", message: "Personal information saved." });
    } else {
      setFeedback({
        type: "error",
        message: res.error || "Could not save your profile. Please try again.",
      });
    }
  };

  const handleDiscard = () => {
    setFullName(initialValues.full_name);
    setPhone(initialValues.phone);
    setNameError(null);
    setPhoneError(null);
    setFeedback(null);
  };

  return (
    <section
      aria-labelledby="personal-info-heading"
      className="rounded-2xl border border-border/90 bg-card shadow-sm"
    >
      <div className="border-b border-border/70 px-5 py-4 sm:px-6">
        <h2 id="personal-info-heading" className="font-heading text-lg font-bold text-foreground">
          Personal Information
        </h2>
        <p className="mt-1 text-sm text-muted-foreground max-w-prose">
          Update the name and phone number used for order updates and checkout prefill.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-5 p-5 sm:p-6">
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

        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="profile-full-name">Full name</Label>
            <Input
              ref={nameRef}
              id="profile-full-name"
              type="text"
              autoComplete="name"
              maxLength={100}
              value={fullName}
              onChange={(e) => {
                setFullName(e.target.value);
                setFeedback(null);
                if (nameError) setNameError(validateName(e.target.value));
              }}
              onBlur={() => {
                if (fullName.trim()) setNameError(validateName(fullName));
              }}
              placeholder="Your full name"
              aria-invalid={Boolean(nameError)}
              aria-describedby={nameError ? "profile-full-name-error" : undefined}
              className="h-11 sm:h-10"
            />
            {nameError && (
              <p id="profile-full-name-error" role="alert" className="text-xs font-medium text-destructive">
                {nameError}
              </p>
            )}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="profile-phone">Phone number</Label>
            <Input
              ref={phoneRef}
              id="profile-phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              maxLength={20}
              value={phone}
              onChange={(e) => {
                setPhone(e.target.value);
                setFeedback(null);
                if (phoneError) setPhoneError(validatePhoneOptional(e.target.value).error);
              }}
              onBlur={() => {
                if (phone.trim()) setPhoneError(validatePhoneOptional(phone).error);
              }}
              placeholder="+91 98765 43210"
              aria-invalid={Boolean(phoneError)}
              aria-describedby={phoneError ? "profile-phone-error" : "profile-phone-help"}
              className="h-11 tabular-nums sm:h-10"
            />
            {phoneError ? (
              <p id="profile-phone-error" role="alert" className="text-xs font-medium text-destructive">
                {phoneError}
              </p>
            ) : (
              <p id="profile-phone-help" className="text-xs text-muted-foreground">
                10-digit Indian mobile number (supports +91 prefix).
              </p>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            <Label htmlFor="profile-email">Email address</Label>
            <Lock className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          </div>
          <Input
            id="profile-email"
            type="email"
            value={email || ""}
            readOnly
            aria-describedby="profile-email-help"
            className="h-11 cursor-default border-border/70 bg-muted/60 text-muted-foreground focus-visible:ring-1 sm:h-10"
          />
          <p id="profile-email-help" className="text-xs text-muted-foreground">
            Your sign-in email is read-only and cannot be changed from this page.
          </p>
        </div>

        <div className="flex flex-col gap-3 border-t border-border/70 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-xs text-muted-foreground">
            {isDirty ? "You have unsaved changes." : "All personal details are up to date."}
          </div>

          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
            {isDirty && (
              <Button
                type="button"
                variant="outline"
                onClick={handleDiscard}
                disabled={saving}
                className="h-10 sm:h-9"
              >
                Discard changes
              </Button>
            )}
            <Button type="submit" disabled={saving} className="h-10 sm:h-9">
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {saving ? "Saving..." : "Save changes"}
            </Button>
          </div>
        </div>
      </form>
    </section>
  );
};

export default PersonalInfoSection;
