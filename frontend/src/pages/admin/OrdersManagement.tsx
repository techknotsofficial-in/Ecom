import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { formatINR } from "@/components/ProductCard";
import {
  ORDER_STATUS_LABELS,
  ORDER_STATUS_STYLES,
  PAYMENT_STATE_LABELS,
  PAYMENT_STATE_STYLES,
} from "@/components/account/types";
import { Eye, Search, Loader2, AlertTriangle, RefreshCw, Banknote, Ban } from "lucide-react";
import TablePagination from "@/components/TablePagination";

const rawBackendUrl = import.meta.env.VITE_BACKEND_URL || "";
const BACKEND_URL = rawBackendUrl.endsWith("/") ? rawBackendUrl.slice(0, -1) : rawBackendUrl;

const PAGE_SIZE = 10;
const statusOptions = [
  "pending",
  "payment_review",
  "processing",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
  "failed_stock",
  "failed_coupon",
  "failed_order_items",
];
const forwardStatusOptions = ["confirmed", "shipped", "delivered"] as const;

interface OrderRow {
  id: string;
  order_number: string;
  created_at: string;
  total: number | string;
  status: string;
  payment_state?: string | null;
  cod_collected_at?: string | null;
  cod_collection_reference?: string | null;
  cod_collected_by_actor_ref?: string | null;
  coupon_code?: string | null;
}

interface OrderItemRow {
  id: string;
  product_name: string;
  quantity: number;
  total: number | string;
}

function getAllowedForwardTargets(status: string): string[] {
  if (status === "processing") return ["confirmed", "shipped"];
  if (status === "confirmed") return ["shipped"];
  if (status === "shipped") return ["delivered"];
  return [];
}

function canCancelOrder(status: string): boolean {
  return status === "pending" || status === "processing" || status === "confirmed";
}

