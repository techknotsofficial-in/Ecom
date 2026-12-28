import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import {
  IMPORT_BATCH_SIZE,
  MAX_IMPORT_FILE_BYTES,
  TEMPLATE_COLUMNS,
  createSupabaseBulkImportAdapter,
  executeBulkProductImport,
  generateErrorReportWorkbook,
  generateProductTemplateWorkbook,
  parseProductExcelBuffer,
  validateAndBuildImportPreview,
  validateImportFile,
  validateTemplateHeaders,
  type BulkImportDbAdapter,
  type CategoryLookupItem,
  type ExistingProductLookup,
  type NewProductInsertPayload,
  type ParsedExcelWorkbook,
  type TemplateColumn,
} from "@/lib/bulkProductImport";

const CATEGORIES: CategoryLookupItem[] = [
  { id: "cat-boards", name: "Development Boards", slug: "development-boards" },
  { id: "cat-sensors", name: "Sensors", slug: "sensors" },
];

const EXISTING_PRODUCTS: ExistingProductLookup[] = [
  { id: "prod-1", slug: "esp32-devkit-v1", stock: 42 },
];

function makeRow(
  rowNumber: number,
  overrides: Partial<Record<TemplateColumn, unknown>> = {}
) {
  return {
    rowNumber,
    values: {
      slug: "new-sensor-node",
      name: "DHT22 Sensor Module",
      category_slug: "sensors",
      price: 299,
      compare_at_price: 399,
      stock: 15,
      status: "active",
      badge: "new",
      is_featured: "true",
      image_url: "https://example.com/dht22.png",
      description: "Digital temperature and humidity sensor",
      ...overrides,
    },
  };
}

describe("Bulk Product Import — File & Header Validation", () => {
  it("enforces .xlsx extension, valid MIME, non-empty size, and 5 MB max limit", () => {
    expect(validateImportFile({ name: "products.xlsx", size: 1024 }).valid).toBe(true);
    expect(
      validateImportFile({
        name: "products.xlsx",
        size: MAX_IMPORT_FILE_BYTES,
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }).valid
    ).toBe(true);

    expect(validateImportFile({ name: "products.csv", size: 1024 }).valid).toBe(false);
    expect(validateImportFile({ name: "products.xls", size: 1024 }).valid).toBe(false);
    expect(validateImportFile({ name: "products.xlsx", size: 0 }).valid).toBe(false);
    expect(validateImportFile({ name: "products.xlsx", size: MAX_IMPORT_FILE_BYTES + 1 }).valid).toBe(
      false
    );
    expect(
      validateImportFile({ name: "products.xlsx", size: 1024, type: "text/csv" }).valid
    ).toBe(false);
  });

  it("validates required template headers and rejects missing or duplicate columns", () => {
    expect(validateTemplateHeaders([...TEMPLATE_COLUMNS]).valid).toBe(true);

    const missing = validateTemplateHeaders(["slug", "name", "price"]);
    expect(missing.valid).toBe(false);
    expect(missing.missingHeaders).toContain("category_slug");

    const duplicate = validateTemplateHeaders([...TEMPLATE_COLUMNS, "slug"]);
    expect(duplicate.valid).toBe(false);
    expect(duplicate.duplicateHeaders).toEqual(["slug"]);

    const empty = validateTemplateHeaders(["", "   "]);
    expect(empty.valid).toBe(false);
  });

  it("generates a two-sheet .xlsx template and round-trips through ExcelJS parser", async () => {
    const buffer = await generateProductTemplateWorkbook(CATEGORIES);
    const parsed = await parseProductExcelBuffer(buffer);

    expect(parsed.sheetName).toBe("Products");
    expect(parsed.headers).toEqual([...TEMPLATE_COLUMNS]);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rows[0].rowNumber).toBe(2);
    expect(parsed.rows[0].values.slug).toBe("esp32-devkit-v1-sample");
    expect(parsed.rows[0].values.category_slug).toBe("development-boards");

    const errorBuf = await generateErrorReportWorkbook([
      { rowNumber: 3, slug: "bad-row", name: "Broken", errors: ["Missing required price"] },
    ]);
    expect(errorBuf.byteLength).toBeGreaterThan(0);
  });
});

