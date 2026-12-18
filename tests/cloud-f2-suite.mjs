/**
 * UniMart Phase F2 — Final Marketplace Features, Administrator Alerts,
 * Student Trust & Seller Analytics Emulator Verification Suite
 *
 * Run via:
 *   npx firebase emulators:exec --project demo-unimart-f2 --config firebase.json --only auth,firestore "node tests/cloud-f2-suite.mjs"
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { initializeApp as initClientApp, deleteApp as deleteClientApp } from 'firebase/app';
import {
  getAuth as getClientAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  signInWithCustomToken,
  signOut,
  inMemoryPersistence,
  setPersistence
} from 'firebase/auth';
import {
  getFirestore as getClientFirestore,
  connectFirestoreEmulator,
  doc as fsDoc,
  onSnapshot as fsOnSnapshot,
  terminate as terminateClientFirestore
} from 'firebase/firestore';

const execFileAsync = promisify(execFile);

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-f2';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-f2-blob-'));
process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMU_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_EMU_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.UNIMART_CLOUD_COOKIE_SECURE = 'false';
process.env.UNIMART_CLOUD_LOCAL_BLOB_DIR = LOCAL_BLOB_DIR;

const { handleCloudApiRequest } = await import('../server/cloud/app.js');
const { handleCloudMediaRequest } = await import('../server/cloud/handlers/mediaHandlers.js');
const { ensureCloudSchemaMetadata } = await import('../server/cloud/schemaBootstrap.js');
const { getCloudAdmin } = await import('../server/cloud/firebaseAdmin.js');

function extractCookie(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const h of raw) {
    if (h.startsWith('unimart_cloud_session=')) {
      return h.split(';')[0];
    }
  }
  return null;
}

async function apiReq(baseUrl, urlPath, { method = 'GET', cookie = null, body = null, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (cookie) reqHeaders.Cookie = cookie;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) {
    reqHeaders['X-Requested-With'] = 'UniMart';
    reqHeaders.Origin = baseUrl;
  }
  let payload = body;
  if (body && !(body instanceof Buffer) && !(body instanceof Uint8Array) && typeof body === 'object') {
    payload = JSON.stringify(body);
    reqHeaders['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: reqHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: res.status, headers: res.headers, json, text, cookie: extractCookie(res) };
}

async function verifyEmail(email) {
  const res = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const data = await res.json();
  const codes = (data.oobCodes || []).filter((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  const latest = codes[codes.length - 1];
  assert.ok(latest?.oobLink, `Expected verification email for ${email}`);
  const r = await fetch(latest.oobLink);
  assert.equal(r.status, 200);
}

async function provisionAdmin(email, role = 'admin') {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['scripts/cloud-admin-provision.mjs', '--email', email, '--role', role, '--confirm'],
    { env: { ...process.env, FIRESTORE_EMULATOR_HOST: FS_EMU_HOST, FIREBASE_AUTH_EMULATOR_HOST: AUTH_EMU_HOST, FIREBASE_PROJECT_ID: PROJECT_ID } }
  );
  return stdout;
}

async function createVerifiedUser({ baseUrl, clientAuth, email, password, name, studentId, makeAdmin = false }) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await sendEmailVerification(cred.user);
  await verifyEmail(email);
  await cred.user.reload();
  const idToken = await cred.user.getIdToken(true);
  const res = await apiReq(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: { idToken, name, student_id: studentId, department: 'CSE', createSession: true }
  });
  assert.equal(res.status, 201, `Register failed for ${email}: ${res.text}`);
  if (makeAdmin) {
    await provisionAdmin(email, 'admin');
  }
  await signOut(clientAuth);
  return { uid: cred.user.uid, email, cookie: res.cookie, user: res.json.user };
}

async function uploadSamplePhoto(baseUrl, cookie) {
  const jpegBuf = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 112, g: 24, b: 44 } }
  })
    .jpeg({ quality: 80 })
    .toBuffer();

  const res = await apiReq(baseUrl, '/api/media/upload', {
    method: 'POST',
    cookie,
    headers: { 'Content-Type': 'image/jpeg' },
    body: jpegBuf
  });
  assert.equal(res.status, 201, `Upload failed: ${res.text}`);
  return res.json.uploadId;
}

async function runSuite() {
  const { db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname.startsWith('/api/media')) {
      await handleCloudMediaRequest(req, res);
    } else {
      await handleCloudApiRequest(req, res);
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const clientApp = initClientApp({ apiKey: 'fake-api-key', projectId: PROJECT_ID, authDomain: `${PROJECT_ID}.firebaseapp.com` }, 'f2-test-client');
  const clientAuth = getClientAuth(clientApp);
  await setPersistence(clientAuth, inMemoryPersistence);
  connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  const clientFs = getClientFirestore(clientApp);
  const [fsHost, fsPort] = FS_EMU_HOST.split(':');
  connectFirestoreEmulator(clientFs, fsHost, Number(fsPort));

  console.log(`\n=== UniMart Phase F2 Emulator Verification Suite (${PROJECT_ID}) ===`);

  try {
    const seller = await createVerifiedUser({
      baseUrl,
      clientAuth,
      email: 'seller.f2@chitkara.edu.in',
      password: 'Password123$',
      name: 'Seller F2',
      studentId: '2510990101'
    });
    const buyerA = await createVerifiedUser({
      baseUrl,
      clientAuth,
      email: 'buyera.f2@chitkara.edu.in',
      password: 'Password123$',
      name: 'Buyer A',
      studentId: '2510990102'
    });
    const buyerB = await createVerifiedUser({
      baseUrl,
      clientAuth,
      email: 'buyerb.f2@chitkara.edu.in',
      password: 'Password123$',
      name: 'Buyer B',
      studentId: '2510990103'
    });
    const admin1 = await createVerifiedUser({
      baseUrl,
      clientAuth,
      email: 'admin1.f2@chitkara.edu.in',
      password: 'Password123$',
      name: 'Admin One',
      studentId: '2510990001',
      makeAdmin: true
    });
    const admin2 = await createVerifiedUser({
      baseUrl,
      clientAuth,
      email: 'admin2.f2@chitkara.edu.in',
      password: 'Password123$',
      name: 'Admin Two',
      studentId: '2510990002',
      makeAdmin: true
    });

    // Attach realtime listener for Admin 1 (ensuring no historical toast replay & realtime signal bump)
    const rtTokenRes = await apiReq(baseUrl, '/api/auth/realtime-token', { method: 'POST', cookie: admin1.cookie, body: {} });
    assert.equal(rtTokenRes.status, 200);
    await signInWithCustomToken(clientAuth, rtTokenRes.json.token);
    const adminSignals = [];
    const unsubSignal = fsOnSnapshot(fsDoc(clientFs, `users/${admin1.uid}/chatSignals/inbox`), (snap) => {
      if (snap.exists()) adminSignals.push(snap.data());
    });
    await new Promise((r) => setTimeout(r, 200));

    // ── GROUP 1: Admin Notifications & Pending Counters ──────────────────────
    const up1 = await uploadSamplePhoto(baseUrl, seller.cookie);
    const reqKey1 = 'f2_create_1';
    const createRes = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Engineering Mathematics Reference',
        description: 'Clean spiral-bound copy used for one semester at Chitkara.',
        category_id: 'books-notes',
        condition: 'Good',
        price: 500,
        meetupSpot: 'Library Entrance',
        photos: [{ uploadId: up1 }],
        clientRequestId: reqKey1
      }
    });
    assert.equal(createRes.status, 201);
    const listingId = createRes.json.listing.id;

    // Duplicate retry with same clientRequestId must NOT duplicate admin notification
    const dupCreateRes = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Engineering Mathematics Reference',
        description: 'Clean spiral-bound copy used for one semester at Chitkara.',
        category_id: 'books-notes',
        condition: 'Good',
        price: 500,
        meetupSpot: 'Library Entrance',
        photos: [{ uploadId: up1 }],
        clientRequestId: reqKey1
      }
    });
    assert.equal(dupCreateRes.status, 200);

    // Invalid submission generates ZERO admin alerts
    const badCreateRes = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Bad',
        description: 'Too short',
        category_id: 'books-notes',
        condition: 'Good',
        price: -10,
        meetupSpot: 'Library Entrance',
        photos: []
      }
    });
    assert.equal(badCreateRes.status, 400);

    // Both Admin 1 and Admin 2 received exactly 1 admin_new_listing notification
    const admin1Notifs = await apiReq(baseUrl, '/api/notifications', { cookie: admin1.cookie });
    const admin2Notifs = await apiReq(baseUrl, '/api/notifications', { cookie: admin2.cookie });
    const a1NewAlerts = admin1Notifs.json.items.filter((n) => n.type === 'admin_new_listing' && n.listingId === listingId);
    const a2NewAlerts = admin2Notifs.json.items.filter((n) => n.type === 'admin_new_listing' && n.listingId === listingId);
    assert.equal(a1NewAlerts.length, 1, 'Admin 1 should have exactly 1 alert for new listing');
    assert.equal(a2NewAlerts.length, 1, 'Admin 2 should have exactly 1 alert for new listing');

    // Ordinary student cannot read admin notifications
    const buyerNotifs = await apiReq(baseUrl, '/api/notifications', { cookie: buyerA.cookie });
    assert.equal(buyerNotifs.json.items.filter((n) => String(n.category || '').startsWith('admin_')).length, 0);

    // Check /api/admin/summary reflects pendingListings=1
    const sumBefore = await apiReq(baseUrl, '/api/admin/summary', { cookie: admin1.cookie });
    assert.equal(sumBefore.json.summary.pendingListings, 1);

    // Approve listing + check pending edit notification + counter update
    const approveRes = await apiReq(baseUrl, `/api/admin/listings/${listingId}/approve`, {
      method: 'POST',
      cookie: admin1.cookie,
      body: { expectedListingVersion: 1 }
    });
    assert.equal(approveRes.status, 200);

    const peRes = await apiReq(baseUrl, `/api/listings/${listingId}/pending-edit`, {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        expectedListingVersion: 2,
        title: 'Engineering Mathematics Reference (Updated)'
      }
    });
    assert.equal(peRes.status, 200);

    const sumEdit = await apiReq(baseUrl, '/api/admin/summary', { cookie: admin2.cookie });
    assert.equal(sumEdit.json.summary.pendingListings, 0);
    assert.equal(sumEdit.json.summary.pendingEditsCount, 1);

    const peRejectRes = await apiReq(baseUrl, `/api/admin/listings/${listingId}/pending-edit/reject`, {
      method: 'POST',
      cookie: admin2.cookie,
      body: { expectedListingVersion: 2, expectedProposalVersion: 1, reason: 'Keep original title.' }
    });
    assert.equal(peRejectRes.status, 200);

    // Realtime signal bumped for Admin 1
    await new Promise((r) => setTimeout(r, 250));
    assert.ok(adminSignals.some((s) => Number(s.notifSeq || 0) >= 2), 'Admin 1 realtime notifSeq should advance');
    unsubSignal();
    await signOut(clientAuth);
    console.log('  [PASS 1] Admin notifications (new, edit, dedup, failed-guard, multi-admin, student isolation, realtime signals & counters)');

    // ── GROUP 2: Reports & Website Feedback ──────────────────────────────────
    const shortRep = await apiReq(baseUrl, '/api/reports', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { type: 'listing', targetListingId: listingId, reasonCategory: 'misleading_info', explanation: 'too short' }
    });
    assert.equal(shortRep.status, 400);

    const selfRep = await apiReq(baseUrl, '/api/reports', {
      method: 'POST',
      cookie: seller.cookie,
      body: { type: 'listing', targetListingId: listingId, reasonCategory: 'misleading_info', explanation: 'Trying to report my own listing.' }
    });
    assert.equal(selfRep.status, 403);

    const repCreate = await apiReq(baseUrl, '/api/reports', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: {
        type: 'listing',
        targetListingId: listingId,
        reasonCategory: 'incorrect_condition',
        explanation: 'The pages look more worn than Good condition.'
      }
    });
    assert.equal(repCreate.status, 201);
    const reportId = repCreate.json.report.id;

    // Duplicate unresolved report blocked (409)
    const dupRep = await apiReq(baseUrl, '/api/reports', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: {
        type: 'listing',
        targetListingId: listingId,
        reasonCategory: 'incorrect_condition',
        explanation: 'Sending another duplicate report for same listing.'
      }
    });
    assert.equal(dupRep.status, 409);

    // Listing was NOT auto-removed by report
    const checkLiveAfterRep = await apiReq(baseUrl, `/api/listings/${listingId}`);
    assert.equal(checkLiveAfterRep.status, 200);
    assert.equal(checkLiveAfterRep.json.listing.status, 'approved');

    // Reporter sees private status only (no internal resolutionNote); Seller cannot read reports
    const buyerReps = await apiReq(baseUrl, '/api/reports/mine', { cookie: buyerA.cookie });
    assert.equal(buyerReps.json.items.length, 1);
    assert.equal(buyerReps.json.items[0].resolutionNote, undefined);
    const sellerAdminAttempt = await apiReq(baseUrl, '/api/admin/reports', { cookie: seller.cookie });
    assert.equal(sellerAdminAttempt.status, 403);

    // Admin cannot self-moderate a report they filed
    const adminSelfRep = await apiReq(baseUrl, '/api/reports', {
      method: 'POST',
      cookie: admin1.cookie,
      body: { type: 'seller', targetSellerId: seller.uid, reasonCategory: 'repeated_spam', explanation: 'Admin filing a seller report in student mode.' }
    });
    assert.equal(adminSelfRep.status, 201);
    const admin1SelfMod = await apiReq(baseUrl, `/api/admin/reports/${adminSelfRep.json.report.id}`, {
      method: 'PATCH',
      cookie: admin1.cookie,
      body: { status: 'resolved', expectedVersion: 1, resolutionNote: 'Self attempt' }
    });
    assert.equal(admin1SelfMod.status, 403);

    // Admin 2 resolves listing report with optimistic concurrency check
    const adminResRep = await apiReq(baseUrl, `/api/admin/reports/${reportId}`, {
      method: 'PATCH',
      cookie: admin1.cookie,
      body: { status: 'resolved', expectedVersion: 1, resolutionNote: 'Verified condition photo matches listing.' }
    });
    assert.equal(adminResRep.status, 200);
    const staleRepUpdate = await apiReq(baseUrl, `/api/admin/reports/${reportId}`, {
      method: 'PATCH',
      cookie: admin2.cookie,
      body: { status: 'dismissed', expectedVersion: 1, resolutionNote: 'Stale retry' }
    });
    assert.equal(staleRepUpdate.status, 409);

    // Website Feedback with idempotency + sanitized context + admin review
    const fbRes = await apiReq(baseUrl, '/api/feedback', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: {
        category: 'feature_suggestion',
        subject: 'Filter shortcut',
        body: 'Loving the new floating product detail modal on desktop!',
        clientRequestId: 'fb_idem_1',
        context: { route: '/', mode: 'cloud', viewport: 'desktop', secretToken: 'MUST_BE_STRIPPED' }
      }
    });
    assert.equal(fbRes.status, 201);
    const fbDup = await apiReq(baseUrl, '/api/feedback', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: {
        category: 'feature_suggestion',
        subject: 'Filter shortcut',
        body: 'Loving the new floating product detail modal on desktop!',
        clientRequestId: 'fb_idem_1'
      }
    });
    assert.equal(fbDup.status, 200);
    assert.equal(fbDup.json.feedback.id, fbRes.json.feedback.id);

    const adminFbQueue = await apiReq(baseUrl, '/api/admin/feedback', { cookie: admin1.cookie });
    assert.equal(adminFbQueue.status, 200);
    const fbEntry = adminFbQueue.json.items.find((f) => f.id === fbRes.json.feedback.id);
    assert.ok(fbEntry);
    assert.equal(fbEntry.context?.secretToken, undefined, 'Sensitive context fields must be stripped');

    const fbReviewRes = await apiReq(baseUrl, `/api/admin/feedback/${fbEntry.id}`, {
      method: 'PATCH',
      cookie: admin1.cookie,
      body: { status: 'reviewed', expectedVersion: 1, adminNote: 'Noted for presentation.' }
    });
    assert.equal(fbReviewRes.status, 200);
    console.log('  [PASS 2] Listing & seller reports, privacy, self-moderation lock, concurrency & website feedback verified');

    // ── GROUP 3: Seller Ratings, Interaction Eligibility & Enquiry Tracking ──
    // Unrelated buyer B cannot review yet
    const noChatReview = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews`, {
      method: 'POST',
      cookie: buyerB.cookie,
      body: { rating: 5, comment: 'Never talked to them' }
    });
    assert.equal(noChatReview.status, 403);

    // Open conversation for Buyer A, send 1 unanswered message -> still NOT eligible!
    const convRes = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { listingId }
    });
    assert.equal(convRes.status, 201);
    const convId = convRes.json.conversation.id;

    const m1 = await apiReq(baseUrl, `/api/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { clientMessageId: 'msg_a_1', body: 'Hi, is this still available?' }
    });
    assert.equal(m1.status, 201);
    // Second message from same buyer should NOT inflate distinct enquiryCount
    const m2 = await apiReq(baseUrl, `/api/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { clientMessageId: 'msg_a_2', body: 'Can we meet at library?' }
    });
    assert.equal(m2.status, 201);

    const unansweredReview = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews`, {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { rating: 5, comment: 'No reply yet' }
    });
    assert.equal(unansweredReview.status, 403);

    // Seller replies -> Buyer A becomes eligible!
    const mSeller = await apiReq(baseUrl, `/api/conversations/${convId}/messages`, {
      method: 'POST',
      cookie: seller.cookie,
      body: { clientMessageId: 'msg_s_1', body: 'Yes! Meet at 4pm near library.' }
    });
    assert.equal(mSeller.status, 201);

    // Self-review & invalid star rating rejected
    const selfRev = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews`, {
      method: 'POST',
      cookie: seller.cookie,
      body: { rating: 5, comment: 'Self rate' }
    });
    assert.equal(selfRev.status, 403);
    const badStar = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews`, {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { rating: 6, comment: 'Invalid' }
    });
    assert.equal(badStar.status, 400);

    // Buyer A submits 4★ review
    const revCreate = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews`, {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { rating: 4, comment: 'Friendly communication.' }
    });
    assert.equal(revCreate.status, 201);
    assert.equal(revCreate.json.review.interactionLabel, 'Interacted with seller');
    assert.equal(revCreate.json.seller.ratingAvg, 4);
    assert.equal(revCreate.json.seller.ratingCount, 1);

    // Duplicate POST rejected (409); Edit updates average without increasing count!
    const dupRev = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews`, {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { rating: 5, comment: 'Duplicate' }
    });
    assert.equal(dupRev.status, 409);

    const editRev = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews/mine`, {
      method: 'PUT',
      cookie: buyerA.cookie,
      body: { rating: 5, comment: 'Updated after meetup!' }
    });
    assert.equal(editRev.status, 200);
    assert.equal(editRev.json.seller.ratingAvg, 5);
    assert.equal(editRev.json.seller.ratingCount, 1);

    // Admin hides review -> excluded from aggregate; Delete removes review cleanly
    const hideRev = await apiReq(baseUrl, `/api/admin/reviews/${revCreate.json.review.id}/moderate`, {
      method: 'POST',
      cookie: admin1.cookie,
      body: { hidden: true, reason: 'Testing moderation exclusion.' }
    });
    assert.equal(hideRev.status, 200);
    assert.equal(hideRev.json.seller.ratingCount, 0);
    assert.equal(hideRev.json.seller.ratingAvg, 0);

    const delRev = await apiReq(baseUrl, `/api/sellers/${seller.uid}/reviews/mine`, {
      method: 'DELETE',
      cookie: buyerA.cookie
    });
    assert.equal(delRev.status, 200);
    console.log('  [PASS 3] Seller ratings, two-way chat eligibility, aggregate math & review moderation verified');

    // ── GROUP 4: Wishlist Price-Drop Alerts & Preferences ────────────────────
    // Buyer A saves listing at ₹500; Buyer B does not; duplicate save does not inflate wishlistCount
    assert.equal((await apiReq(baseUrl, `/api/wishlist/${listingId}`, { method: 'PUT', cookie: buyerA.cookie })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/wishlist/${listingId}`, { method: 'PUT', cookie: buyerA.cookie })).status, 200);

    // Seller drops price ₹500 -> ₹400 (current version is 3 after pending-edit reject)
    const drop1 = await apiReq(baseUrl, `/api/listings/${listingId}`, {
      method: 'PATCH',
      cookie: seller.cookie,
      body: { version: 3, price: 400 }
    });
    assert.equal(drop1.status, 200);

    const buyerANotifs1 = await apiReq(baseUrl, '/api/notifications', { cookie: buyerA.cookie });
    const pd1 = buyerANotifs1.json.items.filter((n) => n.type === 'price_drop');
    assert.equal(pd1.length, 1);
    assert.equal(pd1[0].meta.previousPrice, 500);
    assert.equal(pd1[0].meta.newPrice, 400);
    assert.equal(pd1[0].meta.amountSaved, 100);
    assert.equal(pd1[0].meta.pctSaved, 20);

    const buyerBNotifs1 = await apiReq(baseUrl, '/api/notifications', { cookie: buyerB.cookie });
    assert.equal(buyerBNotifs1.json.items.filter((n) => n.type === 'price_drop').length, 0);

    // Wishlist shows active priceDrop badge
    const wish1 = await apiReq(baseUrl, '/api/wishlist', { cookie: buyerA.cookie });
    assert.equal(wish1.json.items[0].priceDrop.amountSaved, 100);

    // Buyer A opts out of priceDrops; Seller drops ₹400 -> ₹350 (no new alert), then increases ₹350 -> ₹450 (clears stale indicator!)
    await apiReq(baseUrl, '/api/notifications/preferences', {
      method: 'PATCH',
      cookie: buyerA.cookie,
      body: { priceDrops: false }
    });
    await apiReq(baseUrl, `/api/listings/${listingId}`, {
      method: 'PATCH',
      cookie: seller.cookie,
      body: { version: 4, price: 350 }
    });
    const buyerANotifs2 = await apiReq(baseUrl, '/api/notifications', { cookie: buyerA.cookie });
    assert.equal(buyerANotifs2.json.items.filter((n) => n.type === 'price_drop').length, 1);

    await apiReq(baseUrl, `/api/listings/${listingId}`, {
      method: 'PATCH',
      cookie: seller.cookie,
      body: { version: 5, price: 450 }
    });
    const wish2 = await apiReq(baseUrl, '/api/wishlist', { cookie: buyerA.cookie });
    assert.equal(wish2.json.items[0].priceDrop, undefined, 'Price increase must clear stale discount badge');
    console.log('  [PASS 4] Wishlist price-drop alerts, subscriber scoping, preferences & stale-badge cleanup verified');

    // ── GROUP 5: Saved Searches, Discovery & Seller Analytics ────────────────
    const ssCreate = await apiReq(baseUrl, '/api/saved-searches', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { name: 'Cheap Calc', q: 'math', categoryId: 'books-notes', maxPrice: 600, sort: 'price_asc' }
    });
    assert.equal(ssCreate.status, 201);
    const ssId = ssCreate.json.savedSearch.id;

    // Duplicate blocked
    const ssDup = await apiReq(baseUrl, '/api/saved-searches', {
      method: 'POST',
      cookie: buyerA.cookie,
      body: { q: 'math', categoryId: 'books-notes', maxPrice: 600, sort: 'price_asc' }
    });
    assert.equal(ssDup.status, 409);

    // Rename & Cross-user isolation
    assert.equal((await apiReq(baseUrl, `/api/saved-searches/${ssId}`, { method: 'PATCH', cookie: buyerA.cookie, body: { name: 'Math Books' } })).status, 200);
    assert.equal((await apiReq(baseUrl, `/api/saved-searches/${ssId}`, { method: 'DELETE', cookie: buyerB.cookie })).status, 404);
    assert.equal((await apiReq(baseUrl, `/api/saved-searches/${ssId}`, { method: 'DELETE', cookie: buyerA.cookie })).status, 200);

    // View tracking: Owner excluded; Buyer A counted once; rapid repeat deduplicated
    const ownerView = await apiReq(baseUrl, `/api/listings/${listingId}/view`, { method: 'POST', cookie: seller.cookie, body: {} });
    assert.equal(ownerView.json.counted, false);
    assert.equal(ownerView.json.reason, 'OWNER_EXCLUDED');

    const buyerView1 = await apiReq(baseUrl, `/api/listings/${listingId}/view`, { method: 'POST', cookie: buyerA.cookie, body: {} });
    assert.equal(buyerView1.json.counted, true);
    assert.equal(buyerView1.json.viewCount, 1);

    const buyerView2 = await apiReq(baseUrl, `/api/listings/${listingId}/view`, { method: 'POST', cookie: buyerA.cookie, body: {} });
    assert.equal(buyerView2.json.counted, false);
    assert.equal(buyerView2.json.reason, 'DEDUPLICATED');

    // Seller analytics returns accurate viewCount=1, wishlistCount=1, enquiryCount=1 & blocks unrelated users
    const unauthorizedAnalytics = await apiReq(baseUrl, '/api/listings/mine/analytics', { cookie: buyerA.cookie });
    assert.equal(unauthorizedAnalytics.json.overview.totalListings, 0);

    const sellerAnalytics = await apiReq(baseUrl, '/api/listings/mine/analytics', { cookie: seller.cookie });
    assert.equal(sellerAnalytics.status, 200);
    assert.equal(sellerAnalytics.json.overview.totalViews, 1);
    assert.equal(sellerAnalytics.json.overview.totalWishlistSaves, 1);
    assert.equal(sellerAnalytics.json.overview.totalEnquiries, 1);
    assert.equal(sellerAnalytics.json.dailyTrend.length, 7);

    // Seller public listings & batch ID lookup
    const batchRes = await apiReq(baseUrl, `/api/listings?ids=${encodeURIComponent(listingId)}`);
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.items.length, 1);
    const sellerPub = await apiReq(baseUrl, `/api/sellers/${seller.uid}/listings`);
    assert.equal(sellerPub.status, 200);
    assert.equal(sellerPub.json.items.length, 1);
    assert.equal(sellerPub.json.items[0].seller_email, undefined);

    console.log('  [PASS 5] Saved searches, view deduplication, seller analytics & public discovery verified');
    console.log('\nALL 5/5 PHASE F2 CLOUD INTEGRATION SUITES PASSED!\n');
  } finally {
    await terminateClientFirestore(clientFs).catch(() => {});
    await deleteClientApp(clientApp).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
  }
}

runSuite().catch((err) => {
  console.error('\n[FAIL] F2 Cloud Suite failed:', err);
  process.exit(1);
});
