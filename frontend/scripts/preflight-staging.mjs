import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PRODUCTION_PROJECT_REF = "bcynbivxbunlbpmxumjq";
export const REQUIRED_STAGING_PROJECT_REF = "xhvvhgixuzyukqzmagpo";
export const REQUIRED_STAGING_SUPABASE_URL = `https://${REQUIRED_STAGING_PROJECT_REF}.supabase.co`;
export const REQUIRED_VARS = [
  "VITE_SUPABASE_URL",
  "VITE_SUPABASE_PUBLISHABLE_KEY",
  "VITE_BACKEND_URL",
  "VITE_RAZORPAY_KEY_ID",
];

function stripSurroundingQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1).trim();
  }
  return value;
}

export function parseEnvFile(filePath) {
  const content = fs.readFileSync(filePath, "utf8");
  const env = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    const val = stripSurroundingQuotes(line.slice(eqIndex + 1).trim());
    env[key] = val;
  }
  return env;
}

function isPlaceholder(value) {
  if (!value) return true;
  if (/^(your_|replace_|changeme|placeholder|<)/i.test(value)) return true;
  if (value.includes("<") || value.includes(">")) return true;
  if (/X{6,}/.test(value)) return true;
  return false;
}

function decodeJwtPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const json = Buffer.from(padded, "base64").toString("utf8");
    const parsed = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Validates strictly against `frontend/.env.staging` (never falls back to `.env.local`).
 * Never prints or returns secret values.
 */
