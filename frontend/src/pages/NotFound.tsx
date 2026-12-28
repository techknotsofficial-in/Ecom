import { Link } from "react-router-dom";
import { ArrowLeft, SearchX } from "lucide-react";
import { Button } from "@/components/ui/button";

const NotFound = () => {
  return (
    <main className="flex min-h-[60vh] w-full items-center justify-center bg-background px-4 py-14 sm:py-20">
      <div className="w-full max-w-md rounded-2xl border border-border bg-card p-8 text-center shadow-sm sm:p-10">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-primary/10 text-[hsl(var(--primary-dark))]">
          <SearchX className="h-7 w-7" aria-hidden="true" />
        </div>
        <p className="mb-1 font-mono text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Error 404
        </p>
        <h1 className="font-heading text-2xl font-bold text-foreground sm:text-3xl">
          Page Not Found
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          The page you are looking for doesn't exist or may have been moved.
        </p>
        <div className="mt-6 flex flex-col gap-2.5 sm:flex-row sm:justify-center">
          <Button asChild className="h-10">
            <Link to="/">
              <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden="true" />
              Return to Home
            </Link>
          </Button>
          <Button asChild variant="outline" className="h-10">
            <Link to="/products">Browse Products</Link>
          </Button>
        </div>
      </div>
    </main>
  );
};

export default NotFound;
