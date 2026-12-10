/**
 * UniMart Cloud Mode — Authentication & Health HTTP Handlers (Phase C2)
 *
 * Implements native /api/health, /api/ready, /api/auth/*, and /api/admin/status
 * backed by Firebase Authentication + Cloud Firestore multi-document ACID transactions.
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  ApiError,
  applyNoStoreHeaders,
  clearSessionCookie,
  extractClientIp,
  readCookie,
  readJsonBody,
  sendJson,
  setSessionCookie
} from '../httpUtils.js';
import {
  enforceRateLimit,
  extractBearerToken,
  hashSessionCookie,
  requireAdmin,
  requireVerified,
  resolveAuthenticatedSession,
  verifyCsrf,
  verifyIncomingIdToken
} from '../authGuard.js';
import {
  assertNoPrivilegedFields,
  MIN_PASSWORD_LENGTH,
  normalizeOptionalDepartment,
  toPublicUserMap,
  validateFullName,
  validateStudentId
} from '../validators.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';

function buildAuthConfig(config) {
  return {
    authProvider: 'firebase',
    verificationMode: 'link',
    passwordResetMode: 'link',
    emailDeliveryConfigured: true,
    challengeReady: true,
    googleAuthConfigured: Boolean(config.googleAuthEnabled),
    passwordMinLength: MIN_PASSWORD_LENGTH,
    studentProfileRequired: true
  };
}

async function mintAndAttachSessionCookie({ auth, res, config, idToken, rememberMe, sessionsRevokedAtMs = 0 }) {
  // Firebase session cookie `iat` uses whole-second precision. If a user re-authenticates
  // within the same wall-clock second as a global logout, wait briefly so the fresh
  // cookie's `iat` strictly exceeds `sessionsRevokedAtMs`.
  const revokedSecBoundaryMs = sessionsRevokedAtMs > 0
    ? (Math.floor(sessionsRevokedAtMs / 1000) + 1) * 1000 + 25
    : 0;
  const waitMs = revokedSecBoundaryMs - Date.now();
  if (waitMs > 0 && waitMs <= 1200) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  const maxAgeSeconds = rememberMe
    ? config.rememberMeSessionMaxAgeSeconds
    : config.defaultSessionMaxAgeSeconds;

  let sessionCookie;
  try {
    sessionCookie = await auth.createSessionCookie(idToken, {
      expiresIn: maxAgeSeconds * 1000
    });
  } catch {
    throw ApiError.unauthorized(
      'SESSION_CREATION_FAILED',
      'Unable to establish a verified session. Please sign in again.'
    );
  }

  setSessionCookie(res, config.cookieName, sessionCookie, maxAgeSeconds, config.cookieSecure);
  return sessionCookie;
}

export function registerCloudAuthAndHealthRoutes(router) {
  // ── Health & Readiness ─────────────────────────────────────────────────────
  router.register('GET', '/api/health', async ({ res }) => {
    sendJson(res, 200, {
      status: 'ok',
      service: 'unimart-cloud-backend',
      mode: 'cloud'
    });
  });

  router.register('GET', '/api/ready', async ({ res }) => {
    applyNoStoreHeaders(res);
    try {
      const { db, config } = getCloudAdmin();
      // Light read-only Firestore connectivity check (single doc get, no write)
      await db.doc('cloudMeta/status').get();
      sendJson(res, 200, {
        status: 'ready',
        database: 'firestore',
        schemaVersion: 'C2-v1',
        mode: 'cloud',
        emulator: Boolean(config.isEmulator)
      });
    } catch (err) {
      sendJson(res, 503, {
        status: 'not_ready',
        database: 'unavailable',
        mode: 'cloud',
        message: err instanceof ApiError ? err.message : 'Cloud database or Firebase credentials are unavailable.'
      });
    }
  });

  // ── Auth Config & Session Introspection ────────────────────────────────────
  router.register('GET', '/api/auth/config', async ({ res }) => {
    applyNoStoreHeaders(res);
    const { config } = getCloudAdmin();
    sendJson(res, 200, buildAuthConfig(config));
  });

  router.register('GET', '/api/auth/session', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { config } = getCloudAdmin();
    const session = await resolveAuthenticatedSession(req, res, {
      optional: true,
      clearInvalidCookie: true
    });
    sendJson(res, 200, {
      authenticated: Boolean(session),
      user: session ? session.user : null,
      config: buildAuthConfig(config)
    });
  });

  router.register('GET', '/api/auth/me', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const session = await requireVerified(req, res);
    sendJson(res, 200, {
      authenticated: true,
      user: session.user
    });
  });

  router.register('GET', '/api/admin/status', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const session = await requireAdmin(req, res);
    sendJson(res, 200, {
      status: 'authorized',
      role: session.user.role,
      adminUserId: session.user.id,
      message: 'Campus administrator session verified.'
    });
  });

  // ── Idempotent Student Profile Registration / Completion ───────────────────
  // Never deletes an existing Firebase Auth user on duplicate student ID!
  // Atomically reserves `studentIds/{studentId}` and creates `users/{uid}` in ONE Firestore ACID tx.
  const handleCompleteStudentProfile = async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { auth, db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });

    const clientIp = extractClientIp(req);
    enforceRateLimit(`cloud:register:${clientIp}`, 20, 60, 'Too many registration attempts. Please wait a minute.');

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    assertNoPrivilegedFields(body);

    const rawIdToken = body.idToken || extractBearerToken(req);
    const { uid, email, emailVerified } = await verifyIncomingIdToken(rawIdToken, {
      requireEmailVerified: false,
      requireRecentAuth: true
    });

    const fullName = validateFullName(body.name, true);
    const rawStudentId = body.student_id !== undefined ? body.student_id : body.studentId;
    const studentId = validateStudentId(rawStudentId);
    const department = normalizeOptionalDepartment(body.department);
    const nowIso = new Date().toISOString();

    const txOutcome = await db.runTransaction(async (tx) => {
      const userRef = db.doc(`users/${uid}`);
      const studentIdRef = db.doc(`studentIds/${studentId}`);
      const [userSnap, studentIdSnap] = await Promise.all([tx.get(userRef), tx.get(studentIdRef)]);

      // Case 1: Established profile already exists — protect from overwrite; allow exact idempotent replay
      if (userSnap.exists && userSnap.data()?.profileComplete === true) {
        const existing = userSnap.data();
        if (existing.accountStatus !== 'active') {
          throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
        }
        if (existing.studentId === studentId && existing.name === fullName) {
          return { userDoc: existing, created: false, idempotent: true };
        }
        throw ApiError.conflict(
          'PROFILE_ALREADY_EXISTS',
          'Your student profile is already registered and cannot be overwritten through registration.'
        );
      }

      // Case 2: Duplicate Student ID owned by another account — reject cleanly WITHOUT deleting Auth user
      if (studentIdSnap.exists && studentIdSnap.data()?.uid !== uid) {
        throw ApiError.conflict(
          'STUDENT_ID_TAKEN',
          'An account with this Student ID already exists. Please double-check your Student ID and try again.'
        );
      }

      // Case 3: Clean atomic reservation + student profile creation
      const newUserDoc = {
        id: uid,
        name: fullName,
        email,
        studentId,
        department,
        role: 'student', // strictly server-controlled
        accountStatus: 'active',
        profileComplete: true,
        emailVerified: Boolean(emailVerified),
        emailVerifiedAt: emailVerified ? nowIso : null,
        sessionsRevokedAtMs: 0,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      tx.set(studentIdRef, {
        uid,
        email,
        createdAt: nowIso
      });
      tx.set(userRef, newUserDoc);
      return { userDoc: newUserDoc, created: true, idempotent: false };
    });

    // Only mint an HttpOnly session cookie if the Firebase identity is ALREADY email-verified
    // (e.g., first-time Google Sign-In or post-verification profile completion) AND caller requested a session.
    const shouldCreateSession = emailVerified && body.createSession === true;
    if (shouldCreateSession) {
      if (txOutcome.userDoc.accountStatus !== 'active') {
        throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
      }
      await mintAndAttachSessionCookie({
        auth,
        res,
        config,
        idToken: rawIdToken,
        rememberMe: Boolean(body.rememberMe)
      });
    }

    sendJson(res, txOutcome.created ? 201 : 200, {
      user: toPublicUserMap({ ...txOutcome.userDoc, emailVerified }),
      idempotent: txOutcome.idempotent,
      sessionCreated: shouldCreateSession,
      verificationRequired: !emailVerified,
      verificationMode: 'link',
      message: emailVerified
        ? 'Student profile completed successfully.'
        : 'Account profile saved. Click the verification link sent to your @chitkara.edu.in inbox before signing in.'
    });
  };

  router.register('POST', '/api/auth/register', handleCompleteStudentProfile);
  router.register('POST', '/api/auth/profile/complete', handleCompleteStudentProfile);

  // ── Verified Login & Optional Google Sign-In -> HttpOnly Session Cookie ────
  const handleVerifiedTokenLogin = (requireGoogleProvider) => async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { auth, db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });

    if (requireGoogleProvider && !config.googleAuthEnabled) {
      throw ApiError.notImplemented(
        'GOOGLE_AUTH_UNCONFIGURED',
        'Google Sign-In is disabled on this server until enabled by the administrator.'
      );
    }

    const clientIp = extractClientIp(req);
    enforceRateLimit(`cloud:login:${clientIp}`, 30, 60, 'Too many sign-in attempts. Please wait a minute.');

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    assertNoPrivilegedFields(body);

    const rawIdToken = body.idToken || body.credential || extractBearerToken(req);
    const { decoded, uid, email } = await verifyIncomingIdToken(rawIdToken, {
      requireEmailVerified: true,
      requireRecentAuth: true,
      requireGoogleProvider
    });

    const userRef = db.doc(`users/${uid}`);
    const userSnap = await userRef.get();

    // Never grant marketplace access or mint a session cookie without a completed student profile!
    if (!userSnap.exists || userSnap.data()?.profileComplete !== true) {
      throw ApiError.conflict(
        'PROFILE_INCOMPLETE',
        'Complete your Chitkara student profile (Full Name and Student ID) before accessing UniMart.',
        {
          profileRequired: true,
          prefill: {
            email,
            name: typeof decoded.name === 'string' ? decoded.name.trim() : ''
          }
        }
      );
    }

    const userDoc = userSnap.data();
    if (userDoc.accountStatus !== 'active') {
      throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
    }

    // Keep emailVerified timestamp synchronized in Firestore once verified in Firebase Auth
    let effectiveUserDoc = userDoc;
    if (!userDoc.emailVerified) {
      const nowIso = new Date().toISOString();
      await userRef.update({
        emailVerified: true,
        emailVerifiedAt: nowIso,
        updatedAt: nowIso
      });
      effectiveUserDoc = { ...userDoc, emailVerified: true, emailVerifiedAt: nowIso, updatedAt: nowIso };
    }

    await mintAndAttachSessionCookie({
      auth,
      res,
      config,
      idToken: rawIdToken,
      rememberMe: Boolean(body.rememberMe),
      sessionsRevokedAtMs: Number(effectiveUserDoc.sessionsRevokedAtMs || 0)
    });

    sendJson(res, 200, {
      user: toPublicUserMap(effectiveUserDoc),
      message: requireGoogleProvider ? 'Signed in with Google.' : 'Login successful.'
    });
  };

  router.register('POST', '/api/auth/login', handleVerifiedTokenLogin(false));
  router.register('POST', '/api/auth/google', handleVerifiedTokenLogin(true));

  // ── Logout (Ordinary Single-Browser vs. Explicit Global All-Devices) ───────
  router.register('POST', '/api/auth/logout', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { auth, db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES, { allowEmpty: true });
    const allDevices = body?.allDevices === true;
    const rawCookie = readCookie(req, config.cookieName);

    // Always clear browser cookie first
    clearSessionCookie(res, config.cookieName, config.cookieSecure);

    if (rawCookie) {
      try {
        const decoded = await auth.verifySessionCookie(rawCookie, false);
        const nowMs = Date.now();
        if (allDevices) {
          // Explicit global logout: revoke Firebase refresh tokens + update Firestore watermark
          // + tombstone current cookie for immediate single-second defense-in-depth
          const cookieHash = hashSessionCookie(rawCookie);
          const expiresAtMs = Number(decoded.exp || 0) * 1000 || nowMs + config.rememberMeSessionMaxAgeSeconds * 1000;
          await Promise.all([
            auth.revokeRefreshTokens(decoded.uid),
            db.doc(`users/${decoded.uid}`).set(
              { sessionsRevokedAtMs: nowMs, updatedAt: new Date(nowMs).toISOString() },
              { merge: true }
            ),
            db.doc(`revokedSessions/${cookieHash}`).set({
              uid: decoded.uid,
              revokedAtMs: nowMs,
              expiresAtMs
            })
          ]);
        } else {
          // Ordinary single-browser logout: record exact cookie hash tombstone
          // so ONLY this cookie is rejected if replayed, leaving other devices signed in!
          const cookieHash = hashSessionCookie(rawCookie);
          const expiresAtMs = Number(decoded.exp || 0) * 1000 || nowMs + config.rememberMeSessionMaxAgeSeconds * 1000;
          await db.doc(`revokedSessions/${cookieHash}`).set({
            uid: decoded.uid,
            revokedAtMs: nowMs,
            expiresAtMs
          });
        }
      } catch {
        // Cookie already expired or invalid; clearing it is sufficient
      }
    }

    sendJson(res, 200, {
      success: true,
      scope: allDevices ? 'all_devices' : 'current_browser',
      message: allDevices
        ? 'Signed out from all devices successfully.'
        : 'Logged out successfully.'
    });
  });

  // ── Explicit Native-Link Notices for Legacy Local OTP Endpoints ────────────
  const linkOnlyNotice = (actionLabel) => async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    throw new ApiError(
      410,
      'FIREBASE_LINK_FLOW_REQUIRED',
      `Cloud Mode uses Firebase native signed links for ${actionLabel} instead of six-digit OTP codes.`
    );
  };

  router.register('POST', '/api/auth/email/verify', linkOnlyNotice('email verification'));
  router.register('POST', '/api/auth/email/resend', linkOnlyNotice('verification resend'));
  router.register('POST', '/api/auth/password/forgot', linkOnlyNotice('password recovery'));
  router.register('POST', '/api/auth/password/reset', linkOnlyNotice('password reset'));
}
