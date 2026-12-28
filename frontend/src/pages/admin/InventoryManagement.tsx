import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import {
  AlertTriangle,
  Boxes,
  CheckCircle2,
  History,
  Info,
  Loader2,
  Lock,
  PackageX,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import TablePagination from "@/components/TablePagination";
import StockAdjustmentDialog, {
  type StockAdjustmentTargetProduct,
} from "@/components/admin/StockAdjustmentDialog";
import InventoryAuditHistory from "@/components/admin/InventoryAuditHistory";
import {
  checkUncertainStorageAvailable,
  clearPersistedUncertainAdjustment,
  formatSignedDelta,
  persistUncertainAdjustment,
  restoreUncertainAdjustment,
  type AdjustProductStockResult,
  type UncertainStockAdjustmentRecord,
} from "@/lib/inventoryAdjustments";
import { PRODUCT_IMAGE_PLACEHOLDER, handleProductImageError } from "@/lib/imageFallback";

/**
 * Frontend-configurable low-stock threshold.
 * public.products does not define a per-product threshold column.
 */
export const DEFAULT_LOW_STOCK_THRESHOLD = 10;
const PAGE_SIZE = 15;

interface InventoryProductRow {
  id: string;
  name: string;
  slug: string;
  category_id: string | null;
  stock: number;
  is_active: boolean | null;
  image_url: string | null;
}

interface CategoryOption {
  id: string;
  name: string;
  slug: string;
}

type StockSortOption = "stock_asc" | "stock_desc" | "name_asc";

async function fetchAllInventoryProducts(): Promise<InventoryProductRow[]> {
  const pageSize = 1000;
  const rows: InventoryProductRow[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("products")
      .select("id, name, slug, category_id, stock, is_active, image_url")
      .order("stock", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) {
      throw new Error(error.message);
    }

    const batch = (data ?? []) as InventoryProductRow[];
    rows.push(...batch);
    if (batch.length < pageSize) break;
    from += pageSize;
  }

  return rows;
}

const InventoryManagement = () => {
  const queryClient = useQueryClient();
  const { user, loading: authLoading, isAdmin, isSuperAdmin } = useAuth();
  const hasAdminAccess = !authLoading && Boolean(user?.id) && (isAdmin || isSuperAdmin);
  const actorUserId = hasAdminAccess ? user!.id : null;

  const [products, setProducts] = useState<InventoryProductRow[]>([]);
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<"levels" | "history">("levels");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [sortBy, setSortBy] = useState<StockSortOption>("stock_asc");
  const [lowStockOnly, setLowStockOnly] = useState(false);
  const [lowStockThreshold, setLowStockThreshold] = useState<number>(DEFAULT_LOW_STOCK_THRESHOLD);
  const [page, setPage] = useState(1);

  const [adjustingProduct, setAdjustingProduct] = useState<StockAdjustmentTargetProduct | null>(null);
  const [adjustDialogOpen, setAdjustDialogOpen] = useState(false);
  const [uncertainRecord, setUncertainRecord] = useState<UncertainStockAdjustmentRecord | null>(null);
  const [uncertainRecordExpired, setUncertainRecordExpired] = useState(false);
  const [uncertainStorageError, setUncertainStorageError] = useState<string | null>(null);
  const [uncertainStorageWarning, setUncertainStorageWarning] = useState<string | null>(null);
  const [expiredUncertainNotice, setExpiredUncertainNotice] = useState<string | null>(null);
  const [auditRefreshTrigger, setAuditRefreshTrigger] = useState(0);
  const [auditProductFilter, setAuditProductFilter] = useState("all");

  const isMountedRef = useRef(true);
  const actorUserIdRef = useRef<string | null>(actorUserId);
  const prevActorRef = useRef<string | null>(actorUserId);
  const sessionGenRef = useRef(0);
  const loadSeqRef = useRef(0);
  const lastLoadedActorRef = useRef<string | null | undefined>(undefined);

  if (prevActorRef.current !== actorUserId) {
    prevActorRef.current = actorUserId;
    actorUserIdRef.current = actorUserId;
    sessionGenRef.current += 1;
  }

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      sessionGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    // Re-scope pending uncertain adjustments cleanly whenever auth status or actor changes.
    setUncertainRecord(null);
    setUncertainRecordExpired(false);
    setUncertainStorageError(null);
    setUncertainStorageWarning(null);
    setExpiredUncertainNotice(null);
    setAdjustDialogOpen(false);
    setAdjustingProduct(null);

    if (authLoading) {
      setUncertainStorageError(
        "Verifying administrator authentication before enabling stock adjustments."
      );
      return;
    }

    if (!user?.id) {
      setUncertainStorageError(
        "Authenticated administrator session is required before managing inventory adjustments."
      );
      return;
    }

    if (!isAdmin && !isSuperAdmin) {
      setUncertainStorageError(
        "Administrator privileges are required to perform inventory stock adjustments."
      );
      return;
    }

    const restored = restoreUncertainAdjustment(actorUserId);
    if (restored.status === "restored" || restored.status === "expired") {
      setUncertainRecord(restored.record);
      setUncertainRecordExpired(restored.status === "expired");
      if (restored.status === "expired") {
        setExpiredUncertainNotice(restored.message);
      }
      setAdjustingProduct(restored.record.product);
      setAdjustDialogOpen(true);
      return;
    }

    if (restored.status === "error") {
      setUncertainStorageError(restored.message);
      return;
    }

    if (!checkUncertainStorageAvailable()) {
      setUncertainStorageError(
        "Browser session storage is unavailable; stock adjustments are locked to protect against unrecoverable retries."
      );
    }
  }, [authLoading, user?.id, isAdmin, isSuperAdmin, actorUserId]);

  const handleUncertainRecordChange = useCallback(
    (nextRecord: UncertainStockAdjustmentRecord | null) => {
      const expectedGen = sessionGenRef.current;
      if (!isMountedRef.current || actorUserIdRef.current !== actorUserId || sessionGenRef.current !== expectedGen) {
        return;
      }

      setUncertainRecord(nextRecord);
      if (!nextRecord) {
        setUncertainRecordExpired(false);
      }
      if (!actorUserId) return;

      if (nextRecord) {
        const persisted = persistUncertainAdjustment(nextRecord);
        setUncertainStorageWarning("message" in persisted ? persisted.message : null);
      } else {
        clearPersistedUncertainAdjustment(actorUserId);
        setUncertainStorageWarning(null);
        setExpiredUncertainNotice(null);
      }
    },
    [actorUserId]
  );

  const loadInventory = useCallback(async () => {
    const reqSeq = ++loadSeqRef.current;
    const reqSessionGen = sessionGenRef.current;
    const reqActor = actorUserIdRef.current;
    const isLatestLoad = () =>
      isMountedRef.current &&
      loadSeqRef.current === reqSeq &&
      sessionGenRef.current === reqSessionGen &&
      actorUserIdRef.current === reqActor;

    setLoading(true);
    setLoadError(null);
    try {
      const [inventoryRows, catRes] = await Promise.all([
        fetchAllInventoryProducts(),
        supabase.from("categories").select("id, name, slug").order("name", { ascending: true }),
      ]);
      if (!isLatestLoad()) return;
      if (catRes.error) {
        throw new Error(catRes.error.message);
      }
      setProducts(inventoryRows);
      setCategories((catRes.data ?? []) as CategoryOption[]);
    } catch (err: unknown) {
      if (!isLatestLoad()) return;
      setLoadError(err instanceof Error ? err.message : "Failed to load inventory.");
    } finally {
      if (isLatestLoad()) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (lastLoadedActorRef.current === actorUserId) {
      return;
    }
    lastLoadedActorRef.current = actorUserId;
    void loadInventory();
  }, [actorUserId, loadInventory]);

  const categoryNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cat of categories) {
      map.set(cat.id, cat.name);
    }
    return map;
  }, [categories]);

  const summary = useMemo(() => {
    let totalUnits = 0;
    let outOfStockCount = 0;
    let lowStockCount = 0;

    for (const p of products) {
      totalUnits += p.stock;
      if (p.stock <= 0) {
        outOfStockCount += 1;
      } else if (p.stock <= lowStockThreshold) {
        lowStockCount += 1;
      }
    }

    return {
      totalProducts: products.length,
      totalUnits,
      outOfStockCount,
      lowStockCount,
    };
  }, [products, lowStockThreshold]);

  const filteredProducts = useMemo(() => {
    const query = search.trim().toLowerCase();

    const filtered = products.filter((p) => {
      if (categoryFilter !== "all" && p.category_id !== categoryFilter) {
        return false;
      }
      if (lowStockOnly && p.stock > lowStockThreshold) {
        return false;
      }
      if (query && !p.name.toLowerCase().includes(query) && !p.slug.toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });

    filtered.sort((a, b) => {
      if (sortBy === "stock_asc") return a.stock - b.stock || a.name.localeCompare(b.name);
      if (sortBy === "stock_desc") return b.stock - a.stock || a.name.localeCompare(b.name);
      return a.name.localeCompare(b.name);
    });

    return filtered;
  }, [products, search, categoryFilter, lowStockOnly, lowStockThreshold, sortBy]);

  useEffect(() => {
    setPage(1);
  }, [search, categoryFilter, lowStockOnly, lowStockThreshold, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredProducts.length / PAGE_SIZE));
  const paginatedProducts = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filteredProducts.slice(start, start + PAGE_SIZE);
  }, [filteredProducts, page]);

  const handleOpenAdjustDialog = (product: InventoryProductRow) => {
    if (!hasAdminAccess || uncertainStorageError || !actorUserId) {
      return;
    }
    if (uncertainRecord) {
      setAdjustingProduct(uncertainRecord.product);
      setAdjustDialogOpen(true);
      return;
    }
    setAdjustingProduct({
      id: product.id,
      name: product.name,
      slug: product.slug,
      stock: product.stock,
    });
    setAdjustDialogOpen(true);
  };

  const handleAdjustmentSuccess = useCallback(
    async (result: AdjustProductStockResult) => {
      if (!result.modified) {
        return;
      }

      const capturedActor = actorUserIdRef.current;
      const capturedGen = sessionGenRef.current;
      await loadInventory();
      if (
        !isMountedRef.current ||
        actorUserIdRef.current !== capturedActor ||
        sessionGenRef.current !== capturedGen
      ) {
        return;
      }
      setAuditRefreshTrigger((prev) => prev + 1);
      await queryClient.invalidateQueries({ queryKey: ["products"] });
    },
    [loadInventory, queryClient]
  );

  const handleStaleStockDetected = useCallback(
    async (productId: string, latestStock: number) => {
      const capturedActor = actorUserIdRef.current;
      const capturedGen = sessionGenRef.current;
      setProducts((prev) =>
        prev.map((item) => (item.id === productId ? { ...item, stock: latestStock } : item))
      );
      await loadInventory();
      if (
        !isMountedRef.current ||
        actorUserIdRef.current !== capturedActor ||
        sessionGenRef.current !== capturedGen
      ) {
        return;
      }
    },
    [loadInventory]
  );

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] sm:text-2xl">Inventory Management</h1>
        <p className="text-muted-foreground">
          Stock visibility, transactional adjustments, and audit trail across {summary.totalProducts} products
        </p>
      </div>

      {/* Overview KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Total Products</p>
              <p className="mt-1 font-sans text-2xl font-semibold tabular-nums">{summary.totalProducts}</p>
            </div>
            <Boxes className="h-6 w-6 text-primary" />
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Total Units in Stock</p>
              <p className="mt-1 font-sans text-2xl font-semibold tabular-nums">{summary.totalUnits}</p>
            </div>
            <CheckCircle2 className="h-6 w-6 text-primary" />
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Low Stock (1–{lowStockThreshold})</p>
              <p className="mt-1 font-sans text-2xl font-semibold tabular-nums text-amber-700 dark:text-amber-400">
                {summary.lowStockCount}
              </p>
            </div>
            <AlertTriangle className="h-6 w-6 text-amber-500" />
          </div>
        </div>
        <div className="rounded-xl border border-border bg-card p-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs text-muted-foreground">Out of Stock (0)</p>
              <p className="mt-1 font-sans text-2xl font-semibold tabular-nums text-destructive">
                {summary.outOfStockCount}
              </p>
            </div>
            <PackageX className="h-6 w-6 text-destructive" />
          </div>
        </div>
      </div>

      {/* Transactional Concurrency Safeguard Notice */}
      <div className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/40 p-3.5 text-xs text-muted-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <p>
          Manual adjustments run atomically via row-locked database transactions and record immutable audit entries, preventing overwrites during concurrent customer checkouts. Low-stock alerts use a configurable frontend threshold (default {DEFAULT_LOW_STOCK_THRESHOLD} units).
        </p>
      </div>

      {uncertainStorageError && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-destructive/50 bg-destructive/10 p-4 text-xs text-destructive"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-1">
            <p className="font-semibold">Stock Adjustments Locked</p>
            <p>{uncertainStorageError}</p>
          </div>
        </div>
      )}

      {expiredUncertainNotice && !uncertainRecord && (
        <div className="flex items-start gap-2.5 rounded-xl border border-border bg-muted/40 p-3.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <p>{expiredUncertainNotice}</p>
        </div>
      )}

      {uncertainRecord && (
        <div
          role="alert"
          className="flex flex-col gap-3 rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 text-xs text-amber-900 dark:text-amber-200 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <Lock className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-1">
              <p className="font-semibold">
                {uncertainRecordExpired
                  ? "Expired Unconfirmed Adjustment — Reconciliation Required"
                  : "Unconfirmed Stock Adjustment Pending"}
              </p>
              <p>
                Pending request for <span className="font-semibold">{uncertainRecord.product.name}</span> (
                <span className="font-mono">{uncertainRecord.product.slug}</span>,{" "}
                {uncertainRecord.request.payload.p_adjustment_type === "relative"
                  ? `delta ${formatSignedDelta(uncertainRecord.request.payload.p_quantity)}`
                  : `target ${uncertainRecord.request.payload.p_quantity}`}
                , started <span className="font-mono">{new Date(uncertainRecord.createdAt).toLocaleString()}</span>) using key{" "}
                <span className="font-mono">{uncertainRecord.request.key}</span>. Other product adjustments are locked until this request resolves.
              </p>
              {uncertainRecordExpired && (
                <p className="font-medium">
                  More than 24 hours elapsed without confirmation; the original outcome remains unknown. Verify Audit History or retry using the original key before adjusting any stock.
                </p>
              )}
              {uncertainStorageWarning && (
                <p className="font-medium text-amber-800 dark:text-amber-300">{uncertainStorageWarning}</p>
              )}
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              setAdjustingProduct(uncertainRecord.product);
              setAdjustDialogOpen(true);
            }}
          >
            Resume & Retry Request
          </Button>
        </div>
      )}

      <Tabs
        value={activeTab}
        onValueChange={(val) => setActiveTab(val === "history" ? "history" : "levels")}
        className="space-y-4"
      >
        <TabsList>
          <TabsTrigger value="levels" className="gap-1.5">
            <Boxes className="h-4 w-4" />
            Stock Levels
          </TabsTrigger>
          <TabsTrigger value="history" className="gap-1.5">
            <History className="h-4 w-4" />
            Audit History
          </TabsTrigger>
        </TabsList>

        <TabsContent value="levels" className="space-y-4 pt-1">
          {/* Filters & Controls */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-12 md:items-end">
            <div className="md:col-span-4 space-y-1.5">
              <Label htmlFor="inventory-search" className="text-xs text-muted-foreground">
                Search Name or Slug
              </Label>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="inventory-search"
                  placeholder="Search by product name or slug..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pl-10"
                />
              </div>
            </div>

            <div className="md:col-span-3 space-y-1.5">
              <Label htmlFor="inventory-category-filter" className="text-xs text-muted-foreground">
                Category
              </Label>
              <Select value={categoryFilter} onValueChange={setCategoryFilter}>
                <SelectTrigger id="inventory-category-filter">
                  <SelectValue placeholder="All Categories" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Categories</SelectItem>
                  {categories.map((cat) => (
                    <SelectItem key={cat.id} value={cat.id}>
                      {cat.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="md:col-span-2 space-y-1.5">
              <Label htmlFor="inventory-sort-by" className="text-xs text-muted-foreground">
                Sort By
              </Label>
              <Select value={sortBy} onValueChange={(v) => setSortBy(v as StockSortOption)}>
                <SelectTrigger id="inventory-sort-by">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="stock_asc">Stock: Low to High</SelectItem>
                  <SelectItem value="stock_desc">Stock: High to Low</SelectItem>
                  <SelectItem value="name_asc">Name: A to Z</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="md:col-span-1 space-y-1.5">
              <Label htmlFor="low-stock-threshold" className="text-xs text-muted-foreground">
                Threshold
              </Label>
              <Input
                id="low-stock-threshold"
                type="number"
                min={1}
                max={10000}
                value={lowStockThreshold}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  setLowStockThreshold(Number.isFinite(parsed) && parsed >= 1 ? parsed : 1);
                }}
              />
            </div>

            <div className="md:col-span-2 flex items-center gap-2 pb-2">
              <Switch id="low-stock-only" checked={lowStockOnly} onCheckedChange={setLowStockOnly} />
              <Label htmlFor="low-stock-only" className="text-xs cursor-pointer">
                Low-stock only (≤ {lowStockThreshold})
              </Label>
            </div>
          </div>

          {loadError && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
            >
              <span>{loadError}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadInventory()}
                disabled={loading}
                className="shrink-0"
              >
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Retry
              </Button>
            </div>
          )}

          {/* Inventory Table */}
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr className="whitespace-nowrap">
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Product</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Category</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Catalog Status</th>
                  <th className="px-4 py-3 text-right font-medium text-muted-foreground">Current Stock</th>
                  <th className="px-4 py-3 text-left font-medium text-muted-foreground">Stock Health</th>
                  <th className="px-4 py-3 text-right font-medium text-muted-foreground">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {loading ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                      <div className="flex items-center justify-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin text-primary" />
                        <span>Loading inventory...</span>
                      </div>
                    </td>
                  </tr>
                ) : loadError && products.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                      Unable to load inventory records. Use Retry above to try again.
                    </td>
                  </tr>
                ) : paginatedProducts.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                      No matching inventory records found.
                    </td>
                  </tr>
                ) : (
                  paginatedProducts.map((product) => {
                    const isOut = product.stock <= 0;
                    const isLow = product.stock > 0 && product.stock <= lowStockThreshold;
                    const categoryName = product.category_id
                      ? categoryNameById.get(product.category_id) ?? "Uncategorized"
                      : "Uncategorized";

                    return (
                      <tr key={product.id} className="hover:bg-muted/30 whitespace-nowrap">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <img
                              src={product.image_url || PRODUCT_IMAGE_PLACEHOLDER}
                              alt={product.name}
                              onError={handleProductImageError}
                              className="h-9 w-9 shrink-0 rounded-lg border border-border object-cover bg-muted/30"
                            />
                            <div>
                              <p className="font-medium">{product.name}</p>
                              <p className="text-xs font-mono text-muted-foreground">{product.slug}</p>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">{categoryName}</td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                              product.is_active
                                ? "bg-primary/10 text-[hsl(var(--primary-dark))]"
                                : "bg-muted text-muted-foreground"
                            }`}
                          >
                            {product.is_active ? "Active" : "Draft"}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-semibold">{product.stock}</td>
                        <td className="px-4 py-3">
                          {isOut ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-destructive/15 px-2.5 py-0.5 text-xs font-semibold text-destructive">
                              Out of Stock
                            </span>
                          ) : isLow ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
                              Low Stock
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-[hsl(var(--primary-dark))]">
                              In Stock
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              aria-label={`Adjust stock for ${product.name}`}
                              disabled={
                                !hasAdminAccess ||
                                Boolean(uncertainStorageError) ||
                                !actorUserId ||
                                (Boolean(uncertainRecord) && uncertainRecord.product.id !== product.id)
                              }
                              onClick={() => handleOpenAdjustDialog(product)}
                            >
                              <SlidersHorizontal className="mr-1.5 h-3.5 w-3.5" />
                              Adjust Stock
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              aria-label={`View audit history for ${product.name}`}
                              onClick={() => {
                                setAuditProductFilter(product.id);
                                setActiveTab("history");
                              }}
                            >
                              <History className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {filteredProducts.length > PAGE_SIZE && (
            <TablePagination currentPage={page} totalPages={totalPages} onPageChange={setPage} />
          )}
        </TabsContent>

        <TabsContent value="history" className="pt-1">
          <InventoryAuditHistory
            refreshTrigger={auditRefreshTrigger}
            products={products}
            selectedProductId={auditProductFilter}
            onProductFilterChange={setAuditProductFilter}
          />
        </TabsContent>
      </Tabs>

      <StockAdjustmentDialog
        open={adjustDialogOpen}
        onOpenChange={setAdjustDialogOpen}
        product={adjustingProduct}
        onAdjustmentSuccess={handleAdjustmentSuccess}
        onStaleStockDetected={handleStaleStockDetected}
        actorUserId={actorUserId}
        uncertainRecord={uncertainRecord}
        onUncertainRecordChange={handleUncertainRecordChange}
        persistenceError={uncertainStorageError}
        isUncertainExpired={uncertainRecordExpired}
      />
    </div>
  );
};

export default InventoryManagement;