describe("Bulk Product Import — Row Validation, Category Lookup & Preview", () => {
  it("flags missing required fields and invalid numeric/boolean/status/URL values without discarding rows", () => {
    const parsed: ParsedExcelWorkbook = {
      sheetName: "Products",
      headers: [...TEMPLATE_COLUMNS],
      rows: [
        makeRow(2, {
          slug: "",
          name: "",
          category_slug: "",
          price: "",
          status: "",
        }),
        makeRow(3, {
          slug: "bad-numbers",
          category_slug: "unknown-cat",
          price: -50,
          compare_at_price: -10,
          stock: 1.5,
          status: "archived",
          is_featured: "maybe",
          image_url: "ftp://invalid.example.com/img.png",
        }),
        makeRow(4, {
          slug: "neg-stock",
          stock: -3,
          price: "not-a-number",
        }),
      ],
    };

    const preview = validateAndBuildImportPreview(parsed, CATEGORIES, EXISTING_PRODUCTS);
    expect(preview.totalRows).toBe(3);
    expect(preview.invalidRows).toBe(3);
    expect(preview.newProducts).toBe(0);
    expect(preview.existingProducts).toBe(0);
    expect(preview.errorRows).toHaveLength(3);

    expect(preview.errorRows[0].errors).toEqual(
      expect.arrayContaining([
        "Missing required slug",
        "Missing required product name",
        "Missing required category_slug",
        "Missing required price",
        "Invalid status (accepted values: active, draft)",
      ])
    );

    expect(preview.errorRows[1].errors).toEqual(
      expect.arrayContaining([
        "Unknown category_slug 'unknown-cat'",
        "Invalid price (must be a positive number > 0)",
        "Invalid compare_at_price (must be a non-negative number)",
        "Invalid stock (must be a non-negative integer)",
        "Invalid status (accepted values: active, draft)",
        "Invalid is_featured boolean (accepted values: true, false, yes, no, 1, 0)",
        "Invalid image_url (must be a valid http:// or https:// URL)",
      ])
    );

    expect(preview.errorRows[2].errors).toEqual(
      expect.arrayContaining([
        "Invalid stock (must be a non-negative integer)",
        "Invalid price (must be a positive number > 0)",
      ])
    );
  });

  it("detects duplicate slugs inside the same Excel file and excludes all conflicting rows", () => {
    const parsed: ParsedExcelWorkbook = {
      sheetName: "Products",
      headers: [...TEMPLATE_COLUMNS],
      rows: [
        makeRow(2, { slug: "dup-board", name: "Board One" }),
        makeRow(3, { slug: "DUP-BOARD", name: "Board Two" }),
        makeRow(4, { slug: "unique-board", name: "Board Three" }),
      ],
    };

    const preview = validateAndBuildImportPreview(parsed, CATEGORIES, EXISTING_PRODUCTS);
    expect(preview.totalRows).toBe(3);
    expect(preview.duplicateRows).toBe(2);
    expect(preview.newProducts).toBe(1);
    expect(preview.rowsToInsert.map((r) => r.slug)).toEqual(["unique-board"]);
    expect(preview.errorRows.map((r) => r.rowNumber)).toEqual([2, 3]);
    expect(preview.errorRows[0].errors[0]).toContain("Duplicate slug 'dup-board'");
  });

  it("resolves category_slug and produces distinct INSERT vs stock-free UPDATE payloads", () => {
    const parsed: ParsedExcelWorkbook = {
      sheetName: "Products",
      headers: [...TEMPLATE_COLUMNS],
      rows: [
        makeRow(2, {
          slug: "new-arduino-kit",
          name: "Arduino Starter Kit",
          category_slug: "development-boards",
          price: 1299,
          compare_at_price: 1599,
          stock: 30,
          status: "draft",
          badge: "none",
          is_featured: "no",
          image_url: "",
          description: "Complete kit",
        }),
        makeRow(3, {
          slug: "ESP32-DevKit-V1",
          name: "ESP32 DevKit V1 Updated",
          category_slug: "development-boards",
          price: 549,
          compare_at_price: "",
          stock: 999,
          status: "active",
          badge: "sale",
          is_featured: "1",
          image_url: "https://example.com/esp32-new.jpg",
          description: "Updated metadata",
        }),
      ],
    };

    const preview = validateAndBuildImportPreview(parsed, CATEGORIES, EXISTING_PRODUCTS);
    expect(preview.newProducts).toBe(1);
    expect(preview.existingProducts).toBe(1);

    const insertRow = preview.rowsToInsert[0];
    expect(insertRow.insertPayload).toEqual({
      slug: "new-arduino-kit",
      name: "Arduino Starter Kit",
      category_id: "cat-boards",
      price: 1299,
      original_price: 1599,
      stock: 30,
      is_active: false,
      badge: null,
      is_featured: false,
      image_url: null,
      description: "Complete kit",
    });

    const updateRow = preview.rowsToUpdate[0];
    expect(updateRow.existingProductId).toBe("prod-1");
    expect(updateRow.existingDbStock).toBe(42);
    expect(updateRow.rawStock).toBe(999);
    expect(updateRow.updatePayload).toEqual({
      name: "ESP32 DevKit V1 Updated",
      category_id: "cat-boards",
      price: 549,
      original_price: null,
      is_active: true,
      badge: "sale",
      is_featured: true,
      image_url: "https://example.com/esp32-new.jpg",
      description: "Updated metadata",
    });
    expect(Object.prototype.hasOwnProperty.call(updateRow.updatePayload, "stock")).toBe(false);
  });
});

