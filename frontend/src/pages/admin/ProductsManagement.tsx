import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Plus, Pencil, Trash2, Loader2, Search, FileSpreadsheet, AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/hooks/use-toast";
import { formatINR } from "@/components/ProductCard";
import ImageUpload from "@/components/ImageUpload";
import TablePagination from "@/components/TablePagination";
import { normalizeProductBadge } from "@/lib/productBadges";
import { PRODUCT_IMAGE_PLACEHOLDER, handleProductImageError } from "@/lib/imageFallback";

const BulkProductImportDialog = lazy(
  () => import("@/components/admin/BulkProductImportDialog")
);

const PAGE_SIZE = 10;
const NO_CATEGORY_VALUE = "__none__";

interface ProductRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  price: number;
  original_price: number | null;
  category_id: string | null;
  image_url: string | null;
  stock: number;
  is_active: boolean;
  is_featured: boolean;
  badge: string | null;
  rating: number;
  reviews_count: number;
  created_at: string;
}

interface CategoryRow {
  id: string;
  name: string;
  slug: string;
}

const emptyProduct = {
  name: "",
  slug: "",
  description: "",
  price: 0,
  original_price: null as number | null,
  category_id: "" as string,
  image_url: "",
  stock: 0,
  is_active: true,
  is_featured: false,
  badge: "",
};

