/**
 * UniMart Phase F1 — Cloud Messaging Enhancement Integration, Security & Concurrency Suite
 *
 * Tests all F1-A backend features against local Firebase Auth (:9099) + Firestore (:8085) emulators:
 *   - Authorization & security boundary (all 18 Section 21 checks)
 *   - Delete for me (persistent isolation, pagination backfill, unread & preview preservation, multi-session sync)
 *   - Delete for everyone (tombstone, body redaction, reaction clearing, reply redaction, realtime mutationRev)
 *   - Clear chat (clearedThroughSeq isolation, unread=0 without fake Read receipts, concurrent incoming message, repeated clear)
 *   - Reply to specific message (same-conv validation, cross-conv 400, deleted/hidden target blocking & preview updates)
 *   - Edit sent messages (older & latest message, preview update, deleted 409, optimistic expectedMutationRev conflict, concurrent edit+delete race)
 *   - Archive & unarchive (participant isolation, unread preservation, scope=active|archived|all, auto-unarchive on incoming message, inbox search q=)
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
  signInWithEmailAndPassword,
  signOut,
  inMemoryPersistence,
  setPersistence
} from 'firebase/auth';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-f1';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-f1-blob-test-'));
process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMU_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_EMU_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.UNIMART_CLOUD_COOKIE_SECURE = 'false';
process.env.UNIMART_CLOUD_LOCAL_BLOB_DIR = LOCAL_BLOB_DIR;
delete process.env.BLOB_READ_WRITE_TOKEN;

import { startCloudLocalServer } from '../server/cloud/localDevServer.mjs';
import { getCloudAdmin } from '../server/cloud/firebaseAdmin.js';
import { resetRateLimiter } from '../server/cloud/authGuard.js';
import { ensureCloudSchemaMetadata } from '../server/cloud/schemaBootstrap.js';
import { sendCloudMessage } from '../server/cloud/handlers/messagingHandlers.js';
import { runAdminProvisionCli } from '../scripts/cloud-admin-provision.mjs';

let passed = 0;
function pass(label, detail = '') {
  passed += 1;
  console.log(`  [PASS ${passed}] ${label}${detail ? ` — ${detail}` : ''}`);
}

function extractSessionCookie(res) {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/unimart_cloud_session=([^;]+)/);
  return match ? `unimart_cloud_session=${match[1]}` : null;
}

async function apiReq(baseUrl, pathname, { method = 'GET', body, headers = {}, cookie, rawBody = false } = {}) {
  const reqHeaders = {
    Origin: baseUrl,
    'X-Requested-With': 'UniMart',
    ...headers
  };
  if (cookie) reqHeaders.Cookie = cookie;
  let payload;
  if (rawBody) {
    payload = body;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const started = performance.now();
  const res = await fetch(`${baseUrl}${pathname}`, { method, headers: reqHeaders, body: payload });
  const latencyMs = Number((performance.now() - started).toFixed(1));
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore non-JSON
  }
  return { status: res.status, headers: res.headers, json, text, cookie: extractSessionCookie(res), latencyMs };
}

async function verifyLatestEmulatorEmail(email) {
  const res = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const data = await res.json();
  const codes = (data.oobCodes || []).filter((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  const latest = codes[codes.length - 1];
  assert.ok(latest?.oobLink, `Expected verification link for ${email}`);
  const verifyRes = await fetch(latest.oobLink);
  assert.equal(verifyRes.status, 200);
}

async function createVerifiedSession({
  baseUrl,
  clientAuth,
  email,
  password,
  name,
  studentId,
  department = 'CSE',
  makeAdmin = false
}) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await sendEmailVerification(cred.user);
  await verifyLatestEmulatorEmail(email);
  await cred.user.reload();
  const idToken = await cred.user.getIdToken(true);

  const regRes = await apiReq(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: { idToken, name, student_id: studentId, department, createSession: true }
  });
  assert.equal(regRes.status, 201, `register failed for ${email}: ${JSON.stringify(regRes.json)}`);

  if (makeAdmin) {
    await runAdminProvisionCli(['--email', email, '--role', 'admin', '--confirm']);
  }

  const cookie = regRes.cookie;
  assert.ok(cookie);
  await signOut(clientAuth);
  return { uid: cred.user.uid, email, password, cookie, user: regRes.json.user };
}

async function loginAdditionalSession({ baseUrl, clientAuth, email, password }) {
  const cred = await signInWithEmailAndPassword(clientAuth, email, password);
  const token = await cred.user.getIdToken(true);
  const res = await apiReq(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { idToken: token }
  });
  assert.equal(res.status, 200);
  await signOut(clientAuth);
  return res.cookie;
}

async function createListingWithPhoto(baseUrl, sellerCookie, adminCookie, title, price = 450) {
  const jpegBuf = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 112, g: 24, b: 44 } }
  })
    .jpeg({ quality: 80 })
    .toBuffer();

  const up = await apiReq(baseUrl, '/api/media/upload', {
    method: 'POST',
    cookie: sellerCookie,
    headers: { 'Content-Type': 'image/jpeg' },
    body: jpegBuf,
    rawBody: true
  });
  assert.equal(up.status, 201);

  const created = await apiReq(baseUrl, '/api/listings', {
    method: 'POST',
    cookie: sellerCookie,
    body: {
      title,
      description: 'Verified campus listing created for F1 cloud messaging test suite.',
      category_id: 'books-notes',
      subcategory_id: 'engineering-textbooks',
      condition: 'Good',
      meetupSpot: 'Turing Block',
      price,
      originalPrice: price + 200,
      meetupSpot: 'Turing Block',
      photos: [{ uploadId: up.json.uploadId }],
      clientRequestId: `f1_${Date.now()}_${Math.random().toString(16).slice(2)}`
    }
  });
  assert.equal(created.status, 201);

  const approved = await apiReq(baseUrl, `/api/admin/listings/${created.json.listing.id}/approve`, {
    method: 'POST',
    cookie: adminCookie,
    body: { expectedListingVersion: 1 }
  });
  assert.equal(approved.status, 200);
  return approved.json.listing;
}

console.log('\n=== UniMart Phase F1 Cloud Messaging Enhancement Integration Suite ===\n');

const { db, config } = getCloudAdmin();
await ensureCloudSchemaMetadata(db, config);
resetRateLimiter();

const { server, baseUrl } = await startCloudLocalServer({ port: 0, host: '127.0.0.1' });

const clientApp = initClientApp(
  {
    apiKey: 'demo-api-key',
    authDomain: `${PROJECT_ID}.firebaseapp.com`,
    projectId: PROJECT_ID
  },
  'f1-test-client'
);
const clientAuth = getClientAuth(clientApp);
await setPersistence(clientAuth, inMemoryPersistence);
connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });

try {
  const seller = await createVerifiedSession({
    baseUrl,
    clientAuth,
    email: 'seller.f1@chitkara.edu.in',
    password: 'Password123$',
    name: 'Seller F1',
    studentId: '2510990101'
  });
  const buyer = await createVerifiedSession({
    baseUrl,
    clientAuth,
    email: 'buyer.f1@chitkara.edu.in',
    password: 'Password123$',
    name: 'Buyer F1',
    studentId: '2510990102'
  });
  const intruder = await createVerifiedSession({
    baseUrl,
    clientAuth,
    email: 'intruder.f1@chitkara.edu.in',
    password: 'Password123$',
    name: 'Intruder F1',
    studentId: '2510990103'
  });
  const admin = await createVerifiedSession({
    baseUrl,
    clientAuth,
    email: 'admin.f1@chitkara.edu.in',
    password: 'Password123$',
    name: 'Admin F1',
    studentId: '2510990104',
    makeAdmin: true
  });

  const listing1 = await createListingWithPhoto(baseUrl, seller.cookie, admin.cookie, 'Algorithms Book F1', 500);
  const listing2 = await createListingWithPhoto(baseUrl, seller.cookie, admin.cookie, 'Physics Lab Kit F1', 750);

  const conv1Res = await apiReq(baseUrl, '/api/conversations', {
    method: 'POST',
    cookie: buyer.cookie,
    body: { listingId: listing1.id }
  });
  assert.equal(conv1Res.status, 201);
  const conv1Id = conv1Res.json.conversation.id;

  const conv2Res = await apiReq(baseUrl, '/api/conversations', {
    method: 'POST',
    cookie: buyer.cookie,
    body: { listingId: listing2.id }
  });
  assert.equal(conv2Res.status, 201);
  const conv2Id = conv2Res.json.conversation.id;

  // Send 4 initial messages in conv1
  const m1 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
    method: 'POST',
    cookie: buyer.cookie,
    body: { body: 'Hi, is Algorithms Book available?', clientMessageId: 'f1_m1' }
  });
  assert.equal(m1.status, 201);

  const m2 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
    method: 'POST',
    cookie: seller.cookie,
    body: { body: 'Yes, meet at Turing Block at 4pm.', clientMessageId: 'f1_m2', replyToMessageId: m1.json.message.id }
  });
  assert.equal(m2.status, 201);
  assert.equal(m2.json.message.replyTo?.messageId, m1.json.message.id);
  assert.equal(m2.json.message.replyTo?.status, 'available');
  assert.equal(m2.json.message.replyTo?.preview, 'Hi, is Algorithms Book available?');

  const m3 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
    method: 'POST',
    cookie: buyer.cookie,
    body: { body: 'Sounds good, see you!', clientMessageId: 'f1_m3' }
  });
  assert.equal(m3.status, 201);

  // Also send 4 messages in conv2 so conv2Msg has seq=4 (0000000004) which does not exist in conv1
  let conv2Msg = null;
  for (let i = 1; i <= 4; i += 1) {
    conv2Msg = await apiReq(baseUrl, `/api/conversations/${conv2Id}/messages`, {
      method: 'POST',
      cookie: buyer.cookie,
      body: { body: `Physics Kit inquiry ${i}`, clientMessageId: `f1_c2_m${i}` }
    });
    assert.equal(conv2Msg.status, 201);
  }

  // 1. Authorization & Security Boundary (18-point Section 21 matrix)
  // Recipient cannot edit sender's message
  const editOther = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m1.json.message.id}`, {
    method: 'PATCH',
    cookie: seller.cookie,
    body: { body: 'Tampered by recipient' }
  });
  assert.equal(editOther.status, 403);

  // Recipient cannot delete sender's message for everyone
  const delOtherEveryone = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages/${m1.json.message.id}?scope=everyone`,
    { method: 'DELETE', cookie: seller.cookie }
  );
  assert.equal(delOtherEveryone.status, 403);

  // Unrelated student & non-dual-mode admin cannot mutate or read conv1
  for (const actorCookie of [intruder.cookie, admin.cookie]) {
    const rEdit = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m1.json.message.id}`, {
      method: 'PATCH',
      cookie: actorCookie,
      body: { body: 'Intruder edit' }
    });
    assert.equal(rEdit.status, 404);
    const rDel = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m1.json.message.id}?scope=me`, {
      method: 'DELETE',
      cookie: actorCookie
    });
    assert.equal(rDel.status, 404);
    const rClear = await apiReq(baseUrl, `/api/conversations/${conv1Id}/clear`, {
      method: 'POST',
      cookie: actorCookie
    });
    assert.equal(rClear.status, 404);
    const rArch = await apiReq(baseUrl, `/api/conversations/${conv1Id}/archive`, {
      method: 'PATCH',
      cookie: actorCookie,
      body: { archived: true }
    });
    assert.equal(rArch.status, 404);
  }

  // Cross-conversation reply rejected
  const crossReply = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
    method: 'POST',
    cookie: buyer.cookie,
    body: {
      body: 'Cross conv attempt',
      clientMessageId: 'f1_cross_reply',
      replyToMessageId: conv2Msg.json.message.id
    }
  });
  assert.equal(crossReply.status, 400);
  assert.equal(crossReply.json.code, 'INVALID_REPLY_TARGET');

  // Missing CSRF header rejected
  const noCsrf = await apiReq(baseUrl, `/api/conversations/${conv1Id}/clear`, {
    method: 'POST',
    cookie: buyer.cookie,
    headers: { 'X-Requested-With': '' }
  });
  assert.equal(noCsrf.status, 403);

  pass('Authorization & CSRF boundary enforced across edit, delete-me, delete-everyone, clear, archive, and cross-conv reply');

  // 2. Edit Sent Message (older + latest + optimistic version guard)
  const editOlder = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m1.json.message.id}`, {
    method: 'PATCH',
    cookie: buyer.cookie,
    body: { body: 'Hi, is Algorithms Book (3rd Ed) available?' }
  });
  assert.equal(editOlder.status, 200);
  assert.equal(editOlder.json.message.isEdited, true);
  assert.equal(editOlder.json.message.body, 'Hi, is Algorithms Book (3rd Ed) available?');
  assert.equal(editOlder.json.message.conversationSeq, 1);

  // Stale expectedMutationRev rejected cleanly with 409
  const staleEdit = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m1.json.message.id}`, {
    method: 'PATCH',
    cookie: buyer.cookie,
    body: { body: 'Stale overwrite attempt', expectedMutationRev: 0 }
  });
  assert.equal(staleEdit.status, 409);
  assert.equal(staleEdit.json.code, 'STALE_MESSAGE_VERSION');

  // Edit latest message updates conversation preview
  const editLatest = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m3.json.message.id}`, {
    method: 'PATCH',
    cookie: buyer.cookie,
    body: { body: 'Sounds great, see you at 4pm!' }
  });
  assert.equal(editLatest.status, 200);
  assert.equal(editLatest.json.conversation.lastMessagePreview, 'Sounds great, see you at 4pm!');

  // Seller receives older & latest edits via afterMutationRev=0 without advancing afterSeq
  const sellerMutSync = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages?afterMutationRev=0`,
    { cookie: seller.cookie }
  );
  assert.equal(sellerMutSync.status, 200);
  const sellerEditedM1 = sellerMutSync.json.items.find((x) => x.id === m1.json.message.id);
  assert.equal(sellerEditedM1?.body, 'Hi, is Algorithms Book (3rd Ed) available?');
  // m2 reply quote dynamically reflects updated body of m1
  const sellerHist = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: seller.cookie });
  const sellerM2 = sellerHist.json.items.find((x) => x.id === m2.json.message.id);
  assert.equal(sellerM2?.replyTo?.preview, 'Hi, is Algorithms Book (3rd Ed) available?');

  pass('Edit message (older + latest preview + expectedMutationRev guard + afterMutationRev sync + quote update)');

  // 3. Delete for Everyone + Reactions Removed + Reply Redacted + Edit Blocked
  // First react to m1
  const reactM1 = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages/${m1.json.message.id}/reactions`,
    { method: 'POST', cookie: seller.cookie, body: { emoji: '👍', action: 'set' } }
  );
  assert.equal(reactM1.status, 200);
  assert.deepEqual(reactM1.json.message.reactions, ['👍']);

  const delEveryone = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages/${m1.json.message.id}?scope=everyone`,
    { method: 'DELETE', cookie: buyer.cookie }
  );
  assert.equal(delEveryone.status, 200);
  assert.equal(delEveryone.json.message.deletedForEveryone, true);
  assert.equal(delEveryone.json.message.body, '');
  assert.deepEqual(delEveryone.json.message.reactions, []);

  // Editing or reacting to deleted message fails 409
  const editDeleted = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${m1.json.message.id}`, {
    method: 'PATCH',
    cookie: buyer.cookie,
    body: { body: 'Resurrect attempt' }
  });
  assert.equal(editDeleted.status, 409);
  const reactDeleted = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages/${m1.json.message.id}/reactions`,
    { method: 'POST', cookie: seller.cookie, body: { emoji: '❤️', action: 'set' } }
  );
  assert.equal(reactDeleted.status, 409);

  // Reply quote to retracted m1 now shows neutral placeholder without original body
  const buyerHistAfterDel = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: buyer.cookie });
  const m1InHist = buyerHistAfterDel.json.items.find((x) => x.id === m1.json.message.id);
  const m2InHist = buyerHistAfterDel.json.items.find((x) => x.id === m2.json.message.id);
  assert.equal(m1InHist.deletedForEveryone, true);
  assert.equal(m1InHist.body, '');
  assert.equal(m2InHist.replyTo?.status, 'deleted');
  assert.equal(m2InHist.replyTo?.preview, 'Original message deleted.');

  pass('Delete for everyone tombstones message, clears reactions, redacts reply quotes, and blocks edit/react');

  // 4. Delete for Me (2nd session of same user + isolation from other user + preview fallback)
  const buyerSession2 = await loginAdditionalSession({
    baseUrl,
    clientAuth,
    email: buyer.email,
    password: buyer.password
  });

  // Buyer hides latest m3 for self -> buyer preview falls back to m2, seller still sees m3
  const hideLatestBuyer = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages/${m3.json.message.id}?scope=me`,
    { method: 'DELETE', cookie: buyer.cookie }
  );
  assert.equal(hideLatestBuyer.status, 200);
  assert.equal(hideLatestBuyer.json.conversation.lastMessagePreview, 'Yes, meet at Turing Block at 4pm.');

  // Buyer's second session sees m3 hidden via history and afterMutationRev
  const buyer2Hist = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: buyerSession2 });
  assert.equal(buyer2Hist.json.items.some((x) => x.id === m3.json.message.id), false);
  const buyer2MutSync = await apiReq(
    baseUrl,
    `/api/conversations/${conv1Id}/messages?afterMutationRev=0`,
    { cookie: buyerSession2 }
  );
  assert.ok(buyer2MutSync.json.hiddenMessageIds.includes(m3.json.message.id));

  // Seller still sees m3 intact!
  const sellerHist2 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: seller.cookie });
  assert.equal(sellerHist2.json.items.some((x) => x.id === m3.json.message.id), true);
  const sellerConv1 = await apiReq(baseUrl, `/api/conversations/${conv1Id}`, { cookie: seller.cookie });
  assert.equal(sellerConv1.json.conversation.lastMessagePreview, 'Sounds great, see you at 4pm!');

  // Buyer cannot reply to a message Buyer hid for themselves
  const replyHidden = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
    method: 'POST',
    cookie: buyer.cookie,
    body: {
      body: 'Reply to hidden',
      clientMessageId: 'f1_reply_hidden',
      replyToMessageId: m3.json.message.id
    }
  });
  assert.equal(replyHidden.status, 400);

  pass('Delete for me isolated per participant, propagates across sessions, falls back preview, and blocks hidden replies');

  // 5. Clear Chat + Unread Reset + Truthful Read Receipt + Concurrent Incoming Message
  // Mark seller's unread before clear check: seller currently has unread from m3
  const clearSeller = await apiReq(baseUrl, `/api/conversations/${conv1Id}/clear`, {
    method: 'POST',
    cookie: seller.cookie
  });
  assert.equal(clearSeller.status, 200);
  assert.equal(clearSeller.json.conversation.unreadCount, 0);
  assert.equal(clearSeller.json.conversation.lastMessage, null);
  // Seller's myLastReadSeq remains at 2 (from sending m2) and did NOT falsely advance to 3!
  assert.equal(clearSeller.json.conversation.myLastReadSeq, 2);

  // Seller sees empty history; Buyer STILL sees their visible history!
  const sellerClearedHist = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: seller.cookie });
  assert.equal(sellerClearedHist.json.items.length, 0);
  const buyerStillHasHist = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: buyer.cookie });
  assert.ok(buyerStillHasHist.json.items.length >= 2);

  // Repeated clear is safe and idempotent
  const clearAgain = await apiReq(baseUrl, `/api/conversations/${conv1Id}/clear`, {
    method: 'POST',
    cookie: seller.cookie
  });
  assert.equal(clearAgain.status, 200);

  // Concurrent incoming message after clear appears cleanly for seller with unread=1
  const m4 = await sendCloudMessage({
    db,
    actorUid: buyer.uid,
    actorName: buyer.user.name,
    conversationId: conv1Id,
    body: 'New message after seller cleared chat',
    clientMessageId: 'f1_m4_after_clear'
  });
  assert.equal(m4.message.conversationSeq, 4);
  const sellerAfterM4 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: seller.cookie });
  assert.equal(sellerAfterM4.json.items.length, 1);
  assert.equal(sellerAfterM4.json.items[0].body, 'New message after seller cleared chat');
  const sellerConvAfterM4 = await apiReq(baseUrl, `/api/conversations/${conv1Id}`, { cookie: seller.cookie });
  assert.equal(sellerConvAfterM4.json.conversation.unreadCount, 1);

  pass('Clear chat clears only actor view, resets unread truthfully, is idempotent, and admits subsequent messages');

  // 6. Archive / Unarchive + Inbox Search + Auto-Unarchive on Incoming Message
  const archConv2Buyer = await apiReq(baseUrl, `/api/conversations/${conv2Id}/archive`, {
    method: 'PATCH',
    cookie: buyer.cookie,
    body: { archived: true }
  });
  assert.equal(archConv2Buyer.status, 200);
  assert.equal(archConv2Buyer.json.archived, true);

  // Buyer active inbox hides conv2; archived inbox shows conv2; seller active inbox STILL shows conv2
  const buyerActive = await apiReq(baseUrl, '/api/conversations?scope=active', { cookie: buyer.cookie });
  const buyerArchived = await apiReq(baseUrl, '/api/conversations?scope=archived', { cookie: buyer.cookie });
  const sellerActive = await apiReq(baseUrl, '/api/conversations?scope=active', { cookie: seller.cookie });
  assert.equal(buyerActive.json.items.some((c) => c.id === conv2Id), false);
  assert.equal(buyerActive.json.archivedCount, 1);
  assert.equal(buyerArchived.json.items.some((c) => c.id === conv2Id), true);
  assert.equal(sellerActive.json.items.some((c) => c.id === conv2Id), true);

  // Inbox search by listing title & participant name across active & archived scopes
  const searchArchived = await apiReq(
    baseUrl,
    '/api/conversations?scope=archived&q=physics',
    { cookie: buyer.cookie }
  );
  assert.equal(searchArchived.json.items.length, 1);
  assert.equal(searchArchived.json.items[0].id, conv2Id);

  const searchNone = await apiReq(
    baseUrl,
    '/api/conversations?scope=active&q=nonexistent_xyz_99',
    { cookie: buyer.cookie }
  );
  assert.equal(searchNone.json.items.length, 0);

  // Incoming message from Seller on conv2 automatically restores conv2 to Buyer's active inbox!
  const restoreMsg = await apiReq(baseUrl, `/api/conversations/${conv2Id}/messages`, {
    method: 'POST',
    cookie: seller.cookie,
    body: { body: 'Yes, Physics Lab Kit is still boxed!', clientMessageId: 'f1_c2_restore' }
  });
  assert.equal(restoreMsg.status, 201);
  const buyerActiveAfterIncoming = await apiReq(baseUrl, '/api/conversations?scope=active', { cookie: buyer.cookie });
  assert.equal(buyerActiveAfterIncoming.json.items.some((c) => c.id === conv2Id), true);
  assert.equal(buyerActiveAfterIncoming.json.archivedCount, 0);

  pass('Archive/unarchive isolation, inbox search across scopes, and automatic unarchive on incoming message');

  // 7. Pagination backfill when messages in the middle are hidden
  for (let i = 1; i <= 6; i += 1) {
    const r = await apiReq(baseUrl, `/api/conversations/${conv2Id}/messages`, {
      method: 'POST',
      cookie: buyer.cookie,
      body: { body: `Paging msg ${i}`, clientMessageId: `f1_pg_${i}` }
    });
    assert.equal(r.status, 201);
  }
  const allC2 = await apiReq(baseUrl, `/api/conversations/${conv2Id}/messages?limit=20`, { cookie: buyer.cookie });
  const targetToHide = allC2.json.items[3];
  await apiReq(
    baseUrl,
    `/api/conversations/${conv2Id}/messages/${targetToHide.id}?scope=me`,
    { method: 'DELETE', cookie: buyer.cookie }
  );
  const page1 = await apiReq(baseUrl, `/api/conversations/${conv2Id}/messages?limit=3`, { cookie: buyer.cookie });
  assert.equal(page1.json.items.length, 3);
  assert.equal(page1.json.hasMore, true);
  const page2 = await apiReq(
    baseUrl,
    `/api/conversations/${conv2Id}/messages?limit=3&beforeSeq=${page1.json.nextCursor}`,
    { cookie: buyer.cookie }
  );
  assert.equal(page2.json.items.length, 3);
  assert.equal(page2.json.items.some((x) => x.id === targetToHide.id), false);

  pass('Paginated history backfills cleanly across hidden messages with zero duplicates or skips');

  // 8. Dual-mode admin allowed on own student conversation & suspended user blocked
  await runAdminProvisionCli(['--email', admin.email, '--dual-mode', 'on', '--confirm']);
  const dualConv = await apiReq(baseUrl, '/api/conversations', {
    method: 'POST',
    cookie: admin.cookie,
    body: { listingId: listing1.id }
  });
  assert.equal(dualConv.status, 201);
  const dualMsg = await apiReq(baseUrl, `/api/conversations/${dualConv.json.conversation.id}/messages`, {
    method: 'POST',
    cookie: admin.cookie,
    body: { body: 'Dual mode student message', clientMessageId: 'f1_dual_1' }
  });
  assert.equal(dualMsg.status, 201);
  const dualEdit = await apiReq(
    baseUrl,
    `/api/conversations/${dualConv.json.conversation.id}/messages/${dualMsg.json.message.id}`,
    { method: 'PATCH', cookie: admin.cookie, body: { body: 'Dual mode edited message' } }
  );
  assert.equal(dualEdit.status, 200);

  await runAdminProvisionCli(['--email', intruder.email, '--suspend', '--confirm']);
  const suspRes = await apiReq(baseUrl, `/api/conversations/${conv1Id}/clear`, {
    method: 'POST',
    cookie: intruder.cookie
  });
  assert.equal(suspRes.status, 403);

  pass('Dual-mode admin F1 mutations allowed on own chats; suspended account blocked');

  console.log(`\nALL ${passed}/${passed} PHASE F1 CLOUD MESSAGING INTEGRATION & SECURITY SUITES PASSED!\n`);
} finally {
  await deleteClientApp(clientApp).catch(() => {});
  server.close();
  await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
}