describe("Bulk Product Import — Explicit INSERT/UPDATE Execution & Stock Protection", () => {
  it("never calls upsert() and proves existing-product UPDATE payloads never include stock", async () => {
    const upsertSpy = vi.fn();
    const insertSpy = vi.fn().mockResolvedValue({ error: null });
    const updatePayloadsCaptured: Array<Record<string, unknown>> = [];
    const updateEqSpy = vi.fn().mockResolvedValue({ error: null });

    const fakeSupabase = {
      from: vi.fn((table: string) => {
        expect(table).toBe("products");
        return {
          select: vi.fn(() => ({
            in: vi.fn().mockResolvedValue({
              data: [{ id: "prod-1", slug: "esp32-devkit-v1", stock: 42 }],
              error: null,
            }),
          })),
          insert: insertSpy,
          update: vi.fn((payload: Record<string, unknown>) => {
            updatePayloadsCaptured.push(payload);
            return { eq: updateEqSpy };
          }),
          upsert: upsertSpy,
        };
      }),
    } as unknown as SupabaseClient<Database>;

    const parsed: ParsedExcelWorkbook = {
      sheetName: "Products",
      headers: [...TEMPLATE_COLUMNS],
      rows: [
        makeRow(2, { slug: "fresh-lora-node", stock: 18 }),
        makeRow(3, { slug: "esp32-devkit-v1", name: "Updated ESP32", stock: 9999 }),
      ],
    };

    const preview = validateAndBuildImportPreview(parsed, CATEGORIES, EXISTING_PRODUCTS);
    const adapter = createSupabaseBulkImportAdapter(fakeSupabase);
    const result = await executeBulkProductImport(preview, adapter);

    expect(result.insertedCount).toBe(1);
    expect(result.updatedCount).toBe(1);
    expect(result.failedCount).toBe(0);
    expect(upsertSpy).not.toHaveBeenCalled();

    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy.mock.calls[0][0][0].stock).toBe(18);

    expect(updatePayloadsCaptured).toHaveLength(1);
    expect("stock" in updatePayloadsCaptured[0]).toBe(false);
    expect(updatePayloadsCaptured[0].name).toBe("Updated ESP32");
    expect(updateEqSpy).toHaveBeenCalledWith("id", "prod-1");

    // Guard check inside adapter itself
    await expect(
      adapter.updateProductMetadata(
        "prod-1",
        {
          name: "Forced",
          category_id: "cat-boards",
          price: 100,
          original_price: null,
          is_active: true,
          badge: null,
          is_featured: false,
          image_url: null,
          description: null,
          stock: 123,
        } as unknown as Parameters<BulkImportDbAdapter["updateProductMetadata"]>[1]
      )
    ).rejects.toThrow(/SECURITY_INVARIANT_VIOLATION/);
  });

  it("handles concurrent slug conflicts on INSERT without overwriting stock or retrying via upsert", async () => {
    const parsed: ParsedExcelWorkbook = {
      sheetName: "Products",
      headers: [...TEMPLATE_COLUMNS],
      rows: [
        makeRow(2, { slug: "raced-before-write", name: "Raced 1" }),
        makeRow(3, { slug: "raced-during-insert", name: "Raced 2" }),
        makeRow(4, { slug: "clean-new-product", name: "Clean Product" }),
        makeRow(5, { slug: "esp32-devkit-v1", name: "Existing Fails Update", stock: 500 }),
      ],
    };

    const preview = validateAndBuildImportPreview(parsed, CATEGORIES, EXISTING_PRODUCTS);
    const updateCalls: Array<Record<string, unknown>> = [];

    const mockAdapter: BulkImportDbAdapter = {
      // Simulate `raced-before-write` getting inserted concurrently before write phase
      fetchExistingProductsBySlugs: vi.fn().mockResolvedValue([
        { id: "prod-1", slug: "esp32-devkit-v1", stock: 42 },
        { id: "prod-raced", slug: "raced-before-write", stock: 80 },
      ]),
      // Batch insert fails due to unique violation on `raced-during-insert`
      insertProductsBatch: vi.fn().mockResolvedValue({
        error: { code: "23505", message: "duplicate key value violates unique constraint" },
      }),
      insertSingleProduct: vi.fn(async (payload: NewProductInsertPayload) => {
        if (payload.slug === "raced-during-insert") {
          return {
            error: { code: "23505", message: "duplicate key value violates unique constraint" },
          };
        }
        return { error: null };
      }),
      updateProductMetadata: vi.fn(async (_id, payload) => {
        updateCalls.push(payload as unknown as Record<string, unknown>);
        return { error: { code: "42501", message: "Simulated update failure" } };
      }),
    };

    const result = await executeBulkProductImport(preview, mockAdapter);

    expect(result.insertedCount).toBe(1);
    expect(result.updatedCount).toBe(0);
    expect(result.failedCount).toBe(3);
    expect(result.hasPartialFailure).toBe(true);
    expect(result.failures.map((f) => f.rowNumber)).toEqual([2, 3, 5]);
    expect(updateCalls).toHaveLength(1);
    expect("stock" in updateCalls[0]).toBe(false);
  });

  it("chunks database inserts and updates into batches of at most 50 rows", async () => {
    const rows = Array.from({ length: 105 }, (_, idx) =>
      makeRow(idx + 2, { slug: `batch-item-${idx + 1}`, name: `Batch Item ${idx + 1}` })
    );
    const parsed: ParsedExcelWorkbook = {
      sheetName: "Products",
      headers: [...TEMPLATE_COLUMNS],
      rows,
    };

    const preview = validateAndBuildImportPreview(parsed, CATEGORIES, []);
    const batchSizes: number[] = [];

    const mockAdapter: BulkImportDbAdapter = {
      fetchExistingProductsBySlugs: vi.fn().mockResolvedValue([]),
      insertProductsBatch: vi.fn(async (payloads) => {
        batchSizes.push(payloads.length);
        return { error: null };
      }),
      insertSingleProduct: vi.fn(),
      updateProductMetadata: vi.fn(),
    };

    const result = await executeBulkProductImport(preview, mockAdapter);
    expect(result.insertedCount).toBe(105);
    expect(result.failedCount).toBe(0);
    expect(batchSizes).toEqual([IMPORT_BATCH_SIZE, IMPORT_BATCH_SIZE, 5]);
  });
});
