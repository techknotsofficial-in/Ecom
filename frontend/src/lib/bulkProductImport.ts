import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
export const IMPORT_BATCH_SIZE = 50;

export const TEMPLATE_COLUMNS = [
  "slug",
  "name",
  "category_slug",
  "price",
  "compare_at_price",
  "stock",
  "status",
  "badge",
  "is_featured",
  "image_url",
  "description",
] as const;

export type TemplateColumn = (typeof TEMPLATE_COLUMNS)[number];

export interface CategoryLookupItem {
  id: string;
  name: string;
  slug: string;
}

export interface ExistingProductLookup {
  id: string;
  slug: string;
  stock: number;
}

export interface RawExcelProductRow {
  rowNumber: number;
  values: Record<TemplateColumn, unknown>;
}

export interface NewProductInsertPayload {
  slug: string;
  name: string;
  category_id: string;
  price: number;
  original_price: number | null;
  stock: number;
  is_active: boolean;
  badge: string | null;
  is_featured: boolean;
  image_url: string | null;
  description: string | null;
}

/**
 * Permitted metadata fields for updating existing products.
 * Explicitly omits `stock` so bulk imports can never overwrite live inventory.
 */
export interface ExistingProductUpdatePayload {
  name: string;
  category_id: string;
  price: number;
  original_price: number | null;
  is_active: boolean;
  badge: string | null;
  is_featured: boolean;
  image_url: string | null;
  description: string | null;
}

export type RowClassification = "new" | "existing" | "invalid" | "duplicate";

export interface ValidatedImportRow {
  rowNumber: number;
  slug: string;
  name: string;
  categorySlug: string;
  rawStock: number | null;
  existingProductId: string | null;
  existingDbStock: number | null;
  classification: RowClassification;
  errors: string[];
  insertPayload: NewProductInsertPayload | null;
  updatePayload: ExistingProductUpdatePayload | null;
}

export interface ImportPreviewSummary {
  sheetName: string;
  totalRows: number;
  newProducts: number;
  existingProducts: number;
  invalidRows: number;
  duplicateRows: number;
  rowsToInsert: ValidatedImportRow[];
  rowsToUpdate: ValidatedImportRow[];
  errorRows: ValidatedImportRow[];
  allRows: ValidatedImportRow[];
}

export interface ImportRowFailure {
  rowNumber: number;
  slug: string;
  name: string;
  operation: "INSERT" | "UPDATE";
  error: string;
}

export interface BulkImportExecutionResult {
  insertedCount: number;
  updatedCount: number;
  failedCount: number;
  skippedCount: number;
  failures: ImportRowFailure[];
  hasPartialFailure: boolean;
}

export interface FileValidationResult {
  valid: boolean;
  error?: string;
}

export interface ParsedExcelWorkbook {
  sheetName: string;
  headers: string[];
  rows: RawExcelProductRow[];
}

export interface BulkImportDbAdapter {
  fetchExistingProductsBySlugs: (slugs: string[]) => Promise<ExistingProductLookup[]>;
  insertProductsBatch: (payloads: NewProductInsertPayload[]) => Promise<{ error: { code?: string; message: string } | null }>;
  insertSingleProduct: (payload: NewProductInsertPayload) => Promise<{ error: { code?: string; message: string } | null }>;
  updateProductMetadata: (
    productId: string,
    payload: ExistingProductUpdatePayload
  ) => Promise<{ error: { code?: string; message: string } | null }>;
}

const SLUG_PATTERN = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

async function getExcelWorkbookConstructor() {
  const mod = await import("exceljs");
  const resolved = (mod as unknown as { default?: typeof import("exceljs") }).default ?? mod;
  if (resolved?.Workbook) {
    return resolved.Workbook;
  }
  if (mod.Workbook) {
    return mod.Workbook;
  }
  throw new Error("Unable to load ExcelJS Workbook constructor.");
}

/** Validates file extension (.xlsx only), optional MIME type, and 5 MB size limit. */
export function validateImportFile(file: {
  name: string;
  size: number;
  type?: string;
}): FileValidationResult {
  const lowerName = file.name.trim().toLowerCase();
  if (!lowerName.endsWith(".xlsx")) {
    return { valid: false, error: "Invalid file type. Only .xlsx Excel files are supported." };
  }

  const allowedMimeTypes = new Set([
    "",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/octet-stream",
  ]);
  if (file.type && !allowedMimeTypes.has(file.type)) {
    return { valid: false, error: "Invalid file MIME type. Please upload a valid .xlsx workbook." };
  }

  if (file.size <= 0) {
    return { valid: false, error: "The selected file is empty." };
  }

  if (file.size > MAX_IMPORT_FILE_BYTES) {
    return { valid: false, error: "File exceeds the 5 MB maximum upload size." };
  }

  return { valid: true };
}

