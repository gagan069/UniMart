/**
 * UniMart Phase C3 — Genuine Cloud Marketplace, Private Media, Moderation, Wishlist & Notifications Suite
 *
 * Executes against local Firebase Auth (:9099) + Cloud Firestore (:8085) Emulators and the
 * explicitly configured `local-test-adapter` media driver (NEVER misrepresented as live Vercel Blob).
 *
 * Run via:
 *   firebase emulators:exec --project demo-unimart-c3 --config firebase.json --only auth,firestore "node tests/cloud-c3-marketplace.mjs"
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { initializeApp as initClientApp, deleteApp as deleteClientApp } from 'firebase/app';
import {
  getAuth as getClientAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  sendEmailVerification,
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

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-c3';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

// Configure explicit local media test adapter BEFORE importing Cloud Admin
const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-c3-blob-test-'));
process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMU_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_EMU_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.UNIMART_CLOUD_COOKIE_SECURE = 'false';
process.env.UNIMART_CLOUD_LOCAL_BLOB_DIR = LOCAL_BLOB_DIR;
delete process.env.BLOB_READ_WRITE_TOKEN;

import { startCloudLocalServer } from '../server/cloud/localDevServer.mjs';
import { getCloudAdmin, resetCloudAdminCache } from '../server/cloud/firebaseAdmin.js';
import { resetRateLimiter } from '../server/cloud/authGuard.js';
import { ensureCloudSchemaMetadata } from '../server/cloud/schemaBootstrap.js';
import { reclaimUnattachedUpload } from '../server/cloud/mediaCleanup.js';
import { runAdminProvisionCli } from '../scripts/cloud-admin-provision.mjs';

let passed = 0;
function pass(label, detail = '') {
  passed += 1;
  console.log(`  [PASS ${passed}] ${label}${detail ? ` — ${detail}` : ''}`);
}

async function fetchOobCodes() {
  const res = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  assert.equal(res.status, 200);
  const data = await res.json();
  return data.oobCodes || [];
}

function extractCookie(res, cookieName = 'unimart_cloud_session') {
  const rawList = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  for (const header of rawList) {
    const first = header.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === cookieName) {
      return decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return null;
}

async function apiReq(baseUrl, pathname, { method = 'GET', body, cookie, headers = {}, rawBody = false } = {}) {
  const reqHeaders = {
    'X-Requested-With': 'UniMart',
    ...(cookie ? { Cookie: `unimart_cloud_session=${encodeURIComponent(cookie)}` } : {}),
    ...headers
  };
  const init = { method, headers: reqHeaders };
  if (body !== undefined) {
    if (rawBody || Buffer.isBuffer(body) || typeof body === 'string') {
      init.body = body;
    } else {
      if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
  }
  const t0 = performance.now();
  const res = await fetch(`${baseUrl}${pathname}`, init);
  const latencyMs = Math.round((performance.now() - t0) * 10) / 10;
  const contentType = res.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');
  const json = isJson ? await res.json().catch(() => null) : null;
  const bytes = isJson ? null : Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, contentType, json, bytes, res, latencyMs };
}

async function createVerifiedSession({ baseUrl, clientAuth, email, password, name, studentId, department = 'CSE', makeAdmin = false }) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await sendEmailVerification(cred.user);
  const codes = await fetchOobCodes();
  const entry = [...codes].reverse().find((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  assert.ok(entry?.oobLink, `Verification link must exist for ${email}`);
  const verifyRes = await fetch(entry.oobLink);
  assert.equal(verifyRes.status, 200);
  await cred.user.reload();
  const idToken = await cred.user.getIdToken(true);

  const reg = await apiReq(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: { idToken, name, student_id: studentId, department, createSession: true }
  });
  assert.equal(reg.status, 201, `Registration failed for ${email}: ${JSON.stringify(reg.json)}`);

  if (makeAdmin) {
    await runAdminProvisionCli(['--email', email, '--role', 'admin', '--confirm']);
  }

  const cookie = extractCookie(reg.res);
  assert.ok(cookie, `Session cookie expected for ${email}`);
  await signOut(clientAuth);
  return { uid: cred.user.uid, email, cookie, user: reg.json.user };
}

async function generateTestImages() {
  const jpegBuf = await sharp({
    create: { width: 900, height: 650, channels: 3, background: { r: 122, g: 28, b: 46 } }
  })
    .jpeg({ quality: 82 })
    .toBuffer();

  const pngBuf = await sharp({
    create: { width: 800, height: 600, channels: 4, background: { r: 245, g: 240, b: 230, alpha: 0.9 } }
  })
    .png()
    .toBuffer();

  const webpBuf = await sharp({
    create: { width: 720, height: 540, channels: 3, background: { r: 42, g: 112, b: 84 } }
  })
    .webp({ quality: 80 })
    .toBuffer();

  return { jpegBuf, pngBuf, webpBuf };
}

async function main() {
  console.log(`\n=== UniMart Phase C3 Cloud Marketplace Integration Suite (project=${PROJECT_ID}) ===`);
  console.log(`MEDIA ADAPTER: local-test-adapter (${LOCAL_BLOB_DIR}) — simulated Blob storage for emulator testing ONLY`);

  const { server, baseUrl } = await startCloudLocalServer({ host: '127.0.0.1', port: 0 });
  const { db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);

  const clientApp = initClientApp({ apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID }, 'c3-test-client');
  const clientAuth = getClientAuth(clientApp);
  connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  await setPersistence(clientAuth, inMemoryPersistence);

  const telemetry = {};

  try {
    // ── 1. Readiness & Explicit Local Test Adapter Reporting ──
    const ready = await apiReq(baseUrl, '/api/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.status, 'ready');
    assert.equal(ready.json.schemaVersion, 'C4-v1');
    assert.equal(ready.json.components.blob.configured, true);
    assert.equal(ready.json.components.blob.driver, 'local-test-adapter');
    assert.equal(ready.json.components.blob.liveConnectivityVerified, false);
    pass('Readiness reports C4-v1 schema + honest local-test-adapter driver (liveConnectivityVerified=false)');

    // Create 3 independent verified users: Seller, Buyer, Admin
    const seller = await createVerifiedSession({
      baseUrl, clientAuth, email: 'seller.c3@chitkara.edu.in', password: 'SellerPass123!',
      name: 'Rohan Sharma', studentId: '2110993001', department: 'CSE'
    });
    const buyer = await createVerifiedSession({
      baseUrl, clientAuth, email: 'buyer.c3@chitkara.edu.in', password: 'BuyerPass123!',
      name: 'Ananya Verma', studentId: '2110993002', department: 'ECE'
    });
    const admin = await createVerifiedSession({
      baseUrl, clientAuth, email: 'admin.c3@chitkara.edu.in', password: 'AdminPass123!',
      name: 'Dr. Kavita Admin', studentId: '2110993003', department: 'Administration', makeAdmin: true
    });

    const { jpegBuf, pngBuf, webpBuf } = await generateTestImages();

    // ── 2. Per-Photo Upload Validation (JPEG/PNG/WebP + Rejections + Ownership + Duplicate) ──
    const unauthUpload = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(unauthUpload.status, 401);

    const svgReject = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/svg+xml' },
      body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      rawBody: true
    });
    assert.equal(svgReject.status, 400);
    assert.equal(svgReject.json.code, 'UNSUPPORTED_IMAGE_FORMAT');

    const htmlDisguisedAsJpeg = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.from('<!DOCTYPE html><html><body>not a jpeg</body></html>'),
      rawBody: true
    });
    assert.equal(htmlDisguisedAsJpeg.status, 400);
    assert.equal(htmlDisguisedAsJpeg.json.code, 'UNSUPPORTED_IMAGE_FORMAT');

    const mimeMismatch = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/png' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(mimeMismatch.status, 400);
    assert.equal(mimeMismatch.json.code, 'INVALID_IMAGE');

    const corruptJpeg = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x99, 0x88]),
      rawBody: true
    });
    assert.equal(corruptJpeg.status, 400);

    const oversizedPhoto = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: Buffer.concat([jpegBuf, Buffer.alloc(1_600_000, 0x00)]),
      rawBody: true
    });
    assert.equal(oversizedPhoto.status, 413);

    // Valid JPEG binary, PNG JSON data URL, and WebP binary uploads
    const upJpeg = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(upJpeg.status, 201);
    assert.ok(upJpeg.json.uploadId.startsWith('upl_'));
    assert.equal(upJpeg.json.photo.width, 900);
    assert.ok(upJpeg.json.photo.thumbFileSize > 0);
    telemetry.sampleJpegBytes = upJpeg.json.photo.fileSize;
    telemetry.sampleThumbBytes = upJpeg.json.photo.thumbFileSize;
    telemetry.uploadLatencyMs = upJpeg.latencyMs;

    const upPng = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      body: { data: `data:image/png;base64,${pngBuf.toString('base64')}` }
    });
    assert.equal(upPng.status, 201);

    const upWebp = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/webp' },
      body: webpBuf,
      rawBody: true
    });
    assert.equal(upWebp.status, 201);
    assert.equal(upWebp.json.photo.mimeType, 'image/webp');
    assert.ok(upWebp.json.photo.thumbFileSize > 0, 'WebP upload must also generate a valid JPEG thumbnail');
    pass('Per-photo upload validation (JPEG/PNG/WebP + thumbnails) and SVG/HTML/mismatch/corrupt/oversized rejections');

    // ── 3. Cross-User Staged Photo Hijack, Raw Base64 Rejection & 4-Photo Cap ──
    const hijackRes = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: buyer.cookie,
      body: {
        title: 'Hijacked Photo Listing',
        description: 'Trying to claim another student staged photo upload id illegally.',
        category_id: 'handmade-art',
        condition: 'Good',
        price: 300,
        meetupSpot: 'Library Entrance',
        photos: [{ uploadId: upJpeg.json.uploadId }]
      }
    });
    assert.equal(hijackRes.status, 403);
    assert.equal(hijackRes.json.code, 'UPLOAD_OWNERSHIP_REQUIRED');

    const base64DirectReject = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Inline Base64 Attempt',
        description: 'Attempting to send raw base64 inline to listing create instead of media endpoint.',
        category_id: 'handmade-art',
        condition: 'Good',
        price: 300,
        meetupSpot: 'Library Entrance',
        photos: [{ data: `data:image/jpeg;base64,${jpegBuf.toString('base64')}` }]
      }
    });
    assert.equal(base64DirectReject.status, 400);
    assert.equal(base64DirectReject.json.code, 'USE_MEDIA_UPLOAD_ENDPOINT');

    const privilegedStatusReject = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Self Approved Hack',
        description: 'Attempting to force approved status directly on listing creation.',
        category_id: 'handmade-art',
        condition: 'Good',
        price: 300,
        meetupSpot: 'Library Entrance',
        status: 'approved',
        photos: [{ uploadId: upJpeg.json.uploadId }]
      }
    });
    assert.equal(privilegedStatusReject.status, 403);
    assert.equal(privilegedStatusReject.json.code, 'PRIVILEGED_FIELD_FORBIDDEN');

    const decimalPriceReject = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Decimal Price Item',
        description: 'Whole rupee validation must reject fractional paise amounts cleanly.',
        category_id: 'handmade-art',
        condition: 'Good',
        price: 199.5,
        meetupSpot: 'Library Entrance',
        photos: [{ uploadId: upJpeg.json.uploadId }]
      }
    });
    assert.equal(decimalPriceReject.status, 400);
    assert.equal(decimalPriceReject.json.code, 'INVALID_PRICE');

    const fivePhotosReject = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Too Many Photos',
        description: 'Listings must enforce strict four-photo maximum cap cleanly.',
        category_id: 'handmade-art',
        condition: 'Good',
        price: 300,
        meetupSpot: 'Library Entrance',
        photos: [
          { uploadId: 'upl_1' }, { uploadId: 'upl_2' }, { uploadId: 'upl_3' }, { uploadId: 'upl_4' }, { uploadId: 'upl_5' }
        ]
      }
    });
    assert.equal(fivePhotosReject.status, 400);
    assert.equal(fivePhotosReject.json.code, 'TOO_MANY_PHOTOS');
    pass('Staged upload ownership, base64-direct block, privileged-field block, whole-rupee & 4-photo cap enforced');

    // ── 4. Genuine Listing Creation, Idempotent Retry & Duplicate Upload Rejection ──
    const clientReqId = `req_${Date.now()}`;
    const createArt = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        clientRequestId: clientReqId,
        title: 'Handmade Art Sketchbook',
        description: 'Premium 200 GSM handmade art sketchbook lightly used for one semester design lab.',
        category_id: 'handmade-art',
        subcategory_id: 'paintings-sketches',
        condition: 'Like New',
        price: 450,
        origPrice: 900,
        meetupSpot: 'Square One',
        photos: [{ uploadId: upJpeg.json.uploadId }, { uploadId: upPng.json.uploadId }]
      }
    });
    assert.equal(createArt.status, 201);
    const artListing = createArt.json.listing;
    assert.ok(artListing.id.startsWith('lst_'));
    assert.equal(artListing.status, 'pending');
    assert.equal(artListing.version, 1);
    assert.equal(artListing.photos.length, 2);
    assert.ok(artListing.photoMeta[0].id.startsWith('ph_'));
    telemetry.createListingLatencyMs = createArt.latencyMs;

    // Idempotent retry returns the exact same listing without creating a duplicate
    const retryCreateArt = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        clientRequestId: clientReqId,
        title: 'Handmade Art Sketchbook',
        description: 'Premium 200 GSM handmade art sketchbook lightly used for one semester design lab.',
        category_id: 'handmade-art',
        subcategory_id: 'paintings-sketches',
        condition: 'Like New',
        price: 450,
        origPrice: 900,
        meetupSpot: 'Square One',
        photos: [{ uploadId: upJpeg.json.uploadId }, { uploadId: upPng.json.uploadId }]
      }
    });
    assert.equal(retryCreateArt.status, 200);
    assert.equal(retryCreateArt.json.listing.id, artListing.id);

    // Reusing already-attached uploadId on another listing MUST fail with 409 UPLOAD_ALREADY_USED
    const dupAttach = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Duplicate Upload Reuse',
        description: 'Attempting to attach an already consumed uploadId to a second listing.',
        category_id: 'handmade-art',
        condition: 'Good',
        price: 200,
        meetupSpot: 'Square One',
        photos: [{ uploadId: upJpeg.json.uploadId }]
      }
    });
    assert.equal(dupAttach.status, 409);
    assert.equal(dupAttach.json.code, 'UPLOAD_ALREADY_USED');
    pass('Atomic listing creation, string-safe IDs, idempotent clientRequestId retry & duplicate upload block');

    // ── 5. Pending Listing & Photo Privacy Verification ──
    const guestPubBefore = await apiReq(baseUrl, '/api/listings');
    assert.equal(guestPubBefore.status, 200);
    assert.equal(guestPubBefore.json.items.length, 0);

    const guestDetailPending = await apiReq(baseUrl, `/api/listings/${artListing.id}`);
    assert.equal(guestDetailPending.status, 404);

    const buyerDetailPending = await apiReq(baseUrl, `/api/listings/${artListing.id}`, { cookie: buyer.cookie });
    assert.equal(buyerDetailPending.status, 404);

    const guestPhotoPending = await apiReq(baseUrl, artListing.photos[0]);
    assert.equal(guestPhotoPending.status, 404);
    assert.ok((guestPhotoPending.headers.get('cache-control') || '').includes('no-store'));

    const buyerPhotoPending = await apiReq(baseUrl, artListing.photos[0], { cookie: buyer.cookie });
    assert.equal(buyerPhotoPending.status, 404);

    // Owner and Admin CAN view pending photo, with strict private no-store + Vary: Cookie
    const sellerPhotoPending = await apiReq(baseUrl, artListing.photos[0], { cookie: seller.cookie });
    assert.equal(sellerPhotoPending.status, 200);
    assert.equal(sellerPhotoPending.contentType, 'image/jpeg');
    assert.ok((sellerPhotoPending.headers.get('cache-control') || '').includes('private, no-store'));
    assert.equal(sellerPhotoPending.headers.get('vary'), 'Cookie');
    assert.equal(sellerPhotoPending.headers.get('x-content-type-options'), 'nosniff');

    const adminPhotoPending = await apiReq(baseUrl, `${artListing.photos[0]}?variant=thumb`, { cookie: admin.cookie });
    assert.equal(adminPhotoPending.status, 200);
    assert.ok((adminPhotoPending.headers.get('cache-control') || '').includes('private, no-store'));
    assert.equal(adminPhotoPending.headers.get('vary'), 'Cookie');
    pass('Pending listing & photo privacy enforced (404 to guest/other student; private no-store + Vary: Cookie for owner/admin)');

    // ── 6. Pending In-Place Edit, Admin Self-Moderation Prohibition & Concurrent Approval Race ──
    const pendingPatch = await apiReq(baseUrl, `/api/listings/${artListing.id}`, {
      method: 'PATCH',
      cookie: seller.cookie,
      body: { version: 1, title: 'Handmade Art Sketchbook Pro' }
    });
    assert.equal(pendingPatch.status, 200);
    assert.equal(pendingPatch.json.listing.version, 2);

    // Admin creates their own listing -> self-moderation MUST be forbidden (403)
    const adminUp = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: admin.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(adminUp.status, 201);
    const adminOwnCreate = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: admin.cookie,
      body: {
        title: 'Admin Own Test Textbook',
        description: 'Testing strict server-side prohibition against admin self-moderation.',
        category_id: 'books-notes',
        condition: 'Good',
        price: 250,
        meetupSpot: 'Turing Block',
        photos: [{ uploadId: adminUp.json.uploadId }]
      }
    });
    assert.equal(adminOwnCreate.status, 201);
    const selfApprove = await apiReq(baseUrl, `/api/admin/listings/${adminOwnCreate.json.listing.id}/approve`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { expectedListingVersion: 1 }
    });
    assert.equal(selfApprove.status, 403);
    assert.equal(selfApprove.json.code, 'SELF_MODERATION_FORBIDDEN');

    // Non-admin cannot access admin moderation endpoints
    const studentApprove = await apiReq(baseUrl, `/api/admin/listings/${artListing.id}/approve`, {
      method: 'POST',
      cookie: buyer.cookie,
      body: { expectedListingVersion: 2 }
    });
    assert.equal(studentApprove.status, 403);

    // Concurrent admin approvals on artListing (version 2) -> exactly 1 succeeds, 1 conflicts, 1 notification!
    const [app1, app2] = await Promise.all([
      apiReq(baseUrl, `/api/admin/listings/${artListing.id}/approve`, {
        method: 'POST',
        cookie: admin.cookie,
        body: { expectedListingVersion: 2 }
      }),
      apiReq(baseUrl, `/api/admin/listings/${artListing.id}/approve`, {
        method: 'POST',
        cookie: admin.cookie,
        body: { expectedListingVersion: 2 }
      })
    ]);
    const approveStatuses = [app1.status, app2.status].sort((a, b) => a - b);
    assert.deepEqual(approveStatuses, [200, 409], `Expected [200, 409], got ${JSON.stringify(approveStatuses)}`);
    const approvedArt = app1.status === 200 ? app1.json.listing : app2.json.listing;
    assert.equal(approvedArt.status, 'approved');
    assert.equal(approvedArt.version, 3);
    telemetry.approveLatencyMs = app1.status === 200 ? app1.latencyMs : app2.latencyMs;

    // Verify seller received EXACTLY ONE approval notification
    const sellerNotifs = await apiReq(baseUrl, '/api/notifications', { cookie: seller.cookie });
    assert.equal(sellerNotifs.status, 200);
    assert.equal(sellerNotifs.json.unreadCount, 1);
    assert.equal(sellerNotifs.json.items.length, 1);
    assert.equal(sellerNotifs.json.items[0].type, 'listing_approved');

    // Approved public photo is now accessible without auth with conservative public cache header
    const pubPhoto = await apiReq(baseUrl, approvedArt.photos[0]);
    assert.equal(pubPhoto.status, 200);
    assert.ok((pubPhoto.headers.get('cache-control') || '').includes('public, max-age=300, s-maxage=600'));
    pass('Pending edit in-place, self-moderation block, concurrent admin approval race (1 win, 1 409, 1 notification) & public photo access');

    // ── 7. Word-Prefix Search, Filters, Sorting, Pagination & Public Field Isolation ──
    const createArduino = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Arduino Robotics Starter Kit',
        description: 'Complete microcontroller sensor kit with jumper wires and breadboard for ECE lab.',
        category_id: 'lab-engineering-gear',
        subcategory_id: 'arduino-robotics-kits',
        condition: 'Good',
        price: 1200,
        origPrice: 2200,
        meetupSpot: 'Turing Block',
        photos: [{ uploadId: upWebp.json.uploadId }]
      }
    });
    assert.equal(createArduino.status, 201);
    const arduinoApproved = await apiReq(baseUrl, `/api/admin/listings/${createArduino.json.listing.id}/approve`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { expectedListingVersion: 1 }
    });
    assert.equal(arduinoApproved.status, 200);

    // Homepage browse (Fast Path 1)
    const homeCatalog = await apiReq(baseUrl, '/api/listings?page=1&pageSize=10');
    assert.equal(homeCatalog.status, 200);
    assert.equal(homeCatalog.json.items.length, 2);
    assert.equal(homeCatalog.json.pagination.total, 2);
    telemetry.homepageLatencyMs = homeCatalog.latencyMs;

    // Public response MUST NOT expose email, studentId, rejection_reason, or storageKey
    const pubJsonStr = JSON.stringify(homeCatalog.json);
    assert.ok(!pubJsonStr.includes('seller.c3@chitkara.edu.in'));
    assert.ok(!pubJsonStr.includes('2110993001'));
    assert.ok(!pubJsonStr.includes('staged/'));
    assert.equal(homeCatalog.json.items[0].rejection_reason, undefined);

    // Word-prefix search: `art` matches "Handmade Art Sketchbook Pro" and NOT "Arduino" or "Starter"
    const searchArt = await apiReq(baseUrl, '/api/listings?q=art');
    assert.equal(searchArt.status, 200);
    assert.equal(searchArt.json.items.length, 1);
    assert.equal(searchArt.json.items[0].id, artListing.id);
    telemetry.searchLatencyMs = searchArt.latencyMs;

    // Searching internal status word `approved` must return 0
    const searchStatusWord = await apiReq(baseUrl, '/api/listings?q=approved');
    assert.equal(searchStatusWord.status, 200);
    assert.equal(searchStatusWord.json.items.length, 0);

    // Multi-condition + category + price + meetupSpot + sort + pagination
    const multiFilter = await apiReq(
      baseUrl,
      '/api/listings?category=lab-engineering-gear&subcategory=arduino-robotics-kits&condition=Good,Fair&minPrice=1000&maxPrice=1500&meetupSpot=turing%20block&sort=price-asc'
    );
    assert.equal(multiFilter.status, 200);
    assert.equal(multiFilter.json.items.length, 1);
    assert.equal(multiFilter.json.items[0].id, createArduino.json.listing.id);

    const sortSavings = await apiReq(baseUrl, '/api/listings?sort=savings-desc&page=1&pageSize=1');
    assert.equal(sortSavings.status, 200);
    assert.equal(sortSavings.json.items[0].id, createArduino.json.listing.id); // savings=1000 > 450
    assert.equal(sortSavings.json.pagination.total, 2);
    assert.equal(sortSavings.json.pagination.totalPages, 2);

    const badPriceRange = await apiReq(baseUrl, '/api/listings?minPrice=1000&maxPrice=500');
    assert.equal(badPriceRange.status, 400);
    pass('Word-prefix search (`art` != `Arduino`, `approved` = 0), multi-filter, sorting, pagination & public field isolation');

    // ── 8. Independent Live Price Update + Moderated Pending Edit Proposal + Photo Reuse/Privacy ──
    const livePricePatch = await apiReq(baseUrl, `/api/listings/${artListing.id}`, {
      method: 'PATCH',
      cookie: seller.cookie,
      body: { version: 3, price: 399, origPrice: 900 }
    });
    assert.equal(livePricePatch.status, 200);
    assert.equal(livePricePatch.json.listing.price, 399);
    assert.equal(livePricePatch.json.listing.version, 4);

    // Content edit on approved via PATCH must be rejected (409 MODERATION_REQUIRED_FOR_EDIT)
    const contentViaPatch = await apiReq(baseUrl, `/api/listings/${artListing.id}`, {
      method: 'PATCH',
      cookie: seller.cookie,
      body: { version: 4, title: 'Bypass Moderation' }
    });
    assert.equal(contentViaPatch.status, 409);
    assert.equal(contentViaPatch.json.code, 'MODERATION_REQUIRED_FOR_EDIT');

    // Price edit via /pending-edit must be rejected (400 PRICE_EDIT_USES_PATCH)
    const priceViaPending = await apiReq(baseUrl, `/api/listings/${artListing.id}/pending-edit`, {
      method: 'POST',
      cookie: seller.cookie,
      body: { expectedListingVersion: 4, price: 250 }
    });
    assert.equal(priceViaPending.status, 400);
    assert.equal(priceViaPending.json.code, 'PRICE_EDIT_USES_PATCH');

    // Upload a brand-new photo for pending edit + reuse existing photo #1 (string ID!)
    const upEditNew = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/png' },
      body: pngBuf,
      rawBody: true
    });
    assert.equal(upEditNew.status, 201);

    const keptPhotoId = approvedArt.photoMeta[0].id;
    const submitEdit = await apiReq(baseUrl, `/api/listings/${artListing.id}/pending-edit`, {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        expectedListingVersion: 4,
        title: 'Handmade Art Sketchbook Deluxe Edition',
        photos: [{ existingPhotoId: keptPhotoId }, { uploadId: upEditNew.json.uploadId }]
      }
    });
    assert.equal(submitEdit.status, 200);
    assert.equal(submitEdit.json.listing.hasPendingEdit, true);
    assert.equal(submitEdit.json.listing.proposalVersion, 1);

    // Public listing remains UNCHANGED before approval!
    const pubDuringEdit = await apiReq(baseUrl, `/api/listings/${artListing.id}`);
    assert.equal(pubDuringEdit.json.listing.title, 'Handmade Art Sketchbook Pro');
    assert.equal(pubDuringEdit.json.listing.pendingEdit, undefined);

    // Pending-edit photo privacy: guest & buyer denied (404); admin & seller allowed (private no-store)
    const pePhotoUrl = submitEdit.json.listing.pendingEdit.photos[1];
    assert.ok(pePhotoUrl.includes('/pending-edit/photos/'));
    const pePhotoGuest = await apiReq(baseUrl, pePhotoUrl);
    assert.equal(pePhotoGuest.status, 404);
    const pePhotoBuyer = await apiReq(baseUrl, pePhotoUrl, { cookie: buyer.cookie });
    assert.equal(pePhotoBuyer.status, 404);
    const pePhotoAdmin = await apiReq(baseUrl, pePhotoUrl, { cookie: admin.cookie });
    assert.equal(pePhotoAdmin.status, 200);
    assert.ok((pePhotoAdmin.headers.get('cache-control') || '').includes('private, no-store'));

    // Stale proposal version rejected (409)
    const staleApproveEdit = await apiReq(baseUrl, `/api/admin/listings/${artListing.id}/pending-edit/approve`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { expectedListingVersion: 4, expectedProposalVersion: 99 }
    });
    assert.equal(staleApproveEdit.status, 409);

    // Admin approves pending edit -> live title & photos updated, live price ₹399 preserved!
    const approveEdit = await apiReq(baseUrl, `/api/admin/listings/${artListing.id}/pending-edit/approve`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { expectedListingVersion: 4, expectedProposalVersion: 1 }
    });
    assert.equal(approveEdit.status, 200);
    assert.equal(approveEdit.json.listing.title, 'Handmade Art Sketchbook Deluxe Edition');
    assert.equal(approveEdit.json.listing.price, 399);
    assert.equal(approveEdit.json.listing.hasPendingEdit, false);
    assert.equal(approveEdit.json.listing.version, 5);

    // Reused photo #1 MUST still load cleanly; replaced photo #2 upload marked orphan_deleted post-commit!
    const keptPhotoAfter = await apiReq(baseUrl, approveEdit.json.listing.photos[0]);
    assert.equal(keptPhotoAfter.status, 200);
    const replacedUploadDoc = await db.doc(`mediaUploads/${upPng.json.uploadId}`).get();
    assert.equal(replacedUploadDoc.data()?.status, 'orphan_deleted');
    pass('Live price PATCH, moderated pending-edit photo reuse/privacy, stale-version guard & post-commit orphan cleanup');

    // ── 9. Persistent Wishlist, Sold/Relist Lifecycle, Rejection/Resubmit & Admin Removal ──
    const saveWish = await apiReq(baseUrl, `/api/wishlist/${artListing.id}`, {
      method: 'PUT',
      cookie: buyer.cookie
    });
    assert.equal(saveWish.status, 200);
    assert.equal(saveWish.json.saved, true);

    // Seller marks listing sold -> hidden from public catalog, still visible in buyer's wishlist as 'sold'!
    const markSold = await apiReq(baseUrl, `/api/listings/${artListing.id}/sold`, {
      method: 'POST',
      cookie: seller.cookie,
      body: { expectedListingVersion: 5 }
    });
    assert.equal(markSold.status, 200);
    assert.equal(markSold.json.listing.status, 'sold');
    assert.equal(markSold.json.listing.version, 6);

    const buyerSoldDetail = await apiReq(baseUrl, `/api/listings/${artListing.id}`, { cookie: buyer.cookie });
    assert.equal(buyerSoldDetail.status, 404);

    const buyerWishSold = await apiReq(baseUrl, '/api/wishlist', { cookie: buyer.cookie });
    assert.equal(buyerWishSold.status, 200);
    assert.equal(buyerWishSold.json.items.length, 1);
    assert.equal(buyerWishSold.json.items[0].status, 'sold');
    assert.equal(buyerWishSold.json.items[0].unavailable, false);

    // Seller relists -> back to approved!
    const relistRes = await apiReq(baseUrl, `/api/listings/${artListing.id}/relist`, {
      method: 'POST',
      cookie: seller.cookie,
      body: { expectedListingVersion: 6 }
    });
    assert.equal(relistRes.status, 200);
    assert.equal(relistRes.json.listing.status, 'approved');
    assert.equal(relistRes.json.listing.version, 7);

    // Admin removes listing -> soft-deleted (still exists in Firestore for C4!), buyer wishlist gets safe unavailable stub, photo returns 404!
    const adminRemove = await apiReq(baseUrl, `/api/admin/listings/${artListing.id}/remove`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { expectedListingVersion: 7, reason: 'Removed for academic test compliance check.' }
    });
    assert.equal(adminRemove.status, 200);
    assert.equal(adminRemove.json.removed, true);

    const removedFirestoreDoc = await db.doc(`listings/${artListing.id}`).get();
    assert.equal(removedFirestoreDoc.exists, true, 'Removed listing must be soft-deleted, not hard-deleted (C4 continuity)');
    assert.equal(removedFirestoreDoc.data().isDeleted, true);

    const removedPhotoRes = await apiReq(baseUrl, approveEdit.json.listing.photos[0]);
    assert.equal(removedPhotoRes.status, 404);

    const buyerWishRemoved = await apiReq(baseUrl, '/api/wishlist', { cookie: buyer.cookie });
    assert.equal(buyerWishRemoved.status, 200);
    assert.equal(buyerWishRemoved.json.items[0].unavailable, true);
    assert.equal(buyerWishRemoved.json.items[0].title, undefined, 'Unavailable stub must never leak removed listing title');

    // Rejection -> Resubmission flow
    const upRej = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    const rejCreate = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        title: 'Draft Calculator Listing',
        description: 'Casio FX-991EX scientific calculator with protective slide case included.',
        category_id: 'lab-engineering-gear',
        condition: 'Good',
        price: 750,
        meetupSpot: 'Gate No. 4',
        photos: [{ uploadId: upRej.json.uploadId }]
      }
    });
    assert.equal(rejCreate.status, 201);
    const adminReject = await apiReq(baseUrl, `/api/admin/listings/${rejCreate.json.listing.id}/reject`, {
      method: 'POST',
      cookie: admin.cookie,
      body: { expectedListingVersion: 1, reason: 'Please mention battery condition clearly.' }
    });
    assert.equal(adminReject.status, 200);
    assert.equal(adminReject.json.listing.status, 'rejected');

    const resubmitRes = await apiReq(baseUrl, `/api/listings/${rejCreate.json.listing.id}/resubmit`, {
      method: 'POST',
      cookie: seller.cookie,
      body: {
        expectedListingVersion: 2,
        description: 'Casio FX-991EX scientific calculator with fresh solar + coin battery and case.'
      }
    });
    assert.equal(resubmitRes.status, 200);
    assert.equal(resubmitRes.json.listing.status, 'pending');
    assert.equal(resubmitRes.json.listing.rejection_reason, null);
    pass('Wishlist cross-state persistence, Sold/Relist, Admin soft-delete (C4 continuity) & Rejection->Resubmission');

    // ── 10. Notifications Ownership, Individual Read & Read-All + Admin Summary ──
    const allSellerNotifs = await apiReq(baseUrl, '/api/notifications', { cookie: seller.cookie });
    assert.equal(allSellerNotifs.status, 200);
    assert.ok(allSellerNotifs.json.unreadCount >= 4, `Expected >=4 notifications, got ${allSellerNotifs.json.unreadCount}`);

    // Buyer CANNOT mark Seller's notification as read
    const crossRead = await apiReq(baseUrl, `/api/notifications/${allSellerNotifs.json.items[0].id}/read`, {
      method: 'POST',
      cookie: buyer.cookie,
      body: {}
    });
    assert.equal(crossRead.status, 404);

    // Seller marks one read, then read-all
    const oneRead = await apiReq(baseUrl, `/api/notifications/${allSellerNotifs.json.items[0].id}/read`, {
      method: 'POST',
      cookie: seller.cookie,
      body: {}
    });
    assert.equal(oneRead.status, 200);
    assert.equal(oneRead.json.notification.read, true);

    const readAll = await apiReq(baseUrl, '/api/notifications/read-all', {
      method: 'POST',
      cookie: seller.cookie,
      body: {}
    });
    assert.equal(readAll.status, 200);
    assert.ok(readAll.json.updatedCount >= 3);

    const afterReadAll = await apiReq(baseUrl, '/api/notifications', { cookie: seller.cookie });
    assert.equal(afterReadAll.json.unreadCount, 0);

    const adminSummary = await apiReq(baseUrl, '/api/admin/summary', { cookie: admin.cookie });
    assert.equal(adminSummary.status, 200);
    assert.equal(adminSummary.json.summary.approvedListings, 1); // Arduino kit
    assert.equal(adminSummary.json.summary.pendingListings, 2); // Admin own + resubmitted calc
    pass('Notification ownership isolation, single read, read-all & accurate /api/admin/summary');

    // ── 11. Expired Orphan Cleanup & Storage Quota Exhaustion (507) ──
    const orphanUpload = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(orphanUpload.status, 201);
    // Expire its staging TTL manually in Firestore to simulate an abandoned upload
    await db.doc(`mediaUploads/${orphanUpload.json.uploadId}`).update({ expiresAtMs: Date.now() - 10_000 });
    const cleanupRes = await apiReq(baseUrl, '/api/admin/media/cleanup', {
      method: 'POST',
      cookie: admin.cookie,
      body: {}
    });
    assert.equal(cleanupRes.status, 200);
    assert.ok(cleanupRes.json.sweptStagedUploads >= 1);
    assert.ok(cleanupRes.json.deletedBlobs >= 2);
    const sweptDoc = await db.doc(`mediaUploads/${orphanUpload.json.uploadId}`).get();
    assert.equal(sweptDoc.data()?.status, 'orphan_deleted');

    // Verify recoverable durable `uploading` lease reservation & idempotent single-decrement (C3 closeout 24B)
    const quotaBeforeCrash = (await db.doc('cloudMeta/storageQuota').get()).data();
    const crashedUploadId = 'upl_crash_recovery_test';
    const crashedBytes = 4096;
    await db.runTransaction(async (tx) => {
      const qSnap = await tx.get(db.doc('cloudMeta/storageQuota'));
      const cur = qSnap.data() || {};
      tx.set(
        db.doc('cloudMeta/storageQuota'),
        {
          totalBytes: Number(cur.totalBytes || 0) + crashedBytes,
          stagedBlobCount: Number(cur.stagedBlobCount || 0) + 2
        },
        { merge: true }
      );
      tx.set(db.doc(`mediaUploads/${crashedUploadId}`), {
        id: crashedUploadId,
        ownerUid: seller.uid,
        status: 'uploading',
        listingId: null,
        storageKey: `staged/${seller.uid}/${crashedUploadId}.jpg`,
        thumbnailStorageKey: `staged/${seller.uid}/${crashedUploadId}-thumb.jpg`,
        totalBytes: crashedBytes,
        blobCount: 2,
        quotaReserved: true,
        quotaReclaimed: false,
        expiresAtMs: Date.now() - 1000
      });
    });
    const r1 = await reclaimUnattachedUpload(db, config, crashedUploadId);
    const r2 = await reclaimUnattachedUpload(db, config, crashedUploadId);
    assert.equal(r1.sweptCount, 1);
    assert.equal(r1.reclaimedBytes, crashedBytes);
    assert.equal(r2.sweptCount, 0, 'Idempotent reclamation must NEVER decrement quota twice');
    const quotaAfterRecovery = (await db.doc('cloudMeta/storageQuota').get()).data();
    assert.equal(quotaAfterRecovery.totalBytes, quotaBeforeCrash.totalBytes);
    assert.equal(quotaAfterRecovery.stagedBlobCount, quotaBeforeCrash.stagedBlobCount);

    // Verify storage quota cap rejection (507 STORAGE_QUOTA_EXCEEDED)
    process.env.UNIMART_CLOUD_MAX_STORAGE_BYTES = '2048';
    resetCloudAdminCache();
    const quotaFail = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(quotaFail.status, 507);
    assert.equal(quotaFail.json.code, 'STORAGE_QUOTA_EXCEEDED');
    delete process.env.UNIMART_CLOUD_MAX_STORAGE_BYTES;
    resetCloudAdminCache();
    pass('Expired staging orphan cleanup (/api/admin/media/cleanup) & bounded storage quota safeguard (507)');

    // ── 12. Direct Firestore Client Access Denied on Marketplace Collections ──
    const clientFs = getClientFirestore(clientApp);
    connectFirestoreEmulator(clientFs, '127.0.0.1', Number(FS_EMU_HOST.split(':')[1]));
    for (const docPath of [
      `listings/${createArduino.json.listing.id}`,
      `mediaUploads/${upWebp.json.uploadId}`,
      `users/${buyer.uid}/wishlist/${artListing.id}`,
      `users/${seller.uid}/notifications/${allSellerNotifs.json.items[0].id}`
    ]) {
      let denied = false;
      try {
        await fsGetDoc(fsDoc(clientFs, docPath));
      } catch (err) {
        denied = err?.code === 'permission-denied';
      }
      assert.equal(denied, true, `Direct client read must be denied for ${docPath}`);
    }
    let writeDenied = false;
    try {
      await fsSetDoc(fsDoc(clientFs, 'listings/hacked_listing'), { status: 'approved' });
    } catch (err) {
      writeDenied = err?.code === 'permission-denied';
    }
    assert.equal(writeDenied, true);
    await terminateClientFirestore(clientFs);
    pass('Direct Firestore client reads/writes denied across listings, mediaUploads, wishlist & notifications');

    // ── 13. Authenticated C4 Messaging Inbox Now Active (200 JSON) ──
    const c4Conv = await apiReq(baseUrl, '/api/conversations', { cookie: buyer.cookie });
    assert.equal(c4Conv.status, 200);
    assert.ok(Array.isArray(c4Conv.json.items));
    pass('Authenticated C4 messaging endpoint responds cleanly with 200 empty inbox');

    // ── 14. M9 Issue #8 & #9: HEIC Rejection (Zero Quota) & clientRequestId Idempotency Conflict Guard ──
    resetRateLimiter();
    const quotaBeforeHeic = (await db.doc('cloudMeta/storageQuota').get()).data();
    const heicBytes = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x68, 0x65, 0x69, 0x63, 0x00, 0x00, 0x00, 0x00
    ]);

    const heicBinaryRes = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/heic' },
      body: heicBytes,
      rawBody: true
    });
    assert.equal(heicBinaryRes.status, 400);
    assert.equal(heicBinaryRes.json.code, 'UNSUPPORTED_HEIC_FORMAT');
    assert.match(heicBinaryRes.json.message, /Settings -> Camera -> Formats -> Most Compatible/i);

    const heicSpoofRes = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: heicBytes,
      rawBody: true
    });
    assert.equal(heicSpoofRes.status, 400);
    assert.equal(heicSpoofRes.json.code, 'UNSUPPORTED_HEIC_FORMAT');

    const heicJsonRes = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      body: { data: `data:image/heif;base64,${heicBytes.toString('base64')}` }
    });
    assert.equal(heicJsonRes.status, 400);
    assert.equal(heicJsonRes.json.code, 'UNSUPPORTED_HEIC_FORMAT');

    const quotaAfterHeic = (await db.doc('cloudMeta/storageQuota').get()).data();
    assert.equal(quotaAfterHeic.totalBytes, quotaBeforeHeic.totalBytes);
    assert.equal(quotaAfterHeic.stagedBlobCount, quotaBeforeHeic.stagedBlobCount);

    const upIdemA = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(upIdemA.status, 201);
    const idemPayloadA = {
      title: 'M9 Idempotent Physics Textbook',
      description: 'Clean Physics textbook for first-year engineering students.',
      category_id: 'books-notes',
      condition: 'Like New',
      price: 380,
      meetupSpot: 'Turing Block',
      clientRequestId: 'm9-idem-key-1',
      photos: [{ uploadId: upIdemA.json.uploadId }]
    };
    const createA1 = await apiReq(baseUrl, '/api/listings', { method: 'POST', cookie: seller.cookie, body: idemPayloadA });
    assert.equal(createA1.status, 201);
    const createA2 = await apiReq(baseUrl, '/api/listings', { method: 'POST', cookie: seller.cookie, body: idemPayloadA });
    assert.equal(createA2.status, 200);
    assert.equal(createA2.json.listing.id, createA1.json.listing.id);

    const conflictRes = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: { ...idemPayloadA, title: 'M9 Conflicting Different Title' }
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.code, 'IDEMPOTENCY_CONFLICT');

    const upIdemB = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: seller.cookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpegBuf,
      rawBody: true
    });
    assert.equal(upIdemB.status, 201);
    const createB = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: seller.cookie,
      body: { ...idemPayloadA, clientRequestId: 'm9-idem-key-2', photos: [{ uploadId: upIdemB.json.uploadId }] }
    });
    assert.equal(createB.status, 201);
    assert.notEqual(createB.json.listing.id, createA1.json.listing.id);
    pass('M9 Issue #8 & #9: HEIC rejection saves quota, clientRequestId retry deduplicates, mismatch 409s, same-title new request creates');

    resetRateLimiter();
    console.log('\n[C3 TELEMETRY]', JSON.stringify(telemetry));
    console.log(`\nALL ${passed}/${passed} PHASE C3 CLOUD MARKETPLACE INTEGRATION SUITES PASSED!\n`);
  } finally {
    await deleteClientApp(clientApp).catch(() => {});
    server.close();
    await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('\nPHASE C3 MARKETPLACE TEST FAILED:', err);
  process.exit(1);
});
