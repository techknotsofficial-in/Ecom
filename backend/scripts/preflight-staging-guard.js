/**
 * IoT Haven — Staging Preflight Safety Guard
 *
 * Verifies that the staging environment is strictly isolated from production
 * before any migration, test runner, or staging server can execute.
 *
 * Interlocks Enforced:
 * 1. REFUSES connection if Supabase URL matches production project reference (bcynbivxbunlbpmxumjq).
 * 2. REFUSES connection if Razorpay Key ID uses live credentials (rzp_live_*).
 * 3. REQUIRES valid Razorpay Test Mode credentials (rzp_test_*).
 * 4. VERIFIES that backend service role key and webhook secrets are configured.
 */

const fs = require("fs");
const path = require("path");

const PRODUCTION_PROJECT_REF = "bcynbivxbunlbpmxumjq";
const REQUIRED_STAGING_PROJECT_REF = "xhvvhgixuzyukqzmagpo";

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, "utf8");
  const env = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx !== -1) {
      env[trimmed.substring(0, idx).trim()] = trimmed.substring(idx + 1).trim();
    }
  }
  return env;
}

function runPreflightGuard(options = {}) {
  const envPath = options.envPath || path.resolve(__dirname, "../.env.staging");
  const isExplicitFile = fs.existsSync(envPath);
  const targetEnv = isExplicitFile ? loadEnvFile(envPath) : process.env;

  console.log("==================================================================");
  console.log("IoT Haven — Staging Preflight Isolation Guard");
  console.log("Source:", isExplicitFile ? path.basename(envPath) : "process.env");
  console.log("==================================================================");

  const errors = [];
  const warnings = [];

  const supabaseUrl = targetEnv.SUPABASE_URL || targetEnv.VITE_SUPABASE_URL || "";
  const razorpayKey = targetEnv.RAZORPAY_KEY_ID || targetEnv.VITE_RAZORPAY_KEY_ID || "";
  const allowedOrigins = targetEnv.ALLOWED_ORIGINS || "";

  // 1. Supabase Project Reference Extraction and Validation
  let extractedRef = null;
  const match = supabaseUrl.match(/^https:\/\/([a-z0-9_-]+)\.supabase\.co/i);
  if (match) {
    extractedRef = match[1];
  }

  if (!supabaseUrl) {
    errors.push(`[MISSING CONFIGURATION] Staging SUPABASE_URL is not set.`);
  } else if (extractedRef === PRODUCTION_PROJECT_REF || supabaseUrl.includes(PRODUCTION_PROJECT_REF)) {
    errors.push(
      `[CRITICAL INTERLOCK TRIGGERED] Target Supabase URL points to PRODUCTION project reference (${PRODUCTION_PROJECT_REF})! Connection strictly refused.`
    );
  } else if (extractedRef !== REQUIRED_STAGING_PROJECT_REF) {
    errors.push(
      `[TARGET MISMATCH] Supabase project reference '${extractedRef || "unknown"}' does not match required staging project reference '${REQUIRED_STAGING_PROJECT_REF}'.`
    );
  } else {
    console.log(`[PASS] Supabase Reference: Verified confirmed staging project reference (${REQUIRED_STAGING_PROJECT_REF})`);
  }

  // 2. Razorpay Live Key Interlock
  if (razorpayKey.startsWith("rzp_live_")) {
    errors.push(
      `[CRITICAL INTERLOCK TRIGGERED] Live Razorpay credentials (${razorpayKey.substring(0, 12)}...) detected in staging! Only rzp_test_* keys are permitted.`
    );
  } else if (razorpayKey.startsWith("rzp_test_")) {
    console.log(`[PASS] Payment Gateway Mode: Verified Razorpay Test Mode (${razorpayKey.substring(0, 12)}...)`);
  } else {
    errors.push(
      `[MISSING CONFIGURATION] Staging RAZORPAY_KEY_ID must begin with 'rzp_test_'. Current: '${razorpayKey ? razorpayKey.substring(0, 8) + "..." : "<empty>"}'`
    );
  }

  // 3. Staging CORS Origin Warning
  if (allowedOrigins.includes("https://iothaven.com") && !allowedOrigins.includes("staging")) {
    warnings.push(
      `[WARNING] Production domain (https://iothaven.com) found in ALLOWED_ORIGINS. Staging backend should only whitelist staging frontend domains.`
    );
  } else if (allowedOrigins) {
    console.log(`[PASS] CORS Isolation: Configured for staging origins (${allowedOrigins})`);
  }

  // 4. Shiprocket Staging Isolation Interlock
  const disableShipping = (targetEnv.DISABLE_SHIPPING_DISPATCH || "").trim().toLowerCase() === "true";
  const hasShiprocketCreds = Boolean(
    (targetEnv.SHIPROCKET_EMAIL || "").trim() || (targetEnv.SHIPROCKET_PASSWORD || "").trim()
  );

  if (hasShiprocketCreds && !disableShipping) {
    errors.push(
      `[CRITICAL INTERLOCK TRIGGERED] Shiprocket credentials are set in staging while DISABLE_SHIPPING_DISPATCH is not 'true'. Clear Shiprocket credentials or set DISABLE_SHIPPING_DISPATCH=true.`
    );
  } else if (hasShiprocketCreds) {
    warnings.push(
      `[WARNING] Shiprocket credentials are present in staging config. Clear them in addition to keeping DISABLE_SHIPPING_DISPATCH=true.`
    );
  } else if (!disableShipping) {
    errors.push(
      `[MISSING CONFIGURATION] DISABLE_SHIPPING_DISPATCH must be set to 'true' in staging.`
    );
  } else {
    console.log(`[PASS] Logistics Isolation: Shiprocket dispatch disabled in staging.`);
  }

  // 5. Required Secret Placeholders Check
  const requiredKeys = ["SUPABASE_SERVICE_ROLE_KEY", "RAZORPAY_KEY_SECRET", "RAZORPAY_WEBHOOK_SECRET"];
  for (const k of requiredKeys) {
    const val = targetEnv[k] || "";
    if (!val || val.includes("your_") || val.includes("<")) {
      errors.push(`[MISSING SECRET] '${k}' is not set or contains an unfilled placeholder.`);
    }
  }

  console.log("------------------------------------------------------------------");
  if (warnings.length > 0) {
    warnings.forEach((w) => console.warn(w));
  }

  if (errors.length > 0) {
    console.error(`PREFLIGHT FAILED: ${errors.length} isolation error(s) detected:`);
    errors.forEach((e) => console.error(`  ❌ ${e}`));
    console.error("Execution ABORTED. Staging cannot proceed with current configuration.");
    console.log("==================================================================");
    return false;
  }

  console.log("✅ ALL PREFLIGHT ISOLATION CHECKS PASSED.");
  console.log("Staging environment is strictly segregated from production.");
  console.log("==================================================================");
  return true;
}

if (require.main === module) {
  const customEnv = process.argv[2] ? path.resolve(process.argv[2]) : undefined;
  const passed = runPreflightGuard({ envPath: customEnv });
  process.exit(passed ? 0 : 1);
}

module.exports = { runPreflightGuard, PRODUCTION_PROJECT_REF, REQUIRED_STAGING_PROJECT_REF };