function extractCellPrimitive(value: unknown): unknown {
  if (value === null || value === undefined) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if ("result" in obj && obj.result !== undefined) {
      return extractCellPrimitive(obj.result);
    }
    if ("text" in obj && typeof obj.text === "string") {
      return obj.text;
    }
    if ("hyperlink" in obj && typeof obj.hyperlink === "string") {
      return obj.hyperlink;
    }
    if ("richText" in obj && Array.isArray(obj.richText)) {
      return obj.richText
        .map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text: unknown }).text) : ""))
        .join("");
    }
  }
  return String(value);
}

function asTrimmedString(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value).trim();
}

function parseStrictNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const str = asTrimmedString(value);
  if (!str) return null;
  const parsed = Number(str);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStrictInteger(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : null;
  }
  const str = asTrimmedString(value);
  if (!str) return null;
  if (!/^-?\d+$/.test(str)) return null;
  const parsed = Number(str);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseBooleanInput(value: unknown, defaultValue: boolean): { valid: boolean; value: boolean } {
  if (typeof value === "boolean") {
    return { valid: true, value };
  }
  if (typeof value === "number") {
    if (value === 1) return { valid: true, value: true };
    if (value === 0) return { valid: true, value: false };
    return { valid: false, value: defaultValue };
  }
  const str = asTrimmedString(value).toLowerCase();
  if (!str) return { valid: true, value: defaultValue };
  if (str === "true" || str === "yes" || str === "1") return { valid: true, value: true };
  if (str === "false" || str === "no" || str === "0") return { valid: true, value: false };
  return { valid: false, value: defaultValue };
}

function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** Validates required template headers and rejects missing or duplicate header columns. */
export function validateTemplateHeaders(rawHeaders: unknown[]): {
  valid: boolean;
  normalizedHeaders: string[];
  missingHeaders: string[];
  duplicateHeaders: string[];
  error?: string;
} {
  const normalizedHeaders = rawHeaders.map((h) => asTrimmedString(h).toLowerCase());
  const nonEmptyHeaders = normalizedHeaders.filter((h) => h.length > 0);

  if (nonEmptyHeaders.length === 0) {
    return {
      valid: false,
      normalizedHeaders,
      missingHeaders: [...TEMPLATE_COLUMNS],
      duplicateHeaders: [],
      error: "Header row (Row 1) is empty. Please use the provided Excel template.",
    };
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const h of nonEmptyHeaders) {
    if (seen.has(h)) duplicates.add(h);
    seen.add(h);
  }

  const missingHeaders = TEMPLATE_COLUMNS.filter((req) => !seen.has(req));
  const duplicateHeaders = Array.from(duplicates);

  if (missingHeaders.length > 0 || duplicateHeaders.length > 0) {
    const parts: string[] = [];
    if (missingHeaders.length > 0) {
      parts.push(`Missing required columns: ${missingHeaders.join(", ")}`);
    }
    if (duplicateHeaders.length > 0) {
      parts.push(`Duplicate columns: ${duplicateHeaders.join(", ")}`);
    }
    return {
      valid: false,
      normalizedHeaders,
      missingHeaders,
      duplicateHeaders,
      error: parts.join(". "),
    };
  }

  return {
    valid: true,
    normalizedHeaders,
    missingHeaders: [],
    duplicateHeaders: [],
  };
}

