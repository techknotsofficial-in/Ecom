import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  ShoppingCart,
  Search,
  Menu,
  X,
  Zap,
  User,
  LogOut,
  ShieldCheck,
  LayoutDashboard,
  MapPin,
  HelpCircle,
  PhoneCall,
  Info,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCart } from "@/contexts/CartContext";
import { useAuth } from "@/contexts/AuthContext";
import AnnouncementMarquee from "@/components/AnnouncementMarquee";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { motion, AnimatePresence } from "framer-motion";

const navLinks = [
  { to: "/", label: "Home" },
  { to: "/products", label: "Products" },
  { to: "/products?category=kits", label: "Kits" },
  { to: "/products?category=courses", label: "Courses" },
];

function isNavLinkActive(linkTo: string, pathname: string, search: string): boolean {
  if (linkTo === "/") return pathname === "/";
  if (linkTo === "/products") {
    return pathname === "/products" && !search.includes("category=kits") && !search.includes("category=courses");
  }
  return pathname + search === linkTo;
}

interface NavbarProps {
  showMarquee?: boolean;
}

const Navbar = ({ showMarquee = true }: NavbarProps) => {
  const [mobileOpen, setMobileOpen] = useState(false);
  const { totalItems, setIsOpen } = useCart();
  const { user, isAdmin, signOut } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState("");

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (searchQuery.trim()) {
      navigate(`/products?search=${encodeURIComponent(searchQuery.trim())}`);
      setSearchQuery("");
      setMobileOpen(false);
    }
  };

  const handleSignOut = async () => {
    await signOut();
    navigate("/");
  };

  return (
    <header className="sticky top-0 z-50 w-full overflow-x-clip bg-background/95 backdrop-blur-md border-b border-border/80 shadow-sm">
      {/* Main Bar */}
      <div className="container px-3 sm:px-4 lg:px-6">
        {/* Top Header Row: 56px across mobile and desktop (compact e-commerce height) */}
        <div className="flex h-14 items-center justify-between gap-2 lg:gap-4">
          {/* Left: Brand Logo */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <Link
              to="/"
              className="flex items-center gap-2 group py-1 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              aria-label="Volkitz Home"
            >
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm transition-transform group-hover:scale-105">
                <Zap className="h-5 w-5" aria-hidden="true" />
              </div>
              <span className="font-heading text-xl font-bold tracking-tight text-foreground">
                Vol<span className="text-primary">kitz</span>
              </span>
            </Link>

            {/* Mobile location indicator */}
            <div className="hidden min-[380px]:flex md:hidden items-center gap-1 text-xs text-muted-foreground border-l border-border/70 pl-2.5 ml-0.5">
              <MapPin className="h-3 w-3 text-primary shrink-0" aria-hidden="true" />
              <span className="truncate max-w-[72px]">India</span>
            </div>
          </div>

          {/* Desktop Navigation Links */}
          <nav aria-label="Main navigation" className="hidden md:flex items-center gap-1">
            {navLinks.map((link) => {
              const isActive = isNavLinkActive(link.to, location.pathname, location.search);
              return (
                <Link
                  key={link.to}
                  to={link.to}
                  aria-current={isActive ? "page" : undefined}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    isActive
                      ? "bg-primary/10 text-[hsl(var(--primary-dark))] font-semibold"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted"
                  }`}
                >
                  {link.label}
                </Link>
              );
            })}
          </nav>

          {/* Actions: Desktop Search + Delivery Hint + Account + Cart + Mobile Toggle */}
          <div className="flex items-center gap-1 sm:gap-1.5 lg:gap-2 shrink-0">
            {/* Desktop Search Input */}
            <form onSubmit={handleSearch} role="search" className="hidden md:flex relative items-center">
              <Search className="absolute left-2.5 h-4 w-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
              <Input
                type="search"
                aria-label="Search products"
                placeholder="Search products..."
                className="w-[180px] lg:w-[220px] xl:w-[260px] pl-8 pr-3 h-9 bg-muted/50 border-border/80 focus-visible:bg-background text-sm rounded-lg"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </form>

            {/* Desktop Location Hint */}
            <div className="hidden lg:flex items-center gap-1 text-xs text-muted-foreground px-2.5 py-1.5 rounded-lg border border-border/70 bg-muted/40 whitespace-nowrap">
              <MapPin className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
              <span>Deliver to <strong className="text-foreground">India</strong></span>
            </div>

            {/* User Account Button */}
            {user ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-10 w-10 md:h-9 md:w-9 relative text-foreground hover:bg-muted"
                    aria-label={isAdmin ? "User Account Menu (Admin)" : "User Account Menu"}
                  >
                    <User className="h-5 w-5" aria-hidden="true" />
                    {isAdmin && (
                      <>
                        <span
                          aria-hidden="true"
                          className="absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-primary ring-2 ring-background"
                        />
                        <span className="sr-only">Admin account</span>
                      </>
                    )}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <div className="px-2 py-1.5">
                    <p className="text-xs text-muted-foreground">Signed in as</p>
                    <p className="text-sm font-semibold truncate">{user.email}</p>
                  </div>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => navigate("/dashboard")}>
                    <LayoutDashboard className="mr-2 h-4 w-4" aria-hidden="true" />
                    My Account
                  </DropdownMenuItem>
                  {isAdmin && (
                    <DropdownMenuItem onClick={() => navigate("/admin")}>
                      <ShieldCheck className="mr-2 h-4 w-4" aria-hidden="true" />
                      Admin Panel
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={handleSignOut}>
                    <LogOut className="mr-2 h-4 w-4" aria-hidden="true" />
                    Sign Out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-10 w-10 md:hidden text-foreground hover:bg-muted"
                  onClick={() => navigate("/auth")}
                  aria-label="Sign in"
                >
                  <User className="h-5 w-5" aria-hidden="true" />
                </Button>
                <Button variant="outline" size="sm" className="hidden md:inline-flex h-9 text-xs font-medium" asChild>
                  <Link to="/auth">Sign In</Link>
                </Button>
              </>
            )}

            {/* Cart Button with Reactive Badge */}
            <Button
              variant="ghost"
              size="icon"
              className="relative h-10 w-10 md:h-9 md:w-9 text-foreground hover:bg-muted"
              onClick={() => setIsOpen(true)}
              aria-label={`Shopping cart with ${totalItems} ${totalItems === 1 ? "item" : "items"}`}
            >
              <ShoppingCart className="h-5 w-5" aria-hidden="true" />
              {totalItems > 0 && (
                <motion.span
                  initial={{ scale: 0.6 }}
                  animate={{ scale: 1 }}
                  className="absolute top-0.5 right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-primary px-1 text-[11px] font-bold leading-none tabular-nums text-primary-foreground shadow-sm"
                >
                  {totalItems > 99 ? "99+" : totalItems}
                </motion.span>
              )}
            </Button>

            {/* Mobile Hamburger / Close Button */}
            <Button
              variant="ghost"
              size="icon"
              className="h-10 w-10 md:hidden text-foreground hover:bg-muted"
              onClick={() => setMobileOpen((prev) => !prev)}
              aria-label="Toggle navigation menu"
              aria-expanded={mobileOpen}
              aria-controls="mobile-nav-drawer"
            >
              {mobileOpen ? <X className="h-5 w-5" aria-hidden="true" /> : <Menu className="h-5 w-5" aria-hidden="true" />}
            </Button>
          </div>
        </div>

        {/* Mobile Search Bar Row */}
        <div className="md:hidden pb-2.5 pt-0.5">
          <form onSubmit={handleSearch} role="search" className="relative flex items-center w-full">
            <Search className="absolute left-3.5 h-4 w-4 text-muted-foreground pointer-events-none" aria-hidden="true" />
            <Input
              type="search"
              aria-label="Search sensors, boards, and robotics"
              placeholder="Search sensors, boards, robotics..."
              className="w-full pl-10 pr-3 h-11 bg-muted/60 border border-border/80 focus-visible:bg-background text-base md:text-sm rounded-lg"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </form>
        </div>
      </div>

      {/* Continuous Promotional Announcement Marquee (Storefront Only) */}
      {showMarquee && <AnnouncementMarquee />}

      {/* Mobile Drawer Menu */}
      <AnimatePresence>
        {mobileOpen && (
          <motion.nav
            id="mobile-nav-drawer"
            aria-label="Mobile navigation"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="md:hidden border-t border-border/70 overflow-hidden bg-background"
          >
            <div className="container px-4 py-3 flex flex-col gap-1 max-h-[calc(100dvh-var(--storefront-header-offset))] overflow-y-auto">
              <p className="px-3 py-1 text-xs font-semibold text-muted-foreground">
                Explore Products
              </p>
              {navLinks.map((link) => {
                const isActive = isNavLinkActive(link.to, location.pathname, location.search);
                return (
                  <Link
                    key={link.to}
                    to={link.to}
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => setMobileOpen(false)}
                    className={`px-3 py-2.5 rounded-lg text-sm font-medium transition-colors flex items-center justify-between focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      isActive
                        ? "bg-primary/10 text-[hsl(var(--primary-dark))] font-semibold"
                        : "text-foreground hover:bg-muted"
                    }`}
                  >
                    <span>{link.label}</span>
                  </Link>
                );
              })}

              <div className="my-1.5 border-t border-border/60" />

              <p className="px-3 py-1 text-xs font-semibold text-muted-foreground">
                Company &amp; Support
              </p>
              <Link
                to="/about"
                onClick={() => setMobileOpen(false)}
                className="px-3 py-2.5 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-2.5"
              >
                <Info className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
                <span>About Us</span>
              </Link>
              <Link
                to="/help"
                onClick={() => setMobileOpen(false)}
                className="px-3 py-2.5 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-2.5"
              >
                <HelpCircle className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
                <span>Help Center &amp; FAQs</span>
              </Link>
              <Link
                to="/contact"
                onClick={() => setMobileOpen(false)}
                className="px-3 py-2.5 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center gap-2.5"
              >
                <PhoneCall className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
                <span>Contact Support</span>
              </Link>

              <div className="my-1.5 border-t border-border/60" />

              {!user ? (
                <Link
                  to="/auth"
                  onClick={() => setMobileOpen(false)}
                  className="px-3 py-2.5 rounded-lg text-sm font-medium text-[hsl(var(--primary-dark))] hover:bg-primary/10 transition-colors flex items-center gap-2"
                >
                  <User className="h-4 w-4" aria-hidden="true" />
                  <span>Sign In / Register</span>
                </Link>
              ) : (
                <>
                  <Link
                    to="/dashboard"
                    onClick={() => setMobileOpen(false)}
                    className="px-3 py-2.5 rounded-lg text-sm font-medium text-foreground hover:bg-muted transition-colors flex items-center gap-2"
                  >
                    <LayoutDashboard className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                    <span>My Account</span>
                  </Link>
                  {isAdmin && (
                    <Link
                      to="/admin"
                      onClick={() => setMobileOpen(false)}
                      className="px-3 py-2.5 rounded-lg text-sm font-medium text-[hsl(var(--primary-dark))] hover:bg-primary/10 transition-colors flex items-center gap-2"
                    >
                      <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                      <span>Admin Panel</span>
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMobileOpen(false);
                      handleSignOut();
                    }}
                    className="w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-destructive hover:bg-destructive/10 transition-colors flex items-center gap-2"
                  >
                    <LogOut className="h-4 w-4" aria-hidden="true" />
                    <span>Sign Out</span>
                  </button>
                </>
              )}
            </div>
          </motion.nav>
        )}
      </AnimatePresence>
    </header>
  );
};

export default Navbar;
