/**
 * UniMart Cloud Mode — Server-Authoritative Auth, Session Cookie, CSRF & Rate-Limit Guards
 *
 * Security invariants enforced independently of Firestore security rules:
 *   1. Firebase Admin SDK cryptographic verification of ID tokens & session cookies
 *      (signature, audience, issuer, expiry, and revocation).
 *   2. Exact @chitkara.edu.in domain check and verified email enforcement.
 *   3. Firestore authoritative profile check: profileComplete === true, accountStatus === 'active',
 *      and single authoritative role source (`users/{uid}.role`).
 *   4. Single-session ordinary-logout revocation (`revokedSessions/{sha256(cookie)}`)
 *      distinct from global revocation (`revokeRefreshTokens` + `sessionsRevokedAtMs`).
 *   5. Same-origin CSRF check (`X-Requested-With: UniMart` + Origin/Referer host match).
 */

import crypto from 'node:crypto';
import { getCloudAdmin } from './firebaseAdmin.js';
import { ApiError, clearSessionCookie, readCookie } from './httpUtils.js';
import { normalizeChitkaraEmail, toPublicUserMap } from './validators.js';

const rateBuckets = new Map();

export function resetRateLimiter() {
  rateBuckets.clear();
}

export function enforceRateLimit(key, maxAttempts, windowSeconds, message) {
  const now = Date.now();
  const cutoff = now - windowSeconds * 1000;
  let timestamps = rateBuckets.get(key) || [];
  timestamps = timestamps.filter((t) => t > cutoff);
  if (timestamps.length >= maxAttempts) {
    const oldest = timestamps[0];
    const retryAfter = Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - now) / 1000));
    rateBuckets.set(key, timestamps);
    throw ApiError.tooManyRequests(message || 'Too many requests. Please wait briefly.', retryAfter);
  }
  timestamps.push(now);
  rateBuckets.set(key, timestamps);
  // Bounded memory guard for long-lived instances
  if (rateBuckets.size > 5000) {
    const firstKey = rateBuckets.keys().next().value;
    if (firstKey) rateBuckets.delete(firstKey);
  }
}

export function hashSessionCookie(rawCookie) {
  return crypto.createHash('sha256').update(String(rawCookie), 'utf8').digest('hex');
}

function extractOrigin(req) {
  const origin = req.headers?.origin;
  if (typeof origin === 'string' && origin.trim()) {
    return origin.trim().replace(/\/+$/, '').toLowerCase();
  }
  const referer = req.headers?.referer;
  if (typeof referer === 'string' && referer.trim()) {
    try {
      const parsed = new URL(referer.trim());
      return parsed.origin.toLowerCase();
    } catch {
      return null;
    }
  }
  return null;
}

export function verifyCsrf(req, config, { requireJsonContentType = true } = {}) {
  const requestedWith = String(req.headers?.['x-requested-with'] || '').trim();
  if (requestedWith.toLowerCase() !== 'unimart') {
    throw ApiError.forbidden('CSRF_HEADER_REQUIRED', 'Missing required X-Requested-With security header.');
  }

  if (requireJsonContentType) {
    const ct = String(req.headers?.['content-type'] || '').toLowerCase();
    if (!ct.includes('application/json')) {
      throw ApiError.unsupportedMediaType('Content-Type must be application/json.');
    }
  }

  const requestOrigin = extractOrigin(req);
  if (requestOrigin) {
    const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '').trim().toLowerCase();
    const expectedSameOrigins = new Set(config.allowedOrigins || []);
    if (host) {
      expectedSameOrigins.add(`http://${host}`);
      expectedSameOrigins.add(`https://${host}`);
    }
    if (process.env.VERCEL_URL) {
      expectedSameOrigins.add(`https://${String(process.env.VERCEL_URL).trim().toLowerCase()}`);
    }
    if (!expectedSameOrigins.has(requestOrigin)) {
      throw ApiError.forbidden('CSRF_ORIGIN_MISMATCH', 'Cross-origin request rejected.');
    }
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

  // Explicitly verify project audience & issuer match when projectId is known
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
  const { auth, db, config } = getCloudAdmin();
  const rawCookie = readCookie(req, config.cookieName);

  if (!rawCookie) {
    if (optional) return null;
    throw ApiError.unauthorized('UNAUTHENTICATED', 'Authentication required. Please sign in.');
  }

  let decoded;
  try {
    decoded = await auth.verifySessionCookie(rawCookie, true);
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
  const cookieHash = hashSessionCookie(rawCookie);
  const userRef = db.doc(`users/${uid}`);
  const revokedRef = db.doc(`revokedSessions/${cookieHash}`);

  const [userSnap, revokedSnap] = await db.getAll(userRef, revokedRef);

  // 1. Check single-browser ordinary-logout revocation tombstone
  if (revokedSnap.exists) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.unauthorized('SESSION_REVOKED', 'This session was logged out. Please sign in again.');
  }

  // 2. Check completed student profile exists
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

  // 3. Check global revocation watermark (defense-in-depth alongside Firebase tokensValidAfterTime)
  // Note: Firebase JWT auth_time is rounded to whole seconds, so compare at second precision
  // or check issued-at (`iat`) in milliseconds against `sessionsRevokedAtMs`.
  const cookieIssuedAtMs = Number(decoded.iat || 0) * 1000;
  const revokedAtMs = Number(userDoc.sessionsRevokedAtMs || 0);
  if (revokedAtMs > 0 && cookieIssuedAtMs <= revokedAtMs) {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.unauthorized('SESSION_REVOKED', 'All sessions for this account were revoked. Please sign in again.');
  }

  // 4. Verify active account status
  if (userDoc.accountStatus !== 'active') {
    if (clearInvalidCookie && res) {
      clearSessionCookie(res, config.cookieName, config.cookieSecure);
    }
    if (optional) return null;
    throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
  }

  // 5. Verify email verified + exact university domain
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

  return {
    uid,
    rawCookie,
    cookieHash,
    decoded,
    userDoc,
    user: toPublicUserMap({ ...userDoc, emailVerified: true })
  };
}

export async function requireVerified(req, res) {
  return resolveAuthenticatedSession(req, res, { optional: false, clearInvalidCookie: true });
}

export async function requireAdmin(req, res) {
  const session = await requireVerified(req, res);
  // Single authoritative role source: Firestore `users/{uid}.role`
  if (session.userDoc.role !== 'admin') {
    throw ApiError.forbidden('ADMIN_REQUIRED', 'Campus administrator privileges are required.');
  }
  return session;
}
