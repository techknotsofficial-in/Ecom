import { useEffect, useState } from "react";
import { Navigate, Link, useNavigate } from "react-router-dom";
import { Zap, Lock, ArrowLeft, Loader2, ShieldAlert, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { motion } from "framer-motion";

// TEMPORARY STAGING DIAGNOSTIC (Phase 4G.7.2.4.4) — remove after claim verification
interface SafeClaimDiagnostic {
  hasClaims: boolean;
  errorName: string | null;
  role: string | null;
  amr: string[] | null;
}

const formatSafeAmrMethods = (rawAmr: unknown): string[] | null => {
  if (rawAmr === undefined || rawAmr === null) return null;
  if (!Array.isArray(rawAmr)) return ["malformed"];
  return rawAmr.map((entry) => {
    if (typeof entry === "string" && entry.trim().length > 0) {
      return entry;
    }
    if (
      entry &&
      typeof entry === "object" &&
      "method" in entry &&
      typeof (entry as { method?: unknown }).method === "string" &&
      (entry as { method: string }).method.trim().length > 0
    ) {
      return (entry as { method: string }).method;
    }
    return "malformed";
  });
};

const ResetPassword = () => {
  const { user, loading, isPasswordRecovery, updatePassword } = useAuth();
  const { toast } = useToast();
  const navigate = useNavigate();
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [claimDiagnostic, setClaimDiagnostic] = useState<SafeClaimDiagnostic | null>(null);
  const userId = user?.id ?? null;

  useEffect(() => {
    if (import.meta.env.MODE !== "staging") return;
    if (loading || !userId || !isPasswordRecovery) {
      setClaimDiagnostic(null);
      return;
    }

    let cancelled = false;
    const inspectRecoveryClaims = async () => {
      try {
        if (typeof supabase.auth.getClaims !== "function") {
          if (!cancelled) {
            setClaimDiagnostic({
              hasClaims: false,
              errorName: "GetClaimsUnavailable",
              role: null,
              amr: null,
            });
          }
          return;
        }

        const { data, error } = await supabase.auth.getClaims();
        if (cancelled) return;

        const claims = data?.claims as Record<string, unknown> | undefined;
        setClaimDiagnostic({
          hasClaims: Boolean(claims),
          errorName: error ? (typeof error.name === "string" && error.name ? error.name : "AuthError") : null,
          role: typeof claims?.role === "string" ? claims.role : null,
          amr: formatSafeAmrMethods(claims?.amr),
        });
      } catch (err) {
        if (cancelled) return;
        setClaimDiagnostic({
          hasClaims: false,
          errorName: err instanceof Error && err.name ? err.name : "Error",
          role: null,
          amr: null,
        });
      }
    };

    void inspectRecoveryClaims();
    return () => {
      cancelled = true;
    };
  }, [loading, userId, isPasswordRecovery]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  // Ordinary authenticated sessions must not use the recovery-only route.
  if (user && !isPasswordRecovery) {
    return <Navigate to="/" replace />;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!newPassword.trim()) {
      const message = "Password cannot be empty or whitespace only.";
      setFormError(message);
      toast({
        title: "Invalid Password",
        description: message,
        variant: "destructive",
      });
      return;
    }

    if (newPassword.length < 6) {
      const message = "Password must be at least 6 characters long.";
      setFormError(message);
      toast({
        title: "Invalid Password",
        description: message,
        variant: "destructive",
      });
      return;
    }

    if (newPassword !== confirmPassword) {
      const message = "Passwords do not match.";
      setFormError(message);
      toast({
        title: "Passwords Do Not Match",
        description: message,
        variant: "destructive",
      });
      return;
    }

    setSubmitting(true);
    try {
      const { error } = await updatePassword(newPassword);
      if (error) {
        setFormError(error.message);
        toast({
          title: "Password Reset Failed",
          description: error.message,
          variant: "destructive",
        });
        return;
      }

      toast({
        title: "Password Updated",
        description: "Your password has been updated. You can now continue signed in.",
      });
      navigate("/", { replace: true });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-[75vh] w-full items-center justify-center bg-background px-4 py-12">
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md"
      >
        <Link
          to="/auth"
          className="inline-flex items-center gap-2 text-xs font-medium text-muted-foreground hover:text-primary mb-6 transition-colors"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Sign In
        </Link>

        <div className="rounded-2xl border border-border bg-card p-6 sm:p-8 shadow-lg">
          <div className="flex items-center gap-2.5 mb-6">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
              <Zap className="h-5 w-5" />
            </div>
            <span className="font-heading text-xl font-bold tracking-tight text-foreground">
              Vol<span className="text-primary">kitz</span>
            </span>
          </div>

          {!user || !isPasswordRecovery ? (
            <div className="space-y-4">
              <div className="p-4 rounded-xl border border-destructive/40 bg-destructive/10 flex items-start gap-3">
                <ShieldAlert className="h-5 w-5 text-destructive shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h1 className="font-heading text-base font-bold text-foreground">
                    Invalid or Expired Recovery Link
                  </h1>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    This password reset link is missing, invalid, or has expired. Please request a new password reset email from the sign-in page.
                  </p>
                </div>
              </div>
              <Button asChild className="w-full h-11">
                <Link to="/auth">Return to Sign In</Link>
              </Button>
            </div>
          ) : (
            <>
              <h1 className="font-heading text-2xl font-bold text-foreground mb-1">
                Set New Password
              </h1>
              <p className="text-xs text-muted-foreground mb-6">
                Choose a new password for your Volkitz account (minimum 6 characters).
              </p>

              <form onSubmit={handleSubmit} className="space-y-4" noValidate>
                <div className="space-y-1.5">
                  <Label htmlFor="reset-new-password" className="text-xs font-medium text-foreground">
                    New Password
                  </Label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
                    <Input
                      id="reset-new-password"
                      type={showNewPassword ? "text" : "password"}
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      placeholder="At least 6 characters"
                      minLength={6}
                      required
                      autoComplete="new-password"
                      disabled={submitting}
                      aria-invalid={Boolean(formError)}
                      aria-describedby={formError ? "reset-password-error" : undefined}
                      className="h-11 pl-9 pr-11 text-base md:text-sm bg-background border-input"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewPassword((prev) => !prev)}
                      disabled={submitting}
                      aria-label={showNewPassword ? "Hide new password" : "Show new password"}
                      aria-pressed={showNewPassword}
                      className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      {showNewPassword ? (
                        <EyeOff className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Eye className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="reset-confirm-password" className="text-xs font-medium text-foreground">
                    Confirm New Password
                  </Label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
                    <Input
                      id="reset-confirm-password"
                      type={showConfirmPassword ? "text" : "password"}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Re-enter your new password"
                      minLength={6}
                      required
                      autoComplete="new-password"
                      disabled={submitting}
                      aria-invalid={Boolean(formError)}
                      aria-describedby={formError ? "reset-password-error" : undefined}
                      className="h-11 pl-9 pr-11 text-base md:text-sm bg-background border-input"
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword((prev) => !prev)}
                      disabled={submitting}
                      aria-label={
                        showConfirmPassword ? "Hide confirm new password" : "Show confirm new password"
                      }
                      aria-pressed={showConfirmPassword}
                      className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    >
                      {showConfirmPassword ? (
                        <EyeOff className="h-4 w-4" aria-hidden="true" />
                      ) : (
                        <Eye className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>

                {formError && (
                  <p id="reset-password-error" role="alert" className="text-xs text-destructive font-medium">
                    {formError}
                  </p>
                )}

                <Button type="submit" disabled={submitting} className="w-full h-11 font-semibold">
                  {submitting && <Loader2 className="h-4 w-4 animate-spin mr-2" />}
                  Update Password
                </Button>
              </form>

              {import.meta.env.MODE === "staging" && isPasswordRecovery && (
                <div
                  data-testid="staging-recovery-claim-diagnostic"
                  className="mt-6 rounded-xl border border-border/70 bg-muted/30 p-3.5 text-xs space-y-1.5"
                >
                  <p className="font-semibold text-foreground">
                    Staging Recovery Claim Diagnostic
                  </p>
                  {claimDiagnostic ? (
                    <dl className="grid grid-cols-[90px_1fr] gap-y-1 gap-x-2 font-mono text-[11px] text-muted-foreground">
                      <dt>hasClaims</dt>
                      <dd className="text-foreground">{String(claimDiagnostic.hasClaims)}</dd>
                      <dt>errorName</dt>
                      <dd className="text-foreground">{claimDiagnostic.errorName ?? "null"}</dd>
                      <dt>role</dt>
                      <dd className="text-foreground">{claimDiagnostic.role ?? "null"}</dd>
                      <dt>amr</dt>
                      <dd className="text-foreground">
                        {claimDiagnostic.amr === null
                          ? "null"
                          : JSON.stringify(claimDiagnostic.amr)}
                      </dd>
                    </dl>
                  ) : (
                    <p className="text-muted-foreground">Inspecting recovery claims...</p>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </motion.div>
    </main>
  );
};

export default ResetPassword;
