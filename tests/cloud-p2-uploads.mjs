import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { handleCloudApiRequest } from '../server/cloud/app.js';
import { handleCloudMediaRequest } from '../server/cloud/handlers/mediaHandlers.js';
import { getCloudAdmin } from '../server/cloud/firebaseAdmin.js';

const tmpBlobDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-p2-suite-'));
process.env.UNIMART_CLOUD_LOCAL_BLOB_DIR = tmpBlobDir;
process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
process.env.UNIMART_FIREBASE_PROJECT_ID = 'demo-unimart-p1';
process.env.GCLOUD_PROJECT = 'demo-unimart-p1';
process.env.FIREBASE_PROJECT_ID = 'demo-unimart-p1';
process.env.UNIMART_CLOUD_AUTH_MODE = 'emulator';
process.env.UNIMART_ALLOW_EMULATOR_IN_TEST = 'true';

const server = http.createServer(async (req, res) => {
  if (
    req.url.startsWith('/api/media/') ||
    req.url.startsWith('/api/admin/media/') ||
    req.url.includes('/photos/')
  ) {
    return handleCloudMediaRequest(req, res);
  }
  return handleCloudApiRequest(req, res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;
const sampleJpeg = await fs.readFile(path.resolve('src/assets/welcome_student.jpg'));

async function req(p, { method = 'GET', headers = {}, body, cookie } = {}) {
  const h = {
    Origin: baseUrl,
    'X-Requested-With': 'UniMart',
    ...headers
  };
  if (cookie) h.Cookie = cookie;
  const res = await fetch(`${baseUrl}${p}`, { method, headers: h, body });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function createVerifiedUser(email, studentId, { role = 'student' } = {}) {
  const { auth, db } = getCloudAdmin();
  const user = await auth.createUser({ email, password: 'Password123!', emailVerified: true });
  const signInRes = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'Password123!', returnSecureToken: true })
    }
  );
  const { idToken } = await signInRes.json();
  const reg = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken, name: email.split('@')[0], student_id: studentId, department: 'CSE' })
  });
  assert.equal(reg.status, 201);
  if (role === 'admin') {
    await db.doc(`users/${user.uid}`).set({ role: 'admin' }, { merge: true });
  }
  const login = await req('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken, rememberMe: false })
  });
  assert.equal(login.status, 200);
  return {
    uid: user.uid,
    cookie: login.headers.get('set-cookie').split(';')[0]
  };
}

