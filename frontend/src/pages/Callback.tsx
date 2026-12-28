import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AlertCircle, Loader2, Zap } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";

const CALLBACK_TIMEOUT_MS = 10_000;

export default function AuthCallback() {
  const navigate = useNavigate();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const timeoutId = window.setTimeout(() => {
      if (!cancelled) {
        setErrorMessage(
          "Verification is taking longer than expected. Please return to Sign In and try again."
        );
      }
    }, CALLBACK_TIMEOUT_MS);

    const resolveSession = async () => {
      try {
        const { data, error } = await supabase.auth.getSession();
        if (cancelled) return;
        window.clearTimeout(timeoutId);

        if (error) {
          setErrorMessage(
            "We could not complete email verification right now. Please sign in or request a new link."
          );
          return;
        }

        if (data.session) {
          navigate("/dashboard", { replace: true });
        } else {
          navigate("/auth", { replace: true });
        }
      } catch {
        if (cancelled) return;
        window.clearTimeout(timeoutId);
        setErrorMessage(
          "We could not complete email verification right now. Please sign in or request a new link."
        );
      }
    };

    void resolveSession();

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
    };
  }, [navigate]);

  return (
    <main className="flex min-h-[70vh] w-full items-center justify-center bg-background px-4 py-12">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-center shadow-sm sm:p-8">
        <div className="mb-5 flex items-center justify-center gap-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
            <Zap className="h-5 w-5" aria-hidden="true" />
          </div>
          <span className="font-heading text-xl font-bold tracking-tight text-foreground">
            Vol<span className="text-primary">kitz</span>
          </span>
        </div>

        {errorMessage ? (
          <div role="alert" className="space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
              <AlertCircle className="h-6 w-6" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-heading text-xl font-bold text-foreground">
                Verification Issue
              </h1>
              <p className="text-sm leading-relaxed text-muted-foreground">{errorMessage}</p>
            </div>
            <Button asChild className="h-10 w-full">
              <Link to="/auth">Return to Sign In</Link>
            </Button>
          </div>
        ) : (
          <div role="status" aria-live="polite" className="space-y-3">
            <Loader2
              className="mx-auto h-8 w-8 animate-spin text-primary"
              aria-hidden="true"
            />
            <h1 className="font-heading text-xl font-bold text-foreground">
              Verifying your email...
            </h1>
            <p className="text-sm text-muted-foreground">
              Please wait while we confirm your session.
            </p>
          </div>
        )}
      </div>
    </main>
  );
}