export function validateFrontendStagingEnv(envPath) {
  const resolvedPath =
    envPath || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env.staging");

  const results = [];
  const errors = [];

  if (!fs.existsSync(resolvedPath)) {
    return {
      ok: false,
      fileExists: false,
      results: REQUIRED_VARS.map((name) => ({ name, ok: false, reason: "staging file missing" })),
      errors: [`Staging environment file is missing: ${path.basename(resolvedPath)}`],
    };
  }

  // Parse ONLY .env.staging so Vite .env.local production keys can never satisfy validation
  const stagingEnv = parseEnvFile(resolvedPath);

  // Guard against hostile process.env overrides pointing to production
  if (process.env.VITE_SUPABASE_URL && process.env.VITE_SUPABASE_URL.includes(PRODUCTION_PROJECT_REF)) {
    errors.push("Process environment VITE_SUPABASE_URL targets production project; staging startup aborted.");
  }
  if (process.env.VITE_RAZORPAY_KEY_ID && process.env.VITE_RAZORPAY_KEY_ID.startsWith("rzp_live_")) {
    errors.push("Process environment VITE_RAZORPAY_KEY_ID uses a live Razorpay key; staging startup aborted.");
  }

  // 1. VITE_SUPABASE_URL
  const supabaseUrl = (stagingEnv.VITE_SUPABASE_URL || "").replace(/\/+$/, "");
  if (!supabaseUrl || isPlaceholder(supabaseUrl)) {
    results.push({ name: "VITE_SUPABASE_URL", ok: false, reason: "missing or placeholder" });
    errors.push("VITE_SUPABASE_URL is missing or unfilled.");
  } else if (supabaseUrl.includes(PRODUCTION_PROJECT_REF)) {
    results.push({ name: "VITE_SUPABASE_URL", ok: false, reason: "points to production" });
    errors.push("VITE_SUPABASE_URL points to production project ref; strictly forbidden in staging.");
  } else if (supabaseUrl !== REQUIRED_STAGING_SUPABASE_URL) {
    results.push({ name: "VITE_SUPABASE_URL", ok: false, reason: "does not match staging URL" });
    errors.push(`VITE_SUPABASE_URL does not match required staging project (${REQUIRED_STAGING_PROJECT_REF}).`);
  } else {
    results.push({ name: "VITE_SUPABASE_URL", ok: true, reason: "matches staging project" });
  }

  // 2. VITE_SUPABASE_PUBLISHABLE_KEY
  const publishableKey = stagingEnv.VITE_SUPABASE_PUBLISHABLE_KEY || "";
  if (!publishableKey || isPlaceholder(publishableKey)) {
    results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: false, reason: "missing or placeholder" });
    errors.push("VITE_SUPABASE_PUBLISHABLE_KEY is missing or unfilled placeholder.");
  } else {
    const claims = decodeJwtPayload(publishableKey);
    if (claims) {
      if (claims.role === "service_role") {
        results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: false, reason: "service_role key forbidden in frontend" });
        errors.push("VITE_SUPABASE_PUBLISHABLE_KEY must be an anon/publishable key, never service_role.");
      } else if (claims.ref === PRODUCTION_PROJECT_REF) {
        results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: false, reason: "JWT ref belongs to production" });
        errors.push("VITE_SUPABASE_PUBLISHABLE_KEY JWT belongs to production project; strictly forbidden.");
      } else if (claims.ref && claims.ref !== REQUIRED_STAGING_PROJECT_REF) {
        results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: false, reason: "JWT ref does not match staging" });
        errors.push("VITE_SUPABASE_PUBLISHABLE_KEY JWT ref does not match staging project.");
      } else {
        results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: true, reason: "present (staging JWT)" });
      }
    } else if (publishableKey.startsWith("sb_publishable_") && publishableKey.length >= 24) {
      results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: true, reason: "present (publishable key)" });
    } else {
      results.push({ name: "VITE_SUPABASE_PUBLISHABLE_KEY", ok: false, reason: "unrecognized key format" });
      errors.push("VITE_SUPABASE_PUBLISHABLE_KEY format is invalid.");
    }
  }

  // 3. VITE_BACKEND_URL
  const backendUrl = stagingEnv.VITE_BACKEND_URL || "";
  if (!backendUrl || isPlaceholder(backendUrl)) {
    results.push({ name: "VITE_BACKEND_URL", ok: false, reason: "missing or placeholder" });
    errors.push("VITE_BACKEND_URL is missing or unfilled.");
  } else {
    let parsedUrl = null;
    try {
      parsedUrl = new URL(backendUrl);
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl || (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")) {
      results.push({ name: "VITE_BACKEND_URL", ok: false, reason: "invalid URL" });
      errors.push("VITE_BACKEND_URL must be a valid http:// or https:// URL.");
    } else if (backendUrl.includes(PRODUCTION_PROJECT_REF)) {
      results.push({ name: "VITE_BACKEND_URL", ok: false, reason: "contains production ref" });
      errors.push("VITE_BACKEND_URL references production project.");
    } else {
      results.push({ name: "VITE_BACKEND_URL", ok: true, reason: "present (valid URL)" });
    }
  }

  // 4. VITE_RAZORPAY_KEY_ID
  const razorpayKey = stagingEnv.VITE_RAZORPAY_KEY_ID || "";
  if (!razorpayKey || isPlaceholder(razorpayKey)) {
    results.push({ name: "VITE_RAZORPAY_KEY_ID", ok: false, reason: "missing or placeholder" });
    errors.push("VITE_RAZORPAY_KEY_ID is missing or unfilled placeholder.");
  } else if (razorpayKey.startsWith("rzp_live_")) {
    results.push({ name: "VITE_RAZORPAY_KEY_ID", ok: false, reason: "live key forbidden in staging" });
    errors.push("VITE_RAZORPAY_KEY_ID uses a live key (rzp_live_*); only rzp_test_* is permitted.");
  } else if (!/^rzp_test_[A-Za-z0-9]{8,}$/.test(razorpayKey)) {
    results.push({ name: "VITE_RAZORPAY_KEY_ID", ok: false, reason: "must start with rzp_test_" });
    errors.push("VITE_RAZORPAY_KEY_ID must be a valid Razorpay test key starting with 'rzp_test_'.");
  } else {
    results.push({ name: "VITE_RAZORPAY_KEY_ID", ok: true, reason: "valid rzp_test_ key" });
  }

  return {
    ok: errors.length === 0,
    fileExists: true,
    results,
    errors,
  };
}

export function assertFrontendStagingEnv(envPath) {
  const report = validateFrontendStagingEnv(envPath);
  if (!report.ok) {
    const details = report.errors.map((e) => `  - ${e}`).join("\n");
    throw new Error(
      `[FRONTEND STAGING PREFLIGHT FAILED] Refusing to start in staging mode (fail-closed):\n${details}`
    );
  }
  return report;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const customPath = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
  const report = validateFrontendStagingEnv(customPath);

  console.log("==================================================================");
  console.log("IoT Haven — Frontend Staging Configuration Preflight");
  console.log("==================================================================");
  console.log(`Staging file present: ${report.fileExists ? "YES" : "NO"}`);
  for (const item of report.results) {
    console.log(`  [${item.ok ? "PASS" : "FAIL"}] ${item.name} — ${item.reason}`);
  }
  console.log("------------------------------------------------------------------");

  if (!report.ok) {
    console.error(`PREFLIGHT FAILED (${report.errors.length} issue(s)). Staging startup blocked.`);
    process.exit(1);
  }

  console.log("PREFLIGHT PASSED: All staging frontend variables validated.");
  process.exit(0);
}
