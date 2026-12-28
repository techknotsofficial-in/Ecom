import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { User, Session } from "@supabase/supabase-js";

interface AuthContextType {
  user: User | null;
  session: Session | null;
  loading: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isPasswordRecovery: boolean;
  signUp: (email: string, password: string, fullName: string) => Promise<{ error: Error | null }>;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signOut: () => Promise<void>;
  resetPassword: (email: string) => Promise<{ error: Error | null }>;
  updatePassword: (newPassword: string) => Promise<{ error: Error | null }>;
  revokeAllSessions: () => Promise<{ error: Error | null }>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const PENDING_RECOVERY_STORAGE_KEY = "volkitz:pending_password_recovery";

const readPendingRecoveryUserId = (): string | null => {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    const raw = window.sessionStorage.getItem(PENDING_RECOVERY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { userId?: unknown } | null;
    return typeof parsed?.userId === "string" && parsed.userId ? parsed.userId : null;
  } catch {
    return null;
  }
};

const writePendingRecoveryUserId = (userId: string): void => {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return;
    window.sessionStorage.setItem(PENDING_RECOVERY_STORAGE_KEY, JSON.stringify({ userId }));
  } catch {
    // Ignore storage quota / privacy-mode errors; in-memory state still enforces recovery.
  }
};

const clearPendingRecoveryUserId = (): void => {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return;
    window.sessionStorage.removeItem(PENDING_RECOVERY_STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
};

const hasPendingRecoveryForUser = (userId: string | null): boolean => {
  if (!userId) return false;
  const storedUserId = readPendingRecoveryUserId();
  if (storedUserId && storedUserId !== userId) {
    clearPendingRecoveryUserId();
    return false;
  }
  return storedUserId === userId;
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [isAdmin, setIsAdmin] = useState(false);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const [isPasswordRecovery, setIsPasswordRecovery] = useState(false);
  const activeUserIdRef = useRef<string | null>(null);
  const authSeqRef = useRef<number>(0);
  const initialSessionResolvedRef = useRef<boolean>(false);

  const checkAdminRole = async (userId: string, expectedSeq: number) => {
    if (authSeqRef.current !== expectedSeq || activeUserIdRef.current !== userId) {
      return;
    }

    try {
      const { data, error } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", userId);

      // Discard stale in-flight results if user switched or logged out
      if (authSeqRef.current !== expectedSeq || activeUserIdRef.current !== userId) {
        return;
      }

      if (error || !data) {
        setIsAdmin(false);
        setIsSuperAdmin(false);
        return;
      }

      const roles = data.map((r) => r.role);
      const hasSuper = roles.includes("super_admin");
      setIsAdmin(roles.includes("admin") || hasSuper);
      setIsSuperAdmin(hasSuper);
    } catch {
      if (authSeqRef.current === expectedSeq && activeUserIdRef.current === userId) {
        setIsAdmin(false);
        setIsSuperAdmin(false);
      }
    } finally {
      if (authSeqRef.current === expectedSeq && activeUserIdRef.current === userId) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    // Set up auth state listener FIRST
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (_event, session) => {
        initialSessionResolvedRef.current = true;
        const currentSeq = ++authSeqRef.current;
        const prevUserId = activeUserIdRef.current;
        const nextUserId = session?.user?.id ?? null;
        activeUserIdRef.current = nextUserId;

        const userChanged = prevUserId !== nextUserId;
        const isRecoveryEvent = _event === "PASSWORD_RECOVERY";
        if (isRecoveryEvent && nextUserId) {
          writePendingRecoveryUserId(nextUserId);
          setIsPasswordRecovery(true);
        } else if (!nextUserId) {
          clearPendingRecoveryUserId();
          setIsPasswordRecovery(false);
        } else if (userChanged && prevUserId !== null) {
          clearPendingRecoveryUserId();
          setIsPasswordRecovery(false);
        } else {
          setIsPasswordRecovery(hasPendingRecoveryForUser(nextUserId));
        }

        if (userChanged || !nextUserId) {
          // Clear old role state immediately when logging out or switching users
          setIsAdmin(false);
          setIsSuperAdmin(false);
        }

        setSession(session);
        setUser(session?.user ?? null);
        if (session?.user) {
          if (userChanged) {
            setLoading(true);
          }
          // Use setTimeout to avoid Supabase client deadlock
          setTimeout(() => checkAdminRole(session.user.id, currentSeq), 0);
        } else {
          setLoading(false);
        }
      }
    );

    // Then check initial session ONLY if onAuthStateChange hasn't already handled it
    supabase.auth.getSession().then(({ data: { session } }) => {
      // Prevent an older initial getSession() result from overwriting a newer onAuthStateChange event
      if (initialSessionResolvedRef.current) {
        return;
      }
      initialSessionResolvedRef.current = true;
      const currentSeq = ++authSeqRef.current;
      const nextUserId = session?.user?.id ?? null;
      activeUserIdRef.current = nextUserId;

      setIsAdmin(false);
      setIsSuperAdmin(false);
      if (!nextUserId) {
        clearPendingRecoveryUserId();
        setIsPasswordRecovery(false);
      } else {
        setIsPasswordRecovery(hasPendingRecoveryForUser(nextUserId));
      }

      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        checkAdminRole(session.user.id, currentSeq);
      } else {
        setLoading(false);
      }
    }).catch(() => {
      if (!initialSessionResolvedRef.current) {
        initialSessionResolvedRef.current = true;
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  const signUp = async (email: string, password: string, fullName: string) => {
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: { full_name: fullName },
        emailRedirectTo: window.location.origin,
      },
    });
    return { error: error as Error | null };
  };

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (!error) {
      clearPendingRecoveryUserId();
      setIsPasswordRecovery(false);
    }
    return { error: error as Error | null };
  };

  const signOut = async () => {
    activeUserIdRef.current = null;
    ++authSeqRef.current;
    try {
      await supabase.auth.signOut();
    } finally {
      clearPendingRecoveryUserId();
      setIsPasswordRecovery(false);
      setIsAdmin(false);
      setIsSuperAdmin(false);
      setUser(null);
      setSession(null);
      setLoading(false);
    }
  };

  const resetPassword = async (email: string) => {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    return { error: error as Error | null };
  };

  const updatePassword = async (newPassword: string) => {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (!error) {
      clearPendingRecoveryUserId();
      setIsPasswordRecovery(false);
    }
    return { error: error as Error | null };
  };

  const revokeAllSessions = async (): Promise<{ error: Error | null }> => {
    try {
      const { error } = await supabase.auth.signOut({ scope: "global" });
      if (error) {
        return {
          error: error instanceof Error ? error : new Error(String(error) || "Failed to revoke sessions"),
        };
      }

      activeUserIdRef.current = null;
      ++authSeqRef.current;
      clearPendingRecoveryUserId();
      setIsPasswordRecovery(false);
      setIsAdmin(false);
      setIsSuperAdmin(false);
      setUser(null);
      setSession(null);
      setLoading(false);
      return { error: null };
    } catch (err) {
      return {
        error: err instanceof Error ? err : new Error("Failed to revoke sessions"),
      };
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        session,
        loading,
        isAdmin,
        isSuperAdmin,
        isPasswordRecovery,
        signUp,
        signIn,
        signOut,
        resetPassword,
        updatePassword,
        revokeAllSessions,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within AuthProvider");
  return context;
};
