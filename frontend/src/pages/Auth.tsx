import { useRef, useState } from "react";
import { Navigate, Link } from "react-router-dom";
import { Zap, Mail, Lock, User, ArrowLeft, Loader2, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { motion } from "framer-motion";

type AuthMode = "login" | "register" | "forgot";

type FieldName = "fullName" | "email" | "password" | "confirmPassword";
type FieldErrors = Partial<Record<FieldName, string>>;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function getSafeAuthErrorMessage(err: unknown, mode: AuthMode): string {
  const raw = err instanceof Error ? err.message : "";
  const lower = raw.toLowerCase();

  if (lower.includes("invalid login credentials")) {
    return "Incorrect email or password. Please check your details and try again.";
  }
  if (lower.includes("email not confirmed")) {
    return "Please verify your email address from the link in your inbox before signing in.";
  }
  if (lower.includes("already registered") || lower.includes("already exists")) {
    return "An account with this email already exists. Try signing in instead.";
  }
  if (lower.includes("rate limit") || lower.includes("too many")) {
    return "Too many attempts. Please wait a moment and try again.";
  }
  if (mode === "forgot") {
    return "We could not send a reset email right now. Please check the address and try again.";
  }
  return "Something went wrong. Please check your details and try again.";
}

const Auth = () => {
  const { user, loading, isPasswordRecovery, signIn, signUp, resetPassword } = useAuth();
  const { toast } = useToast();
  const [mode, setMode] = useState<AuthMode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const fullNameRef = useRef<HTMLInputElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const confirmPasswordRef = useRef<HTMLInputElement | null>(null);

  if (loading) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" aria-label="Checking session" />
      </div>
    );
  }

  if (user && isPasswordRecovery) return <Navigate to="/reset-password" replace />;
  if (user) return <Navigate to="/" replace />;

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setFieldErrors({});
    setFormError(null);
    setShowPassword(false);
    setShowConfirmPassword(false);
    if (nextMode !== "register") {
      setConfirmPassword("");
    }
  };

  const clearFieldError = (field: FieldName) => {
    if (fieldErrors[field]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[field];
        return next;
      });
    }
    if (formError) setFormError(null);
  };

  const validate = (): boolean => {
    const errors: FieldErrors = {};
    let firstInvalid: React.RefObject<HTMLInputElement | null> | null = null;

    if (mode === "register" && !fullName.trim()) {
      errors.fullName = "Please enter your full name.";
      firstInvalid = fullNameRef;
    }

    if (!email.trim()) {
      errors.email = "Please enter your email address.";
      if (!firstInvalid) firstInvalid = emailRef;
    } else if (!EMAIL_PATTERN.test(email.trim())) {
      errors.email = "Please enter a valid email address.";
      if (!firstInvalid) firstInvalid = emailRef;
    }

    if (mode !== "forgot") {
      if (!password) {
        errors.password = "Please enter your password.";
        if (!firstInvalid) firstInvalid = passwordRef;
      } else if (mode === "register" && password.length < 6) {
        errors.password = "Password must be at least 6 characters long.";
        if (!firstInvalid) firstInvalid = passwordRef;
      }
    }

    if (mode === "register") {
      if (!confirmPassword) {
        errors.confirmPassword = "Please confirm your password.";
        if (!firstInvalid) firstInvalid = confirmPasswordRef;
      } else if (password !== confirmPassword) {
        errors.confirmPassword = "Passwords do not match.";
        if (!firstInvalid) firstInvalid = confirmPasswordRef;
      }
    }

    setFieldErrors(errors);
    if (firstInvalid) {
      firstInvalid.current?.focus();
      return false;
    }
    return true;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!validate()) return;

    setSubmitting(true);
    try {
      const normalizedEmail = email.trim();
      if (mode === "login") {
        const { error } = await signIn(normalizedEmail, password);
        if (error) throw error;
        toast({ title: "Welcome back!", description: "You've been signed in successfully." });
      } else if (mode === "register") {
        const { error } = await signUp(normalizedEmail, password, fullName.trim());
        if (error) throw error;
        toast({
          title: "Account created!",
          description: "Please check your email to verify your account before signing in.",
        });
        setPassword("");
        setConfirmPassword("");
        switchMode("login");
      } else {
        const { error } = await resetPassword(normalizedEmail);
        if (error) throw error;
        toast({ title: "Email sent", description: "Check your inbox for the password reset link." });
      }
    } catch (err: unknown) {
      const safeMessage = getSafeAuthErrorMessage(err, mode);
      setFormError(safeMessage);
      toast({ title: "Authentication Error", description: safeMessage, variant: "destructive" });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="flex min-h-[75vh] w-full overflow-x-hidden items-center justify-center py-10 sm:py-12">
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="w-full max-w-md px-4"
      >
        <div className="rounded-2xl border border-border bg-card p-6 sm:p-8 shadow-lg">
          {/* Logo */}
          <div className="mb-6 flex flex-col items-center">
            <Link
              to="/"
              aria-label="Volkitz Home"
              className="flex items-center gap-2 mb-3 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
                <Zap className="h-6 w-6" aria-hidden="true" />
              </div>
            </Link>
            <h1 className="font-heading text-2xl font-bold text-foreground">
              {mode === "login"
                ? "Welcome Back"
                : mode === "register"
                  ? "Create Account"
                  : "Reset Password"}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {mode === "login"
                ? "Sign in to your Volkitz account"
                : mode === "register"
                  ? "Join Volkitz — Start building today"
                  : "We'll send you a reset link"}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            {mode === "register" && (
              <div className="space-y-1.5">
                <Label htmlFor="fullName">Full Name</Label>
                <div className="relative">
                  <User
                    className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground pointer-events-none"
                    aria-hidden="true"
                  />
                  <Input
                    ref={fullNameRef}
                    id="fullName"
                    type="text"
                    autoComplete="name"
                    placeholder="Your name"
                    value={fullName}
                    onChange={(e) => {
                      setFullName(e.target.value);
                      clearFieldError("fullName");
                    }}
                    aria-invalid={Boolean(fieldErrors.fullName)}
                    aria-describedby={fieldErrors.fullName ? "auth-fullname-error" : undefined}
                    className={`h-11 pl-10 text-base md:text-sm ${
                      fieldErrors.fullName ? "border-destructive focus-visible:ring-destructive" : ""
                    }`}
                    required
                    maxLength={100}
                    disabled={submitting}
                  />
                </div>
                {fieldErrors.fullName && (
                  <p id="auth-fullname-error" role="alert" className="text-xs font-medium text-destructive">
                    {fieldErrors.fullName}
                  </p>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="email">Email</Label>
              <div className="relative">
                <Mail
                  className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground pointer-events-none"
                  aria-hidden="true"
                />
                <Input
                  ref={emailRef}
                  id="email"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    clearFieldError("email");
                  }}
                  aria-invalid={Boolean(fieldErrors.email)}
                  aria-describedby={fieldErrors.email ? "auth-email-error" : undefined}
                  className={`h-11 pl-10 text-base md:text-sm ${
                    fieldErrors.email ? "border-destructive focus-visible:ring-destructive" : ""
                  }`}
                  required
                  maxLength={255}
                  disabled={submitting}
                />
              </div>
              {fieldErrors.email && (
                <p id="auth-email-error" role="alert" className="text-xs font-medium text-destructive">
                  {fieldErrors.email}
                </p>
              )}
            </div>

            {mode !== "forgot" && (
              <div className="space-y-1.5">
                <Label htmlFor="password">Password</Label>
                <div className="relative">
                  <Lock
                    className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground pointer-events-none"
                    aria-hidden="true"
                  />
                  <Input
                    ref={passwordRef}
                    id="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete={mode === "login" ? "current-password" : "new-password"}
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      clearFieldError("password");
                    }}
                    aria-invalid={Boolean(fieldErrors.password)}
                    aria-describedby={fieldErrors.password ? "auth-password-error" : undefined}
                    className={`h-11 pl-10 pr-11 text-base md:text-sm ${
                      fieldErrors.password ? "border-destructive focus-visible:ring-destructive" : ""
                    }`}
                    required
                    minLength={6}
                    disabled={submitting}
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
                {fieldErrors.password && (
                  <p id="auth-password-error" role="alert" className="text-xs font-medium text-destructive">
                    {fieldErrors.password}
                  </p>
                )}
              </div>
            )}

            {mode === "register" && (
              <div className="space-y-1.5">
                <Label htmlFor="confirmPassword">Confirm Password</Label>
                <div className="relative">
                  <Lock
                    className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground pointer-events-none"
                    aria-hidden="true"
                  />
                  <Input
                    ref={confirmPasswordRef}
                    id="confirmPassword"
                    type={showConfirmPassword ? "text" : "password"}
                    autoComplete="new-password"
                    placeholder="Re-enter your password"
                    value={confirmPassword}
                    onChange={(e) => {
                      setConfirmPassword(e.target.value);
                      clearFieldError("confirmPassword");
                    }}
                    aria-invalid={Boolean(fieldErrors.confirmPassword)}
                    aria-describedby={
                      fieldErrors.confirmPassword ? "auth-confirm-password-error" : undefined
                    }
                    className={`h-11 pl-10 pr-11 text-base md:text-sm ${
                      fieldErrors.confirmPassword
                        ? "border-destructive focus-visible:ring-destructive"
                        : ""
                    }`}
                    required
                    minLength={6}
                    disabled={submitting}
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    aria-label={
                      showConfirmPassword ? "Hide confirm password" : "Show confirm password"
                    }
                    aria-pressed={showConfirmPassword}
                    className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showConfirmPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
                {fieldErrors.confirmPassword && (
                  <p
                    id="auth-confirm-password-error"
                    role="alert"
                    className="text-xs font-medium text-destructive"
                  >
                    {fieldErrors.confirmPassword}
                  </p>
                )}
              </div>
            )}

            {formError && (
              <div
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-medium text-destructive"
              >
                {formError}
              </div>
            )}

            <Button type="submit" className="h-11 w-full font-semibold" size="lg" disabled={submitting}>
              {submitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {mode === "login"
                ? "Sign In"
                : mode === "register"
                  ? "Create Account"
                  : "Send Reset Link"}
            </Button>
          </form>

          <div className="mt-6 space-y-1 text-center text-sm">
            {mode === "login" && (
              <>
                <button
                  type="button"
                  onClick={() => switchMode("forgot")}
                  className="inline-flex min-h-[36px] items-center justify-center rounded px-2 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Forgot password?
                </button>
                <p className="text-muted-foreground">
                  Don't have an account?{" "}
                  <button
                    type="button"
                    onClick={() => switchMode("register")}
                    className="inline-flex min-h-[36px] items-center justify-center rounded px-1 font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Sign Up
                  </button>
                </p>
              </>
            )}
            {mode === "register" && (
              <p className="text-muted-foreground">
                Already have an account?{" "}
                <button
                  type="button"
                  onClick={() => switchMode("login")}
                  className="inline-flex min-h-[36px] items-center justify-center rounded px-1 font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  Sign In
                </button>
              </p>
            )}
            {mode === "forgot" && (
              <button
                type="button"
                onClick={() => switchMode("login")}
                className="inline-flex min-h-[36px] items-center justify-center gap-1 rounded px-2 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                Back to Sign In
              </button>
            )}
          </div>
        </div>
      </motion.div>
    </main>
  );
};

export default Auth;
