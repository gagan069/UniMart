/**
 * UniMart Cloud Mode — Server-Only Configuration
 *
 * Strictly reads private credentials and security toggles from server process.env.
 * Never imports VITE_* secrets, never falls back to hardcoded external URLs or friend credentials.
 */

export const DEFAULT_SESSION_MAX_AGE_SECONDS = 12 * 60 * 60; // 12 hours
export const REMEMBER_ME_SESSION_MAX_AGE_SECONDS = 14 * 24 * 60 * 60; // 14 days (Firebase max)
export const MAX_RECENT_AUTH_AGE_SECONDS = 300; // 5 minutes for session cookie minting
export const MAX_AUTH_BODY_BYTES = 16 * 1024; // 16 KB cap for auth JSON requests

function parseBooleanEnv(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const norm = String(raw).trim().toLowerCase();
  if (norm === 'true' || norm === '1' || norm === 'yes') return true;
  if (norm === 'false' || norm === '0' || norm === 'no') return false;
  return fallback;
}

function parseAllowedOrigins(raw) {
  if (!raw || !String(raw).trim()) return [];
  return String(raw)
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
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
  const continueUrl = (env.UNIMART_CLOUD_CONTINUE_URL || '').trim() || null;

  const projectId = (
    env.FIREBASE_PROJECT_ID ||
    env.GCLOUD_PROJECT ||
    env.GOOGLE_CLOUD_PROJECT ||
    ''
  ).trim() || null;

  const serviceAccountJson = (env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim() || null;

  return {
    isVercel,
    isProd,
    isEmulator,
    authEmulatorHost,
    firestoreEmulatorHost,
    projectId,
    serviceAccountJson,
    cookieName,
    cookieSecure,
    googleAuthEnabled,
    allowedOrigins,
    continueUrl,
    defaultSessionMaxAgeSeconds: DEFAULT_SESSION_MAX_AGE_SECONDS,
    rememberMeSessionMaxAgeSeconds: REMEMBER_ME_SESSION_MAX_AGE_SECONDS,
    maxRecentAuthAgeSeconds: MAX_RECENT_AUTH_AGE_SECONDS
  };
}
