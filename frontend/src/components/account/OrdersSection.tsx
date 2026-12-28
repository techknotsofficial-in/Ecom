import { Link } from "react-router-dom";
import { ShoppingBag, MapPin, ChevronDown, ChevronUp, Loader2, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatINR } from "@/components/ProductCard";
import {
  formatOrderDate,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_STYLES,
  PAYMENT_STATE_LABELS,
  PAYMENT_STATE_STYLES,
  parseShippingAddress,
  type CustomerOrder,
  type OrderTrackingEvent,
} from "./types";

interface OrdersSectionProps {
  orders: CustomerOrder[];
  selectedOrderId: string | null;
  trackingByOrder: Record<string, OrderTrackingEvent[]>;
  trackingLoadingId: string | null;
  trackingErrors: Record<string, string>;
  onToggleOrder: (orderId: string) => void;
  onRetryTracking: (orderId: string) => void;
}

const OrdersSection = ({
  orders,
  selectedOrderId,
  trackingByOrder,
  trackingLoadingId,
  trackingErrors,
  onToggleOrder,
  onRetryTracking,
}: OrdersSectionProps) => {
  return (
    <section aria-labelledby="orders-section-heading" className="space-y-4">
      <div className="rounded-2xl border border-border/90 bg-card px-5 py-4 shadow-sm sm:px-6">
        <h2 id="orders-section-heading" className="font-heading text-lg font-bold text-foreground">
          Order History
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Review your placed orders, pricing breakdown, delivery address snapshot, and shipment tracking updates.
        </p>
      </div>

      {orders.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border bg-card px-6 py-12 text-center shadow-sm">
          <ShoppingBag className="mb-3 h-10 w-10 text-muted-foreground/45" aria-hidden="true" />
          <p className="text-base font-semibold text-foreground">No orders yet</p>
          <p className="mt-1 max-w-sm text-sm text-muted-foreground leading-relaxed">
            Once you place an order, its status and tracking timeline will appear here.
          </p>
          <Button asChild size="sm" className="mt-5 h-10">
            <Link to="/products">Start Shopping</Link>
          </Button>
        </div>
      ) : (
        <div className="space-y-3.5">
          {orders.map((order) => {
            const isExpanded = selectedOrderId === order.id;
            const trackingEvents = trackingByOrder[order.id] ?? [];
            const isLoadingTracking = trackingLoadingId === order.id;
            const trackingError = trackingErrors[order.id];
            const shippingSnapshot = parseShippingAddress(order.shipping_address);
            const hasDiscount = Number(order.discount ?? 0) > 0;
            const hasShipping = order.shipping !== null && order.shipping !== undefined;

            return (
              <article
                key={order.id}
                className="overflow-hidden rounded-2xl border border-border/90 bg-card shadow-sm"
              >
                <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
                  <div className="min-w-0 flex-1">
                    <p className="font-heading text-sm font-bold font-mono text-foreground break-all sm:text-base">
                      {order.order_number}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums sm:text-sm">
                      Placed on {formatOrderDate(order.created_at)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                    <span
                      aria-label={`Order status: ${ORDER_STATUS_LABELS[order.status] || order.status}`}
                      className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                        ORDER_STATUS_STYLES[order.status] || "bg-muted text-muted-foreground"
                      }`}
                    >
                      {ORDER_STATUS_LABELS[order.status] || order.status}
                    </span>
                    {order.payment_state && PAYMENT_STATE_LABELS[order.payment_state] && (
                      <span
                        aria-label={`Payment status: ${PAYMENT_STATE_LABELS[order.payment_state]}`}
                        className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                          PAYMENT_STATE_STYLES[order.payment_state] || "bg-muted text-muted-foreground"
                        }`}
                      >
                        {PAYMENT_STATE_LABELS[order.payment_state]}
                      </span>
                    )}
                    <p className="font-heading text-base font-bold tabular-nums text-foreground">
                      {formatINR(Number(order.total))}
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between border-t border-border/70 px-4 py-2 sm:px-5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => onToggleOrder(order.id)}
                    aria-expanded={isExpanded}
                    aria-controls={`order-details-${order.id}`}
                    className="h-8 gap-1.5 px-2 text-xs font-medium text-[hsl(var(--primary-dark))] hover:bg-primary/10"
                  >
                    <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{isExpanded ? "Hide Details & Tracking" : "View Details & Tracking"}</span>
                    {isExpanded ? (
                      <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </Button>
                </div>

                {isExpanded && (
                  <div
                    id={`order-details-${order.id}`}
                    className="grid grid-cols-1 gap-5 border-t border-border/70 bg-muted/25 p-4 sm:p-5 md:grid-cols-2"
                  >
                    {/* Pricing & Shipping Snapshot */}
                    <div className="space-y-4">
                      <div>
                        <h3 className="text-xs font-semibold text-foreground">Order Summary</h3>
                        <dl className="mt-2 space-y-1.5 text-xs sm:text-sm">
                          <div className="flex items-center justify-between gap-2">
                            <dt className="text-muted-foreground">Subtotal</dt>
                            <dd className="font-medium tabular-nums text-foreground">
                              {formatINR(Number(order.subtotal))}
                            </dd>
                          </div>
                          {hasDiscount && (
                            <div className="flex items-center justify-between gap-2">
                              <dt className="text-muted-foreground">
                                Discount{order.coupon_code ? ` (${order.coupon_code})` : ""}
                              </dt>
                              <dd className="font-medium tabular-nums text-[hsl(var(--primary-dark))]">
                                -{formatINR(Number(order.discount))}
                              </dd>
                            </div>
                          )}
                          {hasShipping && (
                            <div className="flex items-center justify-between gap-2">
                              <dt className="text-muted-foreground">Shipping</dt>
                              <dd className="font-medium tabular-nums text-foreground">
                                {Number(order.shipping) === 0 ? "Free" : formatINR(Number(order.shipping))}
                              </dd>
                            </div>
                          )}
                          <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-1.5 font-semibold">
                            <dt className="text-foreground">Total</dt>
                            <dd className="tabular-nums text-foreground">
                              {formatINR(Number(order.total))}
                            </dd>
                          </div>
                          {order.payment_state && PAYMENT_STATE_LABELS[order.payment_state] && (
                            <div className="flex items-center justify-between gap-2 pt-1">
                              <dt className="text-muted-foreground">Payment Status</dt>
                              <dd className="font-medium text-foreground">
                                {PAYMENT_STATE_LABELS[order.payment_state]}
                              </dd>
                            </div>
                          )}
                          {order.payment_state === "cod_collected" && order.cod_collected_at && (
                            <div className="flex items-center justify-between gap-2">
                              <dt className="text-muted-foreground">Cash Collected</dt>
                              <dd className="tabular-nums text-foreground">
                                {formatOrderDate(order.cod_collected_at)}
                              </dd>
                            </div>
                          )}
                        </dl>
                      </div>

                      {shippingSnapshot && (
                        <div>
                          <h3 className="text-xs font-semibold text-foreground">Delivery Address</h3>
                          <div className="mt-1.5 space-y-0.5 text-xs text-muted-foreground sm:text-sm">
                            {shippingSnapshot.full_name && (
                              <p className="font-medium text-foreground">{shippingSnapshot.full_name}</p>
                            )}
                            {(shippingSnapshot.address_line || shippingSnapshot.address) && (
                              <p className="break-words">
                                {shippingSnapshot.address_line || shippingSnapshot.address}
                              </p>
                            )}
                            <p>
                              {[shippingSnapshot.city, shippingSnapshot.state].filter(Boolean).join(", ")}
                              {shippingSnapshot.pincode ? ` — ${shippingSnapshot.pincode}` : ""}
                            </p>
                            {shippingSnapshot.phone && (
                              <p className="tabular-nums">{shippingSnapshot.phone}</p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Tracking Timeline */}
                    <div>
                      <h3 className="text-xs font-semibold text-foreground">Tracking Updates</h3>
                      <div className="mt-2.5">
                        {isLoadingTracking ? (
                          <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                            <span>Loading tracking updates...</span>
                          </div>
                        ) : trackingError ? (
                          <div className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                            <div className="flex items-start gap-2">
                              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              <span>{trackingError}</span>
                            </div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => onRetryTracking(order.id)}
                              className="h-7 text-xs text-foreground"
                            >
                              Retry
                            </Button>
                          </div>
                        ) : trackingEvents.length === 0 ? (
                          <p className="text-xs text-muted-foreground leading-relaxed sm:text-sm">
                            No tracking updates have been posted for this order yet.
                          </p>
                        ) : (
                          <ol className="space-y-3">
                            {trackingEvents.map((event, idx) => {
                              const isLatest = idx === trackingEvents.length - 1;
                              return (
                                <li key={event.id} className="flex gap-3">
                                  <div className="flex flex-col items-center pt-1">
                                    <div
                                      aria-hidden="true"
                                      className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                                        isLatest ? "bg-primary ring-4 ring-primary/15" : "bg-border"
                                      }`}
                                    />
                                    {!isLatest && <div aria-hidden="true" className="mt-1 w-px flex-1 bg-border" />}
                                  </div>
                                  <div className="min-w-0 pb-1">
                                    <p className="text-sm font-semibold capitalize text-foreground">
                                      {event.status}
                                    </p>
                                    {event.description && (
                                      <p className="text-xs text-muted-foreground leading-relaxed">
                                        {event.description}
                                      </p>
                                    )}
                                    {event.tracking_id && (
                                      <p className="mt-0.5 text-xs font-mono text-[hsl(var(--primary-dark))] break-all">
                                        Tracking ID: {event.tracking_id}
                                      </p>
                                    )}
                                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                                      {new Date(event.created_at).toLocaleString("en-IN")}
                                    </p>
                                  </div>
                                </li>
                              );
                            })}
                          </ol>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
};

export default OrdersSection;
