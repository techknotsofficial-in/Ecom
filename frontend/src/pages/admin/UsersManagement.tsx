import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import { useAuth } from "@/contexts/AuthContext";
import { Search, ShieldAlert, ShieldCheck, User, Loader2, AlertTriangle, RefreshCw } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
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
import TablePagination from "@/components/TablePagination";

const PAGE_SIZE = 10;

type AppRole = Database["public"]["Enums"]["app_role"];

interface PendingRoleChange {
  profile: ProfileRow;
  role: AppRole;
  action: "GRANT" | "REVOKE";
  title: string;
  confirmLabel: string;
  description: string;
  destructive?: boolean;
}

interface ProfileRow {
  id: string;
  user_id: string;
  full_name: string | null;
  phone: string | null;
  city: string | null;
  state: string | null;
  created_at: string;
}

interface ManageRoleResult {
  success: boolean;
  modified: boolean;
  message: string;
}

function isManageRoleResult(value: unknown): value is ManageRoleResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "success" in value &&
    typeof (value as Record<string, unknown>).success === "boolean" &&
    "modified" in value &&
    typeof (value as Record<string, unknown>).modified === "boolean" &&
    "message" in value &&
    typeof (value as Record<string, unknown>).message === "string"
  );
}

const UsersManagement = () => {
  const { toast } = useToast();
  const { user: currentUser, isSuperAdmin } = useAuth();
  const [profiles, setProfiles] = useState<ProfileRow[]>([]);
  const [roles, setRoles] = useState<Record<string, AppRole[]>>({});
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [mutatingUserId, setMutatingUserId] = useState<string | null>(null);
  const [pendingRoleChange, setPendingRoleChange] = useState<PendingRoleChange | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(handler);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch]);

  const fetchData = useCallback(async (targetPage = page, s = debouncedSearch) => {
    setLoading(true);
    setLoadError(null);
    setRolesError(null);
    try {
      let query = supabase
        .from("profiles")
        .select("id, user_id, full_name, phone, city, state, created_at", { count: "exact" });

      if (s.trim()) {
        query = query.ilike("full_name", `%${s.trim()}%`);
      }

      const from = (targetPage - 1) * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;

      const { data: profilesData, count, error } = await query
        .order("created_at", { ascending: false })
        .range(from, to);

      if (error) {
        setLoadError("Unable to load users. Please try again.");
        setProfiles([]);
        setRoles({});
        setTotalCount(0);
        return;
      }

      const rows = (profilesData as ProfileRow[]) ?? [];
      setProfiles(rows);
      setTotalCount(count ?? 0);

      // Only query user_roles for the users present on the current page
      const userIds = rows.map((p) => p.user_id).filter(Boolean);
      if (userIds.length > 0) {
        const { data: rolesData, error: rolesFetchError } = await supabase
          .from("user_roles")
          .select("user_id, role")
          .in("user_id", userIds);

        if (rolesFetchError) {
          setRolesError("Unable to load user role assignments. Displayed roles may be incomplete.");
          setRoles({});
        } else {
          const rolesMap: Record<string, AppRole[]> = {};
          (rolesData ?? []).forEach((r) => {
            if (!rolesMap[r.user_id]) rolesMap[r.user_id] = [];
            rolesMap[r.user_id].push(r.role);
          });
          setRoles(rolesMap);
        }
      } else {
        setRoles({});
      }
    } catch {
      setLoadError("Unable to load users. Please check your connection and try again.");
      setProfiles([]);
      setRoles({});
      setTotalCount(0);
    } finally {
      setLoading(false);
    }
  }, [page, debouncedSearch]);

  useEffect(() => {
    void fetchData(page, debouncedSearch);
  }, [fetchData, page, debouncedSearch]);

  const changeRole = async (
    targetUserId: string,
    roleToChange: AppRole,
    actionToTake: "GRANT" | "REVOKE"
  ) => {
    if (mutatingUserId) return;
    setMutatingUserId(targetUserId);

    try {
      const { data, error } = await supabase.rpc("manage_user_role", {
        p_target_user_id: targetUserId,
        p_role: roleToChange,
        p_action: actionToTake,
      });

      if (error) {
        const errMsg = error.message || "Failed to update role";
        let userFriendlyMsg = errMsg;
        if (errMsg.includes("SUPER_ADMIN_REQUIRES_ADMIN")) {
          userFriendlyMsg = "Super Admins must retain the Admin role. Revoke Super Admin role first.";
        } else if (errMsg.includes("LAST_SUPER_ADMIN_PROTECTED")) {
          userFriendlyMsg = "Cannot remove the last remaining Super Admin.";
        } else if (errMsg.includes("SELF_DEMOTION_PROHIBITED")) {
          userFriendlyMsg = "You cannot modify your own administrative roles.";
        } else if (errMsg.includes("ACCESS_DENIED")) {
          userFriendlyMsg = "Only Super Admins are authorized to manage administrative roles.";
        }
        toast({ title: "Role Modification Denied", description: userFriendlyMsg, variant: "destructive" });
        return;
      }

      if (isManageRoleResult(data)) {
        if (data.success) {
          toast({
            title: data.modified ? "Role Updated" : "No Change",
            description: data.message,
          });
        } else {
          toast({
            title: "Operation Failed",
            description: data.message,
            variant: "destructive",
          });
        }
      } else {
        toast({
          title: "Role Updated",
          description: "Operation completed successfully.",
        });
      }
    } catch (err: unknown) {
      toast({
        title: "Unexpected Error",
        description: err instanceof Error ? err.message : "An unexpected error occurred.",
        variant: "destructive",
      });
    } finally {
      setMutatingUserId(null);
      fetchData(page, debouncedSearch);
    }
  };

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);

  const openRoleConfirm = (
    profile: ProfileRow,
    role: AppRole,
    action: "GRANT" | "REVOKE"
  ) => {
    const displayName = profile.full_name || "this user";
    if (role === "super_admin" && action === "REVOKE") {
      setPendingRoleChange({
        profile,
        role,
        action,
        title: "Demote Super Admin to Admin?",
        confirmLabel: "Demote to Admin",
        description: `Revoke Super Admin privileges from ${displayName}? They will retain standard Admin access.`,
        destructive: true,
      });
    } else if (role === "super_admin" && action === "GRANT") {
      setPendingRoleChange({
        profile,
        role,
        action,
        title: "Grant Super Admin privileges?",
        confirmLabel: "Make Super Admin",
        description: `Grant full Super Admin privileges to ${displayName}? Super Admins can manage all administrative roles.`,
      });
    } else if (role === "admin" && action === "REVOKE") {
      setPendingRoleChange({
        profile,
        role,
        action,
        title: "Remove Admin access?",
        confirmLabel: "Remove Admin",
        description: `Revoke Admin privileges from ${displayName}? They will revert to a regular customer account.`,
        destructive: true,
      });
    } else {
      setPendingRoleChange({
        profile,
        role,
        action,
        title: "Grant Admin privileges?",
        confirmLabel: "Make Admin",
        description: `Grant Admin access to ${displayName}? They will be able to manage products, inventory, orders, and coupons.`,
      });
    }
  };

  return (
    <div>
      <div className="mb-6 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] sm:text-2xl">Users</h1>
          <p className="text-muted-foreground">{loadError ? "Unable to load count" : `${totalCount} registered users`}</p>
        </div>
      </div>

      <div className="mb-4 relative max-w-sm">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          id="users-search"
          aria-label="Search users by name"
          placeholder="Search by name..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-10"
        />
      </div>

      {(loadError || rolesError) && (
        <div
          role="alert"
          className="mb-4 flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">{loadError ? "Failed to load users" : "Role data incomplete"}</p>
              <p className="mt-0.5 text-xs text-destructive/90">{loadError || rolesError}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchData(page, debouncedSearch)}
            className="shrink-0"
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr className="whitespace-nowrap">
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">User</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Location</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Role</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Joined</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {loading ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                  <div role="status" aria-live="polite" className="flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                    <span>Loading users...</span>
                  </div>
                </td>
              </tr>
            ) : loadError ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                  Unable to load users. Use Retry above to try again.
                </td>
              </tr>
            ) : profiles.map((p) => {
              const userRoles = roles[p.user_id] || [];
              const isTargetSuperAdmin = userRoles.includes("super_admin");
              const isTargetAdmin = userRoles.includes("admin");
              const isSelf = currentUser?.id === p.user_id;
              const isMutating = mutatingUserId === p.user_id;
              const isAnyMutating = mutatingUserId !== null;

              return (
                <tr key={p.id} className="hover:bg-muted/30 whitespace-nowrap">
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <div className="flex h-9 w-9 items-center justify-center rounded-full bg-muted">
                        {isTargetSuperAdmin ? (
                          <ShieldAlert className="h-4 w-4 text-amber-500" aria-hidden="true" />
                        ) : isTargetAdmin ? (
                          <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                        ) : (
                          <User className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                        )}
                      </div>
                      <div>
                        <p className="font-medium">{p.full_name || "Unnamed"}</p>
                        <p className="text-xs text-muted-foreground">{p.phone || "—"}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {[p.city, p.state].filter(Boolean).join(", ") || "—"}
                  </td>
                  <td className="px-4 py-3">
                    {isTargetSuperAdmin ? (
                      <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                        Super Admin
                      </span>
                    ) : isTargetAdmin ? (
                      <span className="inline-block rounded-full px-2 py-0.5 text-xs font-medium bg-primary/10 text-[hsl(var(--primary-dark))]">
                        Admin
                      </span>
                    ) : (
                      <span className="inline-block rounded-full px-2 py-0.5 text-xs font-medium bg-muted text-muted-foreground">
                        User
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {new Date(p.created_at).toLocaleDateString("en-IN")}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {!isSuperAdmin ? (
                      <span className="text-xs text-muted-foreground italic">Super Admin only</span>
                    ) : isTargetSuperAdmin ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isSelf || isAnyMutating || Boolean(rolesError)}
                        onClick={() => openRoleConfirm(p, "super_admin", "REVOKE")}
                        title={isSelf ? "Self-demotion prohibited" : undefined}
                        className="text-amber-700 hover:text-amber-800 hover:bg-amber-50 dark:text-amber-400 dark:hover:bg-amber-950/30"
                      >
                        {isMutating ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
                        Demote to Admin
                      </Button>
                    ) : isTargetAdmin ? (
                      <div className="flex items-center justify-end gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isSelf || isAnyMutating || Boolean(rolesError)}
                          onClick={() => openRoleConfirm(p, "super_admin", "GRANT")}
                          title={isSelf ? "Self-modification prohibited" : undefined}
                        >
                          {isMutating ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
                          Make Super Admin
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={isSelf || isAnyMutating || Boolean(rolesError)}
                          onClick={() => openRoleConfirm(p, "admin", "REVOKE")}
                          title={isSelf ? "Self-demotion prohibited" : undefined}
                        >
                          {isMutating ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
                          Remove Admin
                        </Button>
                      </div>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isSelf || isAnyMutating || Boolean(rolesError)}
                        onClick={() => openRoleConfirm(p, "admin", "GRANT")}
                      >
                        {isMutating ? <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" aria-hidden="true" /> : null}
                        Make Admin
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
            {!loading && !loadError && profiles.length === 0 && (
              <tr className="whitespace-nowrap"><td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">No users found.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <TablePagination
        currentPage={page}
        totalPages={totalPages}
        onPageChange={setPage}
      />

      <AlertDialog
        open={Boolean(pendingRoleChange)}
        onOpenChange={(open) => {
          if (!open && !mutatingUserId) setPendingRoleChange(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pendingRoleChange?.title}</AlertDialogTitle>
            <AlertDialogDescription>{pendingRoleChange?.description}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={Boolean(mutatingUserId)}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                if (!pendingRoleChange) return;
                const req = pendingRoleChange;
                setPendingRoleChange(null);
                void changeRole(req.profile.user_id, req.role, req.action);
              }}
              disabled={Boolean(mutatingUserId)}
              className={
                pendingRoleChange?.destructive
                  ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                  : undefined
              }
            >
              {pendingRoleChange?.confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default UsersManagement;
