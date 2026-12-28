import { useCallback, useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AlertCircle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import AccountIdentityHeader from "@/components/account/AccountIdentityHeader";
import AccountNavigation from "@/components/account/AccountNavigation";
import AccountOverview from "@/components/account/AccountOverview";
import PersonalInfoSection from "@/components/account/PersonalInfoSection";
import SavedAddressSection from "@/components/account/SavedAddressSection";
import OrdersSection from "@/components/account/OrdersSection";
import SecuritySection from "@/components/account/SecuritySection";
import {
  isValidAccountSection,
  type AccountSectionId,
  type AddressFormValues,
  type CustomerOrder,
  type OrderTrackingEvent,
  type ProfileData,
  type ProfileFormValues,
} from "@/components/account/types";

const EMPTY_PROFILE: ProfileData = {
  full_name: "",
  phone: "",
  address: "",
  city: "",
  state: "",
  pincode: "",
  avatar_url: null,
  created_at: null,
};

const UserDashboard = () => {
  const { user, signOut, resetPassword, revokeAllSessions } = useAuth();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { toast } = useToast();

  const tabParam = searchParams.get("tab");
  const activeSection: AccountSectionId = isValidAccountSection(tabParam) ? tabParam : "overview";

  const [profile, setProfile] = useState<ProfileData>(EMPTY_PROFILE);
  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [trackingByOrder, setTrackingByOrder] = useState<Record<string, OrderTrackingEvent[]>>({});
  const [trackingLoadingId, setTrackingLoadingId] = useState<string | null>(null);
  const [trackingErrors, setTrackingErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingAddress, setSavingAddress] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);

  const selectSection = useCallback(
    (section: AccountSectionId) => {
      const next = new URLSearchParams(searchParams);
      if (section === "overview") {
        next.delete("tab");
      } else {
        next.set("tab", section);
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const fetchAccountData = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [profileRes, ordersRes] = await Promise.all([
        supabase.from("profiles").select("*").eq("user_id", user.id).maybeSingle(),
        supabase
          .from("orders")
          .select("*")
          .eq("user_id", user.id)
          .order("created_at", { ascending: false }),
      ]);

      if (profileRes.error && ordersRes.error) {
        setLoadError("Could not load your account details right now. Please try again.");
      } else {
        if (profileRes.error || ordersRes.error) {
          setLoadError("Some account details could not be loaded. Showing available information.");
        }
        if (profileRes.data) {
          setProfile({
            full_name: profileRes.data.full_name || "",
            phone: profileRes.data.phone || "",
            address: profileRes.data.address || "",
            city: profileRes.data.city || "",
            state: profileRes.data.state || "",
            pincode: profileRes.data.pincode || "",
            avatar_url: profileRes.data.avatar_url ?? null,
            created_at: profileRes.data.created_at ?? null,
          });
        }
        setOrders((ordersRes.data ?? []) as CustomerOrder[]);
      }
    } catch {
      setLoadError("Could not load your account details right now. Please try again.");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    void fetchAccountData();
  }, [fetchAccountData]);

  const handleSavePersonalInfo = async (
    values: ProfileFormValues
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!user) return { ok: false, error: "Please sign in again to save changes." };
    setSavingProfile(true);
    try {
      const { error } = await supabase
        .from("profiles")
        .update({
          full_name: values.full_name || null,
          phone: values.phone || null,
        })
        .eq("user_id", user.id);

      if (error) {
        toast({ title: "Could not update profile", description: error.message, variant: "destructive" });
        return { ok: false, error: error.message };
      }

      setProfile((prev) => ({
        ...prev,
        full_name: values.full_name,
        phone: values.phone,
      }));
      toast({ title: "Personal information saved" });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to update profile.";
      toast({ title: "Could not update profile", description: message, variant: "destructive" });
      return { ok: false, error: message };
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSaveAddress = async (
    values: AddressFormValues
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!user) return { ok: false, error: "Please sign in again to save changes." };
    setSavingAddress(true);
    try {
      const { error } = await supabase
        .from("profiles")
        .update({
          address: values.address || null,
          city: values.city || null,
          state: values.state || null,
          pincode: values.pincode || null,
        })
        .eq("user_id", user.id);

      if (error) {
        toast({ title: "Could not save address", description: error.message, variant: "destructive" });
        return { ok: false, error: error.message };
      }

      setProfile((prev) => ({
        ...prev,
        address: values.address,
        city: values.city,
        state: values.state,
        pincode: values.pincode,
      }));
      toast({ title: "Shipping address saved" });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unable to save shipping address.";
      toast({ title: "Could not save address", description: message, variant: "destructive" });
      return { ok: false, error: message };
    } finally {
      setSavingAddress(false);
    }
  };

  const handleRemoveAddress = async (): Promise<{ ok: boolean; error?: string }> => {
    return handleSaveAddress({ address: "", city: "", state: "", pincode: "" });
  };

  const loadTracking = async (orderId: string) => {
    setTrackingLoadingId(orderId);
    setTrackingErrors((prev) => {
      const next = { ...prev };
      delete next[orderId];
      return next;
    });
    try {
      const { data, error } = await supabase
        .from("order_tracking")
        .select("*")
        .eq("order_id", orderId)
        .order("created_at", { ascending: true });

      if (error) {
        setTrackingErrors((prev) => ({
          ...prev,
          [orderId]: "Unable to load tracking updates right now.",
        }));
        return;
      }
      setTrackingByOrder((prev) => ({
        ...prev,
        [orderId]: (data ?? []) as OrderTrackingEvent[],
      }));
    } catch {
      setTrackingErrors((prev) => ({
        ...prev,
        [orderId]: "Unable to load tracking updates right now.",
      }));
    } finally {
      setTrackingLoadingId((curr) => (curr === orderId ? null : curr));
    }
  };

  const handleToggleOrder = (orderId: string) => {
    if (selectedOrderId === orderId) {
      setSelectedOrderId(null);
      return;
    }
    setSelectedOrderId(orderId);
    if (!trackingByOrder[orderId]) {
      void loadTracking(orderId);
    }
  };

  const handleOpenOrderFromOverview = (orderId: string) => {
    selectSection("orders");
    setSelectedOrderId(orderId);
    if (!trackingByOrder[orderId]) {
      void loadTracking(orderId);
    }
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut();
      navigate("/");
    } finally {
      setSigningOut(false);
    }
  };

  const handleRevokeAllSessions = async () => {
    if (import.meta.env.MODE !== "staging" || revokingSessions) return;
    setRevokingSessions(true);
    try {
      const { error } = await revokeAllSessions();
      if (error) {
        toast({
          title: "Session Revocation Failed",
          description: error.message || "Unable to revoke all staging sessions.",
          variant: "destructive",
        });
        return;
      }

      toast({
        title: "All Staging Sessions Revoked",
        description: "All sessions for this staging account have been signed out. Please sign in again.",
      });
      navigate("/auth", { replace: true });
    } catch (err) {
      toast({
        title: "Session Revocation Failed",
        description: err instanceof Error ? err.message : "Unable to revoke all staging sessions.",
        variant: "destructive",
      });
    } finally {
      setRevokingSessions(false);
    }
  };

  if (loading) {
    return (
      <main className="w-full overflow-x-clip py-6 sm:py-8 md:py-10">
        <div className="container max-w-6xl space-y-6 px-3 sm:px-4">
          <div className="rounded-2xl border border-border/90 bg-card p-5 sm:p-6">
            <div className="flex items-center gap-4">
              <Skeleton className="h-14 w-14 rounded-full sm:h-16 sm:w-16" />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-6 w-48 max-w-full" />
                <Skeleton className="h-4 w-72 max-w-full" />
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-6 lg:flex-row">
            <Skeleton className="h-10 w-full rounded-lg lg:h-64 lg:w-60 lg:rounded-2xl" />
            <div className="flex-1 space-y-5">
              <Skeleton className="h-44 w-full rounded-2xl" />
              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <Skeleton className="h-44 w-full rounded-2xl" />
                <Skeleton className="h-44 w-full rounded-2xl" />
              </div>
            </div>
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="w-full overflow-x-clip py-6 sm:py-8 md:py-10">
      <div className="container max-w-6xl space-y-5 px-3 sm:space-y-6 sm:px-4">
        <AccountIdentityHeader
          profile={profile}
          email={user?.email}
          memberSince={profile.created_at || user?.created_at}
          onEditProfile={() => selectSection("profile")}
        />

        {loadError && (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{loadError}</span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void fetchAccountData()}
              className="h-8 w-fit shrink-0 text-foreground"
            >
              Retry
            </Button>
          </div>
        )}

        <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:gap-7">
          <AccountNavigation
            activeSection={activeSection}
            onSelectSection={selectSection}
            orderCount={orders.length}
            onSignOut={() => void handleSignOut()}
            signingOut={signingOut}
          />

          <div className="min-w-0 flex-1">
            {activeSection === "overview" && (
              <AccountOverview
                profile={profile}
                email={user?.email}
                orders={orders}
                onNavigateSection={selectSection}
                onOpenOrder={handleOpenOrderFromOverview}
              />
            )}

            {activeSection === "profile" && (
              <PersonalInfoSection
                initialValues={{ full_name: profile.full_name, phone: profile.phone }}
                email={user?.email}
                saving={savingProfile}
                onSave={handleSavePersonalInfo}
              />
            )}

            {activeSection === "address" && (
              <SavedAddressSection
                initialValues={{
                  address: profile.address,
                  city: profile.city,
                  state: profile.state,
                  pincode: profile.pincode,
                }}
                saving={savingAddress}
                onSave={handleSaveAddress}
                onRemove={handleRemoveAddress}
              />
            )}

            {activeSection === "orders" && (
              <OrdersSection
                orders={orders}
                selectedOrderId={selectedOrderId}
                trackingByOrder={trackingByOrder}
                trackingLoadingId={trackingLoadingId}
                trackingErrors={trackingErrors}
                onToggleOrder={handleToggleOrder}
                onRetryTracking={(id) => void loadTracking(id)}
              />
            )}

            {activeSection === "security" && (
              <SecuritySection
                email={user?.email}
                onSendPasswordReset={resetPassword}
                onSignOut={handleSignOut}
                signingOut={signingOut}
                isStagingMode={import.meta.env.MODE === "staging"}
                revokingSessions={revokingSessions}
                onRevokeAllSessions={() => void handleRevokeAllSessions()}
              />
            )}
          </div>
        </div>
      </div>
    </main>
  );
};

export default UserDashboard;
