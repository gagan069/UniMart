/**
 * UniMart Cloud Mode — Server-Only Configuration
 *
 * Strictly reads private credentials and security toggles from server process.env.
 * Never imports VITE_* secrets, never falls back to hardcoded external URLs or friend credentials.
 */

export const CLOUD_SCHEMA_VERSION = 'C4-v1';

export const DEFAULT_SESSION_MAX_AGE_SECONDS = 12 * 60 * 60; // 12 hours
export const REMEMBER_ME_SESSION_MAX_AGE_SECONDS = 14 * 24 * 60 * 60; // 14 days (Firebase max)
export const MAX_RECENT_AUTH_AGE_SECONDS = 300; // 5 minutes for session cookie minting
export const REALTIME_TOKEN_TTL_MS = 55 * 60 * 1000; // 55-min max TTL for listener custom token
export const MAX_AUTH_BODY_BYTES = 16 * 1024; // 16 KB cap for auth JSON requests
export const MAX_MESSAGE_JSON_BODY_BYTES = 16 * 1024; // 16 KB cap for messaging JSON requests
export const MAX_LISTING_JSON_BODY_BYTES = 64 * 1024; // 64 KB cap for metadata-only listing JSON
export const MAX_PHOTO_UPLOAD_BODY_BYTES = 2_200_000; // 2.2 MB cap (< Vercel 4.5 MB limit)
export const MAX_DECODED_PHOTO_BYTES = 1_500_000; // 1.5 MB decoded image cap
export const DEFAULT_UNVERIFIED_HOLD_MS = 15 * 60 * 1000; // 15 minutes for unverified Student ID hold
export const DEFAULT_MAX_STORAGE_BYTES = 800 * 1024 * 1024; // 800 MB soft cap on Hobby 1 GB
export const DEFAULT_MAX_BLOB_COUNT = 1500;
export const DEFAULT_STAGED_UPLOAD_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

function parseBooleanEnv(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

function parseIntEnv(raw, fallback, { min = 0 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function normalizeOriginEntry(entry) {
  const cleaned = String(entry || '').trim().replace(/\/+$/, '').toLowerCase();
  if (!cleaned || cleaned === 'null') return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function parseAllowedOrigins(raw) {
  if (!raw || !String(raw).trim()) return [];
  return String(raw)
    .split(',')
    .map(normalizeOriginEntry)
    .filter(Boolean);
}

function collectVercelPlatformOrigins(env) {
  const origins = [];
  for (const key of ['VERCEL_URL', 'VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_BRANCH_URL']) {
    const val = String(env[key] || '').trim().toLowerCase();
    if (!val) continue;
    const candidate = val.startsWith('http://') || val.startsWith('https://') ? val : `https://${val}`;
    const norm = normalizeOriginEntry(candidate);
    if (norm && !origins.includes(norm)) {
      origins.push(norm);
    }
  }
  return origins;
}

export function loadCloudConfig(env = process.env) {
  const isVercel = env.VERCEL === '1' || Boolean(env.VERCEL_URL);
  const isProd = isVercel || env.NODE_ENV === 'production';
  const authEmulatorHost = (env.FIREBASE_AUTH_EMULATOR_HOST || '').trim() || null;
  const firestoreEmulatorHost = (env.FIRESTORE_EMULATOR_HOST || '').trim() || null;
  const isEmulator = Boolean(authEmulatorHost || firestoreEmulatorHost);

  const cookieName = (env.UNIMART_CLOUD_COOKIE_NAME || 'unimart_cloud_session').trim() || 'unimart_cloud_session';
  const cookieSecure = parseBooleanEnv(
    env.UNIMART_CLOUD_COOKIE_SECURE,
    isProd && !isEmulator
  );

  const googleAuthEnabled = parseBooleanEnv(env.UNIMART_CLOUD_GOOGLE_AUTH_ENABLED, false);
  const allowedOrigins = parseAllowedOrigins(env.UNIMART_CLOUD_ALLOWED_ORIGINS);
  const vercelPlatformOrigins = collectVercelPlatformOrigins(env);
  const requireOriginInProd = parseBooleanEnv(env.UNIMART_CLOUD_REQUIRE_ORIGIN_IN_PROD, true);
  const continueUrl = (env.UNIMART_CLOUD_CONTINUE_URL || '').trim() || null;

  const projectId = (
    env.FIREBASE_PROJECT_ID ||
    env.GCLOUD_PROJECT ||
    env.GOOGLE_CLOUD_PROJECT ||
    ''
  ).trim() || null;

  const serviceAccountJson = (env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() || null;

  const blobToken = (env.BLOB_READ_WRITE_TOKEN || '').trim() || null;
  const blobStoreId = (env.BLOB_STORE_ID || '').trim() || null;
  const vercelOidcToken = (env.VERCEL_OIDC_TOKEN || '').trim() || null;
  const localBlobDir = (env.UNIMART_CLOUD_LOCAL_BLOB_DIR || '').trim() || null;

  const unverifiedStudentIdHoldMs = parseIntEnv(
    env.UNIMART_CLOUD_UNVERIFIED_HOLD_MS,
    DEFAULT_UNVERIFIED_HOLD_MS,
    { min: 100 }
  );
  const maxStorageBytes = parseIntEnv(
    env.UNIMART_CLOUD_MAX_STORAGE_BYTES,
    DEFAULT_MAX_STORAGE_BYTES,
    { min: 1024 }
  );
  const maxBlobCount = parseIntEnv(
    env.UNIMART_CLOUD_MAX_BLOB_COUNT,
    DEFAULT_MAX_BLOB_COUNT,
    { min: 1 }
  );
  const stagedUploadTtlMs = parseIntEnv(
    env.UNIMART_CLOUD_STAGED_TTL_MS,
    DEFAULT_STAGED_UPLOAD_TTL_MS,
    { min: 100 }
  );
  const publicCacheTtlMs = parseIntEnv(
    env.UNIMART_CLOUD_PUBLIC_CACHE_TTL_MS,
    0,
    { min: 0 }
  );

  return {
    schemaVersion: CLOUD_SCHEMA_VERSION,
    isVercel,
    isProd,
    isEmulator,
    authEmulatorHost,
    firestoreEmulatorHost,
    projectId,
    serviceAccountJson,
    blobToken,
    blobStoreId,
    vercelOidcToken,
    localBlobDir,
    cookieName,
    cookieSecure,
    googleAuthEnabled,
    allowedOrigins,
    vercelPlatformOrigins,
    requireOriginInProd,
    continueUrl,
    unverifiedStudentIdHoldMs,
    maxStorageBytes,
    maxBlobCount,
    stagedUploadTtlMs,
    publicCacheTtlMs,
    defaultSessionMaxAgeSeconds: DEFAULT_SESSION_MAX_AGE_SECONDS,
    rememberMeSessionMaxAgeSeconds: REMEMBER_ME_SESSION_MAX_AGE_SECONDS,
    maxRecentAuthAgeSeconds: MAX_RECENT_AUTH_AGE_SECONDS
  };
}
