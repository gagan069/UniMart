/**
 * UniMart Phase C2 — Genuine Cloud Authentication & Session Security Regression Suite
 *
 * Executes against local Firebase Auth (:9099) + Firestore (:8085) Emulators and
 * the exact same `server/cloud/app.js` router deployed in `api/index.js`.
 *
 * Run via:
 *   firebase emulators:exec --project demo-unimart-c2 --config firebase.json --only auth,firestore "node tests/cloud-c2-auth.mjs"
 */

import assert from 'node:assert/strict';
import { initializeApp as initClientApp, deleteApp as deleteClientApp } from 'firebase/app';
import {
  getAuth as getClientAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signOut,
  inMemoryPersistence,
  setPersistence
} from 'firebase/auth';
import {
  getFirestore as getClientFirestore,
  connectFirestoreEmulator,
  doc as fsDoc,
  getDoc as fsGetDoc,
  setDoc as fsSetDoc,
  terminate as terminateClientFirestore
} from 'firebase/firestore';

import { startCloudLocalServer } from '../server/cloud/localDevServer.mjs';
import { getCloudAdmin, resetCloudAdminCache } from '../server/cloud/firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  resetRateLimiter,
  verifyCsrf
} from '../server/cloud/authGuard.js';
import { ensureCloudSchemaMetadata } from '../server/cloud/schemaBootstrap.js';
import { loadCloudConfig } from '../server/cloud/config.js';
import { runAdminProvisionCli } from '../scripts/cloud-admin-provision.mjs';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-c2';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMU_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_EMU_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.UNIMART_CLOUD_COOKIE_SECURE = 'false'; // localhost HTTP emulator testing
process.env.UNIMART_CLOUD_GOOGLE_AUTH_ENABLED = 'false';

let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`  PASS [${passed}]: ${label}`);
}

