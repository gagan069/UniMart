/**
 * UniMart Cloud Mode — Server-Authoritative Auth, Session Cookie, CSRF & Distributed Rate-Limit Guards
 *
 * Security invariants enforced independently of Firestore security rules:
 *   1. Firebase Admin SDK cryptographic verification of ID tokens & session cookies
 *      (signature, audience, issuer, expiry, and revocation).
 *   2. Exact @chitkara.edu.in domain check and verified email enforcement.
 *   3. Firestore authoritative profile check: profileComplete === true, accountStatus === 'active',
 *      and single authoritative role source (`users/{uid}.role`).
 *   4. Single-session ordinary-logout revocation (`revokedSessions/{sha256(cookie)}`) with
 *      bounded opportunistic cleanup, distinct from global revocation (`revokeRefreshTokens` + `sessionsRevokedAtMs`).
 *   5. Production-hardened CSRF guard: explicitly trusted origins only (NEVER trusts client-supplied
 *      `X-Forwarded-Host`), rejects `Origin: null` and cross-site `Sec-Fetch-Site`, requires
 *      `X-Requested-With: UniMart`, and defines explicit missing Origin/Referer policy.
 *   6. Distributed Firestore-backed rate limits + cheap per-instance burst pre-guard.
 */

import crypto from 'node:crypto';
import { getCloudAdmin } from './firebaseAdmin.js';
import { ApiError, clearSessionCookie, readCookie } from './httpUtils.js';
import { normalizeChitkaraEmail, toPublicUserMap } from './validators.js';
import {
  checkDistributedRateLimit,
  enforceDistributedRateLimit,
  enforceMemoryRateLimit,
  resetMemoryRateLimiter,
  cleanupExpiredRateLimits
} from './rateLimiter.js';

export {
  checkDistributedRateLimit,
  enforceDistributedRateLimit,
  enforceMemoryRateLimit as enforceRateLimit,
  resetMemoryRateLimiter as resetRateLimiter,
  cleanupExpiredRateLimits
};

const requestSessionCache = new WeakMap();

export function hashSessionCookie(rawCookie) {
  return crypto.createHash('sha256').update(String(rawCookie), 'utf8').digest('hex');
}

/**
 * Extracts an unverified `sub` (uid) from a JWT cookie payload purely to prefetch
 * the matching Firestore user document in parallel with cryptographic verification.
 * The caller MUST still run `auth.verifySessionCookie(rawCookie, true)` and verify
 * `speculativeUid === decoded.uid` before trusting any prefetched document.
 */