function parseApiError(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object" && "message" in payload) {
    const msg = (payload as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return fallback;
}

const OrdersManagement = () => {
  const { toast } = useToast();
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [selectedOrder, setSelectedOrder] = useState<OrderRow | null>(null);
  const [orderItems, setOrderItems] = useState<OrderItemRow[]>([]);
  const [itemsLoading, setItemsLoading] = useState(false);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [trackingId, setTrackingId] = useState("");
  const [updatingStatus, setUpdatingStatus] = useState(false);
  const [updatingTargetStatus, setUpdatingTargetStatus] = useState<string | null>(null);
  const [codCollectedAtDelivery, setCodCollectedAtDelivery] = useState(false);
  const [collectionRef, setCollectionRef] = useState("");
  const [collectionNotes, setCollectionNotes] = useState("");
  const [recordingCollection, setRecordingCollection] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancelRestock, setCancelRestock] = useState(false);
  const [cancelNote, setCancelNote] = useState("");

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(handler);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, statusFilter]);

  const fetchOrders = useCallback(async (targetPage = page, s = debouncedSearch, status = statusFilter) => {
    setLoading(true);
    setLoadError(null);
    try {
      let query = supabase.from("orders").select("*", { count: "exact" });
      if (status !== "all") {
        query = query.eq("status", status);
      }
      if (s.trim()) {
        query = query.ilike("order_number", `%${s.trim()}%`);
      }
      const from = (targetPage - 1) * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;
      const { data, count, error } = await query
        .order("created_at", { ascending: false })
        .range(from, to);

      if (error) {
        setLoadError("Unable to load orders. Please try again.");
        setOrders([]);
        setTotalCount(0);
        return;
      }

      setOrders((data as OrderRow[]) ?? []);
      setTotalCount(count ?? 0);
    } catch {
      setLoadError("Unable to load orders. Please check your connection and try again.");
      setOrders([]);
      setTotalCount(0);
    } finally {
      setLoading(false);
    }
  }, [page, debouncedSearch, statusFilter]);

  useEffect(() => {
    void fetchOrders(page, debouncedSearch, statusFilter);
  }, [fetchOrders, page, debouncedSearch, statusFilter]);

  const loadOrderItems = useCallback(async (orderId: string) => {
    setItemsLoading(true);
    setItemsError(null);
    try {
      const { data, error } = await supabase.from("order_items").select("*").eq("order_id", orderId);
      if (error) {
        setItemsError("Unable to load order items. Please try again.");
        setOrderItems([]);
        return;
      }
      setOrderItems((data as OrderItemRow[]) ?? []);
    } catch {
      setItemsError("Unable to load order items. Please try again.");
      setOrderItems([]);
    } finally {
      setItemsLoading(false);
    }
  }, []);

  const openOrder = async (order: OrderRow) => {
    setSelectedOrder(order);
    setTrackingId("");
    setCodCollectedAtDelivery(false);
    setCollectionRef(order.cod_collection_reference || "");
    setCollectionNotes("");
    setCancelRestock(false);
    setCancelNote("");
    await loadOrderItems(order.id);
  };

  const callAdminOrderApi = async (path: string, body: Record<string, unknown>) => {
    if (!BACKEND_URL) {
      throw new Error("Backend API URL is not configured for guarded order transitions.");
    }
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) {
      throw new Error("Your sign-in session has expired. Please sign in again.");
    }
    const response = await fetch(`${BACKEND_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify(body),
    });
    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }
    if (!response.ok || !payload?.success) {
      throw new Error(parseApiError(payload, "Order update failed. Please try again."));
    }
    return payload;
  };

  const updateStatus = async (
    orderId: string,
    newStatus: string,
    options?: { restockItems?: boolean | null; description?: string | null; codCashCollected?: boolean }
  ) => {
    setUpdatingStatus(true);
    setUpdatingTargetStatus(newStatus);
    try {
      const payload = await callAdminOrderApi(`/admin/orders/${orderId}/transition`, {
        targetStatus: newStatus,
        trackingId: trackingId.trim() || null,
        description: options?.description || null,
        restockItems: options?.restockItems ?? null,
        codCashCollected: Boolean(options?.codCashCollected),
      });

      toast({
        title: newStatus === "cancelled" ? "Order cancelled" : "Status updated",
        description:
          newStatus === "cancelled" && payload.restocked
            ? "Inventory restocked and audit trail recorded."
            : options?.codCashCollected
            ? "Order marked delivered and COD cash collected."
            : undefined,
      });
      setCancelDialogOpen(false);
      void fetchOrders(page, debouncedSearch, statusFilter);
      if (selectedOrder?.id === orderId) {
        setSelectedOrder({
          ...selectedOrder,
          status: String(payload.order_status || newStatus),
          payment_state: typeof payload.payment_state === "string" ? payload.payment_state : selectedOrder.payment_state,
          cod_collected_at:
            options?.codCashCollected && typeof payload.cod_collected_at === "string"
              ? payload.cod_collected_at
              : options?.codCashCollected
              ? new Date().toISOString()
              : selectedOrder.cod_collected_at,
        });
      }
    } catch (err) {
      toast({
        title: "Order update blocked",
        description: err instanceof Error ? err.message : "Unable to update order status.",
        variant: "destructive",
      });
    } finally {
      setUpdatingStatus(false);
      setUpdatingTargetStatus(null);
    }
  };

  const handleRecordCodCollected = async () => {
    if (!selectedOrder || recordingCollection) return;
    const trimmedRef = collectionRef.trim();
    if (trimmedRef.length > 128) {
      toast({
        title: "Invalid reference",
        description: "Collection reference must be 128 characters or fewer.",
        variant: "destructive",
      });
      return;
    }
    setRecordingCollection(true);
    try {
      const payload = await callAdminOrderApi(`/admin/orders/${selectedOrder.id}/cod-collected`, {
        collectionReference: trimmedRef || null,
        notes: collectionNotes.trim() || null,
      });
      toast({
        title: payload.idempotent_replay ? "Already recorded" : "COD cash collected",
        description: "Payment status updated to completed without altering delivery status.",
      });
      void fetchOrders(page, debouncedSearch, statusFilter);
      setSelectedOrder({
        ...selectedOrder,
        payment_state: "cod_collected",
        cod_collected_at:
          typeof payload.cod_collected_at === "string"
            ? payload.cod_collected_at
            : selectedOrder.cod_collected_at || new Date().toISOString(),
        cod_collection_reference:
          typeof payload.cod_collection_reference === "string"
            ? payload.cod_collection_reference
            : trimmedRef || selectedOrder.cod_collection_reference,
      });
      setCollectionNotes("");
    } catch (err) {
      toast({
        title: "Collection update failed",
        description: err instanceof Error ? err.message : "Unable to record COD cash collection.",
        variant: "destructive",
      });
    } finally {
      setRecordingCollection(false);
    }
  };

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);

  return (
    <div>
      <div className="mb-6 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] sm:text-2xl">Orders</h1>
          <p className="text-muted-foreground">{loadError ? "Unable to load count" : `${totalCount} total orders`}</p>
        </div>
      </div>

      <div className="mb-4 flex flex-col gap-3 sm:flex-row">
        <div className="relative max-w-sm flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            id="orders-search"
            aria-label="Search orders by order number"
            placeholder="Search by order number..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-10"
          />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger aria-label="Filter orders by status" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Status</SelectItem>
            {statusOptions.map((s) => (
              <SelectItem key={s} value={s}>{ORDER_STATUS_LABELS[s] || s}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {loadError && (
        <div
          role="alert"
          className="mb-4 flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Failed to load orders</p>
              <p className="mt-0.5 text-xs text-destructive/90">{loadError}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchOrders(page, debouncedSearch, statusFilter)}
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
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Order #</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Date</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Total</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Fulfillment</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Payment</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {loading ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                  <div role="status" aria-live="polite" className="flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                    <span>Loading orders...</span>
                  </div>
                </td>
              </tr>
            ) : loadError ? (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                  Unable to load orders. Use Retry above to try again.
                </td>
              </tr>
            ) : orders.map((o) => (
              <tr key={o.id} className="hover:bg-muted/30 whitespace-nowrap">
                <td className="px-4 py-3 font-medium font-mono">{o.order_number}</td>
                <td className="px-4 py-3 text-muted-foreground">{new Date(o.created_at).toLocaleDateString("en-IN")}</td>
                <td className="px-4 py-3 font-medium tabular-nums">{formatINR(Number(o.total))}</td>
                <td className="px-4 py-3">
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${ORDER_STATUS_STYLES[o.status] || "bg-muted text-muted-foreground"}`}>
                    {ORDER_STATUS_LABELS[o.status] || o.status}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${PAYMENT_STATE_STYLES[o.payment_state || ""] || "bg-muted text-muted-foreground"}`}>
                    {PAYMENT_STATE_LABELS[o.payment_state || ""] || o.payment_state || "—"}
                  </span>
                </td>
                <td className="px-4 py-3 text-right">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`View order ${o.order_number}`}
                    onClick={() => void openOrder(o)}
                  >
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </td>
              </tr>
            ))}
            {!loading && !loadError && orders.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">No orders found.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <TablePagination
        currentPage={page}
        totalPages={totalPages}
        onPageChange={setPage}
      />

      {/* Order detail dialog */}
      <Dialog open={!!selectedOrder} onOpenChange={() => setSelectedOrder(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Order {selectedOrder?.order_number}</DialogTitle>
            <DialogDescription>
              Review order line items and update fulfillment status or tracking details.
            </DialogDescription>
          </DialogHeader>
          {selectedOrder && (
            <div className="space-y-4 pt-2">
              <div className="grid grid-cols-2 gap-4 text-sm">
                <div>
                  <p className="text-muted-foreground">Fulfillment Status</p>
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium mt-1 ${ORDER_STATUS_STYLES[selectedOrder.status] || "bg-muted text-muted-foreground"}`}>
                    {ORDER_STATUS_LABELS[selectedOrder.status] || selectedOrder.status}
                  </span>
                </div>
                <div>
                  <p className="text-muted-foreground">Payment Status</p>
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium mt-1 ${PAYMENT_STATE_STYLES[selectedOrder.payment_state || ""] || "bg-muted text-muted-foreground"}`}>
                    {PAYMENT_STATE_LABELS[selectedOrder.payment_state || ""] || selectedOrder.payment_state || "—"}
                  </span>
                </div>
                <div>
                  <p className="text-muted-foreground">Total</p>
                  <p className="font-bold tabular-nums">{formatINR(Number(selectedOrder.total))}</p>
                </div>
                <div>
                  <p className="text-muted-foreground">Date</p>
                  <p className="tabular-nums">{new Date(selectedOrder.created_at).toLocaleString("en-IN")}</p>
                </div>
                {selectedOrder.cod_collected_at && (
                  <div className="col-span-2 rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs">
                    <p className="font-semibold text-[hsl(var(--primary-dark))]">COD Cash Collected</p>
                    <p className="mt-0.5 tabular-nums text-foreground">
                      {new Date(selectedOrder.cod_collected_at).toLocaleString("en-IN")}
                    </p>
                    {selectedOrder.cod_collection_reference && (
                      <p className="mt-0.5 font-mono text-muted-foreground break-all">
                        Ref: {selectedOrder.cod_collection_reference}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Items */}
              <div>
                <h3 className="mb-2 font-heading text-sm font-bold">Items</h3>
                {itemsLoading ? (
                  <div role="status" className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                    <span>Loading order items...</span>
                  </div>
                ) : itemsError ? (
                  <div
                    role="alert"
                    className="flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    <span>{itemsError}</span>
                    <Button type="button" variant="outline" size="sm" onClick={() => void loadOrderItems(selectedOrder.id)}>
                      Retry
                    </Button>
                  </div>
                ) : orderItems.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No items recorded for this order.</p>
                ) : (
                  <div className="space-y-2">
                    {orderItems.map((item) => (
                      <div key={item.id} className="flex items-center justify-between rounded-lg bg-muted/50 px-3 py-2">
                        <div>
                          <p className="text-sm font-medium">{item.product_name}</p>
                          <p className="text-xs text-muted-foreground">Qty: {item.quantity}</p>
                        </div>
                        <p className="text-sm font-bold">{formatINR(Number(item.total))}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Update Status */}
              <div className="space-y-3 rounded-xl border border-border p-4">
                <h3 className="font-heading text-sm font-bold">Fulfillment Actions</h3>
                {selectedOrder.status === "payment_review" && (
                  <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                    This order is in payment review and must be resolved through payment recovery before fulfillment.
                  </p>
                )}
                {selectedOrder.status === "shipped" && selectedOrder.payment_state === "cod_pending" && (
                  <div className="flex items-start gap-2 rounded-lg bg-muted/50 px-3 py-2">
                    <Checkbox
                      id="cod-collected-at-delivery"
                      checked={codCollectedAtDelivery}
                      onCheckedChange={(checked) => setCodCollectedAtDelivery(checked === true)}
                    />
                    <Label htmlFor="cod-collected-at-delivery" className="text-xs leading-relaxed cursor-pointer">
                      Cash was collected at delivery (marks payment completed immediately; leave unchecked if courier remits later).
                    </Label>
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="order-tracking-id">Tracking ID (optional)</Label>
                  <Input
                    id="order-tracking-id"
                    value={trackingId}
                    onChange={(e) => setTrackingId(e.target.value)}
                    placeholder="AWB / Tracking number"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {forwardStatusOptions.map((s) => {
                    const allowed = getAllowedForwardTargets(selectedOrder.status).includes(s);
                    return (
                      <Button
                        key={s}
                        type="button"
                        variant={selectedOrder.status === s ? "default" : "outline"}
                        size="sm"
                        className="h-10 capitalize"
                        disabled={updatingStatus || !allowed}
                        aria-busy={updatingStatus && updatingTargetStatus === s}
                        onClick={() =>
                          void updateStatus(selectedOrder.id, s, {
                            codCashCollected: s === "delivered" && codCollectedAtDelivery,
                          })
                        }
                      >
                        {updatingStatus && updatingTargetStatus === s ? (
                          <Loader2 className="mr-1.5 h-3 w-3 animate-spin" aria-hidden="true" />
                        ) : null}
                        Mark {s}
                      </Button>
                    );
                  })}
                  {canCancelOrder(selectedOrder.status) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-10 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
                      disabled={updatingStatus}
                      onClick={() => setCancelDialogOpen(true)}
                    >
                      <Ban className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                      Cancel Order
                    </Button>
                  )}
                </div>
                {(selectedOrder.status === "shipped" || selectedOrder.status === "delivered") && (
                  <p className="text-xs text-muted-foreground">
                    Shipped and delivered orders cannot be cancelled automatically. Follow physical RTO verification or the return policy.
                  </p>
                )}
              </div>

              {/* Standalone COD Cash Collection */}
              {selectedOrder.status === "delivered" && selectedOrder.payment_state === "cod_pending" && (
                <div className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-4">
                  <div className="flex items-center gap-2">
                    <Banknote className="h-4 w-4 text-[hsl(var(--primary-dark))]" aria-hidden="true" />
                    <h3 className="font-heading text-sm font-bold">Record COD Cash Collection</h3>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Delivery stays unchanged. Recording collection updates payment status to completed and logs an audit entry.
                  </p>
                  <div className="space-y-2">
                    <Label htmlFor="cod-collection-ref">Collection / Remittance Reference (optional)</Label>
                    <Input
                      id="cod-collection-ref"
                      value={collectionRef}
                      onChange={(e) => setCollectionRef(e.target.value)}
                      maxLength={128}
                      placeholder="Courier remittance or receipt ID"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="cod-collection-notes">Notes (optional)</Label>
                    <Textarea
                      id="cod-collection-notes"
                      value={collectionNotes}
                      onChange={(e) => setCollectionNotes(e.target.value)}
                      maxLength={500}
                      rows={2}
                      placeholder="Optional cash collection note"
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    className="h-10"
                    disabled={recordingCollection}
                    aria-busy={recordingCollection}
                    onClick={() => void handleRecordCodCollected()}
                  >
                    {recordingCollection && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                    Record Cash Collected
                  </Button>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={cancelDialogOpen} onOpenChange={(open) => !updatingStatus && setCancelDialogOpen(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel order {selectedOrder?.order_number}?</AlertDialogTitle>
            <AlertDialogDescription>
              This transitions the order to Cancelled (voided for unpaid COD). For processed orders, choose explicitly whether deducted inventory should be restocked. Orders with missing or deleted products fail closed and require manual inventory handling.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {selectedOrder && selectedOrder.status !== "pending" && (
            <div className="space-y-3 py-1">
              <div className="flex items-start gap-2">
                <Checkbox
                  id="cancel-restock-items"
                  checked={cancelRestock}
                  onCheckedChange={(checked) => setCancelRestock(checked === true)}
                />
                <Label htmlFor="cancel-restock-items" className="text-sm leading-snug cursor-pointer">
                  Restock deducted items back into inventory
                </Label>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cancel-reason-note">Cancellation note (optional)</Label>
                <Input
                  id="cancel-reason-note"
                  value={cancelNote}
                  onChange={(e) => setCancelNote(e.target.value)}
                  placeholder="Reason for cancellation"
                />
              </div>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={updatingStatus}>Keep Order</AlertDialogCancel>
            <AlertDialogAction
              disabled={updatingStatus || !selectedOrder}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                if (!selectedOrder) return;
                void updateStatus(selectedOrder.id, "cancelled", {
                  restockItems: selectedOrder.status === "pending" ? null : cancelRestock,
                  description: cancelNote.trim() || null,
                });
              }}
            >
              {updatingStatus && updatingTargetStatus === "cancelled" && (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              )}
              Confirm Cancellation
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default OrdersManagement;
