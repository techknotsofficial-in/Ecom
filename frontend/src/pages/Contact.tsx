import PageShell from "@/components/PageShell";
import {
  Mail,
  Phone,
  MapPin,
  Clock,
  AlertCircle,
  HelpCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Link } from "react-router-dom";

const Contact = () => {
  return (
    <PageShell
      badge="Customer & Technical Support"
      title="Contact Us"
      description="Have questions about component compatibility, order status, or need help with a hardware project? Our team is ready to assist."
      category="Company"
    >
      <div className="grid gap-8 lg:grid-cols-3">
        {/* Contact Information Cards */}
        <div className="space-y-4 lg:col-span-1">
          <div className="p-5 rounded-xl border border-border/70 bg-card">
            <div className="flex items-center gap-3 mb-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <Mail className="h-5 w-5" />
              </div>
              <h3 className="font-heading text-sm font-semibold text-foreground">
                Email Support
              </h3>
            </div>
            <p className="text-xs text-muted-foreground mb-3">
              For general questions, order tracking, and component specs:
            </p>
            <a
              href="mailto:support@volkitz.in"
              className="text-sm font-medium text-primary hover:underline break-all"
            >
              support@volkitz.in
            </a>
            <p className="text-[11px] text-muted-foreground mt-1">
              Typical response time: Within 24 business hours.
            </p>
          </div>

          <div className="p-5 rounded-xl border border-border/70 bg-card">
            <div className="flex items-center gap-3 mb-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <Phone className="h-5 w-5" />
              </div>
              <h3 className="font-heading text-sm font-semibold text-foreground">
                Phone Support
              </h3>
            </div>
            <p className="text-xs text-muted-foreground mb-3">
              Direct assistance during working hours:
            </p>
            <a
              href="tel:+919176747268"
              className="text-sm font-medium text-primary hover:underline"
            >
              +91 9176747268
            </a>
          </div>

          <div className="p-5 rounded-xl border border-border/70 bg-card">
            <div className="flex items-center gap-3 mb-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <Clock className="h-5 w-5" />
              </div>
              <h3 className="font-heading text-sm font-semibold text-foreground">
                Working Hours
              </h3>
            </div>
            <p className="text-xs text-foreground font-medium">
              Monday – Saturday
            </p>
            <p className="text-xs text-muted-foreground">
              9:00 AM – 6:00 PM IST
            </p>
            <p className="text-[11px] text-muted-foreground mt-2">
              Closed on Sundays and National Holidays.
            </p>
          </div>

          <div className="p-5 rounded-xl border border-border/70 bg-card">
            <div className="flex items-center gap-3 mb-2">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <MapPin className="h-5 w-5" />
              </div>
              <h3 className="font-heading text-sm font-semibold text-foreground">
                Location & Dispatch Hub
              </h3>
            </div>
            <p className="text-xs text-foreground font-medium">
              Chennai, Tamil Nadu, India
            </p>
            <p className="text-[11px] text-muted-foreground mt-2 leading-relaxed">
              All orders are dispatched from our central hub via Shiprocket courier partners pan-India.
            </p>
          </div>
        </div>

        {/* Direct Support Channels */}
        <div className="lg:col-span-2">
          <div className="p-6 sm:p-8 rounded-2xl border border-border/70 bg-card shadow-sm space-y-6">
            <div>
              <h2 className="text-lg sm:text-xl font-heading font-bold text-foreground mb-1">
                Direct Support Channels
              </h2>
              <p className="text-xs sm:text-sm text-muted-foreground">
                Online contact form submissions are currently unavailable. Reach our technical and order support team directly using the verified channels below.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="p-4 rounded-xl border border-border/70 bg-muted/20 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <Mail className="h-4 w-4 text-primary shrink-0" />
                    Email Support
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Best for order inquiries, technical specifications, DOA replacement photos, and college or institutional bulk quotes.
                  </p>
                </div>
                <Button asChild size="sm" className="w-full sm:w-auto gap-2">
                  <a href="mailto:support@volkitz.in">
                    <Mail className="h-4 w-4" />
                    Email support@volkitz.in
                  </a>
                </Button>
              </div>

              <div className="p-4 rounded-xl border border-border/70 bg-muted/20 flex flex-col justify-between gap-3">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <Phone className="h-4 w-4 text-primary shrink-0" />
                    Phone Support
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    Call during support hours (Mon – Sat, 9:00 AM – 6:00 PM IST). Have your order number ready if inquiring about an existing order.
                  </p>
                </div>
                <Button asChild variant="outline" size="sm" className="w-full sm:w-auto gap-2">
                  <a href="tel:+919176747268">
                    <Phone className="h-4 w-4" />
                    Call +91 91767 47268
                  </a>
                </Button>
              </div>
            </div>

            <div className="p-4 rounded-xl border border-border/60 bg-background/60 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs text-muted-foreground">
                <HelpCircle className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                <span>
                  Looking for shipping timelines, return policies, or order tracking answers? Check our self-service guides first.
                </span>
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                <Button asChild variant="ghost" size="sm">
                  <Link to="/help">Help Center</Link>
                </Button>
                <Button asChild variant="ghost" size="sm">
                  <Link to="/faqs">FAQs</Link>
                </Button>
              </div>
            </div>

            {/* Confirmation & Transparency Notice */}
            <div className="mt-8 pt-4 border-t border-border/60 flex items-start gap-2.5 text-xs text-muted-foreground">
              <AlertCircle className="h-4 w-4 text-primary shrink-0 mt-0.5" />
              <div>
                <strong className="text-foreground font-medium">Business Details Notice: </strong>
                Registered GSTIN and commercial invoice credentials are provided upon order completion or on request for educational/institutional bulk procurement. Physical warehouse visits are by prior appointment only.
              </div>
            </div>
          </div>
        </div>
      </div>
    </PageShell>
  );
};

export default Contact;