const ProductsManagement = () => {
  const { toast } = useToast();
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [categories, setCategories] = useState<CategoryRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [bulkImportOpen, setBulkImportOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [slugManuallyEdited, setSlugManuallyEdited] = useState(false);
  const [form, setForm] = useState(emptyProduct);
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ProductRow | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(search);
    }, 300);
    return () => clearTimeout(handler);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch]);

  const fetchProducts = useCallback(async (targetPage = page, s = debouncedSearch) => {
    setLoading(true);
    setLoadError(null);
    try {
      let query = supabase.from("products").select("*", { count: "exact" });
      if (s.trim()) {
        query = query.ilike("name", `%${s.trim()}%`);
      }
      const from = (targetPage - 1) * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;
      const { data, count, error } = await query
        .order("created_at", { ascending: false })
        .range(from, to);

      if (error) {
        setLoadError("Unable to load products. Please try again.");
        setProducts([]);
        setTotalCount(0);
        return;
      }

      setProducts((data as ProductRow[]) ?? []);
      setTotalCount(count ?? 0);
    } catch {
      setLoadError("Unable to load products. Please check your connection and try again.");
      setProducts([]);
      setTotalCount(0);
    } finally {
      setLoading(false);
    }
  }, [page, debouncedSearch]);

  const fetchCategories = useCallback(async () => {
    setCategoriesError(null);
    try {
      const { data, error } = await supabase.from("categories").select("id, name, slug");
      if (error) {
        setCategoriesError("Unable to load categories for selection.");
        return;
      }
      setCategories((data as CategoryRow[]) ?? []);
    } catch {
      setCategoriesError("Unable to load categories for selection.");
    }
  }, []);

  useEffect(() => {
    void fetchCategories();
  }, [fetchCategories]);

  useEffect(() => {
    void fetchProducts(page, debouncedSearch);
  }, [fetchProducts, page, debouncedSearch]);

  const generateSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

  const openCreate = () => {
    setEditing(null);
    setSlugManuallyEdited(false);
    setForm(emptyProduct);
    setDialogOpen(true);
  };

  const openEdit = (p: ProductRow) => {
    setEditing(p.id);
    setSlugManuallyEdited(true);
    setForm({
      name: p.name,
      slug: p.slug,
      description: p.description || "",
      price: p.price,
      original_price: p.original_price,
      category_id: p.category_id || "",
      image_url: p.image_url || "",
      stock: p.stock,
      is_active: p.is_active,
      is_featured: p.is_featured,
      badge: normalizeProductBadge(p.badge) ?? "",
    });
    setDialogOpen(true);
  };

  const handleSave = async () => {
    if (!form.name.trim() || form.price <= 0) {
      toast({ title: "Validation error", description: "Name and valid price are required.", variant: "destructive" });
      return;
    }

    if (!editing && (!Number.isInteger(form.stock) || form.stock < 0)) {
      toast({ title: "Validation error", description: "Initial stock must be a non-negative integer.", variant: "destructive" });
      return;
    }

    setSaving(true);
    const trimmedSlug = form.slug.trim();
    const metadataPayload = {
      name: form.name.trim(),
      slug: trimmedSlug || generateSlug(form.name),
      description: form.description || null,
      price: form.price,
      original_price: form.original_price || null,
      category_id: form.category_id || null,
      image_url: form.image_url || null,
      is_active: form.is_active,
      is_featured: form.is_featured,
      badge: normalizeProductBadge(form.badge),
    };

    const { error } = editing
      ? await supabase.from("products").update(metadataPayload).eq("id", editing)
      : await supabase.from("products").insert({
          ...metadataPayload,
          stock: form.stock,
        });

    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({ title: editing ? "Product updated" : "Product created" });
      setDialogOpen(false);
      void fetchProducts(page, debouncedSearch);
    }
    setSaving(false);
  };

  const deactivateProduct = async (product: ProductRow) => {
    if (deleting) return;
    setDeleting(true);
    const { error } = await supabase
      .from("products")
      .update({ is_active: false })
      .eq("id", product.id);
    if (error) {
      toast({ title: "Error", description: error.message, variant: "destructive" });
    } else {
      toast({
        title: "Product deactivated",
        description: `${product.name} is now hidden from the storefront while preserving order history.`,
      });
      setPendingDelete(null);
      void fetchProducts(page, debouncedSearch);
    }
    setDeleting(false);
  };

  const confirmDelete = async () => {
    if (!pendingDelete || deleting) return;
    setDeleting(true);
    const { error } = await supabase.from("products").delete().eq("id", pendingDelete.id);
    if (error) {
      const msg = error.message || "Failed to delete product.";
      const isInUse = error.code === "23503" || msg.includes("PRODUCT_IN_USE");
      toast({
        title: isInUse ? "Product cannot be deleted" : "Error",
        description: isInUse
          ? "This product is linked to order history or stock/inventory audit records. Deactivate it instead so history remains intact."
          : msg,
        variant: "destructive",
      });
    } else {
      toast({ title: "Product deleted" });
      setPendingDelete(null);
      void fetchProducts(page, debouncedSearch);
    }
    setDeleting(false);
  };

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);

  return (
    <div>
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] sm:text-2xl">Products</h1>
          <p className="text-muted-foreground">{loadError ? "Unable to load count" : `${totalCount} total products`}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => setBulkImportOpen(true)}>
            <FileSpreadsheet className="mr-2 h-4 w-4" aria-hidden="true" />
            Import Excel
          </Button>
          <Button type="button" onClick={openCreate}>
            <Plus className="mr-2 h-4 w-4" aria-hidden="true" />
            Add Product
          </Button>
        </div>
      </div>

      <div className="mb-4 relative max-w-sm">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input
          id="products-search"
          aria-label="Search products"
          placeholder="Search products..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="pl-10"
        />
      </div>

      {loadError && (
        <div
          role="alert"
          className="mb-4 flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">Failed to load products</p>
              <p className="mt-0.5 text-xs text-destructive/90">{loadError}</p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void fetchProducts(page, debouncedSearch)}
            className="shrink-0"
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
      )}

      {/* Table */}
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50">
            <tr className="whitespace-nowrap">
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Product</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Price</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Stock</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Status</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {loading ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                  <div role="status" aria-live="polite" className="flex items-center justify-center gap-2">
                    <Loader2 className="h-4 w-4 animate-spin text-primary" aria-hidden="true" />
                    <span>Loading products...</span>
                  </div>
                </td>
              </tr>
            ) : loadError ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                  Unable to load products. Use Retry above to try again.
                </td>
              </tr>
            ) : products.map((p) => (
              <tr key={p.id} className="hover:bg-muted/30 whitespace-nowrap">
                <td className="px-4 py-3">
                  <div className="flex items-center gap-3">
                    <img
                      src={p.image_url || PRODUCT_IMAGE_PLACEHOLDER}
                      alt={p.name}
                      onError={handleProductImageError}
                      className="h-10 w-10 shrink-0 rounded-lg border border-border bg-muted/30 object-cover"
                    />
                    <div>
                      <p className="font-medium">{p.name}</p>
                      <p className="text-xs text-muted-foreground">{p.slug}</p>
                    </div>
                  </div>
                </td>
                <td className="px-4 py-3 font-medium">{formatINR(p.price)}</td>
                <td className="px-4 py-3">
                  <span className={p.stock > 0 ? "text-primary" : "text-destructive"}>
                    {p.stock > 0 ? p.stock : "Out of stock"}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${
                    p.is_active ? "bg-primary/10 text-[hsl(var(--primary-dark))]" : "bg-muted text-muted-foreground"
                  }`}>
                    {p.is_active ? "Active" : "Inactive"}
                  </span>
                </td>
                <td className="px-4 py-3 text-right">
                  <div className="flex justify-end gap-1">
                    <Button type="button" variant="ghost" size="icon" aria-label={`Edit ${p.name}`} onClick={() => openEdit(p)}>
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                    </Button>
                    <Button type="button" variant="ghost" size="icon" aria-label={`Delete ${p.name}`} className="text-destructive" onClick={() => setPendingDelete(p)}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
            {!loading && !loadError && products.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">No products found.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <TablePagination
        currentPage={page}
        totalPages={totalPages}
        onPageChange={setPage}
      />

      {/* Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing ? "Edit Product" : "New Product"}</DialogTitle>
            <DialogDescription>
              {editing
                ? "Update product metadata. Existing slugs are preserved unless manually changed, and stock is managed in Inventory."
                : "Add a new product to the Volkitz catalog."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 pt-2">
            <div className="space-y-2">
              <Label htmlFor="product-name-input">Name *</Label>
              <Input
                id="product-name-input"
                value={form.name}
                onChange={(e) => {
                  const nextName = e.target.value;
                  setForm((prev) => ({
                    ...prev,
                    name: nextName,
                    slug: !editing && !slugManuallyEdited ? generateSlug(nextName) : prev.slug,
                  }));
                }}
                maxLength={200}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="product-slug-input">Slug</Label>
              <Input
                id="product-slug-input"
                value={form.slug}
                onChange={(e) => {
                  setSlugManuallyEdited(true);
                  setForm((prev) => ({ ...prev, slug: e.target.value }));
                }}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="product-description-input">Description</Label>
              <Textarea
                id="product-description-input"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                rows={3}
                maxLength={2000}
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="product-price-input">Price (₹) *</Label>
                <Input id="product-price-input" type="number" min={0} value={form.price} onChange={(e) => setForm({ ...form, price: Number(e.target.value) })} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="product-original-price-input">Original Price (₹)</Label>
                <Input id="product-original-price-input" type="number" min={0} value={form.original_price ?? ""} onChange={(e) => setForm({ ...form, original_price: e.target.value ? Number(e.target.value) : null })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="product-category-select">Category</Label>
                <Select
                  value={form.category_id || NO_CATEGORY_VALUE}
                  onValueChange={(v) =>
                    setForm({ ...form, category_id: v === NO_CATEGORY_VALUE ? "" : v })
                  }
                >
                  <SelectTrigger id="product-category-select">
                    <SelectValue placeholder="No category" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NO_CATEGORY_VALUE}>No Category (Uncategorized)</SelectItem>
                    {categories.map((c) => (
                      <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {categoriesError && (
                  <p role="alert" className="text-xs text-destructive">
                    {categoriesError}{" "}
                    <button
                      type="button"
                      className="underline hover:no-underline"
                      onClick={() => void fetchCategories()}
                    >
                      Retry
                    </button>
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="product-stock-input">
                  {editing ? "Current Stock (Read-Only)" : "Initial Stock"}
                </Label>
                {editing ? (
                  <>
                    <Input
                      id="product-stock-input"
                      type="number"
                      value={form.stock}
                      disabled
                      readOnly
                      aria-readonly="true"
                    />
                    <p className="text-xs text-muted-foreground">
                      Stock cannot be edited here. Use{" "}
                      <Link
                        to="/admin/inventory"
                        className="text-primary underline hover:no-underline"
                        onClick={() => setDialogOpen(false)}
                      >
                        Inventory Management
                      </Link>{" "}
                      to view or adjust stock safely.
                    </p>
                  </>
                ) : (
                  <Input
                    id="product-stock-input"
                    type="number"
                    min={0}
                    step={1}
                    value={form.stock}
                    onChange={(e) => setForm({ ...form, stock: Number(e.target.value) })}
                  />
                )}
              </div>
            </div>
            <div className="space-y-2">
              <Label>Product Image</Label>
              <ImageUpload value={form.image_url} onChange={(url) => setForm({ ...form, image_url: url })} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="product-badge-select">Badge</Label>
              <Select value={form.badge} onValueChange={(v) => setForm({ ...form, badge: v })}>
                <SelectTrigger id="product-badge-select"><SelectValue placeholder="None" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None</SelectItem>
                  <SelectItem value="new">New</SelectItem>
                  <SelectItem value="sale">Sale</SelectItem>
                  <SelectItem value="bestseller">Best Seller</SelectItem>
                  <SelectItem value="course">Course</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-2">
                <Switch
                  id="product-active-switch"
                  checked={form.is_active}
                  onCheckedChange={(v) => setForm({ ...form, is_active: v })}
                />
                <Label htmlFor="product-active-switch">Active</Label>
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  id="product-featured-switch"
                  checked={form.is_featured}
                  onCheckedChange={(v) => setForm({ ...form, is_featured: v })}
                />
                <Label htmlFor="product-featured-switch">Featured</Label>
              </div>
            </div>
            <Button type="button" onClick={handleSave} className="w-full" disabled={saving}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {editing ? "Update Product" : "Create Product"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete product?</AlertDialogTitle>
            <AlertDialogDescription>
              Are you sure you want to delete{" "}
              <span className="font-semibold text-foreground">{pendingDelete?.name}</span>? Products
              referenced by orders, stock movements, or inventory audits cannot be deleted and should
              be deactivated instead. This action cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            {pendingDelete?.is_active && (
              <Button
                type="button"
                variant="outline"
                disabled={deleting}
                onClick={() => pendingDelete && void deactivateProduct(pendingDelete)}
              >
                Deactivate Instead
              </Button>
            )}
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void confirmDelete();
              }}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              Delete Product
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {bulkImportOpen && (
        <Suspense fallback={null}>
          <BulkProductImportDialog
            open={bulkImportOpen}
            onOpenChange={setBulkImportOpen}
            categories={categories}
            onImportComplete={() => fetchProducts(page, debouncedSearch)}
          />
        </Suspense>
      )}
    </div>
  );
};

export default ProductsManagement;
