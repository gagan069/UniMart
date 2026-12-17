/**
 * UniMart Cloud Mode — Authentication & Health HTTP Handlers (Phase C2 + C3 Security Corrections)
 *
 * Implements native /api/health, /api/ready, /api/auth/*, and /api/admin/status
 * backed by Firebase Authentication + Cloud Firestore multi-document ACID transactions.
 *
 * C3 Hardening Corrections Applied:
 *   - Distributed Firestore-backed rate limits on registration and session creation.
 *   - Unverified Student-ID hold expiry + verified-student priority takeover so unverified
 *     accounts cannot indefinitely squat on a real student's ID (never deletes Auth users).
 *   - Bounded opportunistic cleanup of expired `revokedSessions` tombstones on logout.
 *   - Granular `/api/ready` reporting actual Firebase Admin, Firestore, C4-v1 schema metadata,
 *     Auth config, and Private Blob configuration status (never reports ready on missing schema).
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import { getBlobStorageStatus } from '../blobStorage.js';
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
  checkDistributedRateLimit,
  cleanupExpiredRevokedSessions,
  enforceDistributedRateLimit,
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
import { CLOUD_SCHEMA_VERSION, MAX_AUTH_BODY_BYTES, REALTIME_TOKEN_TTL_MS } from '../config.js';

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
  // ── Health & Granular Readiness (Section 26) ───────────────────────────────
  router.register('GET', '/api/health', async ({ res }) => {
    sendJson(res, 200, {
      status: 'ok',
      service: 'unimart-cloud-backend',
      mode: 'cloud'
    });
  });

  router.register('GET', '/api/ready', async ({ res }) => {
    applyNoStoreHeaders(res);
    const components = {
      firebaseAdmin: { ok: false },
      firestore: { ok: false },
      schema: { ok: false, expectedVersion: CLOUD_SCHEMA_VERSION, actualVersion: null },
      auth: { ok: false, provider: 'firebase', googleAuthEnabled: false },
      messaging: { ok: false, mode: 'firestore-hybrid-signal', schemaRequired: CLOUD_SCHEMA_VERSION },
      blob: { configured: false, driver: 'unconfigured', privateAccessOnly: true, liveConnectivityVerified: false }
    };

    try {
      const { db, config } = getCloudAdmin();
      components.firebaseAdmin = {
        ok: true,
        projectIdConfigured: Boolean(config.projectId),
        emulator: Boolean(config.isEmulator)
      };
      components.auth = {
        ok: true,
        provider: 'firebase',
        googleAuthEnabled: Boolean(config.googleAuthEnabled)
      };
      components.blob = getBlobStorageStatus(config);

      // Verify actual required schema metadata doc (never treat missing doc as ready!)
      const schemaSnap = await db.doc('cloudMeta/schema').get();
      components.firestore = { ok: true };
      const actualVersion = schemaSnap.exists ? (schemaSnap.data()?.schemaVersion || null) : null;
      const schemaOk = schemaSnap.exists && actualVersion === CLOUD_SCHEMA_VERSION;
      components.schema = {
        ok: schemaOk,
        expectedVersion: CLOUD_SCHEMA_VERSION,
        actualVersion
      };
      components.messaging = {
        ok: Boolean(schemaOk && components.firestore.ok),
        mode: 'firestore-hybrid-signal',
        schemaRequired: CLOUD_SCHEMA_VERSION
      };

      const overallReady = components.firebaseAdmin.ok && components.firestore.ok && components.schema.ok;
      const blobConfigured = components.blob.configured;

      sendJson(res, overallReady ? 200 : 503, {
        status: overallReady ? (blobConfigured ? 'ready' : 'degraded_media_unconfigured') : 'not_ready',
        database: 'firestore',
        schemaVersion: actualVersion,
        expectedSchemaVersion: CLOUD_SCHEMA_VERSION,
        mode: 'cloud',
        emulator: Boolean(config.isEmulator),
        components,
        ...(!overallReady
          ? {
              message: !schemaOk
                ? `Cloud Firestore schema metadata missing or outdated (expected ${CLOUD_SCHEMA_VERSION}). Run scripts/cloud-bootstrap-schema.mjs.`
                : 'Cloud readiness check failed.'
            }
          : !blobConfigured
          ? {
              message: 'Core Firestore & Auth ready; Private Vercel Blob storage is not yet configured (BLOB_READ_WRITE_TOKEN missing).'
            }
          : {})
      });
    } catch (err) {
      sendJson(res, 503, {
        status: 'not_ready',
        database: 'unavailable',
        expectedSchemaVersion: CLOUD_SCHEMA_VERSION,
        mode: 'cloud',
        components,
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
  // C3 Correction (5B):
  //   - Unverified identities receive a time-bounded hold (`verified: false`, `holdExpiresAtMs`)
  //     instead of permanently blocking a real student's ID.
  //   - Verified identities ALWAYS take priority over unverified holds, and expired unverified
  //     holds can be cleanly reclaimed without EVER deleting another user's Firebase Auth identity.
  //   - Verified claims (`verified: true`) are permanently protected against overwrite or hijack.
  const handleCompleteStudentProfile = async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { auth, db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });

    const clientIp = extractClientIp(req);
    await enforceDistributedRateLimit({
      db,
      key: `cloud:register:${clientIp}`,
      maxAttempts: 20,
      windowSeconds: 60,
      message: 'Too many registration attempts. Please wait a minute.'
    });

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
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txOutcome = await db.runTransaction(async (tx) => {
      const userRef = db.doc(`users/${uid}`);
      const studentIdRef = db.doc(`studentIds/${studentId}`);
      const [userSnap, studentIdSnap] = await Promise.all([tx.get(userRef), tx.get(studentIdRef)]);

      const existingUser = userSnap.exists ? userSnap.data() : null;
      const existingClaim = studentIdSnap.exists ? studentIdSnap.data() : null;

      // Read any secondary docs needed BEFORE performing any transaction writes
      let prevUserClaimSnap = null;
      if (existingUser?.studentId && existingUser.studentId !== studentId) {
        prevUserClaimSnap = await tx.get(db.doc(`studentIds/${existingUser.studentId}`));
      }

      let otherUserSnap = null;
      if (existingClaim && existingClaim.uid && existingClaim.uid !== uid) {
        otherUserSnap = await tx.get(db.doc(`users/${existingClaim.uid}`));
      }

      // Case 1: Established profile already exists for this UID
      if (existingUser && existingUser.profileComplete === true) {
        if (existingUser.accountStatus !== 'active') {
          throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
        }

        // Check whether this user's own previous unverified hold was reclaimed by someone else
        const ownClaimStillHeld = existingUser.studentId === studentId
          ? (existingClaim?.uid === uid)
          : (prevUserClaimSnap?.exists && prevUserClaimSnap.data()?.uid === uid);

        if (existingUser.studentId === studentId && existingUser.name === fullName && ownClaimStillHeld) {
          // Idempotent retry — also promote hold to verified if caller now has verified email
          if (emailVerified && (!existingUser.emailVerified || !existingClaim?.verified)) {
            const promotedUser = {
              ...existingUser,
              emailVerified: true,
              emailVerifiedAt: existingUser.emailVerifiedAt || nowIso,
              updatedAt: nowIso
            };
            tx.set(userRef, promotedUser, { merge: true });
            tx.set(
              studentIdRef,
              { uid, email, verified: true, holdExpiresAtMs: null, verifiedAtMs: nowMs },
              { merge: true }
            );
            return { userDoc: promotedUser, created: false, idempotent: true };
          }
          return { userDoc: existingUser, created: false, idempotent: true };
        }

        // Established verified profiles or still-held active profiles CANNOT be overwritten
        if (existingUser.emailVerified === true || ownClaimStillHeld) {
          throw ApiError.conflict(
            'PROFILE_ALREADY_EXISTS',
            'Your student profile is already registered and cannot be overwritten through registration.'
          );
        }
        // Otherwise: caller was unverified and their temporary hold was reclaimed -> fall through to claim new ID
      }

      // Case 2: Target Student ID is currently held by another UID
      if (existingClaim && existingClaim.uid && existingClaim.uid !== uid) {
        const otherUserData = otherUserSnap?.exists ? otherUserSnap.data() : null;
        const claimIsVerified = existingClaim.verified === true || otherUserData?.emailVerified === true;

        if (claimIsVerified) {
          // Permanently protected verified student identity — NEVER delete anyone's Firebase Auth user
          throw ApiError.conflict(
            'STUDENT_ID_TAKEN',
            'An account with this Student ID already exists. Please double-check your Student ID and try again.'
          );
        }

        const holdExpiresAtMs = Number(existingClaim.holdExpiresAtMs || 0);
        const holdExpired = holdExpiresAtMs > 0 && nowMs >= holdExpiresAtMs;
        const canReclaimUnverifiedHold = Boolean(emailVerified) || holdExpired;

        if (!canReclaimUnverifiedHold) {
          throw ApiError.conflict(
            'STUDENT_ID_TAKEN',
            'This Student ID has a recent pending registration. Verify your email or try again shortly.'
          );
        }

        // Safely release the unverified holder's Firestore profile link WITHOUT deleting their Auth user
        if (otherUserSnap?.exists) {
          tx.set(
            db.doc(`users/${existingClaim.uid}`),
            {
              profileComplete: false,
              studentId: null,
              reservationReclaimedAt: nowIso,
              updatedAt: nowIso
            },
            { merge: true }
          );
        }
      }

      // Case 3: Atomic Student ID claim + student profile creation/completion
      const preservedRole = existingUser?.role === 'admin' ? 'admin' : 'student';
      const preservedCanUseStudentMode = Boolean(
        preservedRole === 'admin' && existingUser?.canUseStudentMode
      );
      const preservedStatus = existingUser?.accountStatus === 'suspended' ? 'suspended' : 'active';
      if (preservedStatus !== 'active') {
        throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
      }

      const newUserDoc = {
        id: uid,
        name: fullName,
        email,
        studentId,
        department,
        role: preservedRole, // strictly server-controlled
        canUseStudentMode: preservedCanUseStudentMode,
        accountStatus: 'active',
        profileComplete: true,
        emailVerified: Boolean(emailVerified),
        emailVerifiedAt: emailVerified ? nowIso : null,
        sessionsRevokedAtMs: Number(existingUser?.sessionsRevokedAtMs || 0),
        createdAt: existingUser?.createdAt || nowIso,
        updatedAt: nowIso
      };

      tx.set(studentIdRef, {
        uid,
        email,
        verified: Boolean(emailVerified),
        claimedAtMs: nowMs,
        holdExpiresAtMs: emailVerified ? null : nowMs + config.unverifiedStudentIdHoldMs,
        createdAt: nowIso
      });
      tx.set(userRef, newUserDoc);
      return { userDoc: newUserDoc, created: !existingUser?.profileComplete, idempotent: false };
    });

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
        rememberMe: Boolean(body.rememberMe),
        sessionsRevokedAtMs: Number(txOutcome.userDoc.sessionsRevokedAtMs || 0)
      });
    }

    sendJson(res, txOutcome.created ? 201 : 200, {
      user: toPublicUserMap({ ...txOutcome.userDoc, emailVerified }),
      idempotent: txOutcome.idempotent,
      sessionCreated: shouldCreateSession,
      verificationRequired: !emailVerified,
      verificationMode: 'link',
      studentIdHoldMinutes: emailVerified ? null : Math.max(1, Math.round(config.unverifiedStudentIdHoldMs / 60000)),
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

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    assertNoPrivilegedFields(body);

    const rawIdToken = body.idToken || body.credential || extractBearerToken(req);

    const clientIp = extractClientIp(req);
    const loginFailKey = `cloud:login:fail:${clientIp}`;
    await Promise.all([
      enforceDistributedRateLimit({
        db,
        key: `cloud:login:req:${clientIp}`,
        maxAttempts: 120,
        windowSeconds: 300,
        message: 'Too many sign-in requests from this network. Please wait a few minutes.'
      }),
      checkDistributedRateLimit({
        db,
        key: loginFailKey,
        maxAttempts: 25,
        windowSeconds: 300,
        message: 'Too many failed sign-in attempts from this network. Please wait a few minutes.'
      })
    ]);

    let verifiedToken;
    try {
      verifiedToken = await verifyIncomingIdToken(rawIdToken, {
        requireEmailVerified: true,
        requireRecentAuth: true,
        requireGoogleProvider
      });
    } catch (verifyErr) {
      try {
        await enforceDistributedRateLimit({
          db,
          key: loginFailKey,
          maxAttempts: 25,
          windowSeconds: 300,
          message: 'Too many failed sign-in attempts from this network. Please wait a few minutes.'
        });
      } catch (rateErr) {
        if (rateErr?.statusCode === 429) throw rateErr;
      }
      throw verifyErr;
    }
    const { decoded, uid, email } = verifiedToken;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Atomically verify profile completeness + Student ID ownership and lock claim as verified!
    const loginTxResult = await db.runTransaction(async (tx) => {
      const userRef = db.doc(`users/${uid}`);
      const userSnap = await tx.get(userRef);

      if (!userSnap.exists || userSnap.data()?.profileComplete !== true || !userSnap.data()?.studentId) {
        return {
          incomplete: true,
          message: 'Complete your Chitkara student profile (Full Name and Student ID) before accessing UniMart.',
          prefill: {
            email,
            name: typeof decoded.name === 'string' ? decoded.name.trim() : (userSnap.exists ? userSnap.data()?.name || '' : '')
          }
        };
      }

      const userDoc = userSnap.data();
      if (userDoc.accountStatus !== 'active') {
        throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account has been suspended by campus administration.');
      }

      const studentIdRef = db.doc(`studentIds/${userDoc.studentId}`);
      const studentIdSnap = await tx.get(studentIdRef);

      // If this user's prior unverified hold was reclaimed by another verified student,
      // commit profileComplete: false and require fresh Student ID completion.
      if (!studentIdSnap.exists || studentIdSnap.data()?.uid !== uid) {
        tx.set(
          userRef,
          {
            profileComplete: false,
            studentId: null,
            updatedAt: nowIso
          },
          { merge: true }
        );
        return {
          incomplete: true,
          message: 'Your earlier unverified Student ID reservation expired or was claimed. Please confirm your Student ID to finish setup.',
          prefill: {
            email,
            name: userDoc.name || (typeof decoded.name === 'string' ? decoded.name.trim() : '')
          }
        };
      }

      const claimDoc = studentIdSnap.data();
      if (!userDoc.emailVerified || !claimDoc.verified) {
        const updatedUser = {
          ...userDoc,
          emailVerified: true,
          emailVerifiedAt: userDoc.emailVerifiedAt || nowIso,
          updatedAt: nowIso
        };
        tx.set(userRef, updatedUser, { merge: true });
        tx.set(
          studentIdRef,
          {
            uid,
            email,
            verified: true,
            holdExpiresAtMs: null,
            verifiedAtMs: nowMs
          },
          { merge: true }
        );
        return { incomplete: false, userDoc: updatedUser };
      }

      return { incomplete: false, userDoc };
    });

    if (loginTxResult.incomplete) {
      throw ApiError.conflict('PROFILE_INCOMPLETE', loginTxResult.message, {
        profileRequired: true,
        prefill: loginTxResult.prefill
      });
    }

    const effectiveUserDoc = loginTxResult.userDoc;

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

  // ── Session-Linked Realtime Listener Custom Token (Phase C4) ───────────────
  router.register('POST', '/api/auth/realtime-token', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { auth, db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:auth:rt-token:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many realtime synchronization token requests. Please wait a moment.'
    });

    const nowMs = Date.now();
    const rtIssuedAtMs = Number(session.decoded.iat || 0) * 1000;
    const cookieExpMs = Number(session.decoded.exp || 0) * 1000;
    const maxTokenExpiryMs = nowMs + REALTIME_TOKEN_TTL_MS;
    const rtExpiresAtMs = cookieExpMs > nowMs ? Math.min(cookieExpMs, maxTokenExpiryMs) : maxTokenExpiryMs;

    const signalRef = db.doc(`users/${session.uid}/chatSignals/inbox`);
    const [token, existingSignal] = await Promise.all([
      auth.createCustomToken(session.uid, {
        rtSessionHash: session.cookieHash,
        rtIssuedAtMs,
        rtExpiresAtMs,
        emailDomain: 'chitkara.edu.in',
        emailVerified: true
      }),
      signalRef.get()
    ]);

    if (!existingSignal.exists) {
      await signalRef.set(
        {
          revision: 0,
          lastEventAtMs: 0,
          lastAuthEventAtMs: nowMs,
          recentChanges: {}
        },
        { merge: true }
      );
    }

    sendJson(res, 200, {
      token,
      uid: session.uid,
      expiresAtMs: rtExpiresAtMs
    });
  });

  // ── Logout (Ordinary Single-Browser vs. Explicit Global All-Devices) ───────
  router.register('POST', '/api/auth/logout', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { auth, db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES, { allowEmpty: true });
    const allDevices = body?.allDevices === true;
    const rawCookie = readCookie(req, config.cookieName);

    clearSessionCookie(res, config.cookieName, config.cookieSecure);

    if (rawCookie) {
      try {
        const decoded = await auth.verifySessionCookie(rawCookie, false);
        const nowMs = Date.now();
        const cookieHash = hashSessionCookie(rawCookie);
        const expiresAtMs = Number(decoded.exp || 0) * 1000 || nowMs + config.rememberMeSessionMaxAgeSeconds * 1000;
        const signalRef = db.doc(`users/${decoded.uid}/chatSignals/inbox`);
        const revokedRef = db.doc(`revokedSessions/${cookieHash}`);

        if (allDevices) {
          const batch = db.batch();
          batch.set(
            db.doc(`users/${decoded.uid}`),
            { sessionsRevokedAtMs: nowMs, updatedAt: new Date(nowMs).toISOString() },
            { merge: true }
          );
          batch.set(revokedRef, {
            uid: decoded.uid,
            revokedAtMs: nowMs,
            expiresAtMs
          });
          batch.set(signalRef, { lastAuthEventAtMs: nowMs }, { merge: true });
          await Promise.all([
            auth.revokeRefreshTokens(decoded.uid),
            batch.commit(),
            cleanupExpiredRevokedSessions(db, { nowMs, limit: 10 })
          ]);
        } else {
          const batch = db.batch();
          batch.set(revokedRef, {
            uid: decoded.uid,
            revokedAtMs: nowMs,
            expiresAtMs
          });
          batch.set(signalRef, { lastAuthEventAtMs: nowMs }, { merge: true });
          await Promise.all([
            batch.commit(),
            cleanupExpiredRevokedSessions(db, { nowMs, limit: 10 })
          ]);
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
