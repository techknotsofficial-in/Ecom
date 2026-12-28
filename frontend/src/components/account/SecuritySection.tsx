import { useState } from "react";
import { KeyRound, LogOut, Mail, Loader2, CheckCircle2, AlertCircle, ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";

interface SecuritySectionProps {
  email?: string | null;
  onSendPasswordReset: (email: string) => Promise<{ error: Error | null }>;
  onSignOut: () => Promise<void>;
  signingOut: boolean;
  isStagingMode: boolean;
  revokingSessions: boolean;
  onRevokeAllSessions: () => void;
}

const SecuritySection = ({
  email,
  onSendPasswordReset,
  onSignOut,
  signingOut,
  isStagingMode,
  revokingSessions,
  onRevokeAllSessions,
}: SecuritySectionProps) => {
  const [sendingReset, setSendingReset] = useState(false);
  const [resetFeedback, setResetFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);

  const handlePasswordReset = async () => {
    if (!email || sendingReset) return;
    setSendingReset(true);
    setResetFeedback(null);
    try {
      const { error } = await onSendPasswordReset(email);
      if (error) {
        setResetFeedback({
          type: "error",
          message: "Unable to send a password reset email right now. Please try again later.",
        });
      } else {
        setResetFeedback({
          type: "success",
          message: `Password reset instructions have been sent to ${email}. Open the email link to choose a new password.`,
        });
      }
    } catch {
      setResetFeedback({
        type: "error",
        message: "Unable to send a password reset email right now. Please try again later.",
      });
    } finally {
      setSendingReset(false);
    }
  };

  return (
    <section aria-labelledby="security-section-heading" className="space-y-5">
      <div className="rounded-2xl border border-border/90 bg-card shadow-sm">
        <div className="border-b border-border/70 px-5 py-4 sm:px-6">
          <h2 id="security-section-heading" className="font-heading text-lg font-bold text-foreground">
            Account Security
          </h2>
          <p className="mt-1 text-sm text-muted-foreground max-w-prose">
            Manage your sign-in email, password recovery, and current session.
          </p>
        </div>

        <div className="divide-y divide-border/70">
          {/* Sign-in Email */}
          <div className="flex flex-col gap-2 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
            <div className="flex items-start gap-3 min-w-0">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <Mail className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">Sign-in email</p>
                <p className="text-sm text-muted-foreground break-all">{email || "—"}</p>
              </div>
            </div>
            <span className="w-fit rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              Read-only
            </span>
          </div>

          {/* Password Recovery */}
          <div className="space-y-3 px-5 py-4 sm:px-6">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground">Password</p>
                  <p className="text-xs text-muted-foreground leading-relaxed sm:text-sm max-w-prose">
                    Change your password securely via an email recovery link. You will be asked to sign in again after updating it.
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handlePasswordReset}
                disabled={!email || sendingReset}
                className="h-10 shrink-0"
              >
                {sendingReset && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                {sendingReset ? "Sending link..." : "Send reset link"}
              </Button>
            </div>

            {resetFeedback && (
              <div
                role="status"
                aria-live="polite"
                className={
                  resetFeedback.type === "success"
                    ? "flex items-start gap-2.5 rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-xs text-[hsl(var(--primary-dark))] sm:text-sm"
                    : "flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive sm:text-sm"
                }
              >
                {resetFeedback.type === "success" ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                )}
                <span>{resetFeedback.message}</span>
              </div>
            )}
          </div>

          {/* Current Session Sign Out */}
          <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
            <div className="flex items-start gap-3 min-w-0">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground">
                <LogOut className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">Current session</p>
                <p className="text-xs text-muted-foreground leading-relaxed sm:text-sm">
                  Sign out of your Volkitz account on this browser.
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onSignOut}
              disabled={signingOut}
              className="h-10 shrink-0 gap-1.5"
            >
              {signingOut && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              <span>{signingOut ? "Signing out..." : "Sign Out"}</span>
            </Button>
          </div>
        </div>
      </div>

      {/* Preserved Temporary Staging Control — Never rendered in production */}
      {isStagingMode && (
        <div className="rounded-2xl border border-destructive/30 bg-card p-5 shadow-sm sm:p-6">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-destructive/10 text-destructive">
              <ShieldAlert className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1 space-y-3">
              <div>
                <h3 className="font-heading text-sm font-bold text-foreground">
                  Staging Session Control
                </h3>
                <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
                  Temporary staging control: explicitly revokes all active staging sessions for this user.
                </p>
              </div>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={onRevokeAllSessions}
                disabled={revokingSessions}
                className="h-10"
              >
                {revokingSessions && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                Revoke All Staging Sessions (Global Sign Out)
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default SecuritySection;
