import { useRef, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  RefreshCw,
  Upload,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import {
  createSupabaseBulkImportAdapter,
  executeBulkProductImport,
  generateErrorReportWorkbook,
  generateProductTemplateWorkbook,
  parseProductExcelBuffer,
  validateAndBuildImportPreview,
  validateImportFile,
  type BulkImportExecutionResult,
  type CategoryLookupItem,
  type ExistingProductLookup,
  type ImportPreviewSummary,
} from "@/lib/bulkProductImport";

interface BulkProductImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categories: CategoryLookupItem[];
  onImportComplete: () => void;
}

function triggerExcelDownload(buffer: ArrayBuffer, fileName: string) {
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function fetchAllExistingProductSlugs(): Promise<ExistingProductLookup[]> {
  const pageSize = 1000;
  const results: ExistingProductLookup[] = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("products")
      .select("id, slug, stock")
      .range(from, from + pageSize - 1);

    if (error) {
      throw new Error(`Unable to load existing products: ${error.message}`);
    }

    const batch = data ?? [];
    for (const item of batch) {
      results.push({ id: item.id, slug: item.slug, stock: item.stock });
    }

    if (batch.length < pageSize) break;
    from += pageSize;
  }

  return results;
}

const BulkProductImportDialog = ({
  open,
  onOpenChange,
  categories,
  onImportComplete,
}: BulkProductImportDialogProps) => {
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [parsing, setParsing] = useState(false);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [importing, setImporting] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreviewSummary | null>(null);
  const [confirmExistingUpdates, setConfirmExistingUpdates] = useState(false);
  const [executionResult, setExecutionResult] = useState<BulkImportExecutionResult | null>(null);

  const resetState = () => {
    setSelectedFile(null);
    setParseError(null);
    setPreview(null);
    setConfirmExistingUpdates(false);
    setExecutionResult(null);
    setDragActive(false);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleClose = (nextOpen: boolean) => {
    if (importing) return;
    if (!nextOpen) {
      resetState();
    }
    onOpenChange(nextOpen);
  };

  const handleDownloadTemplate = async () => {
    setDownloadingTemplate(true);
    try {
      const buffer = await generateProductTemplateWorkbook(categories);
      triggerExcelDownload(buffer, "volkitz-product-import-template.xlsx");
      toast({ title: "Template downloaded" });
    } catch (err: unknown) {
      toast({
        title: "Template Error",
        description: err instanceof Error ? err.message : "Failed to generate Excel template.",
        variant: "destructive",
      });
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const handleFileSelected = async (file: File) => {
    setParseError(null);
    setPreview(null);
    setExecutionResult(null);
    setConfirmExistingUpdates(false);

    const fileCheck = validateImportFile(file);
    if (!fileCheck.valid) {
      setSelectedFile(null);
      setParseError(fileCheck.error || "Invalid file.");
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setSelectedFile(file);
    setParsing(true);

    try {
      const buffer = await file.arrayBuffer();
      const parsed = await parseProductExcelBuffer(buffer);
      const existingProducts = await fetchAllExistingProductSlugs();
      const summary = validateAndBuildImportPreview(parsed, categories, existingProducts);
      setPreview(summary);
    } catch (err: unknown) {
      setParseError(err instanceof Error ? err.message : "Failed to parse Excel workbook.");
    } finally {
      setParsing(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void handleFileSelected(file);
    }
  };

  const handleDownloadValidationErrors = async () => {
    if (!preview || preview.errorRows.length === 0) return;
    const buffer = await generateErrorReportWorkbook(
      preview.errorRows.map((r) => ({
        rowNumber: r.rowNumber,
        slug: r.slug,
        name: r.name,
        errors: r.errors,
      }))
    );
    triggerExcelDownload(buffer, "product-import-validation-errors.xlsx");
  };

  const handleDownloadExecutionFailures = async () => {
    if (!executionResult || executionResult.failures.length === 0) return;
    const buffer = await generateErrorReportWorkbook(
      executionResult.failures.map((f) => ({
        rowNumber: f.rowNumber,
        slug: f.slug,
        name: f.name,
        errors: [`${f.operation}: ${f.error}`],
      }))
    );
    triggerExcelDownload(buffer, "product-import-failed-rows.xlsx");
  };

  const validActionableCount = (preview?.newProducts ?? 0) + (preview?.existingProducts ?? 0);
  const requiresUpdateConfirmation = (preview?.existingProducts ?? 0) > 0;
  const canConfirmImport =
    Boolean(preview) &&
    validActionableCount > 0 &&
    !parsing &&
    !importing &&
    (!requiresUpdateConfirmation || confirmExistingUpdates);

  const handleConfirmImport = async () => {
    if (!preview || !canConfirmImport) return;
    setImporting(true);
    try {
      const adapter = createSupabaseBulkImportAdapter(supabase);
      const result = await executeBulkProductImport(preview, adapter);
      setExecutionResult(result);

      if (result.insertedCount > 0 || result.updatedCount > 0) {
        onImportComplete();
      }

      if (result.hasPartialFailure) {
        toast({
          title: "Import completed with errors",
          description: `${result.insertedCount} inserted, ${result.updatedCount} updated, ${result.failedCount} failed.`,
          variant: "destructive",
        });
      } else {
        toast({
          title: "Bulk import completed",
          description: `${result.insertedCount} inserted, ${result.updatedCount} updated.`,
        });
      }
    } catch (err: unknown) {
      toast({
        title: "Import failed",
        description: err instanceof Error ? err.message : "Unexpected import error.",
        variant: "destructive",
      });
    } finally {
      setImporting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5 text-primary" />
            Bulk Product Import (.xlsx)
          </DialogTitle>
          <DialogDescription>
            Upload an Excel workbook to insert new products and update existing metadata. Existing product stock is always preserved.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-5 pt-2">
          {/* Template download bar */}
          <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/30 p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-sm">
              <p className="font-medium">Need the Excel format?</p>
              <p className="text-xs text-muted-foreground">
                Includes required columns, sample product row, category slugs, and instructions.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleDownloadTemplate}
              disabled={downloadingTemplate || importing}
            >
              {downloadingTemplate ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <Download className="mr-2 h-4 w-4" />
              )}
              Download Template
            </Button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFileSelected(file);
            }}
          />

          {/* Dropzone or Selected file card */}
          {!selectedFile ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragActive(false);
              }}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors ${
                dragActive
                  ? "border-primary bg-primary/5"
                  : "border-border bg-muted/20 hover:border-primary/50 hover:bg-muted/40"
              }`}
            >
              <Upload className="mb-3 h-8 w-8 text-muted-foreground" />
              <p className="text-sm font-medium">Drag and drop your .xlsx file here, or click to browse</p>
              <p className="mt-1 text-xs text-muted-foreground">Accepted format: .xlsx only (max 5 MB)</p>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-3.5">
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-[hsl(var(--primary-dark))]">
                  <FileSpreadsheet className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{selectedFile.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {formatBytes(selectedFile.size)}
                    {preview ? ` • Worksheet: ${preview.sheetName}` : ""}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={parsing || importing}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  Replace
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={parsing || importing}
                  onClick={resetState}
                >
                  <X className="mr-1 h-3.5 w-3.5" />
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {parsing && (
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin text-primary" />
              <span>Validating workbook headers and rows...</span>
            </div>
          )}

          {parseError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3.5 text-sm text-destructive">
              <p className="font-semibold">Workbook Validation Error</p>
              <p className="mt-1 text-xs">{parseError}</p>
            </div>
          )}

          {/* Validation & Import Preview */}
          {preview && !executionResult && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                <div className="rounded-lg border border-border bg-card p-3">
                  <p className="text-xs text-muted-foreground">Total Rows</p>
                  <p className="mt-0.5 text-lg font-bold">{preview.totalRows}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <p className="text-xs text-muted-foreground">New (Insert)</p>
                  <p className="mt-0.5 text-lg font-bold text-primary">{preview.newProducts}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <p className="text-xs text-muted-foreground">Existing (Update)</p>
                  <p className="mt-0.5 text-lg font-bold text-amber-700 dark:text-amber-400">
                    {preview.existingProducts}
                  </p>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <p className="text-xs text-muted-foreground">Invalid Rows</p>
                  <p className="mt-0.5 text-lg font-bold text-destructive">{preview.invalidRows}</p>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <p className="text-xs text-muted-foreground">Duplicates</p>
                  <p className="mt-0.5 text-lg font-bold text-destructive">{preview.duplicateRows}</p>
                </div>
              </div>

              {/* Existing products stock preservation notice */}
              {preview.existingProducts > 0 && (
                <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 text-sm">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" />
                    <div>
                      <p className="font-semibold text-amber-800 dark:text-amber-300">
                        Existing Products Stock Preserved ({preview.existingProducts} product{preview.existingProducts > 1 ? "s" : ""})
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Only metadata fields will be updated. Excel <code className="font-mono">stock</code> values are ignored for existing products to prevent overwriting live checkout inventory.
                      </p>
                    </div>
                  </div>

                  <div className="max-h-36 overflow-y-auto rounded border border-border bg-background/80">
                    <table className="w-full text-xs">
                      <thead className="bg-muted/50">
                        <tr>
                          <th className="px-2.5 py-1.5 text-left">Row</th>
                          <th className="px-2.5 py-1.5 text-left">Slug</th>
                          <th className="px-2.5 py-1.5 text-right">DB Stock (Kept)</th>
                          <th className="px-2.5 py-1.5 text-right">Excel Stock (Ignored)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {preview.rowsToUpdate.map((r) => (
                          <tr key={r.rowNumber}>
                            <td className="px-2.5 py-1.5">{r.rowNumber}</td>
                            <td className="px-2.5 py-1.5 font-mono">{r.slug}</td>
                            <td className="px-2.5 py-1.5 text-right font-semibold">{r.existingDbStock ?? 0}</td>
                            <td className="px-2.5 py-1.5 text-right text-muted-foreground line-through">
                              {r.rawStock ?? 0}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* New products to insert preview */}
              {preview.newProducts > 0 && (
                <div className="space-y-1.5">
                  <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    New Products to Insert ({preview.newProducts})
                  </p>
                  <div className="max-h-40 overflow-y-auto rounded-lg border border-border">
                    <table className="w-full text-xs">
                      <thead className="bg-muted/50">
                        <tr>
                          <th className="px-2.5 py-1.5 text-left">Row</th>
                          <th className="px-2.5 py-1.5 text-left">Slug</th>
                          <th className="px-2.5 py-1.5 text-left">Name</th>
                          <th className="px-2.5 py-1.5 text-right">Price</th>
                          <th className="px-2.5 py-1.5 text-right">Initial Stock</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {preview.rowsToInsert.map((r) => (
                          <tr key={r.rowNumber}>
                            <td className="px-2.5 py-1.5">{r.rowNumber}</td>
                            <td className="px-2.5 py-1.5 font-mono">{r.slug}</td>
                            <td className="px-2.5 py-1.5">{r.name}</td>
                            <td className="px-2.5 py-1.5 text-right">₹{r.insertPayload?.price ?? 0}</td>
                            <td className="px-2.5 py-1.5 text-right font-medium">{r.insertPayload?.stock ?? 0}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Row-level validation & duplicate errors */}
              {preview.errorRows.length > 0 && (
                <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-destructive">
                      Skipped Rows with Validation / Duplicate Errors ({preview.errorRows.length})
                    </p>
                    <Button type="button" variant="outline" size="sm" onClick={handleDownloadValidationErrors}>
                      <Download className="mr-1.5 h-3.5 w-3.5" />
                      Download Error Report
                    </Button>
                  </div>
                  <div className="max-h-44 overflow-y-auto rounded border border-border bg-background">
                    <table className="w-full text-xs">
                      <thead className="bg-muted/50">
                        <tr>
                          <th className="px-2.5 py-1.5 text-left">Row</th>
                          <th className="px-2.5 py-1.5 text-left">Type</th>
                          <th className="px-2.5 py-1.5 text-left">Slug</th>
                          <th className="px-2.5 py-1.5 text-left">Errors</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {preview.errorRows.map((r) => (
                          <tr key={`${r.rowNumber}-${r.slug}`}>
                            <td className="px-2.5 py-1.5 font-medium">{r.rowNumber}</td>
                            <td className="px-2.5 py-1.5 capitalize text-destructive">{r.classification}</td>
                            <td className="px-2.5 py-1.5 font-mono">{r.slug || "—"}</td>
                            <td className="px-2.5 py-1.5 text-destructive">{r.errors.join("; ")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Explicit confirmation controls */}
              {requiresUpdateConfirmation && validActionableCount > 0 && (
                <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
                  <Checkbox
                    id="confirm-existing-updates"
                    checked={confirmExistingUpdates}
                    onCheckedChange={(checked) => setConfirmExistingUpdates(checked === true)}
                  />
                  <Label htmlFor="confirm-existing-updates" className="text-xs leading-relaxed cursor-pointer">
                    I confirm updating metadata for {preview.existingProducts} existing product
                    {preview.existingProducts > 1 ? "s" : ""} (Excel stock values will be ignored; existing database stock remains unchanged).
                  </Label>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <Button type="button" variant="outline" onClick={() => handleClose(false)} disabled={importing}>
                  Cancel
                </Button>
                <Button type="button" onClick={handleConfirmImport} disabled={!canConfirmImport}>
                  {importing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Confirm Import ({validActionableCount} Valid Product{validActionableCount === 1 ? "" : "s"})
                </Button>
              </div>
            </div>
          )}

          {/* Final Execution Summary */}
          {executionResult && (
            <div className="space-y-4">
              <div
                className={`rounded-lg border p-4 ${
                  executionResult.hasPartialFailure
                    ? "border-destructive/40 bg-destructive/10"
                    : "border-primary/40 bg-primary/10"
                }`}
              >
                <div className="flex items-center gap-2">
                  {executionResult.hasPartialFailure ? (
                    <AlertTriangle className="h-5 w-5 text-destructive" />
                  ) : (
                    <CheckCircle2 className="h-5 w-5 text-primary" />
                  )}
                  <h3 className="font-semibold text-sm">
                    {executionResult.hasPartialFailure
                      ? "Import Finished With Partial Failures"
                      : "Bulk Import Succeeded"}
                  </h3>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">Inserted</p>
                  <p className="text-lg font-bold text-primary">{executionResult.insertedCount}</p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">Updated</p>
                  <p className="text-lg font-bold text-primary">{executionResult.updatedCount}</p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">Failed</p>
                  <p className="text-lg font-bold text-destructive">{executionResult.failedCount}</p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">Skipped (Pre-validation)</p>
                  <p className="text-lg font-bold text-muted-foreground">{executionResult.skippedCount}</p>
                </div>
              </div>

              {executionResult.failures.length > 0 && (
                <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-destructive">Failed Rows</p>
                    <Button type="button" variant="outline" size="sm" onClick={handleDownloadExecutionFailures}>
                      <Download className="mr-1.5 h-3.5 w-3.5" />
                      Download Failed Rows
                    </Button>
                  </div>
                  <div className="max-h-40 overflow-y-auto rounded border border-border bg-background">
                    <table className="w-full text-xs">
                      <thead className="bg-muted/50">
                        <tr>
                          <th className="px-2.5 py-1.5 text-left">Row</th>
                          <th className="px-2.5 py-1.5 text-left">Op</th>
                          <th className="px-2.5 py-1.5 text-left">Slug</th>
                          <th className="px-2.5 py-1.5 text-left">Error</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border">
                        {executionResult.failures.map((f) => (
                          <tr key={`${f.rowNumber}-${f.slug}-${f.operation}`}>
                            <td className="px-2.5 py-1.5">{f.rowNumber}</td>
                            <td className="px-2.5 py-1.5 font-mono">{f.operation}</td>
                            <td className="px-2.5 py-1.5 font-mono">{f.slug}</td>
                            <td className="px-2.5 py-1.5 text-destructive">{f.error}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={resetState}>
                  Import Another File
                </Button>
                <Button type="button" onClick={() => handleClose(false)}>
                  Done
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
};

export default BulkProductImportDialog;