/** Generates a two-sheet `.xlsx` template (`Products` + `Instructions`) using dynamic ExcelJS import. */
export async function generateProductTemplateWorkbook(
  categories: CategoryLookupItem[] = []
): Promise<ArrayBuffer> {
  const Workbook = await getExcelWorkbookConstructor();
  const workbook = new Workbook();
  workbook.creator = "Volkitz Admin";
  workbook.created = new Date();

  const sampleCategorySlug = categories[0]?.slug || "development-boards";

  const productsSheet = workbook.addWorksheet("Products", {
    views: [{ state: "frozen", ySplit: 1 }],
  });

  productsSheet.columns = [
    { header: "slug", key: "slug", width: 26 },
    { header: "name", key: "name", width: 32 },
    { header: "category_slug", key: "category_slug", width: 22 },
    { header: "price", key: "price", width: 12 },
    { header: "compare_at_price", key: "compare_at_price", width: 18 },
    { header: "stock", key: "stock", width: 12 },
    { header: "status", key: "status", width: 12 },
    { header: "badge", key: "badge", width: 16 },
    { header: "is_featured", key: "is_featured", width: 14 },
    { header: "image_url", key: "image_url", width: 42 },
    { header: "description", key: "description", width: 48 },
  ];

  const headerRow = productsSheet.getRow(1);
  headerRow.font = { bold: true };

  productsSheet.addRow({
    slug: "esp32-devkit-v1-sample",
    name: "ESP32 DevKit V1 WiFi + BLE Board",
    category_slug: sampleCategorySlug,
    price: 499,
    compare_at_price: 649,
    stock: 25,
    status: "active",
    badge: "bestseller",
    is_featured: true,
    image_url: "https://example.com/images/esp32-devkit-v1.jpg",
    description: "Dual-core 240MHz ESP32 development board with Wi-Fi and Bluetooth LE.",
  });

  const instructionsSheet = workbook.addWorksheet("Instructions");
  instructionsSheet.columns = [
    { header: "Column", key: "column", width: 20 },
    { header: "Required", key: "required", width: 14 },
    { header: "Database Field", key: "dbField", width: 18 },
    { header: "Accepted Values & Notes", key: "notes", width: 78 },
  ];
  instructionsSheet.getRow(1).font = { bold: true };

  const instructionsRows = [
    {
      column: "slug",
      required: "Required",
      dbField: "products.slug",
      notes: "Unique lowercase product identifier (letters, numbers, hyphens, underscores). Determines insert vs update.",
    },
    {
      column: "name",
      required: "Required",
      dbField: "products.name",
      notes: "Display title of the product.",
    },
    {
      column: "category_slug",
      required: "Required",
      dbField: "products.category_id",
      notes: "Must match an existing category slug in the store (resolved to category_id automatically).",
    },
    {
      column: "price",
      required: "Required",
      dbField: "products.price",
      notes: "Selling price in INR. Must be a positive number (> 0).",
    },
    {
      column: "compare_at_price",
      required: "Optional",
      dbField: "products.original_price",
      notes: "Optional MRP / original price (>= 0). Leave blank if not discounted.",
    },
    {
      column: "stock",
      required: "New Only",
      dbField: "products.stock",
      notes: "Non-negative integer (default 0). Initial stock for NEW products only; IGNORED for existing products to protect live checkout inventory.",
    },
    {
      column: "status",
      required: "Required",
      dbField: "products.is_active",
      notes: "Accepted values: 'active' (is_active = true) or 'draft' (is_active = false).",
    },
    {
      column: "badge",
      required: "Optional",
      dbField: "products.badge",
      notes: "Optional tag (e.g. new, sale, bestseller, course). Leave blank or 'none' for no badge.",
    },
    {
      column: "is_featured",
      required: "Optional",
      dbField: "products.is_featured",
      notes: "Accepted boolean values: true, false, yes, no, 1, 0 (defaults to false if blank).",
    },
    {
      column: "image_url",
      required: "Optional",
      dbField: "products.image_url",
      notes: "Optional valid http:// or https:// image URL.",
    },
    {
      column: "description",
      required: "Optional",
      dbField: "products.description",
      notes: "Optional product description text.",
    },
  ];

  instructionsRows.forEach((row) => instructionsSheet.addRow(row));

  if (categories.length > 0) {
    instructionsSheet.addRow({});
    const catHeader = instructionsSheet.addRow({
      column: "Available Category Slugs",
      required: "",
      dbField: "Category Name",
      notes: "Copy exact category_slug values below into the Products sheet.",
    });
    catHeader.font = { bold: true };
    categories.forEach((c) => {
      instructionsSheet.addRow({
        column: c.slug,
        required: "",
        dbField: c.name,
        notes: "",
      });
    });
  }

  return workbook.xlsx.writeBuffer();
}

