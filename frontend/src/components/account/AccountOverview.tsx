import { Link } from "react-router-dom";
import { MapPin, ShoppingBag, User, ChevronRight, Package } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatINR } from "@/components/ProductCard";
import {
  formatOrderDate,
  hasSavedAddress,
  ORDER_STATUS_STYLES,
  type AccountSectionId,
  type CustomerOrder,
  type ProfileData,
} from "./types";

interface AccountOverviewProps {
  profile: ProfileData;
  email?: string | null;
  orders: CustomerOrder[];
  onNavigateSection: (section: AccountSectionId) => void;
  onOpenOrder: (orderId: string) => void;
}

const AccountOverview = ({
  profile,
  email,
  orders,
  onNavigateSection,
  onOpenOrder,
}: AccountOverviewProps) => {
  const recentOrders = orders.slice(0, 3);
  const addressPresent = hasSavedAddress(profile);

  return (
    <div className="space-y-6">
      {/* Recent Orders */}
      <section aria-labelledby="overview-orders-heading" className="rounded-2xl border border-border/90 bg-card shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <ShoppingBag className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2 id="overview-orders-heading" className="font-heading text-base font-bold text-foreground sm:text-lg">
              Recent Orders
            </h2>
          </div>
          {orders.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onNavigateSection("orders")}
              className="h-10 gap-1 text-xs font-medium text-[hsl(var(--primary-dark))] hover:bg-primary/10"
            >
              <span>View all orders</span>
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          )}
        </div>

        <div className="p-5">
          {recentOrders.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/25 px-4 py-8 text-center">
              <Package className="mb-3 h-9 w-9 text-muted-foreground/50" aria-hidden="true" />
              <p className="text-sm font-semibold text-foreground">No orders placed yet</p>
              <p className="mt-1 max-w-sm text-xs text-muted-foreground leading-relaxed">
                Explore microcontrollers, sensors, and IoT starter kits to start your first project order.
              </p>
              <Button asChild size="sm" className="mt-4 h-10">
                <Link to="/products">Browse Products</Link>
              </Button>
            </div>
          ) : (
            <ul className="divide-y divide-border/70">
              {recentOrders.map((order) => (
                <li key={order.id} className="flex flex-col gap-2 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-heading text-sm font-bold font-mono text-foreground break-all">
                      {order.order_number}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      Placed {formatOrderDate(order.created_at)}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5 sm:justify-end">
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${
                        ORDER_STATUS_STYLES[order.status] || "bg-muted text-muted-foreground"
                      }`}
                    >
                      {order.status}
                    </span>
                    <span className="font-heading text-sm font-bold tabular-nums text-foreground">
                      {formatINR(Number(order.total))}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onOpenOrder(order.id)}
                      className="h-10 text-xs"
                    >
                      View details
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {/* Contact & Shipping Summary Grid */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        <section
          aria-labelledby="overview-profile-heading"
          className="flex flex-col justify-between rounded-2xl border border-border/90 bg-card p-5 shadow-sm"
        >
          <div>
            <div className="flex items-center gap-2.5">
              <User className="h-4 w-4 text-primary" aria-hidden="true" />
              <h2 id="overview-profile-heading" className="font-heading text-base font-bold text-foreground">
                Personal Information
              </h2>
            </div>
            <dl className="mt-4 space-y-2.5 text-sm">
              <div>
                <dt className="text-xs text-muted-foreground">Full name</dt>
                <dd className="font-medium text-foreground break-words">
                  {profile.full_name.trim() || "Not added yet"}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Email</dt>
                <dd className="font-medium text-foreground break-all">{email || "—"}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted-foreground">Phone number</dt>
                <dd className="font-medium tabular-nums text-foreground">
                  {profile.phone.trim() || "Not added yet"}
                </dd>
              </div>
            </dl>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onNavigateSection("profile")}
            className="mt-5 h-10 w-fit"
          >
            Edit personal info
          </Button>
        </section>

        <section
          aria-labelledby="overview-address-heading"
          className="flex flex-col justify-between rounded-2xl border border-border/90 bg-card p-5 shadow-sm"
        >
          <div>
            <div className="flex items-center gap-2.5">
              <MapPin className="h-4 w-4 text-primary" aria-hidden="true" />
              <h2 id="overview-address-heading" className="font-heading text-base font-bold text-foreground">
                Saved Shipping Address
              </h2>
            </div>

            {addressPresent ? (
              <div className="mt-4 space-y-1 text-sm text-foreground">
                {profile.address.trim() && (
                  <p className="font-medium leading-relaxed break-words">{profile.address.trim()}</p>
                )}
                <p className="text-muted-foreground">
                  {[profile.city.trim(), profile.state.trim()].filter(Boolean).join(", ")}
                  {profile.pincode.trim() ? (
                    <span className="tabular-nums">
                      {profile.city.trim() || profile.state.trim() ? " — " : ""}
                      {profile.pincode.trim()}
                    </span>
                  ) : null}
                </p>
                <p className="pt-2 text-xs text-muted-foreground">
                  Used automatically to prefill checkout.
                </p>
              </div>
            ) : (
              <p className="mt-4 text-sm text-muted-foreground leading-relaxed">
                No shipping address saved yet. Add your delivery address to prefill checkout faster.
              </p>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onNavigateSection("address")}
            className="mt-5 h-10 w-fit"
          >
            {addressPresent ? "Manage address" : "Add shipping address"}
          </Button>
        </section>
      </div>
    </div>
  );
};

export default AccountOverview;
