import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  Package,
  ShoppingBag,
  Users,
  IndianRupee,
  TrendingUp,
  Clock,
  AlertTriangle,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatINR } from "@/components/ProductCard";
import { motion } from "framer-motion";

interface RecentOrderRow {
  id: string;
  order_number: string;
  created_at: string;
  total: number | string;
  status: string;
}

interface Stats {
  totalProducts: number;
  totalOrders: number;
  totalUsers: number;
  totalRevenue: number;
  pendingOrders: number;
  recentOrders: RecentOrderRow[];
}

const StatCard = ({
  icon: Icon,
  label,
  value,
  color,
}: {
  icon: typeof Package;
  label: string;
  value: string;
  color: string;
}) => (
  <motion.div
    initial={{ opacity: 0, y: 10 }}
    animate={{ opacity: 1, y: 0 }}
    className="rounded-xl border border-border bg-card p-5"
  >
    <div className="flex items-center justify-between">
      <div>
        <p className="text-sm text-muted-foreground">{label}</p>
        <p className="mt-1 font-sans text-2xl font-semibold tabular-nums tracking-[-0.01em]">{value}</p>
      </div>
      <div className={`flex h-12 w-12 items-center justify-center rounded-xl ${color}`}>
        <Icon className="h-6 w-6" aria-hidden="true" />
      </div>
    </div>
  </motion.div>
);

const Dashboard = () => {
  const [stats, setStats] = useState<Stats>({
    totalProducts: 0,
    totalOrders: 0,
    totalUsers: 0,
    totalRevenue: 0,
    pendingOrders: 0,
    recentOrders: [],
  });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchStats = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      try {
        // Attempt to call RPC if present
        const { data: rpcData, error: rpcError } = await supabase.rpc("get_admin_dashboard_stats" as never);
        if (!rpcError && rpcData) {
          const res = rpcData as Record<string, unknown>;
          setStats({
            totalProducts: Number(res.totalProducts ?? 0),
            totalOrders: Number(res.totalOrders ?? 0),
            totalUsers: Number(res.totalUsers ?? 0),
            totalRevenue: Number(res.totalRevenue ?? 0),
            pendingOrders: Number(res.pendingOrders ?? 0),
            recentOrders: Array.isArray(res.recentOrders) ? (res.recentOrders as RecentOrderRow[]) : [],
          });
          return;
        }
      } catch {
        // RPC not available yet; proceed with optimized fallback queries
      }

      // Optimized fallback:
      // 1. Exact count head queries for products, total orders, users, and pending orders (0 row bytes)
      // 2. Filtered revenue query excluding cancelled and failed_stock orders
      // 3. Limit 5 for recent orders
      const [productsRes, ordersCountRes, usersRes, pendingRes, revenueRes, recentRes] = await Promise.all([
        supabase.from("products").select("id", { count: "exact", head: true }),
        supabase.from("orders").select("id", { count: "exact", head: true }),
        supabase.from("profiles").select("id", { count: "exact", head: true }),
        supabase.from("orders").select("id", { count: "exact", head: true }).eq("status", "pending"),
        supabase.from("orders").select("total").in("status", ["confirmed", "processing", "shipped", "delivered"]),
        supabase.from("orders").select("*").order("created_at", { ascending: false }).limit(5),
      ]);

      const queryError =
        productsRes.error ||
        ordersCountRes.error ||
        usersRes.error ||
        pendingRes.error ||
        revenueRes.error ||
        recentRes.error;

      if (queryError) {
        setLoadError("Unable to load dashboard statistics. Please try again.");
        return;
      }

      const totalRevenue = revenueRes.data?.reduce((sum, o) => sum + Number(o.total), 0) ?? 0;

      setStats({
        totalProducts: productsRes.count ?? 0,
        totalOrders: ordersCountRes.count ?? 0,
        totalUsers: usersRes.count ?? 0,
        totalRevenue,
        pendingOrders: pendingRes.count ?? 0,
        recentOrders: (recentRes.data ?? []) as RecentOrderRow[],
      });
    } catch {
      setLoadError("Unable to load dashboard statistics. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStats();
  }, [fetchStats]);

  if (loading) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center justify-center gap-2 py-20 text-muted-foreground"
      >
        <Loader2 className="h-5 w-5 animate-spin text-primary" aria-hidden="true" />
        <span>Loading dashboard...</span>
      </div>
    );
  }

  return (
    <div>
      <div className="mb-6">
        <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] sm:text-2xl">Dashboard</h1>
        <p className="text-sm text-muted-foreground">Overview of your Volkitz store</p>
      </div>

      {loadError ? (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-5 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Failed to load dashboard data</p>
              <p className="mt-0.5 text-xs text-destructive/90">{loadError}</p>
            </div>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => void fetchStats()} className="shrink-0">
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard icon={IndianRupee} label="Total Revenue" value={formatINR(stats.totalRevenue)} color="bg-primary/10 text-[hsl(var(--primary-dark))]" />
            <StatCard icon={ShoppingBag} label="Total Orders" value={String(stats.totalOrders)} color="bg-amber-500/15 text-amber-800 dark:text-amber-300" />
            <StatCard icon={Package} label="Products" value={String(stats.totalProducts)} color="bg-primary/10 text-[hsl(var(--primary-dark))]" />
            <StatCard icon={Users} label="Users" value={String(stats.totalUsers)} color="bg-muted text-muted-foreground" />
          </div>

          <div className="mt-8 grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Pending Orders */}
            <div className="rounded-xl border border-border bg-card p-5">
              <div className="mb-4 flex items-center gap-2">
                <Clock className="h-5 w-5 text-amber-700 dark:text-amber-400" aria-hidden="true" />
                <h2 className="font-heading text-base font-semibold">Pending Orders</h2>
                <span className="ml-auto rounded-full bg-amber-500/15 px-3 py-0.5 text-sm font-medium text-amber-800 dark:text-amber-300">
                  {stats.pendingOrders}
                </span>
              </div>
              <p className="text-sm text-muted-foreground">
                {stats.pendingOrders === 0
                  ? "No pending orders — all caught up!"
                  : `${stats.pendingOrders} order(s) awaiting processing.`}
              </p>
            </div>

            {/* Recent Orders */}
            <div className="rounded-xl border border-border bg-card p-5">
              <div className="mb-4 flex items-center gap-2">
                <TrendingUp className="h-5 w-5 text-primary" aria-hidden="true" />
                <h2 className="font-heading text-base font-semibold">Recent Orders</h2>
              </div>
              {stats.recentOrders.length === 0 ? (
                <p className="text-sm text-muted-foreground">No orders yet.</p>
              ) : (
                <div className="space-y-3">
                  {stats.recentOrders.map((order) => (
                    <div key={order.id} className="flex items-center justify-between rounded-lg bg-muted/50 px-3 py-2">
                      <div>
                        <p className="text-sm font-medium">{order.order_number}</p>
                        <p className="text-xs text-muted-foreground">
                          {new Date(order.created_at).toLocaleDateString("en-IN")}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-sm font-semibold tabular-nums">{formatINR(Number(order.total))}</p>
                        <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
                          order.status === "delivered" ? "bg-primary/10 text-[hsl(var(--primary-dark))]" :
                          order.status === "pending" ? "bg-amber-500/15 text-amber-800 dark:text-amber-300" :
                          "bg-muted text-muted-foreground"
                        }`}>
                          {order.status}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};

export default Dashboard;