/** Generates a downloadable `.xlsx` validation/import error report. */
export async function generateErrorReportWorkbook(
  errors: Array<{ rowNumber: number; slug: string; name: string; errors: string[] }>
): Promise<ArrayBuffer> {
  const Workbook = await getExcelWorkbookConstructor();
  const workbook = new Workbook();
  const sheet = workbook.addWorksheet("Import Errors");
  sheet.columns = [
    { header: "Excel Row", key: "rowNumber", width: 12 },
    { header: "Slug", key: "slug", width: 28 },
    { header: "Name", key: "name", width: 30 },
    { header: "Errors", key: "errors", width: 70 },
  ];
  sheet.getRow(1).font = { bold: true };

  for (const item of errors) {
    sheet.addRow({
      rowNumber: item.rowNumber,
      slug: item.slug || "(missing)",
      name: item.name || "(missing)",
      errors: item.errors.join("; "),
    });
  }

  return workbook.xlsx.writeBuffer();
}

/** Parses an `.xlsx` ArrayBuffer into normalized rows while validating sheet presence and headers. */
export async function parseProductExcelBuffer(buffer: ArrayBuffer): Promise<ParsedExcelWorkbook> {
  const Workbook = await getExcelWorkbookConstructor();
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer);

  if (workbook.worksheets.length === 0) {
    throw new Error("The workbook contains no worksheets.");
  }

  const productsSheet =
    workbook.worksheets.find((ws) => ws.name.trim().toLowerCase() === "products") ??
    workbook.worksheets.find((ws) => ws.name.trim().toLowerCase() !== "instructions") ??
    workbook.worksheets[0];

  if (!productsSheet || productsSheet.rowCount === 0) {
    throw new Error("The selected worksheet is empty.");
  }

  const headerRow = productsSheet.getRow(1);
  const rawHeaderCells: unknown[] = [];
  const maxHeaderCol = Math.max(headerRow.cellCount, TEMPLATE_COLUMNS.length);
  for (let col = 1; col <= maxHeaderCol; col += 1) {
    rawHeaderCells.push(extractCellPrimitive(headerRow.getCell(col).value));
  }

  const headerValidation = validateTemplateHeaders(rawHeaderCells);
  if (!headerValidation.valid) {
    throw new Error(headerValidation.error || "Invalid Excel headers.");
  }

  const headerIndexMap = new Map<TemplateColumn, number>();
  headerValidation.normalizedHeaders.forEach((headerName, idx) => {
    if ((TEMPLATE_COLUMNS as readonly string[]).includes(headerName)) {
      headerIndexMap.set(headerName as TemplateColumn, idx + 1);
    }
  });

  const rows: RawExcelProductRow[] = [];
  for (let r = 2; r <= productsSheet.rowCount; r += 1) {
    const row = productsSheet.getRow(r);
    const values = {} as Record<TemplateColumn, unknown>;
    let hasAnyValue = false;

    for (const colName of TEMPLATE_COLUMNS) {
      const colIdx = headerIndexMap.get(colName);
      const cellValue = colIdx ? extractCellPrimitive(row.getCell(colIdx).value) : "";
      values[colName] = cellValue;
      if (asTrimmedString(cellValue) !== "") {
        hasAnyValue = true;
      }
    }

    if (hasAnyValue) {
      rows.push({ rowNumber: r, values });
    }
  }

  if (rows.length === 0) {
    throw new Error("No product rows were found below the header row.");
  }

  return {
    sheetName: productsSheet.name,
    headers: headerValidation.normalizedHeaders.filter((h) => h.length > 0),
    rows,
  };
}

/**
 * Validates every parsed Excel row against store categories and current products.
 * Existing product updates never include `stock` in their payload.
 */