try {
  console.log('\n=== UniMart Phase P2 Background Upload & Cleanup Suite ===');
  const suffix = Date.now().toString().slice(-6);
  const seller = await createVerifiedUser(`seller.p2.${suffix}@chitkara.edu.in`, `251099${suffix.slice(0, 4)}`);
  const other = await createVerifiedUser(`other.p2.${suffix}@chitkara.edu.in`, `251088${suffix.slice(0, 4)}`);
  const admin = await createVerifiedUser(`admin.p2.${suffix}@chitkara.edu.in`, `251077${suffix.slice(0, 4)}`, { role: 'admin' });

  // 1. Background multi-photo staging + DELETE unattached staged upload + ownership enforcement
  const up1 = await req('/api/media/upload', {
    method: 'POST',
    cookie: seller.cookie,
    headers: { 'Content-Type': 'image/jpeg' },
    body: sampleJpeg
  });
  assert.equal(up1.status, 201);
  const up2 = await req('/api/media/upload', {
    method: 'POST',
    cookie: seller.cookie,
    headers: { 'Content-Type': 'image/jpeg' },
    body: sampleJpeg
  });
  assert.equal(up2.status, 201);
  const upDiscard = await req('/api/media/upload', {
    method: 'POST',
    cookie: seller.cookie,
    headers: { 'Content-Type': 'image/jpeg' },
    body: sampleJpeg
  });
  assert.equal(upDiscard.status, 201);

  // Other student cannot delete seller's staged upload
  const crossDelete = await req(`/api/media/upload/${upDiscard.json.uploadId}`, {
    method: 'DELETE',
    cookie: other.cookie
  });
  assert.equal(crossDelete.status, 403);
  assert.equal(crossDelete.json.code, 'MEDIA_OWNERSHIP_FORBIDDEN');

  // Seller deletes abandoned/removed staged upload cleanly + idempotent repeat
  const ownerDelete = await req(`/api/media/upload/${upDiscard.json.uploadId}`, {
    method: 'DELETE',
    cookie: seller.cookie
  });
  assert.equal(ownerDelete.status, 200);
  assert.equal(ownerDelete.json.deleted, true);

  const repeatDelete = await req(`/api/media/upload/${upDiscard.json.uploadId}`, {
    method: 'DELETE',
    cookie: seller.cookie
  });
  assert.equal(repeatDelete.status, 200);
  assert.equal(repeatDelete.json.deleted, false);
  console.log('  [PASS 1] Staged photo upload, cross-user DELETE block (403), and idempotent owner reclamation');

  // 2. Other student cannot attach seller's staged uploadId
  const hijackAttempt = await req('/api/listings', {
    method: 'POST',
    cookie: other.cookie,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Hijacked Photo Test Listing',
      category_id: 'books-notes',
      price: 300,
      condition: 'Good',
      notes: 'Library Entrance',
      description: 'Attempting to attach another student staged uploadId must fail.',
      photos: [{ uploadId: up1.json.uploadId }],
      clientRequestId: `p2-hijack-${suffix}`
    })
  });
  assert.ok(hijackAttempt.status >= 400 && hijackAttempt.status < 500);
  console.log('  [PASS 2] Cross-student staged uploadId attachment rejected');

  // 3. Seller publishes listing using pre-uploaded uploadIds + idempotent retry preserves listing
  const reqId = `p2-create-${suffix}`;
  const t0 = performance.now();
  const created = await req('/api/listings', {
    method: 'POST',
    cookie: seller.cookie,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'P2 Background Upload Textbook',
      category_id: 'books-notes',
      price: 550,
      condition: 'Like New',
      notes: 'Library Entrance',
      description: 'Published immediately with pre-uploaded background photo identifiers.',
      photos: [{ uploadId: up1.json.uploadId }, { uploadId: up2.json.uploadId }],
      clientRequestId: reqId
    })
  });
  const publishMs = performance.now() - t0;
  assert.equal(created.status, 201);
  const createdListing = created.json?.listing || created.json;
  assert.equal(createdListing.status, 'pending');
  assert.equal(createdListing.photos.length, 2);

  // Idempotent double-submit returns same listing
  const retryCreated = await req('/api/listings', {
    method: 'POST',
    cookie: seller.cookie,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'P2 Background Upload Textbook',
      category_id: 'books-notes',
      price: 550,
      condition: 'Like New',
      notes: 'Library Entrance',
      description: 'Published immediately with pre-uploaded background photo identifiers.',
      photos: [{ uploadId: up1.json.uploadId }, { uploadId: up2.json.uploadId }],
      clientRequestId: reqId
    })
  });
  assert.equal(retryCreated.status, 200);
  const retriedListing = retryCreated.json?.listing || retryCreated.json;
  assert.equal(retriedListing.id, createdListing.id);

  // Attached upload cannot be deleted via DELETE /api/media/upload/:id
  const attachedDelete = await req(`/api/media/upload/${up1.json.uploadId}`, {
    method: 'DELETE',
    cookie: seller.cookie
  });
  assert.equal(attachedDelete.status, 409);
  assert.equal(attachedDelete.json.code, 'MEDIA_ALREADY_ATTACHED');
  console.log(`  [PASS 3] Pre-uploaded publish (${publishMs.toFixed(1)} ms), idempotent retry, and attached media lock (409)`);

  // 4. Admin cleanup sweep never deletes attached listing photos, and admin notification exists
  const adminNotifs = await req('/api/notifications', { cookie: admin.cookie });
  assert.equal(adminNotifs.status, 200);
  assert.ok(adminNotifs.json.items.some((n) => String(n.listingId) === String(createdListing.id)));

  const cleanupRes = await req('/api/admin/media/cleanup', { method: 'POST', cookie: admin.cookie });
  assert.equal(cleanupRes.status, 200);

  const sellerPhotoAfterCleanup = await req(`/api/listings/${createdListing.id}/photos/${createdListing.photoMeta[0].id}`, {
    cookie: seller.cookie
  });
  assert.equal(sellerPhotoAfterCleanup.status, 200);
  console.log('  [PASS 4] Admin notification verified and /api/admin/media/cleanup preserved attached listing photos');
  console.log('\nALL 4/4 PHASE P2 BACKGROUND UPLOAD & CLEANUP SUITES PASSED!\n');
} finally {
  server.close();
  await fs.rm(tmpBlobDir, { recursive: true, force: true });
}