function createFirebaseClient(name) {
  const app = initClientApp(
    {
      apiKey: 'demo-api-key',
      authDomain: `${PROJECT_ID}.firebaseapp.com`,
      projectId: PROJECT_ID
    },
    name
  );
  const auth = getClientAuth(app);
  connectAuthEmulator(auth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  return { app, auth };
}

async function fetchOobCodes() {
  const res = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.oobCodes || [];
}

function extractSetCookieValue(res, cookieName) {
  const headers = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  for (const h of headers) {
    if (h.startsWith(`${cookieName}=`)) {
      const valuePart = h.slice(`${cookieName}=`.length).split(';')[0];
      return { rawHeader: h, value: decodeURIComponent(valuePart) };
    }
  }
  return null;
}

async function apiFetch(baseUrl, path, { method = 'GET', body, cookie, headers = {}, omitCsrf = false } = {}) {
  const reqHeaders = {
    Accept: 'application/json',
    ...(!omitCsrf ? { 'X-Requested-With': 'UniMart' } : {}),
    ...(cookie ? { Cookie: `unimart_cloud_session=${encodeURIComponent(cookie)}` } : {}),
    ...headers
  };
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    if (typeof body === 'string') {
      init.body = body;
    } else {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const res = await fetch(`${baseUrl}${path}`, init);
  const contentType = res.headers.get('content-type') || '';
  const json = contentType.includes('application/json') ? await res.json().catch(() => null) : null;
  return { status: res.status, headers: res.headers, contentType, json, res };
}

async function verifyEmailViaEmulator(clientAuth, email) {
  await sendEmailVerification(clientAuth.currentUser);
  const codes = await fetchOobCodes();
  const entry = [...codes].reverse().find((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  assert.ok(entry?.oobLink, `Verification OOB link must exist for ${email}`);
  const applyRes = await fetch(entry.oobLink);
  assert.equal(applyRes.status, 200);
  await clientAuth.currentUser.reload();
  assert.equal(clientAuth.currentUser.emailVerified, true);
  return clientAuth.currentUser.getIdToken(true);
}

async function main() {
  console.log(`\n=== UniMart Phase C2 Cloud Authentication Test Suite (project=${PROJECT_ID}) ===`);
  const { server, baseUrl } = await startCloudLocalServer({ host: '127.0.0.1', port: 0 });
  const { auth: adminAuth, db: adminDb, config: adminConfig } = getCloudAdmin();

  const client1 = createFirebaseClient('c2-client-1');
  const client2 = createFirebaseClient('c2-client-2');
  await setPersistence(client1.auth, inMemoryPersistence);
  await setPersistence(client2.auth, inMemoryPersistence);

  try {
    // ── 1. Vercel Routing, Query Preservation, 404/405 JSON, Deferred 501, 413 ──
    const healthDirect = await apiFetch(baseUrl, '/api/health');
    assert.equal(healthDirect.status, 200);
    assert.equal(healthDirect.json.status, 'ok');
    assert.equal(healthDirect.json.mode, 'cloud');

    const healthVercelRewrite = await apiFetch(baseUrl, '/api/index?__path=health');
    assert.equal(healthVercelRewrite.status, 200);
    assert.equal(healthVercelRewrite.json.status, 'ok');

    // Before bootstrapping cloudMeta/schema, /api/ready MUST honestly report 503 not_ready
    const unreadyRes = await apiFetch(baseUrl, '/api/ready');
    assert.equal(unreadyRes.status, 503);
    assert.equal(unreadyRes.json.status, 'not_ready');
    assert.equal(unreadyRes.json.components.schema.ok, false);

    // Bootstrap C4-v1 schema metadata and confirm granular readiness succeeds
    await ensureCloudSchemaMetadata(adminDb, adminConfig);
    const readyRes = await apiFetch(baseUrl, '/api/ready');
    assert.equal(readyRes.status, 200);
    assert.equal(readyRes.json.database, 'firestore');
    assert.equal(readyRes.json.schemaVersion, 'C4-v1');
    assert.equal(readyRes.json.components.schema.ok, true);
    assert.equal(readyRes.json.components.firestore.ok, true);
    assert.equal(readyRes.json.components.messaging.ok, true);
    assert.equal(readyRes.json.components.blob.configured, false);

    const unknownApi = await apiFetch(baseUrl, '/api/does-not-exist?foo=1');
    assert.equal(unknownApi.status, 404);
    assert.ok(unknownApi.contentType.includes('application/json'));
    assert.equal(unknownApi.json.code, 'NOT_FOUND');

    const wrongMethod = await apiFetch(baseUrl, '/api/health', { method: 'DELETE' });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');

    const unauthConv = await apiFetch(baseUrl, '/api/conversations');
    assert.equal(unauthConv.status, 401);
    assert.equal(unauthConv.json.code, 'UNAUTHENTICATED');

    const oversized = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: 'x'.repeat(25000) })
    });
    assert.equal(oversized.status, 413);
    assert.equal(oversized.json.code, 'PAYLOAD_TOO_LARGE');
    pass('Vercel rewrite routing, 404/405/413 JSON errors, /api/health, honest /api/ready schema check, and unauth guard');

    // ── 2. CSRF & Content-Type & Role Injection Protection ──
    const missingCsrf = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      omitCsrf: true,
      body: { idToken: 'abc' }
    });
    assert.equal(missingCsrf.status, 403);
    assert.equal(missingCsrf.json.code, 'CSRF_HEADER_REQUIRED');

    const evilOrigin = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { Origin: 'https://evil-attacker.example' },
      body: { idToken: 'abc' }
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.json.code, 'CSRF_ORIGIN_MISMATCH');

    const badContentType = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"idToken":"abc"}'
    });
    assert.equal(badContentType.status, 415);

    const roleInjection = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: 'abc', name: 'Bad Actor', student_id: '2110990001', role: 'admin' }
    });
    assert.equal(roleInjection.status, 400);
    assert.equal(roleInjection.json.code, 'PRIVILEGED_FIELD_FORBIDDEN');
    pass('CSRF header, Origin mismatch, Content-Type enforcement, and role-injection rejection');

    // ── 3. Forged Identity Token & Forged Session Cookie ──
    const forgedToken = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.tampered' }
    });
    assert.equal(forgedToken.status, 401);
    assert.equal(forgedToken.json.code, 'INVALID_ID_TOKEN');

    const forgedCookie = await apiFetch(baseUrl, '/api/auth/me', {
      cookie: 'eyJhbGciOiJSUzI1NiJ9.eyJ1aWQiOiJmYWtlIn0.tampered'
    });
    assert.equal(forgedCookie.status, 401);
    assert.equal(forgedCookie.json.code, 'INVALID_SESSION');
    pass('Forged ID tokens and forged session cookies rejected with HTTP 401');

    // ── 4. Invalid Email Domain Rejected Server-Side ──
    const badDomainCred = await createUserWithEmailAndPassword(client1.auth, 'outsider@gmail.com', 'Password#123');
    const badDomainToken = await badDomainCred.user.getIdToken(true);
    const badDomainReg = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: badDomainToken, name: 'External User', student_id: '2110998888' }
    });
    assert.equal(badDomainReg.status, 403);
    assert.equal(badDomainReg.json.code, 'INVALID_EMAIL_DOMAIN');
    await signOut(client1.auth);
    pass('Non-@chitkara.edu.in domain rejected server-side with 403 INVALID_EMAIL_DOMAIN');

    // ── 5. Student A Registration, Invalid Student ID, Unverified Login Block, Verification Link & Login ──
    const studentAEmail = 'student.a.c2@chitkara.edu.in';
    const studentAPassOld = 'AlphaPass#2026';
    const credA = await createUserWithEmailAndPassword(client1.auth, studentAEmail, studentAPassOld);
    const tokenAUnverified = await credA.user.getIdToken(true);

    // Invalid student ID rejected
    const badStudentId = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: tokenAUnverified, name: 'Aarav Verma', student_id: 'ABC12' }
    });
    assert.equal(badStudentId.status, 400);
    assert.equal(badStudentId.json.code, 'INVALID_STUDENT_ID');

    // Valid student profile saved (no session cookie minted while unverified!)
    const regA = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: tokenAUnverified, name: 'Aarav Verma', student_id: '2110994001', department: 'CSE' }
    });
    assert.equal(regA.status, 201);
    assert.equal(regA.json.user.role, 'student');
    assert.equal(regA.json.user.student_id, '2110994001');
    assert.equal(regA.json.verificationRequired, true);
    assert.equal(extractSetCookieValue(regA.res, 'unimart_cloud_session'), null, 'Unverified register must NOT mint cookie');

    // Exact idempotent retry returns 200 without failing or mutating
    const regAIdem = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: tokenAUnverified, name: 'Aarav Verma', student_id: '2110994001', department: 'CSE' }
    });
    assert.equal(regAIdem.status, 200);
    assert.equal(regAIdem.json.idempotent, true);

    // Second registration attempting to overwrite established profile fails 409 PROFILE_ALREADY_EXISTS
    const regAOverwrite = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: tokenAUnverified, name: 'Hijack Name', student_id: '2110999999' }
    });
    assert.equal(regAOverwrite.status, 409);
    assert.equal(regAOverwrite.json.code, 'PROFILE_ALREADY_EXISTS');

    // Unverified login MUST fail with 403 EMAIL_NOT_VERIFIED
    const unverifiedLogin = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: tokenAUnverified }
    });
    assert.equal(unverifiedLogin.status, 403);
    assert.equal(unverifiedLogin.json.code, 'EMAIL_NOT_VERIFIED');
    assert.equal(extractSetCookieValue(unverifiedLogin.res, 'unimart_cloud_session'), null);
    pass('Invalid student ID, idempotent retry, overwrite protection, and unverified login block');

    // Complete genuine Firebase verification link -> verify verified login & rememberMe cookie durations
    const tokenAVerified = await verifyEmailViaEmulator(client1.auth, studentAEmail);
    const loginADefault = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: tokenAVerified, rememberMe: false }
    });
    assert.equal(loginADefault.status, 200);
    const cookieA1 = extractSetCookieValue(loginADefault.res, 'unimart_cloud_session');
    assert.ok(cookieA1?.value, 'Verified login must set HttpOnly session cookie');
    assert.ok(cookieA1.rawHeader.includes('HttpOnly'), 'Cookie must be HttpOnly');
    assert.ok(cookieA1.rawHeader.includes('SameSite=Lax'), 'Cookie must be SameSite=Lax');
    assert.ok(cookieA1.rawHeader.includes('Max-Age=43200'), 'Default login Max-Age must be 12 hours (43200s)');

    const loginARemember = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: tokenAVerified, rememberMe: true }
    });
    assert.equal(loginARemember.status, 200);
    const cookieA2 = extractSetCookieValue(loginARemember.res, 'unimart_cloud_session');
    assert.ok(cookieA2.rawHeader.includes('Max-Age=1209600'), 'rememberMe=true Max-Age must be 14 days (1209600s)');

    // Session restoration via /api/auth/session and /api/auth/me
    const sessionA = await apiFetch(baseUrl, '/api/auth/session', { cookie: cookieA1.value });
    assert.equal(sessionA.status, 200);
    assert.equal(sessionA.json.authenticated, true);
    assert.equal(sessionA.json.user.email, studentAEmail);
    assert.equal(sessionA.json.user.student_id, '2110994001');
    assert.equal(sessionA.json.config.verificationMode, 'link');
    pass('Email verification link -> verified login -> HttpOnly session cookie (12h/14d) -> session restore');

    // ── 6. Duplicate Student ID & Safe Compensation (NEVER deletes Student B!) ──
    const studentBEmail = 'student.b.c2@chitkara.edu.in';
    const credB = await createUserWithEmailAndPassword(client2.auth, studentBEmail, 'BetaPass#2026');
    const tokenBUnverified = await credB.user.getIdToken(true);

    const dupIdRes = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: tokenBUnverified, name: 'Diya Kapoor', student_id: '2110994001' }
    });
    assert.equal(dupIdRes.status, 409);
    assert.equal(dupIdRes.json.code, 'STUDENT_ID_TAKEN');

    // Verify Student B Firebase identity was NOT deleted!
    const stillExistsB = await adminAuth.getUser(credB.user.uid);
    assert.equal(stillExistsB.email, studentBEmail, 'Duplicate student ID must NEVER delete Firebase Auth user');

    // Student B corrects Student ID and succeeds cleanly
    const fixedRegB = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: tokenBUnverified, name: 'Diya Kapoor', student_id: '2110994002' }
    });
    assert.equal(fixedRegB.status, 201);
    assert.equal(fixedRegB.json.user.student_id, '2110994002');
    const tokenBVerified = await verifyEmailViaEmulator(client2.auth, studentBEmail);
    const loginB = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: tokenBVerified }
    });
    assert.equal(loginB.status, 200);
    const cookieB = extractSetCookieValue(loginB.res, 'unimart_cloud_session');
    pass('Duplicate Student ID rejected 409 without deleting Firebase user; correction succeeded cleanly');

    // ── 7. Cross-Account Isolation Check ──
    const meA = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieA1.value });
    const meB = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieB.value });
    assert.equal(meA.json.user.email, studentAEmail);
    assert.equal(meB.json.user.email, studentBEmail);
    assert.notEqual(meA.json.user.id, meB.json.user.id);
    pass('Cross-account session isolation verified');

    // ── 8. Interrupted Profile Creation & Clean Recovery ──
    resetRateLimiter();
    await signOut(client2.auth);
    const studentCEmail = 'student.c.c2@chitkara.edu.in';
    await createUserWithEmailAndPassword(client2.auth, studentCEmail, 'GammaPass#2026');
    // Simulate Wi-Fi drop: user verifies email in inbox without having called /api/auth/register
    const tokenCVerified = await verifyEmailViaEmulator(client2.auth, studentCEmail);

    const incompleteLogin = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: tokenCVerified }
    });
    assert.equal(incompleteLogin.status, 409);
    assert.equal(incompleteLogin.json.code, 'PROFILE_INCOMPLETE');
    assert.equal(incompleteLogin.json.profileRequired, true);
    assert.equal(extractSetCookieValue(incompleteLogin.res, 'unimart_cloud_session'), null);

    // Student C completes profile cleanly via /api/auth/profile/complete and receives session
    const completeC = await apiFetch(baseUrl, '/api/auth/profile/complete', {
      method: 'POST',
      body: {
        idToken: tokenCVerified,
        name: 'Kabir Gill',
        student_id: '2110994003',
        createSession: true,
        rememberMe: false
      }
    });
    assert.equal(completeC.status, 201);
    assert.equal(completeC.json.sessionCreated, true);
    const cookieC = extractSetCookieValue(completeC.res, 'unimart_cloud_session');
    assert.ok(cookieC?.value, 'Verified profile completion with createSession=true must mint cookie');
    const meC = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieC.value });
    assert.equal(meC.status, 200);
    assert.equal(meC.json.user.student_id, '2110994003');
    pass('Interrupted registration blocked from marketplace until profile completed, then recovered cleanly');

    // ── 9. Concurrent Registration Race for Same Student ID ──
    resetRateLimiter();
    const raceClients = [];
    const raceTokens = [];
    for (let i = 0; i < 5; i += 1) {
      const c = createFirebaseClient(`c2-race-${i}`);
      await setPersistence(c.auth, inMemoryPersistence);
      const cr = await createUserWithEmailAndPassword(c.auth, `race.${i}@chitkara.edu.in`, 'RacePass#2026');
      raceTokens.push(await cr.user.getIdToken(true));
      raceClients.push(c);
    }
    const raceOutcomes = await Promise.all(
      raceTokens.map((tok, i) =>
        apiFetch(baseUrl, '/api/auth/register', {
          method: 'POST',
          body: { idToken: tok, name: `Racer ${i}`, student_id: '2110994099' }
        })
      )
    );
    const winners = raceOutcomes.filter((r) => r.status === 201);
    const conflicts = raceOutcomes.filter((r) => r.status === 409 && r.json?.code === 'STUDENT_ID_TAKEN');
    assert.equal(winners.length, 1, 'Exactly 1 concurrent registrant must win unique student ID');
    assert.equal(conflicts.length, 4, 'Other 4 concurrent registrants must receive 409 STUDENT_ID_TAKEN');
    for (const c of raceClients) {
      await signOut(c.auth);
      await deleteClientApp(c.app);
    }
    pass('Concurrent 5-way registration race: exactly 1 winner, 4 clean 409 conflicts');

    // ── 10. Unauthorized Admin Access, CLI Admin Provisioning & Instant Demotion ──
    const nonAdminStatus = await apiFetch(baseUrl, '/api/admin/status', { cookie: cookieA1.value });
    assert.equal(nonAdminStatus.status, 403);
    assert.equal(nonAdminStatus.json.code, 'ADMIN_REQUIRED');

    await runAdminProvisionCli(['--email', studentAEmail, '--role', 'admin', '--confirm']);
    const adminStatus = await apiFetch(baseUrl, '/api/admin/status', { cookie: cookieA1.value });
    assert.equal(adminStatus.status, 200);
    assert.equal(adminStatus.json.role, 'admin');

    // Instant demotion takes effect immediately because Firestore users/{uid}.role is authoritative!
    await runAdminProvisionCli(['--email', studentAEmail, '--role', 'student', '--confirm']);
    const demotedStatus = await apiFetch(baseUrl, '/api/admin/status', { cookie: cookieA1.value });
    assert.equal(demotedStatus.status, 403);
    pass('Unauthorized admin denied; CLI promotion & instant demotion verified via Firestore authority');

    // ── 11. Account Suspension Enforcement ──
    await runAdminProvisionCli(['--email', studentBEmail, '--suspend', '--confirm']);
    const suspendedMe = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieB.value });
    assert.ok(
      suspendedMe.status === 401 || suspendedMe.status === 403,
      `Suspended account session must be rejected, got ${suspendedMe.status}`
    );
    let suspendedLoginFailed = false;
    try {
      await signInWithEmailAndPassword(client2.auth, studentBEmail, 'BetaPass#2026');
    } catch (err) {
      suspendedLoginFailed = err?.code === 'auth/user-disabled';
    }
    assert.equal(suspendedLoginFailed, true, 'Suspended user must not be able to sign in');
    pass('Suspended account immediately blocked on active session cookie and fresh login');

    // ── 12. Ordinary Single-Browser Logout vs. Global All-Devices Logout ──
    resetRateLimiter();
    // Create a third session cookie for Student A (Browser 3)
    const loginA3 = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: tokenAVerified, rememberMe: false }
    });
    const cookieA3 = extractSetCookieValue(loginA3.res, 'unimart_cloud_session');

    // Ordinary logout on Browser 1 (cookieA1)
    const ordinaryLogout = await apiFetch(baseUrl, '/api/auth/logout', {
      method: 'POST',
      cookie: cookieA1.value,
      body: {}
    });
    assert.equal(ordinaryLogout.status, 200);
    assert.equal(ordinaryLogout.json.scope, 'current_browser');
    const clearedHeader = extractSetCookieValue(ordinaryLogout.res, 'unimart_cloud_session');
    assert.ok(clearedHeader?.rawHeader.includes('Max-Age=0'), 'Logout must clear cookie');

    // Replaying cookieA1 MUST fail (401 SESSION_REVOKED)
    const replayA1 = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieA1.value });
    assert.equal(replayA1.status, 401);
    assert.equal(replayA1.json.code, 'SESSION_REVOKED');

    // Browser 2 (cookieA2) and Browser 3 (cookieA3) MUST remain active after ordinary logout!
    const stillActiveA2 = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieA2.value });
    assert.equal(stillActiveA2.status, 200, 'Ordinary logout must NOT revoke other devices');

    // Explicit global logout on Browser 2 revokes BOTH Browser 2 and Browser 3!
    const globalLogout = await apiFetch(baseUrl, '/api/auth/logout', {
      method: 'POST',
      cookie: cookieA2.value,
      body: { allDevices: true }
    });
    assert.equal(globalLogout.status, 200);
    assert.equal(globalLogout.json.scope, 'all_devices');

    const replayA2 = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieA2.value });
    const replayA3 = await apiFetch(baseUrl, '/api/auth/me', { cookie: cookieA3.value });
    assert.equal(replayA2.status, 401, 'Global logout must revoke current device cookie');
    assert.equal(replayA3.status, 401, 'Global logout must revoke all other device cookies');
    pass('Ordinary single-browser logout vs. global all-devices session revocation verified');

    // ── 13. Password Recovery (Firebase Native Reset Link) & Legacy Reset Endpoint Blocked ──
    resetRateLimiter();
    // Legacy endpoint must return 410 (never friend's insecure password reset!)
    const legacyReset = await apiFetch(baseUrl, '/api/auth/password/reset', {
      method: 'POST',
      body: { email: studentAEmail, newPassword: 'HackedPassword#1' }
    });
    assert.equal(legacyReset.status, 410);
    assert.equal(legacyReset.json.code, 'FIREBASE_LINK_FLOW_REQUIRED');

    // Real Firebase password reset link via Auth Emulator
    await sendPasswordResetEmail(client1.auth, studentAEmail);
    const oobAfterReset = await fetchOobCodes();
    const resetEntry = [...oobAfterReset].reverse().find(
      (c) => c.email === studentAEmail && c.requestType === 'PASSWORD_RESET'
    );
    assert.ok(resetEntry?.oobCode, 'Auth emulator must emit PASSWORD_RESET oobCode');

    const newPasswordA = 'NewStrongPass#2026';
    const applyReset = await fetch(
      `http://${AUTH_EMU_HOST}/identitytoolkit.googleapis.com/v1/accounts:resetPassword?key=demo-api-key`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oobCode: resetEntry.oobCode, newPassword: newPasswordA })
      }
    );
    assert.equal(applyReset.status, 200);

    // Old password MUST fail
    let oldPassRejected = false;
    try {
      await signInWithEmailAndPassword(client1.auth, studentAEmail, studentAPassOld);
    } catch {
      oldPassRejected = true;
    }
    assert.equal(oldPassRejected, true, 'Old password must be rejected after password reset');

    // New password MUST succeed and mint fresh session cleanly
    const freshCredA = await signInWithEmailAndPassword(client1.auth, studentAEmail, newPasswordA);
    const freshTokenA = await freshCredA.user.getIdToken(true);
    const freshLoginA = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: freshTokenA }
    });
    assert.equal(freshLoginA.status, 200);
    const freshCookieA = extractSetCookieValue(freshLoginA.res, 'unimart_cloud_session');
    const freshMeA = await apiFetch(baseUrl, '/api/auth/me', { cookie: freshCookieA.value });
    assert.equal(freshMeA.status, 200);
    pass('Password recovery via native Firebase reset link: old password rejected, new password accepted');

    // ── 14. Google Sign-In Toggle & Provider Enforcement ──
    const googleDisabled = await apiFetch(baseUrl, '/api/auth/google', {
      method: 'POST',
      body: { idToken: freshTokenA }
    });
    assert.equal(googleDisabled.status, 501);
    assert.equal(googleDisabled.json.code, 'GOOGLE_AUTH_UNCONFIGURED');

    process.env.UNIMART_CLOUD_GOOGLE_AUTH_ENABLED = 'true';
    resetCloudAdminCache();
    const wrongProviderForGoogle = await apiFetch(baseUrl, '/api/auth/google', {
      method: 'POST',
      body: { idToken: freshTokenA }
    });
    assert.equal(wrongProviderForGoogle.status, 403);
    assert.equal(wrongProviderForGoogle.json.code, 'GOOGLE_PROVIDER_REQUIRED');
    process.env.UNIMART_CLOUD_GOOGLE_AUTH_ENABLED = 'false';
    resetCloudAdminCache();
    pass('Google Sign-In config toggle (501 when off) and provider claim enforcement (403 on password token)');

    // ── 15. Direct Unauthorized Firestore Access Denied Even for Signed-In Verified User ──
    const clientFs = getClientFirestore(client1.app);
    connectFirestoreEmulator(clientFs, '127.0.0.1', Number(FS_EMU_HOST.split(':')[1]));

    let directReadDenied = false;
    let directWriteDenied = false;
    try {
      await fsGetDoc(fsDoc(clientFs, `users/${freshCredA.user.uid}`));
    } catch (err) {
      directReadDenied = err?.code === 'permission-denied';
    }
    try {
      await fsSetDoc(fsDoc(clientFs, `users/${freshCredA.user.uid}`), { role: 'admin' });
    } catch (err) {
      directWriteDenied = err?.code === 'permission-denied';
    }
    assert.equal(directReadDenied, true, 'Direct client Firestore read must be denied during C2');
    assert.equal(directWriteDenied, true, 'Direct client Firestore write must be denied during C2');
    await terminateClientFirestore(clientFs);
    pass('Direct Firestore client read/write denied even for authenticated verified user (firebase/firestore.rules)');

    // ── 16. Expired/Invalid Cookie Cleared Cleanly by /api/auth/session ──
    const expiredSessionRes = await apiFetch(baseUrl, '/api/auth/session', {
      cookie: 'expired.or.invalid.cookie.value'
    });
    assert.equal(expiredSessionRes.status, 200);
    assert.equal(expiredSessionRes.json.authenticated, false);
    assert.equal(expiredSessionRes.json.user, null);
    const autoCleared = extractSetCookieValue(expiredSessionRes.res, 'unimart_cloud_session');
    assert.ok(autoCleared?.rawHeader.includes('Max-Age=0'), '/api/auth/session must clear expired/invalid cookies');
    pass('Expired/invalid session cookie rejected and automatically cleared on /api/auth/session');

    // ── 17. C3 Correction 5B: Unverified Student-ID Hold Expiry & Verified-Student Priority Claim ──
    resetRateLimiter();
    // 17a. Unverified account claims ID -> Verified legitimate student takes priority WITHOUT deleting unverified Auth user
    const squatterEmail = 'unverified.squatter@chitkara.edu.in';
    const realStudentEmail = 'verified.owner@chitkara.edu.in';
    const contestedId = '2110997777';

    const squatterCred = await createUserWithEmailAndPassword(client1.auth, squatterEmail, 'SquatPass123!');
    const squatterToken = await squatterCred.user.getIdToken(true);
    const squatterReg = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: squatterToken, name: 'Unverified Squat', student_id: contestedId }
    });
    assert.equal(squatterReg.status, 201);

    // Another unverified user is blocked while hold is fresh
    const unverifiedRivalCred = await createUserWithEmailAndPassword(client2.auth, 'rival.unverified@chitkara.edu.in', 'RivalPass123!');
    const rivalToken = await unverifiedRivalCred.user.getIdToken(true);
    const rivalBlocked = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: rivalToken, name: 'Rival Unverified', student_id: contestedId }
    });
    assert.equal(rivalBlocked.status, 409);
    assert.equal(rivalBlocked.json.code, 'STUDENT_ID_TAKEN');

    // Now legitimate real student verifies email and claims contestedId cleanly!
    await createUserWithEmailAndPassword(client2.auth, realStudentEmail, 'RealStudent123!');
    const realVerifiedToken = await verifyEmailViaEmulator(client2.auth, realStudentEmail);
    const realClaim = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: realVerifiedToken, name: 'Real Student', student_id: contestedId, createSession: true }
    });
    assert.equal(realClaim.status, 201);
    assert.equal(realClaim.json.sessionCreated, true);

    // Squatter's Firebase Auth identity MUST NOT have been deleted!
    const squatterAuthRecord = await adminAuth.getUser(squatterCred.user.uid);
    assert.equal(squatterAuthRecord.email, squatterEmail);

    // When squatter later verifies email and tries to log in, they get 409 PROFILE_INCOMPLETE and can recover with a fresh ID
    await signInWithEmailAndPassword(client1.auth, squatterEmail, 'SquatPass123!');
    const squatterVerifiedToken = await verifyEmailViaEmulator(client1.auth, squatterEmail);
    const squatterLogin = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: squatterVerifiedToken }
    });
    assert.equal(squatterLogin.status, 409);
    assert.equal(squatterLogin.json.code, 'PROFILE_INCOMPLETE');
    assert.equal(squatterLogin.json.profileRequired, true);

    // Squatter CANNOT overwrite the now-verified real student's claim
    const squatterHijack = await apiFetch(baseUrl, '/api/auth/profile/complete', {
      method: 'POST',
      body: { idToken: squatterVerifiedToken, name: 'Recovered Student', student_id: contestedId }
    });
    assert.equal(squatterHijack.status, 409);
    assert.equal(squatterHijack.json.code, 'STUDENT_ID_TAKEN');

    // Squatter recovers cleanly with their own unused Student ID
    const squatterRecover = await apiFetch(baseUrl, '/api/auth/profile/complete', {
      method: 'POST',
      body: { idToken: squatterVerifiedToken, name: 'Recovered Student', student_id: '2110997778', createSession: true }
    });
    assert.equal(squatterRecover.status, 201);

    // 17b. Expired unverified hold can also be reclaimed cleanly by another registrant
    const expiredHoldId = '2110997779';
    await adminDb.doc(`studentIds/${expiredHoldId}`).set({
      uid: 'expired-unverified-uid',
      email: 'expired.hold@chitkara.edu.in',
      verified: false,
      claimedAtMs: Date.now() - 3600_000,
      holdExpiresAtMs: Date.now() - 1000,
      createdAt: new Date(Date.now() - 3600_000).toISOString()
    });
    const expClaimerCred = await createUserWithEmailAndPassword(client2.auth, 'expired.claimer@chitkara.edu.in', 'ExpPass123!');
    const expClaimerToken = await expClaimerCred.user.getIdToken(true);
    const expReclaim = await apiFetch(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: expClaimerToken, name: 'Expiry Reclaimer', student_id: expiredHoldId }
    });
    assert.equal(expReclaim.status, 201);
    pass('C3 Correction 5B: Unverified Student-ID hold expiry, verified priority takeover, Auth preservation & verified-profile lock');

    // ── 18. C3 Correction 5A: Distributed Firestore-Backed Rate Limiting Across Independent Instances ──
    const distKey = `c3:dist-test:${Date.now()}`;
    await enforceDistributedRateLimit({ db: adminDb, key: distKey, maxAttempts: 3, windowSeconds: 60 });
    await enforceDistributedRateLimit({ db: adminDb, key: distKey, maxAttempts: 3, windowSeconds: 60 });
    // Simulate a completely separate cold serverless instance by wiping local memory map!
    resetRateLimiter();
    await enforceDistributedRateLimit({ db: adminDb, key: distKey, maxAttempts: 3, windowSeconds: 60 });
    resetRateLimiter();
    let distBlocked = false;
    try {
      await enforceDistributedRateLimit({ db: adminDb, key: distKey, maxAttempts: 3, windowSeconds: 60 });
    } catch (err) {
      distBlocked = err?.statusCode === 429 && err?.code === 'RATE_LIMITED';
    }
    assert.equal(distBlocked, true, 'Distributed Firestore rate limit must enforce limits across cold/independent instances');
    pass('C3 Correction 5A: Distributed Firestore rate limiting enforced across independent serverless instances');

    // ── 19. C3 Correction 5C: Production CSRF Hardening & Bounded Revoked-Session Cleanup ──
    const prodConfig = loadCloudConfig({
      VERCEL: '1',
      VERCEL_URL: 'unimart-cloud-preview.vercel.app',
      UNIMART_CLOUD_ALLOWED_ORIGINS: 'https://unimart-cloud.vercel.app',
      UNIMART_CLOUD_REQUIRE_ORIGIN_IN_PROD: 'true'
    });
    // Spoofed X-Forwarded-Host MUST NOT be trusted
    assert.throws(
      () =>
        verifyCsrf(
          {
            headers: {
              'x-requested-with': 'UniMart',
              'content-type': 'application/json',
              'x-forwarded-host': 'evil.example.com',
              origin: 'https://evil.example.com'
            }
          },
          prodConfig
        ),
      (err) => err?.code === 'CSRF_ORIGIN_MISMATCH'
    );
    // Origin: null MUST be rejected
    assert.throws(
      () =>
        verifyCsrf(
          {
            headers: {
              'x-requested-with': 'UniMart',
              'content-type': 'application/json',
              origin: 'null'
            }
          },
          prodConfig
        ),
      (err) => err?.code === 'CSRF_ORIGIN_MISMATCH'
    );
    // Sec-Fetch-Site: cross-site MUST be rejected
    assert.throws(
      () =>
        verifyCsrf(
          {
            headers: {
              'x-requested-with': 'UniMart',
              'content-type': 'application/json',
              'sec-fetch-site': 'cross-site'
            }
          },
          prodConfig
        ),
      (err) => err?.code === 'CSRF_FETCH_SITE_REJECTED'
    );
    // Missing Origin AND Referer in production MUST be rejected unless Sec-Fetch-Site: same-origin
    assert.throws(
      () =>
        verifyCsrf(
          {
            headers: {
              'x-requested-with': 'UniMart',
              'content-type': 'application/json'
            }
          },
          prodConfig
        ),
      (err) => err?.code === 'CSRF_ORIGIN_REQUIRED'
    );
    // Explicitly trusted production Origin succeeds
    verifyCsrf(
      {
        headers: {
          'x-requested-with': 'UniMart',
          'content-type': 'application/json',
          origin: 'https://unimart-cloud.vercel.app'
        }
      },
      prodConfig
    );

    // Bounded cleanup of expired revokedSessions on logout
    const staleRevokedId = `expired_tombstone_${Date.now()}`;
    await adminDb.doc(`revokedSessions/${staleRevokedId}`).set({
      uid: 'stale-uid',
      revokedAtMs: Date.now() - 86400_000,
      expiresAtMs: Date.now() - 5000
    });
    const realCookieVal = extractSetCookieValue(realClaim.res, 'unimart_cloud_session')?.value;
    assert.ok(realCookieVal);
    await apiFetch(baseUrl, '/api/auth/logout', { method: 'POST', cookie: realCookieVal, body: {} });
    const afterCleanupSnap = await adminDb.doc(`revokedSessions/${staleRevokedId}`).get();
    assert.equal(afterCleanupSnap.exists, false, 'Expired revokedSessions tombstone must be cleaned up opportunistically on logout');
    pass('C3 Correction 5C: Production CSRF hardening (no X-Forwarded-Host trust, strict missing-Origin policy) & bounded revokedSessions cleanup');

    // ── 18. M9 Issue #2: Campus Wi-Fi Shared IP 32+ Valid Logins vs 25/5m IP Fail Limit ──
    resetRateLimiter();
    const existingRates = await adminDb.collection('rateLimits').get();
    if (!existingRates.empty) {
      const delBatch = adminDb.batch();
      existingRates.docs.forEach((d) => delBatch.delete(d.ref));
      await delBatch.commit();
    }

    const batchUsers = [];
    for (let i = 1; i <= 32; i += 1) {
      const email = `wifi.student.${i}@chitkara.edu.in`;
      const sid = `2110998${String(i).padStart(3, '0')}`;
      const uRecord = await adminAuth.createUser({
        email,
        password: 'WifiPass#2026',
        emailVerified: true,
        displayName: `Campus User ${i}`
      });
      batchUsers.push({ uid: uRecord.uid, email, sid, name: `Campus User ${i}` });
    }
    const seedBatch = adminDb.batch();
    const seededAt = Date.now();
    for (const u of batchUsers) {
      seedBatch.set(adminDb.doc(`users/${u.uid}`), {
        uid: u.uid,
        email: u.email,
        name: u.name,
        studentId: u.sid,
        role: 'student',
        accountStatus: 'active',
        profileComplete: true,
        emailVerified: true,
        createdAtMs: seededAt,
        updatedAtMs: seededAt
      });
      seedBatch.set(adminDb.doc(`studentIds/${u.sid}`), {
        uid: u.uid,
        email: u.email,
        verified: true,
        holdExpiresAtMs: null,
        verifiedAtMs: seededAt
      });
    }
    await seedBatch.commit();

    // All 32 distinct legitimate students sign in from the same campus IP without hitting 429
    for (let i = 0; i < batchUsers.length; i += 1) {
      const cred = await signInWithEmailAndPassword(client1.auth, batchUsers[i].email, 'WifiPass#2026');
      const tok = await cred.user.getIdToken(true);
      const loginRes = await apiFetch(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { idToken: tok }
      });
      assert.equal(loginRes.status, 200, `Student ${i + 1} on shared IP should authenticate cleanly`);
    }

    // Repeated failed token attempts from same IP: first 24 return 401; mid-way valid login does NOT clear fail counter; 26th returns 429
    for (let f = 1; f <= 10; f += 1) {
      const badRes = await apiFetch(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { idToken: 'invalid.token.value' }
      });
      assert.equal(badRes.status, 401);
    }
    const midCred = await signInWithEmailAndPassword(client1.auth, batchUsers[0].email, 'WifiPass#2026');
    const midTok = await midCred.user.getIdToken(true);
    const midValidRes = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: midTok }
    });
    assert.equal(midValidRes.status, 200, 'Valid student login should succeed while IP fail count < 25');

    for (let f = 11; f <= 24; f += 1) {
      const badRes = await apiFetch(baseUrl, '/api/auth/login', {
        method: 'POST',
        body: { idToken: 'invalid.token.value' }
      });
      assert.equal(badRes.status, 401);
    }
    const twentyFifthFail = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: 'invalid.token.value' }
    });
    assert.equal(twentyFifthFail.status, 401);
    const blockedRes = await apiFetch(baseUrl, '/api/auth/login', {
      method: 'POST',
      body: { idToken: 'invalid.token.value' }
    });
    assert.equal(blockedRes.status, 429);
    assert.equal(blockedRes.json.code, 'RATE_LIMITED');
    pass('M9 Issue #2: 32 distinct students authenticate on shared campus IP while 25+ invalid attempts trigger 429');

    console.log(`\nALL ${passed}/${passed} PHASE C2 CLOUD AUTHENTICATION & SECURITY SUITES PASSED!\n`);
  } finally {
    await signOut(client1.auth).catch(() => {});
    await signOut(client2.auth).catch(() => {});
    await deleteClientApp(client1.app).catch(() => {});
    await deleteClientApp(client2.app).catch(() => {});
    server.close();
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('\nPHASE C2 TEST FAILED:', err);
  process.exit(1);
});