export function validateAndBuildImportPreview(
  parsed: ParsedExcelWorkbook,
  categories: CategoryLookupItem[],
  existingProducts: ExistingProductLookup[]
): ImportPreviewSummary {
  const categoryMap = new Map<string, CategoryLookupItem>();
  for (const cat of categories) {
    categoryMap.set(cat.slug.trim().toLowerCase(), cat);
  }

  const existingProductMap = new Map<string, ExistingProductLookup>();
  for (const prod of existingProducts) {
    existingProductMap.set(prod.slug.trim().toLowerCase(), prod);
  }

  // Track duplicate slugs inside the same uploaded workbook
  const slugRowNumbers = new Map<string, number[]>();
  for (const row of parsed.rows) {
    const normalizedSlug = asTrimmedString(row.values.slug).toLowerCase();
    if (normalizedSlug) {
      const list = slugRowNumbers.get(normalizedSlug) ?? [];
      list.push(row.rowNumber);
      slugRowNumbers.set(normalizedSlug, list);
    }
  }

  const allRows: ValidatedImportRow[] = [];
  const rowsToInsert: ValidatedImportRow[] = [];
  const rowsToUpdate: ValidatedImportRow[] = [];
  const errorRows: ValidatedImportRow[] = [];
  let invalidCount = 0;
  let duplicateCount = 0;

  for (const raw of parsed.rows) {
    const errors: string[] = [];
    const slug = asTrimmedString(raw.values.slug).toLowerCase();
    const name = asTrimmedString(raw.values.name);
    const categorySlug = asTrimmedString(raw.values.category_slug).toLowerCase();
    const rawDescription = asTrimmedString(raw.values.description);
    const rawBadge = asTrimmedString(raw.values.badge).toLowerCase();
    const rawImageUrl = asTrimmedString(raw.values.image_url);
    const rawStatus = asTrimmedString(raw.values.status).toLowerCase();

    const duplicateRowsForSlug = slug ? slugRowNumbers.get(slug) ?? [] : [];
    const isDuplicateInFile = duplicateRowsForSlug.length > 1;
    if (isDuplicateInFile) {
      errors.push(
        `Duplicate slug '${slug}' appears multiple times in file (rows ${duplicateRowsForSlug.join(", ")})`
      );
    }

    if (!slug) {
      errors.push("Missing required slug");
    } else if (!SLUG_PATTERN.test(slug)) {
      errors.push("Invalid slug format (use lowercase letters, numbers, hyphens, or underscores without spaces)");
    }

    if (!name) {
      errors.push("Missing required product name");
    }

    let matchedCategory: CategoryLookupItem | undefined;
    if (!categorySlug) {
      errors.push("Missing required category_slug");
    } else {
      matchedCategory = categoryMap.get(categorySlug);
      if (!matchedCategory) {
        errors.push(`Unknown category_slug '${categorySlug}'`);
      }
    }

    const parsedPrice = parseStrictNumber(raw.values.price);
    if (asTrimmedString(raw.values.price) === "") {
      errors.push("Missing required price");
    } else if (parsedPrice === null || parsedPrice <= 0) {
      errors.push("Invalid price (must be a positive number > 0)");
    }

    const rawCompareAt = asTrimmedString(raw.values.compare_at_price);
    let parsedCompareAt: number | null = null;
    if (rawCompareAt !== "") {
      const candidateCompare = parseStrictNumber(raw.values.compare_at_price);
      if (candidateCompare === null || candidateCompare < 0) {
        errors.push("Invalid compare_at_price (must be a non-negative number)");
      } else {
        parsedCompareAt = candidateCompare;
      }
    }

    const rawStockStr = asTrimmedString(raw.values.stock);
    let parsedStock = 0;
    let validStockNumber: number | null = 0;
    if (rawStockStr !== "") {
      const candidateStock = parseStrictInteger(raw.values.stock);
      if (candidateStock === null || candidateStock < 0) {
        errors.push("Invalid stock (must be a non-negative integer)");
        validStockNumber = null;
      } else {
        parsedStock = candidateStock;
        validStockNumber = candidateStock;
      }
    }

    let isActive = true;
    if (rawStatus !== "active" && rawStatus !== "draft") {
      errors.push("Invalid status (accepted values: active, draft)");
    } else {
      isActive = rawStatus === "active";
    }

    const featuredResult = parseBooleanInput(raw.values.is_featured, false);
    if (!featuredResult.valid) {
      errors.push("Invalid is_featured boolean (accepted values: true, false, yes, no, 1, 0)");
    }

    if (rawImageUrl !== "" && !isValidHttpUrl(rawImageUrl)) {
      errors.push("Invalid image_url (must be a valid http:// or https:// URL)");
    }

    const normalizedBadge = !rawBadge || rawBadge === "none" ? null : rawBadge;
    const normalizedImageUrl = rawImageUrl || null;
    const normalizedDescription = rawDescription || null;

    if (errors.length > 0) {
      const classification: RowClassification = isDuplicateInFile ? "duplicate" : "invalid";
      if (isDuplicateInFile) duplicateCount += 1;
      else invalidCount += 1;

      const failedRow: ValidatedImportRow = {
        rowNumber: raw.rowNumber,
        slug,
        name,
        categorySlug,
        rawStock: validStockNumber,
        existingProductId: null,
        existingDbStock: null,
        classification,
        errors,
        insertPayload: null,
        updatePayload: null,
      };
      allRows.push(failedRow);
      errorRows.push(failedRow);
      continue;
    }

    const existingMatch = existingProductMap.get(slug);
    if (existingMatch && matchedCategory && parsedPrice !== null) {
      const updatePayload: ExistingProductUpdatePayload = {
        name,
        category_id: matchedCategory.id,
        price: parsedPrice,
        original_price: parsedCompareAt,
        is_active: isActive,
        badge: normalizedBadge,
        is_featured: featuredResult.value,
        image_url: normalizedImageUrl,
        description: normalizedDescription,
      };
      const updateRow: ValidatedImportRow = {
        rowNumber: raw.rowNumber,
        slug,
        name,
        categorySlug,
        rawStock: validStockNumber,
        existingProductId: existingMatch.id,
        existingDbStock: existingMatch.stock,
        classification: "existing",
        errors: [],
        insertPayload: null,
        updatePayload,
      };
      allRows.push(updateRow);
      rowsToUpdate.push(updateRow);
    } else if (matchedCategory && parsedPrice !== null) {
      const insertPayload: NewProductInsertPayload = {
        slug,
        name,
        category_id: matchedCategory.id,
        price: parsedPrice,
        original_price: parsedCompareAt,
        stock: parsedStock,
        is_active: isActive,
        badge: normalizedBadge,
        is_featured: featuredResult.value,
        image_url: normalizedImageUrl,
        description: normalizedDescription,
      };
      const insertRow: ValidatedImportRow = {
        rowNumber: raw.rowNumber,
        slug,
        name,
        categorySlug,
        rawStock: validStockNumber,
        existingProductId: null,
        existingDbStock: null,
        classification: "new",
        errors: [],
        insertPayload,
        updatePayload: null,
      };
      allRows.push(insertRow);
      rowsToInsert.push(insertRow);
    }
  }

  return {
    sheetName: parsed.sheetName,
    totalRows: parsed.rows.length,
    newProducts: rowsToInsert.length,
    existingProducts: rowsToUpdate.length,
    invalidRows: invalidCount,
    duplicateRows: duplicateCount,
    rowsToInsert,
    rowsToUpdate,
    errorRows,
    allRows,
  };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function isUniqueSlugConflict(err: { code?: string; message: string }): boolean {
  return err.code === "23505" || /duplicate key|unique constraint/i.test(err.message);
}

/** Creates a typed Supabase adapter that exclusively performs explicit INSERTs and stock-free UPDATEs. */
export function createSupabaseBulkImportAdapter(
  client: SupabaseClient<Database>
): BulkImportDbAdapter {
  return {
    fetchExistingProductsBySlugs: async (slugs: string[]) => {
      if (slugs.length === 0) return [];
      const found: ExistingProductLookup[] = [];
      for (const slugBatch of chunkArray(slugs, IMPORT_BATCH_SIZE)) {
        const { data, error } = await client
          .from("products")
          .select("id, slug, stock")
          .in("slug", slugBatch);
        if (error) {
          throw new Error(`Failed pre-write product lookup: ${error.message}`);
        }
        for (const row of data ?? []) {
          found.push({ id: row.id, slug: row.slug, stock: row.stock });
        }
      }
      return found;
    },

    insertProductsBatch: async (payloads: NewProductInsertPayload[]) => {
      const { error } = await client.from("products").insert(payloads);
      return { error: error ? { code: error.code, message: error.message } : null };
    },

    insertSingleProduct: async (payload: NewProductInsertPayload) => {
      const { error } = await client.from("products").insert(payload);
      return { error: error ? { code: error.code, message: error.message } : null };
    },

    updateProductMetadata: async (productId: string, payload: ExistingProductUpdatePayload) => {
      // Defensive guard: ensure `stock` can never enter metadata update payloads.
      if ("stock" in (payload as unknown as Record<string, unknown>)) {
        throw new Error("SECURITY_INVARIANT_VIOLATION: Existing-product update payload must never contain stock.");
      }
      const { error } = await client.from("products").update(payload).eq("id", productId);
      return { error: error ? { code: error.code, message: error.message } : null };
    },
  };
}

/**
 * Executes validated product imports in batches of <= 50 using explicit INSERT and UPDATE.
 * Never uses upsert() and never passes `stock` for existing products.
 */
export async function executeBulkProductImport(
  preview: ImportPreviewSummary,
  db: BulkImportDbAdapter
): Promise<BulkImportExecutionResult> {
  const skippedCount = preview.invalidRows + preview.duplicateRows;
  const failures: ImportRowFailure[] = [];
  let insertedCount = 0;
  let updatedCount = 0;

  const candidateSlugs = Array.from(
    new Set([
      ...preview.rowsToInsert.map((r) => r.slug),
      ...preview.rowsToUpdate.map((r) => r.slug),
    ])
  );

  const liveProducts = await db.fetchExistingProductsBySlugs(candidateSlugs);
  const liveBySlug = new Map<string, ExistingProductLookup>();
  for (const item of liveProducts) {
    liveBySlug.set(item.slug.trim().toLowerCase(), item);
  }

  // 1. Filter INSERT candidates against concurrent creation
  const safeInsertRows: ValidatedImportRow[] = [];
  for (const row of preview.rowsToInsert) {
    if (liveBySlug.has(row.slug)) {
      failures.push({
        rowNumber: row.rowNumber,
        slug: row.slug,
        name: row.name,
        operation: "INSERT",
        error: "Concurrent conflict: slug already exists in database (skipped to preserve existing stock).",
      });
    } else if (row.insertPayload) {
      safeInsertRows.push(row);
    }
  }

  // 2. Process explicit INSERTs in batches of at most 50
  for (const batch of chunkArray(safeInsertRows, IMPORT_BATCH_SIZE)) {
    const payloads = batch
      .map((r) => r.insertPayload)
      .filter((p): p is NewProductInsertPayload => p !== null);

    const { error: batchError } = await db.insertProductsBatch(payloads);
    if (!batchError) {
      insertedCount += batch.length;
      continue;
    }

    // Isolate partial/conflicting rows individually without ever falling back to upsert()
    for (const row of batch) {
      if (!row.insertPayload) continue;
      const { error: singleError } = await db.insertSingleProduct(row.insertPayload);
      if (!singleError) {
        insertedCount += 1;
      } else {
        failures.push({
          rowNumber: row.rowNumber,
          slug: row.slug,
          name: row.name,
          operation: "INSERT",
          error: isUniqueSlugConflict(singleError)
            ? "Unique constraint conflict: slug was created concurrently (stock preserved)."
            : singleError.message,
        });
      }
    }
  }

  // 3. Process explicit metadata-only UPDATEs (no stock) in batches of at most 50
  const safeUpdateRows: Array<{ row: ValidatedImportRow; targetId: string; payload: ExistingProductUpdatePayload }> = [];
  for (const row of preview.rowsToUpdate) {
    const liveMatch = liveBySlug.get(row.slug);
    const targetId = liveMatch?.id ?? row.existingProductId;
    if (!liveMatch || !targetId) {
      failures.push({
        rowNumber: row.rowNumber,
        slug: row.slug,
        name: row.name,
        operation: "UPDATE",
        error: "Product no longer exists in database.",
      });
      continue;
    }
    if (row.updatePayload) {
      safeUpdateRows.push({ row, targetId, payload: row.updatePayload });
    }
  }

  for (const batch of chunkArray(safeUpdateRows, IMPORT_BATCH_SIZE)) {
    const results = await Promise.all(
      batch.map(async ({ row, targetId, payload }) => {
        const cleanPayload: ExistingProductUpdatePayload = {
          name: payload.name,
          category_id: payload.category_id,
          price: payload.price,
          original_price: payload.original_price,
          is_active: payload.is_active,
          badge: payload.badge,
          is_featured: payload.is_featured,
          image_url: payload.image_url,
          description: payload.description,
        };
        const { error } = await db.updateProductMetadata(targetId, cleanPayload);
        return { row, error };
      })
    );

    for (const res of results) {
      if (!res.error) {
        updatedCount += 1;
      } else {
        failures.push({
          rowNumber: res.row.rowNumber,
          slug: res.row.slug,
          name: res.row.name,
          operation: "UPDATE",
          error: res.error.message,
        });
      }
    }
  }

  const failedCount = failures.length;
  return {
    insertedCount,
    updatedCount,
    failedCount,
    skippedCount,
    failures,
    hasPartialFailure: failedCount > 0,
  };
}
