import { Link } from "react-router-dom";
import {
  Zap,
  Mail,
  Phone,
  MapPin,
  Clock,
  ShieldCheck,
  Truck,
  RotateCcw,
  CreditCard,
  ChevronRight,
} from "lucide-react";

const footerSections = {
  company: [
    { label: "About Us", to: "/about" },
    { label: "Our Mission", to: "/about#mission" },
    { label: "Contact Us", to: "/contact" },
    { label: "Careers", to: "/careers" },
  ],
  support: [
    { label: "Help Center", to: "/help" },
    { label: "FAQs", to: "/faqs" },
    { label: "Shipping & Delivery", to: "/shipping" },
    { label: "Returns & Refunds", to: "/returns" },
    { label: "Warranty Information", to: "/warranty" },
    { label: "Contact Support", to: "/contact" },
  ],
  shopping: [
    { label: "All Products", to: "/products" },
    { label: "Development Boards", to: "/products?category=development-boards" },
    { label: "Sensors & Modules", to: "/products?category=sensors-acuators" },
    { label: "IoT Kits & Robotics", to: "/products?category=kits" },
    { label: "Courses & Tutorials", to: "/products?category=courses" },
  ],
  policies: [
    { label: "Privacy Policy", to: "/privacy" },
    { label: "Terms & Conditions", to: "/terms" },
    { label: "Shipping Policy", to: "/shipping" },
    { label: "Cancellation & Refund Policy", to: "/refund-policy" },
  ],
};

const Footer = () => {
  return (
    <footer className="border-t border-border bg-card text-card-foreground">
      {/* Trust & Highlights Strip */}
      <div className="border-b border-border/70 bg-muted/35">
        <div className="container px-3 sm:px-4 py-5 sm:py-6">
          <div className="grid grid-cols-1 min-[420px]:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-6">
            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <Truck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-snug text-foreground">Free Shipping</p>
                <p className="text-xs leading-snug text-muted-foreground">On orders of ₹999 and above</p>
              </div>
            </div>

            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <ShieldCheck className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-snug text-foreground">100% Genuine</p>
                <p className="text-xs leading-snug text-muted-foreground">Verified maker components</p>
              </div>
            </div>

            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <RotateCcw className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-snug text-foreground">7-Day Replacement</p>
                <p className="text-xs leading-snug text-muted-foreground">For DOA &amp; transit damages</p>
              </div>
            </div>

            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                <CreditCard className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-snug text-foreground">Secure Checkout</p>
                <p className="text-xs leading-snug text-muted-foreground">UPI, Cards &amp; COD</p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Main Footer Links & Company Details */}
      <div className="container px-3 sm:px-4 py-10 sm:py-12">
        <div className="grid gap-8 sm:gap-10 grid-cols-1 sm:grid-cols-2 lg:grid-cols-5">
          {/* Brand & Contact Column */}
          <div className="sm:col-span-2 lg:col-span-2">
            <Link
              to="/"
              className="mb-4 inline-flex items-center gap-2 group rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm group-hover:scale-105 transition-transform">
                <Zap className="h-5 w-5" aria-hidden="true" />
              </div>
              <span className="font-heading text-xl font-bold tracking-tight text-foreground">
                Vol<span className="text-primary">kitz</span>
              </span>
            </Link>
            <p className="mb-5 text-sm text-muted-foreground leading-relaxed max-w-sm">
              India's trusted maker store for genuine IoT components, sensors, microcontrollers, development boards, and robotics. Empowering students, developers, and educators.
            </p>

            <div className="space-y-2.5 text-sm text-muted-foreground">
              <div className="flex items-center gap-2.5">
                <Mail className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <a
                  href="mailto:support@volkitz.in"
                  className="hover:text-primary transition-colors break-all"
                >
                  support@volkitz.in
                </a>
              </div>
              <div className="flex items-center gap-2.5">
                <Phone className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <a
                  href="tel:+919176747268"
                  className="hover:text-primary transition-colors"
                >
                  +91 9176747268
                </a>
              </div>
              <div className="flex items-center gap-2.5">
                <Clock className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <span>Mon – Sat: 9:00 AM – 6:00 PM IST</span>
              </div>
              <div className="flex items-center gap-2.5">
                <MapPin className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <span>Chennai, Tamil Nadu, India</span>
              </div>
            </div>
          </div>

          {/* Quick Links Column: Shopping */}
          <div>
            <h2 className="mb-3.5 font-heading text-sm font-semibold text-foreground">
              Shopping
            </h2>
            <ul className="space-y-2 text-sm">
              {footerSections.shopping.map((item) => (
                <li key={item.label}>
                  <Link
                    to={item.to}
                    className="text-muted-foreground hover:text-primary transition-colors inline-flex items-center gap-1 group rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-primary -ml-4 group-hover:ml-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {/* Customer Support Column */}
          <div>
            <h2 className="mb-3.5 font-heading text-sm font-semibold text-foreground">
              Customer Support
            </h2>
            <ul className="space-y-2 text-sm">
              {footerSections.support.map((item) => (
                <li key={item.label}>
                  <Link
                    to={item.to}
                    className="text-muted-foreground hover:text-primary transition-colors inline-flex items-center gap-1 group rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-primary -ml-4 group-hover:ml-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>

          {/* Company & Policies Column */}
          <div>
            <h2 className="mb-3.5 font-heading text-sm font-semibold text-foreground">
              Company &amp; Policies
            </h2>
            <ul className="space-y-2 text-sm">
              {footerSections.company.map((item) => (
                <li key={item.label}>
                  <Link
                    to={item.to}
                    className="text-muted-foreground hover:text-primary transition-colors inline-flex items-center gap-1 group rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-primary -ml-4 group-hover:ml-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </Link>
                </li>
              ))}
              <li aria-hidden="true" className="py-1">
                <div className="border-t border-border/60" />
              </li>
              {footerSections.policies.map((item) => (
                <li key={item.label}>
                  <Link
                    to={item.to}
                    className="text-muted-foreground hover:text-primary transition-colors inline-flex items-center gap-1 group rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ChevronRight className="h-3 w-3 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity text-primary -ml-4 group-hover:ml-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </div>

        {/* Bottom Bar: Copyright, Payment Methods, Logistics */}
        <div className="mt-10 border-t border-border/70 pt-6 flex flex-col items-center justify-between gap-4 md:flex-row">
          <p className="text-xs sm:text-sm text-muted-foreground text-center md:text-left">
            © 2026 Volkitz. All rights reserved.
          </p>

          <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">We Accept:</span>
            <span className="px-2 py-1 rounded-md bg-muted/60 border border-border/70">UPI (GPay / PhonePe)</span>
            <span className="px-2 py-1 rounded-md bg-muted/60 border border-border/70">Cards (Visa / MC / RuPay)</span>
            <span className="px-2 py-1 rounded-md bg-muted/60 border border-border/70">Cash on Delivery</span>
            <span className="px-2 py-1 rounded-md bg-muted/60 border border-border/70">Prepaid via Razorpay</span>
          </div>

          <div className="text-xs text-muted-foreground">
            <span>Fulfilled via <strong className="text-foreground">Shiprocket</strong></span>
          </div>
        </div>
      </div>
    </footer>
  );
};

export default Footer;