function extractUnverifiedJwtSubject(rawCookie) {
  try {
    const parts = String(rawCookie).split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson);
    const candidate = typeof payload?.sub === 'string'
      ? payload.sub
      : (typeof payload?.user_id === 'string' ? payload.user_id : null);
    if (!candidate || !/^[A-Za-z0-9_-]{6,128}$/.test(candidate)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export async function cleanupExpiredRevokedSessions(db, { nowMs = Date.now(), limit = 10 } = {}) {
  try {
    const snap = await db
      .collection('revokedSessions')
      .where('expiresAtMs', '<=', nowMs)
      .limit(limit)
      .get();
    if (snap.empty) return 0;
    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
    return snap.size;
  } catch {
    return 0;
  }
}

function isLocalDevHost(host) {
  if (!host || typeof host !== 'string') return false;
  const trimmed = host.trim().toLowerCase();
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(trimmed);
}

function buildTrustedOrigins(req, config) {
  const trusted = new Set();
  for (const origin of config.allowedOrigins || []) {
    trusted.add(origin);
  }
  for (const origin of config.vercelPlatformOrigins || []) {
    trusted.add(origin);
  }
  // NEVER trust client-supplied `x-forwarded-host`!
  // Only allow local loopback `Host` header in non-production / emulator mode.
  if (!config.isProd || config.isEmulator) {
    const hostHeader = String(req.headers?.host || '').trim().toLowerCase();
    if (isLocalDevHost(hostHeader)) {
      trusted.add(`http://${hostHeader}`);
      trusted.add(`https://${hostHeader}`);
    }
  }
  return trusted;
}

export function verifyCsrf(req, config, { requireJsonContentType = true } = {}) {
  // 1. Custom non-simple header blocks HTML form submissions and simple cross-origin requests
  const requestedWith = String(req.headers?.['x-requested-with'] || '').trim();
  if (requestedWith.toLowerCase() !== 'unimart') {
    throw ApiError.forbidden('CSRF_HEADER_REQUIRED', 'Missing required X-Requested-With security header.');
  }

  // 2. Enforce JSON Content-Type where expected
  if (requireJsonContentType) {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    const mediaType = ct.split(';', 2)[0].trim();
    if (mediaType !== 'application/json') {
      throw ApiError.unsupportedMediaType('Content-Type must be application/json.');
    }
  }

  const trustedOrigins = buildTrustedOrigins(req, config);
  const rawOrigin = req.headers?.origin;
  const rawReferer = req.headers?.referer;
  const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();

  // 3. Reject cross-site Fetch Metadata headers whenever present
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    throw ApiError.forbidden('CSRF_FETCH_SITE_REJECTED', 'Cross-site state-changing request rejected.');
  }

  // 4. Explicit Origin / Referer verification against trusted origins ONLY
  if (typeof rawOrigin === 'string' && rawOrigin.trim() !== '') {
    const normOrigin = rawOrigin.trim().replace(/\/+$/, '').toLowerCase();
    if (normOrigin === 'null' || !trustedOrigins.has(normOrigin)) {
      throw ApiError.forbidden('CSRF_ORIGIN_MISMATCH', 'Cross-origin request rejected.');
    }
    return;
  }

  if (typeof rawReferer === 'string' && rawReferer.trim() !== '') {
    let refererOrigin = null;
    try {
      const parsed = new URL(rawReferer.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        refererOrigin = parsed.origin.toLowerCase();
      }
    } catch {
      refererOrigin = null;
    }
    if (!refererOrigin || !trustedOrigins.has(refererOrigin)) {
      throw ApiError.forbidden('CSRF_REFERER_MISMATCH', 'Cross-origin referer rejected.');
    }
    return;
  }

  // 5. Both Origin and Referer are absent:
  // In production (non-emulator), browsers send Origin on same-origin POST/PUT/PATCH/DELETE.
  // Require explicit Origin/Referer in production unless `Sec-Fetch-Site: same-origin` is asserted
  // or operator explicitly sets UNIMART_CLOUD_REQUIRE_ORIGIN_IN_PROD=false.
  if (config.isProd && !config.isEmulator && config.requireOriginInProd && secFetchSite !== 'same-origin') {
    throw ApiError.forbidden(
      'CSRF_ORIGIN_REQUIRED',
      'Missing Origin or Referer header on production state-changing request.'
    );
  }
}

export function extractBearerToken(req) {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export async function verifyIncomingIdToken(
  rawToken,
  { requireEmailVerified = true, requireRecentAuth = false, requireGoogleProvider = false } = {}
) {
  if (typeof rawToken !== 'string' || !rawToken.trim()) {
    throw ApiError.unauthorized('MISSING_ID_TOKEN', 'A valid Firebase ID token is required.');
  }

  const { auth, config } = getCloudAdmin();
  let decoded;
  try {
    decoded = await auth.verifyIdToken(rawToken.trim(), true);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'auth/id-token-revoked') {
      throw ApiError.unauthorized('TOKEN_REVOKED', 'Your authentication token has been revoked. Please sign in again.');
    }
    if (code === 'auth/user-disabled') {
      throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
    }
    if (code === 'auth/id-token-expired') {
      throw ApiError.unauthorized('TOKEN_EXPIRED', 'Your authentication token has expired. Please sign in again.');
    }
    throw ApiError.unauthorized('INVALID_ID_TOKEN', 'Invalid or tampered Firebase authentication token.');
  }

  const expectedProjectId = config.projectId || decoded.aud;
  if (expectedProjectId && decoded.aud !== expectedProjectId) {
    throw ApiError.unauthorized('INVALID_TOKEN_AUDIENCE', 'Authentication token audience mismatch.');
  }

  const normalizedEmail = normalizeChitkaraEmail(decoded.email);

  if (requireEmailVerified && decoded.email_verified !== true) {
    throw ApiError.forbidden(
      'EMAIL_NOT_VERIFIED',
      'Verify your @chitkara.edu.in email address using the link sent to your inbox before signing in.'
    );
  }

  if (requireGoogleProvider) {
    const provider = decoded.firebase?.sign_in_provider;
    if (provider !== 'google.com') {
      throw ApiError.forbidden('GOOGLE_PROVIDER_REQUIRED', 'This endpoint requires a genuine Google Sign-In token.');
    }
  }

  if (requireRecentAuth) {
    const authTimeSec = Number(decoded.auth_time || 0);
    const nowSec = Math.floor(Date.now() / 1000);
    const ageSec = nowSec - authTimeSec;
    if (!Number.isFinite(authTimeSec) || authTimeSec <= 0 || ageSec > config.maxRecentAuthAgeSeconds) {
      throw ApiError.unauthorized(
        'RECENT_AUTH_REQUIRED',
        'Recent sign-in is required to establish a session. Please sign in again.'
      );
    }
  }

  return {
    decoded,
    uid: decoded.uid,
    email: normalizedEmail,
    emailVerified: decoded.email_verified === true
  };
}

/**
 * Resolves and validates the caller's session from HttpOnly Firebase Session Cookie.
 * Returns null if unauthenticated when `optional = true`; throws ApiError otherwise.
 */
export async function resolveAuthenticatedSession(req, res, { optional = false, clearInvalidCookie = false } = {}) {
  if (req && typeof req === 'object' && requestSessionCache.has(req)) {
    return requestSessionCache.get(req);
  }

  const { auth, db, config } = getCloudAdmin();
  const rawCookie = readCookie(req, config.cookieName);

  if (!rawCookie) {
    if (optional) return null;
    throw ApiError.unauthorized('UNAUTHENTICATED', 'Authentication required. Please sign in.');
  }

  const cookieHash = hashSessionCookie(rawCookie);
  const revokedRef = db.doc(`revokedSessions/${cookieHash}`);
  const speculativeUid = extractUnverifiedJwtSubject(rawCookie);

  let decoded;
  let prefetchedSnaps = null;
  try {
    const [verifiedDecoded, snaps] = await Promise.all([
      auth.verifySessionCookie(rawCookie, true),
      speculativeUid
        ? db.getAll(db.doc(`users/${speculativeUid}`), revokedRef).catch(() => null)
        : revokedRef.get().then((revSnap) => [null, revSnap]).catch(() => null)
    ]);
    decoded = verifiedDecoded;
    prefetchedSnaps = snaps;
  } catch (err) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    const code = err?.code || '';
    if (optional) return null;
    if (code === 'auth/session-cookie-revoked') {
      throw ApiError.unauthorized('SESSION_REVOKED', 'Your session has been revoked. Please sign in again.');
    }
    if (code === 'auth/session-cookie-expired') {
      throw ApiError.unauthorized('SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
    }
    if (code === 'auth/user-disabled') {
      throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
    }
    throw ApiError.unauthorized('INVALID_SESSION', 'Invalid session. Please sign in again.');
  }

  const uid = decoded.uid;
  const userRef = db.doc(`users/${uid}`);
  let userSnap;
  let revokedSnap;

  if (Array.isArray(prefetchedSnaps) && prefetchedSnaps.length === 2) {
    revokedSnap = prefetchedSnaps[1];
    if (speculativeUid === uid && prefetchedSnaps[0]) {
      userSnap = prefetchedSnaps[0];
    } else {
      userSnap = await userRef.get();
    }
  } else {
    [userSnap, revokedSnap] = await db.getAll(userRef, revokedRef);
  }

  if (revokedSnap.exists) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.unauthorized('SESSION_REVOKED', 'This session was logged out. Please sign in again.');
  }

  if (!userSnap.exists || userSnap.data()?.profileComplete !== true) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.forbidden(
      'PROFILE_INCOMPLETE',
      'Student profile setup is incomplete. Complete registration before accessing UniMart.'
    );
  }

  const userDoc = userSnap.data();

  const cookieIssuedAtMs = Number(decoded.iat || 0) * 1000;
  const revokedAtMs = Number(userDoc.sessionsRevokedAtMs || 0);
  if (revokedAtMs > 0 && cookieIssuedAtMs <= revokedAtMs) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.unauthorized('SESSION_REVOKED', 'All sessions for this account were revoked. Please sign in again.');
  }

  if (userDoc.accountStatus !== 'active') {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
  }

  if (decoded.email_verified !== true) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.forbidden('EMAIL_NOT_VERIFIED', 'Please verify your @chitkara.edu.in email address.');
  }
  try {
    normalizeChitkaraEmail(decoded.email || userDoc.email);
  } catch {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.forbidden('INVALID_EMAIL_DOMAIN', 'Only @chitkara.edu.in accounts are permitted.');
  }

  const session = {
    uid,
    rawCookie,
    cookieHash,
    decoded,
    userDoc,
    user: toPublicUserMap({ ...userDoc, emailVerified: true })
  };

  if (req && typeof req === 'object') {
    requestSessionCache.set(req, session);
  }

  return session;
}

export async function requireVerified(req, res) {
  return resolveAuthenticatedSession(req, res, { optional: false, clearInvalidCookie: true });
}

export async function requireAdmin(req, res) {
  const session = await requireVerified(req, res);
  if (session.userDoc.role !== 'admin') {
    throw ApiError.forbidden('ADMIN_REQUIRED', 'Campus administrator privileges are required.');
  }
  return session;
}
