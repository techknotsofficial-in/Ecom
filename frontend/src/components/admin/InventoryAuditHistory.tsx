import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { History, Loader2, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import TablePagination from "@/components/TablePagination";
import {
  formatSignedDelta,
  formatStockTransition,
  type AdjustmentType,
  type InventoryAuditLogEntry,
} from "@/lib/inventoryAdjustments";

const AUDIT_PAGE_SIZE = 10;

interface ProductFilterOption {
  id: string;
  name: string;
  slug: string;
}

interface InventoryAuditHistoryProps {
  refreshTrigger?: number;
  products?: ProductFilterOption[];
  selectedProductId?: string;
  onProductFilterChange?: (productId: string) => void;
}

const InventoryAuditHistory = ({
  refreshTrigger = 0,
  products = [],
  selectedProductId = "all",
  onProductFilterChange,
}: InventoryAuditHistoryProps) => {
  const [entries, setEntries] = useState<InventoryAuditLogEntry[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    setPage(1);
  }, [selectedProductId]);

  const fetchAuditLogs = useCallback(async (targetPage: number, productIdFilter: string) => {
    setLoading(true);
    setErrorMsg(null);

    try {
      let query = supabase
        .from("inventory_audit_log")
        .select(
          "id, product_id, product_slug, product_name, actor_id, actor_name, actor_email, adjustment_type, delta, previous_stock, new_stock, reason, created_at",
          { count: "exact" }
        );

      if (productIdFilter && productIdFilter !== "all") {
        query = query.eq("product_id", productIdFilter);
      }

      const from = (targetPage - 1) * AUDIT_PAGE_SIZE;
      const to = from + AUDIT_PAGE_SIZE - 1;

      const { data, count, error } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);

      if (error) {
        setErrorMsg("Unable to load inventory audit history. Please check permissions or try again.");
        setEntries([]);
        setTotalCount(0);
        return;
      }

      const normalized: InventoryAuditLogEntry[] = (data ?? []).map((row) => ({
        id: row.id,
        product_id: row.product_id,
        product_slug: row.product_slug,
        product_name: row.product_name,
        actor_id: row.actor_id,
        actor_name: row.actor_name,
        actor_email: row.actor_email,
        adjustment_type: (row.adjustment_type === "absolute" ? "absolute" : "relative") as AdjustmentType,
        delta: row.delta,
        previous_stock: row.previous_stock,
        new_stock: row.new_stock,
        reason: row.reason,
        created_at: row.created_at,
      }));

      setEntries(normalized);
      setTotalCount(count ?? 0);
    } catch {
      setErrorMsg("Unable to load inventory audit history right now.");
      setEntries([]);
      setTotalCount(0);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchAuditLogs(page, selectedProductId);
  }, [fetchAuditLogs, page, selectedProductId, refreshTrigger]);

  const totalPages = Math.max(1, Math.ceil(totalCount / AUDIT_PAGE_SIZE));

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex items-center gap-2">
          <History className="h-5 w-5 text-primary" />
          <div>
            <h2 className="font-heading text-lg font-semibold">Inventory Audit History</h2>
            <p className="text-xs text-muted-foreground">
              Read-only trail of manual administrator stock adjustments ({totalCount} total records)
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          {products.length > 0 && onProductFilterChange && (
            <div className="w-60 space-y-1">
              <Label htmlFor="audit-product-filter" className="text-xs text-muted-foreground">
                Filter by Product
              </Label>
              <Select value={selectedProductId} onValueChange={onProductFilterChange}>
                <SelectTrigger id="audit-product-filter" aria-label="Filter audit logs by product">
                  <SelectValue placeholder="All Products" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Products</SelectItem>
                  {products.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchAuditLogs(page, selectedProductId)}
            disabled={loading}
          >
            <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <span>{errorMsg}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchAuditLogs(page, selectedProductId)}
            disabled={loading}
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
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Timestamp</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Product</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Mode</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground">Delta</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground">Transition</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Actor</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Reason</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                  <div className="flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" />
                    <span>Loading audit history...</span>
                  </div>
                </td>
              </tr>
            ) : errorMsg ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                  Unable to load audit records. Use Retry above to try again.
                </td>
              </tr>
            ) : entries.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                  No inventory audit records found.
                </td>
              </tr>
            ) : (
              entries.map((entry) => {
                const actorDisplay = entry.actor_name || entry.actor_email || "Removed User";
                const showSecondaryEmail =
                  Boolean(entry.actor_name) &&
                  Boolean(entry.actor_email) &&
                  entry.actor_name !== entry.actor_email;

                return (
                  <tr key={entry.id} className="hover:bg-muted/30">
                    <td className="px-4 py-3 whitespace-nowrap text-xs text-muted-foreground">
                      {new Date(entry.created_at).toLocaleString("en-IN", {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <div>
                          <p className="font-medium">{entry.product_name}</p>
                          <p className="text-xs font-mono text-muted-foreground">{entry.product_slug}</p>
                        </div>
                        {entry.product_id === null && (
                          <Badge variant="secondary" className="text-xs">
                            Deleted Product
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <Badge variant="outline" className="text-xs">
                        {entry.adjustment_type === "relative" ? "Relative" : "Exact Count"}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap font-mono font-semibold">
                      <span className={entry.delta > 0 ? "text-primary" : "text-destructive"}>
                        {formatSignedDelta(entry.delta)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap font-mono text-xs">
                      {formatStockTransition(entry.previous_stock, entry.new_stock)}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <div className="flex items-center gap-2">
                        <div>
                          <p className="text-xs font-medium">{actorDisplay}</p>
                          {showSecondaryEmail && (
                            <p className="text-xs text-muted-foreground">{entry.actor_email}</p>
                          )}
                        </div>
                        {entry.actor_id === null && (
                          <Badge variant="secondary" className="text-xs">
                            Removed Account
                          </Badge>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 max-w-xs text-xs text-muted-foreground break-words">
                      {entry.reason}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {totalCount > AUDIT_PAGE_SIZE && (
        <TablePagination currentPage={page} totalPages={totalPages} onPageChange={setPage} />
      )}
    </div>
  );
};

export default InventoryAuditHistory;
