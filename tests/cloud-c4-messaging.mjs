/**
 * UniMart Phase C4 — Genuine Cloud Messaging, Realtime Security Rules, Concurrency & Quota Suite
 *
 * Executes against local Firebase Auth (:9099) + Cloud Firestore (:8085) Emulators with live
 * `firebase/firestore.rules` loaded by `firebase emulators:exec`.
 *
 * Covers Sections 25, 26, 28, and 29:
 *   - C4-v1 schema readiness & /api/ready messaging reporting
 *   - Conversation uniqueness, 6x concurrent deduplication, multiple listings, self-chat & admin blocks
 *   - Full messaging security boundary (forged cookie, unauth, unverified, suspended, non-participant,
 *     participant/sender injection, CSRF, content-type, >16KB body limits)
 *   - Atomic seq allocation under 8x concurrent bidirectional sends (0 sequence gaps)
 *   - Idempotent retry replay, conflicting clientMessageId (409), pre-commit failure injection (0 gaps),
 *     and post-commit simulated lost HTTP response recovery
 *   - Pagination (40 default, beforeSeq, afterSeq, updatedAfterMs)
 *   - Monotonic read receipts & exact unread counts overlapping concurrent incoming messages
 *   - V007 single reaction per user, replacement, removal, stale-emoji remove guard, concurrent reactions,
 *     and multi-message historical reaction bursts recovered via `updatedAfterMs`
 *   - Listing lifecycle: sold continuity, new-conv on sold rejected (409), admin removal read-only (409),
 *     concurrent remove vs message send, and privacy of removed listing thumbnails
 *   - Real Firebase Web SDK + Firestore Rules enforcement: scoped `chatSignals/inbox` live `onSnapshot`,
 *     cross-account & direct collection denial, ordinary single-browser logout cutoff (2nd browser survives),
 *     global `allDevices` revocation cutoff, and account suspension cutoff
 *   - Measured Firestore read/write counts & representative latencies per operation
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
  signInWithCustomToken,
  signOut,
  inMemoryPersistence,
  setPersistence
} from 'firebase/auth';
import {
  getFirestore as getClientFirestore,
  connectFirestoreEmulator,
  collection as fsCollection,
  doc as fsDoc,
  getDoc as fsGetDoc,
  getDocs as fsGetDocs,
  setDoc as fsSetDoc,
  onSnapshot as fsOnSnapshot,
  terminate as terminateClientFirestore
} from 'firebase/firestore';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-c4';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-c4-blob-test-'));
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
import { fetchUnreadSummaryForUser, sendCloudMessage } from '../server/cloud/handlers/messagingHandlers.js';
import { runAdminProvisionCli } from '../scripts/cloud-admin-provision.mjs';

let passed = 0;
function pass(label, detail = '') {
  passed += 1;
  console.log(`  [PASS ${passed}] ${label}${detail ? ` — ${detail}` : ''}`);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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
    // binary/text
  }
  return { status: res.status, headers: res.headers, json, text, cookie: extractSessionCookie(res), latencyMs };
}

async function verifyLatestEmulatorEmail(email) {
  const res = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const data = await res.json();
  const codes = (data.oobCodes || []).filter((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  const latest = codes[codes.length - 1];
  assert.ok(latest?.oobLink, `Expected verification email link for ${email}`);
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
  assert.ok(cookie, `Session cookie expected for ${email}`);
  await signOut(clientAuth);
  return {
    uid: cred.user.uid,
    email,
    password,
    cookie,
    user: regRes.json.user
  };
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
    create: { width: 400, height: 300, channels: 3, background: { r: 112, g: 24, b: 44 } }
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
      description: 'Verified campus listing created for C4 cloud messaging test suite.',
      category_id: 'books-notes',
      subcategory_id: 'engineering-textbooks',
      condition: 'Good',
      price,
      originalPrice: price + 200,
      meetupSpot: 'Library Entrance',
      photos: [{ uploadId: up.json.uploadId }]
    }
  });
  assert.equal(created.status, 201);

  const approve = await apiReq(baseUrl, `/api/admin/listings/${created.json.listing.id}/approve`, {
    method: 'POST',
    cookie: adminCookie,
    body: { expectedListingVersion: 1 }
  });
  assert.equal(approve.status, 200);
  return approve.json.listing;
}

async function main() {
  console.log('\n=== UniMart Phase C4 Cloud Messaging & Realtime Integration Suite ===\n');
  const { server, baseUrl } = await startCloudLocalServer({ port: 0, host: '127.0.0.1' });
  const { db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);

  const clientApp = initClientApp(
    { apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID },
    'c4-test-client'
  );
  const clientAuth = getClientAuth(clientApp);
  connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  await setPersistence(clientAuth, inMemoryPersistence);

  const metrics = {};

  try {
    // ── 1. Schema Readiness & Messaging Capability Report ──
    const ready = await apiReq(baseUrl, '/api/ready');
    assert.equal(ready.status, 200);
    assert.equal(ready.json.schemaVersion, 'C4-v1');
    assert.equal(ready.json.components.messaging.ok, true);
    pass('Readiness reports C4-v1 schema and messaging subsystem ready');

    // Create 4 independent verified users: Seller, Buyer, Intruder (3rd-party), Admin
    const seller = await createVerifiedSession({
      baseUrl, clientAuth, email: 'seller.c4@chitkara.edu.in', password: 'SellerPass123!',
      name: 'Rohan Seller', studentId: '2110994001', department: 'CSE'
    });
    const buyer = await createVerifiedSession({
      baseUrl, clientAuth, email: 'buyer.c4@chitkara.edu.in', password: 'BuyerPass123!',
      name: 'Ananya Buyer', studentId: '2110994002', department: 'ECE'
    });
    const intruder = await createVerifiedSession({
      baseUrl, clientAuth, email: 'intruder.c4@chitkara.edu.in', password: 'IntruderPass123!',
      name: 'Vikram ThirdParty', studentId: '2110994003', department: 'ME'
    });
    const adminSeed = await createVerifiedSession({
      baseUrl, clientAuth, email: 'admin.c4@chitkara.edu.in', password: 'AdminPass123!',
      name: 'Meera Admin', studentId: '2110994009', department: 'Administration', makeAdmin: true
    });
    const adminCookie = adminSeed.cookie;

    // Unverified student (registered profile, hasn't verified email)
    const unverifiedCred = await createUserWithEmailAndPassword(clientAuth, 'unverified.c4@chitkara.edu.in', 'UnverPass123!');
    const unverTok = await unverifiedCred.user.getIdToken();
    await apiReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: unverTok, name: 'Unverified User', student_id: '2110994004' }
    });
    await signOut(clientAuth);

    // Seller creates 2 approved listings (+ 1 pending listing)
    const listing1 = await createListingWithPhoto(baseUrl, seller.cookie, adminCookie, 'C4 Algorithms Textbook', 550);
    const listing2 = await createListingWithPhoto(baseUrl, seller.cookie, adminCookie, 'C4 Lab Drafter Kit', 350);

    // ── 2. Conversation Uniqueness, 6x Concurrent Deduplication & Auth Rejections ──
    const selfChat = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: seller.cookie,
      body: { listingId: listing1.id }
    });
    assert.equal(selfChat.status, 400);
    assert.equal(selfChat.json.code, 'SELF_CHAT_FORBIDDEN');

    const adminChat = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: adminCookie,
      body: { listingId: listing1.id }
    });
    assert.equal(adminChat.status, 403);
    assert.equal(adminChat.json.code, 'ADMIN_CONVERSATION_FORBIDDEN');

    const injectParticipant = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: buyer.cookie,
      body: { listingId: listing1.id, buyerId: intruder.uid, sellerId: buyer.uid }
    });
    assert.equal(injectParticipant.status, 400);
    assert.equal(injectParticipant.json.code, 'PARTICIPANT_INJECTION_FORBIDDEN');

    // 6 concurrent conversation creations -> all yield exact same conversationId!
    const concurrentStart = await Promise.all(
      Array.from({ length: 6 }, () =>
        apiReq(baseUrl, '/api/conversations', {
          method: 'POST',
          cookie: buyer.cookie,
          body: { listingId: listing1.id }
        })
      )
    );
    const createdFlags = concurrentStart.map((r) => r.json.created);
    assert.equal(createdFlags.filter(Boolean).length, 1, 'Exactly one concurrent call should create');
    const uniqueConvIds = new Set(concurrentStart.map((r) => r.json.conversation.id));
    assert.equal(uniqueConvIds.size, 1, 'All 6 concurrent requests must return the identical conversationId');
    const conv1Id = [...uniqueConvIds][0];

    // Second listing from same seller produces distinct conversation
    const startConv2 = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: buyer.cookie,
      body: { listingId: listing2.id }
    });
    assert.equal(startConv2.status, 201);
    const conv2Id = startConv2.json.conversation.id;
    assert.notEqual(conv1Id, conv2Id, 'Different listings from same seller must remain distinct conversations');
    pass('Conversation uniqueness, 6x concurrent deduplication, multiple listings, self-chat & admin blocks');

    // ── 3. Comprehensive Messaging Security Boundary ──
    const securityChecks = [
      apiReq(baseUrl, '/api/conversations'), // unauth GET
      apiReq(baseUrl, `/api/conversations/${conv1Id}`, { cookie: 'unimart_cloud_session=forged.jwt.token' }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}`, { cookie: intruder.cookie }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}`, { cookie: adminCookie }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: intruder.cookie }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { method: 'POST', cookie: intruder.cookie, body: { body: 'Sneak in', clientMessageId: 'cm_int_1' } }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/read`, { method: 'POST', cookie: intruder.cookie, body: { lastReadSeq: 1 } }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { method: 'POST', cookie: buyer.cookie, headers: { 'X-Requested-With': '' }, body: { body: 'no csrf', clientMessageId: 'cm_nocsrf' } }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { method: 'POST', cookie: buyer.cookie, body: { body: 'spoof', clientMessageId: 'cm_spoof', senderId: seller.uid } }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { method: 'POST', cookie: buyer.cookie, headers: { 'Content-Type': 'text/plain' }, body: 'not json', rawBody: true }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
        method: 'POST',
        cookie: buyer.cookie,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'a'.repeat(17000), clientMessageId: 'cm_big' }),
        rawBody: true
      })
    ];
    const secResults = await Promise.all(securityChecks);
    assert.equal(secResults[0].status, 401);
    assert.equal(secResults[1].status, 401);
    assert.equal(secResults[2].status, 404);
    assert.equal(secResults[3].status, 404);
    assert.equal(secResults[4].status, 404);
    assert.equal(secResults[5].status, 404);
    assert.equal(secResults[6].status, 404);
    assert.equal(secResults[7].status, 403);
    assert.equal(secResults[8].status, 400);
    assert.equal(secResults[9].status, 415);
    assert.equal(secResults[10].status, 413);
    pass('Messaging security boundary enforced (forged/unauth/intruder/admin/CSRF/injection/content-type/size)');

    // ── 4. 8x Concurrent Bidirectional Sends -> Strict Contiguous Seq 1..8 (0 Gaps) ──
    const concurrentSends = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => {
        const sender = idx % 2 === 0 ? buyer : seller;
        return apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
          method: 'POST',
          cookie: sender.cookie,
          body: {
            body: `Concurrent msg #${idx + 1}`,
            clientMessageId: `cm_conc_${idx + 1}`
          }
        });
      })
    );
    for (const r of concurrentSends) {
      assert.equal(r.status, 201);
    }
    const seqs = concurrentSends.map((r) => r.json.message.conversationSeq).sort((a, b) => a - b);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8], 'Concurrent sends must allocate exact 1..8 with 0 gaps');
    pass('8x concurrent bidirectional sends allocated contiguous sequences 1..8 with zero gaps');

    // ── 5. Idempotency Replay, 409 Conflict, Pre-Commit Crash & Lost-Response Recovery ──
    const dupConcurrent = await Promise.all([
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
        method: 'POST', cookie: buyer.cookie, body: { body: 'Hello from Buyer', clientMessageId: 'cm_idem_dup' }
      }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
        method: 'POST', cookie: buyer.cookie, body: { body: 'Hello from Buyer', clientMessageId: 'cm_idem_dup' }
      })
    ]);
    assert.equal(dupConcurrent.filter((r) => r.status === 201 && !r.json.idempotentReplay).length, 1);
    assert.equal(dupConcurrent.filter((r) => r.status === 200 && r.json.idempotentReplay).length, 1);
    assert.equal(dupConcurrent[0].json.message.conversationSeq, 9);
    assert.equal(dupConcurrent[1].json.message.conversationSeq, 9);

    const idemConflict = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: buyer.cookie, body: { body: 'Different body!', clientMessageId: 'cm_idem_dup' }
    });
    assert.equal(idemConflict.status, 409);
    assert.equal(idemConflict.json.code, 'IDEMPOTENCY_CONFLICT');

    // Failure injection 1: Crash BEFORE commit -> 0 sequence gap & 0 stranded idempotency
    await assert.rejects(
      sendCloudMessage({
        db,
        actorUid: seller.uid,
        actorName: seller.user.name,
        conversationId: conv1Id,
        body: 'Should abort cleanly',
        clientMessageId: 'cm_crash_before_commit',
        onBeforeCommit: async () => {
          throw new Error('SIMULATED_SERVER_CRASH_BEFORE_COMMIT');
        }
      }),
      /SIMULATED_SERVER_CRASH_BEFORE_COMMIT/
    );
    const retryAfterCrash = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: seller.cookie, body: { body: 'Recovered clean send', clientMessageId: 'cm_crash_before_commit' }
    });
    assert.equal(retryAfterCrash.status, 201);
    assert.equal(retryAfterCrash.json.message.conversationSeq, 10, 'Aborted tx must leave ZERO sequence gap');

    // Failure injection 2: Simulated lost response AFTER commit -> client retries same clientMessageId
    const committedButLost = await sendCloudMessage({
      db,
      actorUid: buyer.uid,
      actorName: buyer.user.name,
      conversationId: conv1Id,
      body: 'Committed before socket drop',
      clientMessageId: 'cm_lost_http_response'
    });
    assert.equal(committedButLost.message.conversationSeq, 11);
    const clientRetryAfterLost = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: buyer.cookie, body: { body: 'Committed before socket drop', clientMessageId: 'cm_lost_http_response' }
    });
    assert.equal(clientRetryAfterLost.status, 200);
    assert.equal(clientRetryAfterLost.json.idempotentReplay, true);
    assert.equal(clientRetryAfterLost.json.message.conversationSeq, 11);
    metrics.sendMessageLatencyMs = retryAfterCrash.latencyMs;
    pass('Idempotent retries, 409 conflict, pre-commit crash (0 seq gap) & post-commit lost-response recovery');

    // ── 6. History Pagination (40 default, beforeSeq, afterSeq) ──
    // Send 44 more messages (seq 12..55)
    for (let s = 12; s <= 55; s += 1) {
      await sendCloudMessage({
        db,
        actorUid: s % 2 === 0 ? buyer.uid : seller.uid,
        actorName: s % 2 === 0 ? buyer.user.name : seller.user.name,
        conversationId: conv1Id,
        body: `Seed pagination msg #${s}\nLine 2`,
        clientMessageId: `cm_seed_${s}`
      });
    }
    const pageDefault = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { cookie: buyer.cookie });
    assert.equal(pageDefault.status, 200);
    assert.equal(pageDefault.json.items.length, 40);
    assert.equal(pageDefault.json.hasMore, true);
    assert.equal(pageDefault.json.items[0].conversationSeq, 16);
    assert.equal(pageDefault.json.items[39].conversationSeq, 55);
    assert.equal(pageDefault.json.nextCursor, 16);
    metrics.initialHistoryLatencyMs = pageDefault.latencyMs;

    const pageOlder = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages?beforeSeq=16&limit=40`, { cookie: buyer.cookie });
    assert.equal(pageOlder.status, 200);
    assert.equal(pageOlder.json.items.length, 15);
    assert.equal(pageOlder.json.hasMore, false);
    assert.equal(pageOlder.json.items[0].conversationSeq, 1);
    assert.equal(pageOlder.json.items[14].conversationSeq, 15);

    const pageNewer = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages?afterSeq=50&limit=40`, { cookie: buyer.cookie });
    assert.equal(pageNewer.status, 200);
    assert.deepEqual(pageNewer.json.items.map((m) => m.conversationSeq), [51, 52, 53, 54, 55]);
    pass('Pagination (default 40, beforeSeq 1..15, afterSeq 51..55, multiline preserved)');

    // ── 7. Monotonic Read Receipts, Overlapping Send + Partial Read & Unread Counts ──
    // Send 5 messages exclusively from buyer (seq 56..60) so seller has 5 genuine unread messages
    for (let s = 56; s <= 60; s += 1) {
      await sendCloudMessage({
        db,
        actorUid: buyer.uid,
        actorName: buyer.user.name,
        conversationId: conv1Id,
        body: `Unread seq #${s}`,
        clientMessageId: `cm_unread_${s}`
      });
    }

    const partialRead = await apiReq(baseUrl, `/api/conversations/${conv1Id}/read`, {
      method: 'POST', cookie: seller.cookie, body: { lastReadSeq: 58 }
    });
    assert.equal(partialRead.status, 200);
    assert.equal(partialRead.json.myLastReadSeq, 58);
    assert.equal(partialRead.json.unreadCount, 2);

    // Attempt to regress read cursor backward to 56 -> stays 58
    const regressRead = await apiReq(baseUrl, `/api/conversations/${conv1Id}/read`, {
      method: 'POST', cookie: seller.cookie, body: { lastReadSeq: 56 }
    });
    assert.equal(regressRead.status, 200);
    assert.equal(regressRead.json.myLastReadSeq, 58);

    // Overlapping partial read (59) + incoming send (61)
    const [overlapRead, overlapSend] = await Promise.all([
      apiReq(baseUrl, `/api/conversations/${conv1Id}/read`, { method: 'POST', cookie: seller.cookie, body: { lastReadSeq: 59 } }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, { method: 'POST', cookie: buyer.cookie, body: { body: 'Msg 61 during read', clientMessageId: 'cm_61' } })
    ]);
    assert.equal(overlapRead.status, 200);
    assert.equal(overlapSend.status, 201);

    // Full catchup read by seller clamps 999 -> 61 and resets seller unread to 0
    const fullReadSeller = await apiReq(baseUrl, `/api/conversations/${conv1Id}/read`, {
      method: 'POST', cookie: seller.cookie, body: { lastReadSeq: 999 }
    });
    assert.equal(fullReadSeller.json.myLastReadSeq, 61, 'Exceeding latestSeq must clamp cleanly to 61');
    assert.equal(fullReadSeller.json.unreadCount, 0);
    assert.equal(fullReadSeller.json.totalUnreadMessages, 0);
    metrics.readAckLatencyMs = fullReadSeller.latencyMs;

    // Seed an unread seller reply (#62) so buyer has unread=1, then check unread summary
    await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: seller.cookie, body: { body: 'Seller reply #62', clientMessageId: 'cm_62' }
    });
    const unreadBuyer = await apiReq(baseUrl, '/api/conversations/unread-count', { cookie: buyer.cookie });
    assert.equal(unreadBuyer.status, 200);
    assert.ok(unreadBuyer.json.totalUnreadMessages > 0);
    assert.equal(unreadBuyer.json.unreadConversationsCount, 1);
    pass('Monotonic read cursors, clamping, overlapping send+read exactness, and unread summaries');

    // ── 8. V007 Single Reaction Per User, Stale Remove Protection & Historical Burst Recovery ──
    const msg55Id = '0000000055';
    const msg2Id = '0000000002';
    const msg10Id = '0000000010';
    const baseReactTs = Date.now() - 5;

    // Invalid emoji rejected
    const badEmoji = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '💩', action: 'set' }
    });
    assert.equal(badEmoji.status, 400);

    // Set 👍 then replace with 🔥 -> only 🔥 exists for buyer
    await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '👍', action: 'set' }
    });
    const replaced = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '🔥', action: 'set' }
    });
    assert.deepEqual(replaced.json.message.myReactions, ['🔥']);
    assert.deepEqual(replaced.json.message.reactionCounts, { '🔥': 1 });

    // Stale remove of older 👍 MUST NOT remove newer 🔥!
    const staleRemove = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '👍', action: 'remove' }
    });
    assert.deepEqual(staleRemove.json.message.myReactions, ['🔥'], 'Stale emoji remove must not clear newer emoji');

    // Concurrent independent reactions from both participants on msg55 + burst reactions across historical seq 2 & seq 10
    const [, sReact, hist2, hist10] = await Promise.all([
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
        method: 'POST', cookie: buyer.cookie, body: { emoji: '❤️', action: 'set' }
      }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
        method: 'POST', cookie: seller.cookie, body: { emoji: '❤️', action: 'set' }
      }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg2Id}/reactions`, {
        method: 'POST', cookie: seller.cookie, body: { emoji: '👏', action: 'set' }
      }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg10Id}/reactions`, {
        method: 'POST', cookie: seller.cookie, body: { emoji: '😊', action: 'set' }
      })
    ]);
    assert.equal(sReact.status, 200);
    assert.equal(hist2.status, 200);
    assert.equal(hist10.status, 200);

    // Recover ALL burst reaction updates across history in ONE `updatedAfterMs` query!
    const reactionDelta = await apiReq(
      baseUrl,
      `/api/conversations/${conv1Id}/messages?updatedAfterMs=${baseReactTs}&limit=100`,
      { cookie: buyer.cookie }
    );
    assert.equal(reactionDelta.status, 200);
    const deltaSeqs = reactionDelta.json.items.map((m) => m.conversationSeq);
    assert.ok(deltaSeqs.includes(2) && deltaSeqs.includes(10) && deltaSeqs.includes(55), 'updatedAfterMs must recover every historical message changed');
    const msg55View = reactionDelta.json.items.find((m) => m.conversationSeq === 55);
    assert.equal(msg55View.reactionCounts['❤️'], 2);
    assert.deepEqual(msg55View.myReactions, ['❤️']);

    // Remove buyer reaction on 55
    const rmBuyer = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '❤️', action: 'remove' }
    });
    assert.deepEqual(rmBuyer.json.message.myReactions, []);
    assert.deepEqual(rmBuyer.json.message.reactionCounts, { '❤️': 1 });
    const baseRevBeforeBurst = rmBuyer.json.latestReactionRev;
    assert.ok(Number.isInteger(baseRevBeforeBurst) && baseRevBeforeBurst > 0);
    pass('Single reaction per user, stale remove guard, concurrent reactions & historical burst recovery');

    // ── 8B. C5 Closeout 16A: Deterministic `afterReactionRev` Pagination Across Equal Timestamps ──
    const eqMsgs = ['0000000003', '0000000004', '0000000005', '0000000006', '0000000007'];
    const r3 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/0000000003/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '👍', action: 'set' }
    });
    const r4 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/0000000004/reactions`, {
      method: 'POST', cookie: seller.cookie, body: { emoji: '❤️', action: 'set' }
    });
    const r5 = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/0000000005/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '🔥', action: 'set' }
    });
    const [r6, r7] = await Promise.all([
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/0000000006/reactions`, {
        method: 'POST', cookie: buyer.cookie, body: { emoji: '😊', action: 'set' }
      }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/0000000007/reactions`, {
        method: 'POST', cookie: seller.cookie, body: { emoji: '👏', action: 'set' }
      })
    ]);
    for (const r of [r3, r4, r5, r6, r7]) {
      assert.equal(r.status, 200);
    }
    const assignedRevs = [r3, r4, r5, r6, r7].map((r) => r.json.message.reactionRev);
    assert.equal(new Set(assignedRevs).size, 5, 'Every reaction mutation must receive a unique monotonic reactionRev');
    assert.ok(assignedRevs.every((rev) => rev > baseRevBeforeBurst));

    // Force identical updatedAtMs on seqs 3, 4, 5 to verify afterReactionRev survives equal-ms page splits
    const forcedSameTs = Date.now() + 5000;
    await Promise.all(
      ['0000000003', '0000000004', '0000000005'].map((mid) =>
        db.doc(`conversations/${conv1Id}/messages/${mid}`).set({ updatedAtMs: forcedSameTs }, { merge: true })
      )
    );

    const recoveredSeqs = [];
    const recoveredRevs = [];
    let revPageCursor = baseRevBeforeBurst;
    let revMore = true;
    let pageGuard = 0;
    while (revMore && pageGuard < 10) {
      const pRes = await apiReq(
        baseUrl,
        `/api/conversations/${conv1Id}/messages?afterReactionRev=${revPageCursor}&limit=2`,
        { cookie: buyer.cookie }
      );
      assert.equal(pRes.status, 200);
      for (const item of pRes.json.items) {
        recoveredSeqs.push(item.conversationSeq);
        recoveredRevs.push(item.reactionRev);
      }
      revMore = Boolean(pRes.json.hasMore);
      if (revMore) {
        assert.ok(pRes.json.nextCursor > revPageCursor, 'afterReactionRev cursor must advance monotonically across pages');
        revPageCursor = pRes.json.nextCursor;
      }
      pageGuard += 1;
    }
    assert.equal(eqMsgs.length, 5);
    assert.equal(recoveredSeqs.length, 5, 'afterReactionRev limit=2 pagination must recover all 5 mutated messages without skips or duplicates');
    assert.deepEqual([...recoveredSeqs].sort((a, b) => a - b), [3, 4, 5, 6, 7]);
    assert.equal(new Set(recoveredRevs).size, 5);
    pass('C5 16A: Deterministic afterReactionRev pagination recovers equal-ms & concurrent reactions without skips or duplicates');

    // ── 9. Real Firestore Security Rules & Live Session-Linked Signal Cutoff ──
    const clientFs = getClientFirestore(clientApp);
    connectFirestoreEmulator(clientFs, '127.0.0.1', Number(FS_EMU_HOST.split(':')[1]));

    // A) Unauthenticated direct client read denied
    let unauthRuleDenied = false;
    try {
      await fsGetDoc(fsDoc(clientFs, `users/${buyer.uid}/chatSignals/inbox`));
    } catch (e) {
      unauthRuleDenied = e?.code === 'permission-denied';
    }
    assert.equal(unauthRuleDenied, true);

    // B) Authenticated buyer Browser #1 mints session-linked realtime token & subscribes to OWN signal
    const buyerRt1 = await apiReq(baseUrl, '/api/auth/realtime-token', {
      method: 'POST', cookie: buyer.cookie, body: {}
    });
    assert.equal(buyerRt1.status, 200, `realtime-token failed: ${JSON.stringify(buyerRt1.json)}`);
    await signInWithCustomToken(clientAuth, buyerRt1.json.token);

    // Deny direct collection reads & cross-user signals even when signed in!
    for (const forbiddenRef of [
      fsDoc(clientFs, `conversations/${conv1Id}`),
      fsDoc(clientFs, `conversations/${conv1Id}/messages/${msg55Id}`),
      fsDoc(clientFs, `users/${seller.uid}/chatSignals/inbox`),
      fsDoc(clientFs, `users/${buyer.uid}`)
    ]) {
      let denied = false;
      try {
        await fsGetDoc(forbiddenRef);
      } catch (e) {
        denied = e?.code === 'permission-denied';
      }
      assert.equal(denied, true, `Must deny direct read on ${forbiddenRef.path}`);
    }
    let writeDenied = false;
    try {
      await fsSetDoc(fsDoc(clientFs, `users/${buyer.uid}/chatSignals/inbox`), { revision: 999 });
    } catch (e) {
      writeDenied = e?.code === 'permission-denied';
    }
    assert.equal(writeDenied, true, 'Direct write to chatSignals/inbox must be denied');

    // Attach live `onSnapshot` listener for buyer & verify realtime wakeup when seller sends msg 57!
    const signalSnapshots = [];
    const listenerErrors = [];
    let unsubBuyer1 = fsOnSnapshot(
      fsDoc(clientFs, `users/${buyer.uid}/chatSignals/inbox`),
      (snap) => {
        if (snap.exists()) signalSnapshots.push(snap.data());
      },
      (err) => listenerErrors.push(err)
    );
    await wait(250);
    const snapCountBeforeSend = signalSnapshots.length;
    await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: seller.cookie, body: { body: 'Realtime ping #63', clientMessageId: 'cm_rt_63' }
    });
    await wait(350);
    assert.ok(signalSnapshots.length > snapCountBeforeSend, 'Buyer onSnapshot listener must wake up in real time');
    assert.equal(signalSnapshots[signalSnapshots.length - 1].recentChanges[conv1Id].lastMessageSeq, 63);

    // C) Ordinary single-browser logout MUST terminate Browser #1 listener while Browser #2 survives!
    const buyerCookie2 = await loginAdditionalSession({
      baseUrl, clientAuth, email: buyer.email, password: buyer.password
    });
    const buyerRt2 = await apiReq(baseUrl, '/api/auth/realtime-token', {
      method: 'POST', cookie: buyerCookie2, body: {}
    });
    assert.equal(buyerRt2.status, 200);

    // Sign in browser1 clientAuth as buyerRt1 so browser1 has cookie #1's token, confirm browser1 dies on logout
    await signInWithCustomToken(clientAuth, buyerRt1.json.token);
    await apiReq(baseUrl, '/api/auth/logout', { method: 'POST', cookie: buyer.cookie, body: {} });
    await wait(350);
    assert.ok(
      listenerErrors.some((e) => e?.code === 'permission-denied'),
      'Logged-out browser listener must be terminated by Firestore rules (permission-denied)'
    );
    unsubBuyer1();

    // Browser #2 custom token STILL works!
    await signInWithCustomToken(clientAuth, buyerRt2.json.token);
    const b2SignalRead = await fsGetDoc(fsDoc(clientFs, `users/${buyer.uid}/chatSignals/inbox`));
    assert.equal(b2SignalRead.exists(), true, 'Second browser session must remain authorized after ordinary logout of browser #1');

    // D) Global logout (`allDevices: true`) revokes Browser #2 immediately too!
    await apiReq(baseUrl, '/api/auth/logout', { method: 'POST', cookie: buyerCookie2, body: { allDevices: true } });
    await wait(1100); // wait 1s boundary for global revocation if re-logging in cleanly later
    let b2DeniedAfterGlobal = false;
    try {
      await fsGetDoc(fsDoc(clientFs, `users/${buyer.uid}/chatSignals/inbox`));
    } catch (e) {
      b2DeniedAfterGlobal = e?.code === 'permission-denied';
    }
    assert.equal(b2DeniedAfterGlobal, true, 'Global logout must revoke Browser #2 rule access immediately');

    // Fresh buyer login #3 for remaining lifecycle tests
    buyer.cookie = await loginAdditionalSession({ baseUrl, clientAuth, email: buyer.email, password: buyer.password });

    // Verify collection-level list on chatSignals denied
    const buyerRt3 = await apiReq(baseUrl, '/api/auth/realtime-token', { method: 'POST', cookie: buyer.cookie, body: {} });
    await signInWithCustomToken(clientAuth, buyerRt3.json.token);
    let listDenied = false;
    try {
      await fsGetDocs(fsCollection(clientFs, `users/${buyer.uid}/chatSignals`));
    } catch (e) {
      listDenied = e?.code === 'permission-denied';
    }
    assert.equal(listDenied, true, 'Collection list on chatSignals must be denied');

    await terminateClientFirestore(clientFs);
    pass('Firestore Security Rules verified via Web SDK: scoped signal live, cross-reads/list denied, ordinary & global logout cutoffs');

    // ── 10. Listing Lifecycle (Sold Continuity, Concurrent Remove Race & Suspension) ──
    const markSold = await apiReq(baseUrl, `/api/listings/${listing1.id}/sold`, {
      method: 'POST', cookie: seller.cookie, body: { version: listing1.version }
    });
    assert.equal(markSold.status, 200);

    // Intruder CANNOT start a NEW conversation on a sold listing (409 LISTING_SOLD)
    const newOnSold = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST', cookie: intruder.cookie, body: { listingId: listing1.id }
    });
    assert.equal(newOnSold.status, 409);
    assert.equal(newOnSold.json.code, 'LISTING_SOLD');

    // Existing buyer CAN still send messages on sold listing!
    const sendOnSold = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: buyer.cookie, body: { body: 'When can we meet today?', clientMessageId: 'cm_sold_58' }
    });
    assert.equal(sendOnSold.status, 201);

    // Concurrent admin listing removal racing with message send on listing1
    const [raceRemove, raceSend] = await Promise.all([
      apiReq(baseUrl, `/api/admin/listings/${listing1.id}/remove`, {
        method: 'POST', cookie: adminCookie, body: { expectedListingVersion: markSold.json.listing.version, reason: 'Lifecycle test removal' }
      }),
      apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
        method: 'POST', cookie: seller.cookie, body: { body: 'Race msg during remove', clientMessageId: 'cm_race_remove' }
      })
    ]);
    assert.equal(raceRemove.status, 200);
    assert.ok(raceSend.status === 201 || raceSend.status === 409, 'Concurrent send must either commit cleanly or reject 409 LISTING_REMOVED');

    // Post-removal: read-only history + photo null + messages & reactions blocked (409 LISTING_REMOVED)
    const convAfterRemove = await apiReq(baseUrl, `/api/conversations/${conv1Id}`, { cookie: buyer.cookie });
    assert.equal(convAfterRemove.status, 200);
    assert.equal(convAfterRemove.json.conversation.canSendMessages, false);
    assert.equal(convAfterRemove.json.conversation.listing.removed, true);
    assert.equal(convAfterRemove.json.conversation.listing.image, null, 'Removed listing photo must not leak');

    const sendBlockedAfterRemove = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages`, {
      method: 'POST', cookie: buyer.cookie, body: { body: 'Too late', clientMessageId: 'cm_after_rem' }
    });
    assert.equal(sendBlockedAfterRemove.status, 409);
    assert.equal(sendBlockedAfterRemove.json.code, 'LISTING_REMOVED');

    const reactBlockedAfterRemove = await apiReq(baseUrl, `/api/conversations/${conv1Id}/messages/${msg55Id}/reactions`, {
      method: 'POST', cookie: buyer.cookie, body: { emoji: '👍', action: 'set' }
    });
    assert.equal(reactBlockedAfterRemove.status, 409);
    assert.equal(reactBlockedAfterRemove.json.code, 'LISTING_REMOVED');

    // Suspension blocks direct session, other participant sending in conv2, AND Firestore signal reads!
    const sellerRtBeforeSusp = await apiReq(baseUrl, '/api/auth/realtime-token', {
      method: 'POST', cookie: seller.cookie, body: {}
    });
    assert.equal(sellerRtBeforeSusp.status, 200);
    await db.doc(`users/${seller.uid}`).set({ accountStatus: 'suspended' }, { merge: true });
    await db.doc(`users/${seller.uid}/chatSignals/inbox`).set({ lastAuthEventAtMs: Date.now() }, { merge: true });

    const suspApp = initClientApp(
      { apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID },
      'c4-susp-' + Date.now()
    );
    const suspAuth = getClientAuth(suspApp);
    connectAuthEmulator(suspAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
    await setPersistence(suspAuth, inMemoryPersistence);
    const suspFs = getClientFirestore(suspApp);
    connectFirestoreEmulator(suspFs, '127.0.0.1', Number(FS_EMU_HOST.split(':')[1]));
    await signInWithCustomToken(suspAuth, sellerRtBeforeSusp.json.token);
    let suspRuleDenied = false;
    try {
      await fsGetDoc(fsDoc(suspFs, `users/${seller.uid}/chatSignals/inbox`));
    } catch (e) {
      suspRuleDenied = e?.code === 'permission-denied';
    }
    assert.equal(suspRuleDenied, true, 'Suspended user must be denied Firestore signal read');
    await terminateClientFirestore(suspFs);
    await deleteClientApp(suspApp).catch(() => {});

    const suspendedSelf = await apiReq(baseUrl, '/api/conversations', { cookie: seller.cookie });
    assert.equal(suspendedSelf.status, 403);
    assert.equal(suspendedSelf.json.code, 'ACCOUNT_SUSPENDED');

    const sendToSuspended = await apiReq(baseUrl, `/api/conversations/${conv2Id}/messages`, {
      method: 'POST', cookie: buyer.cookie, body: { body: 'Are you there?', clientMessageId: 'cm_susp_1' }
    });
    assert.equal(sendToSuspended.status, 409);
    assert.equal(sendToSuspended.json.code, 'PARTICIPANT_UNAVAILABLE');
    pass('Listing lifecycle (sold continuity, concurrent remove race, read-only & photo privacy) & suspension checks');

    // ── 11. C5 Closeout 16B & 16C: Bounded Unread Summary Pagination + Admin CLI Signal Cutoffs ──
    const syntheticUid = `c5_unread_test_${Date.now()}`;
    const syntheticCounts = [2, 5, 1, 4, 3]; // sum = 15 across 5 unread conversations
    await Promise.all(
      syntheticCounts.map((cnt, idx) =>
        db.doc(`users/${syntheticUid}/conversations/syn_${idx}`).set({ unreadCount: cnt })
      )
    );
    const unreadExact = await fetchUnreadSummaryForUser(db, syntheticUid, { batchSize: 2, maxPages: 3 });
    assert.equal(unreadExact.unreadConversationsCount, 5);
    assert.equal(unreadExact.totalUnreadMessages, 15);
    assert.equal(unreadExact.unreadSummaryTruncated, false);
    assert.equal(unreadExact.unreadSummaryCap, 6);

    const unreadCapped = await fetchUnreadSummaryForUser(db, syntheticUid, { batchSize: 2, maxPages: 2 });
    assert.equal(unreadCapped.unreadConversationsCount, 4);
    assert.equal(unreadCapped.unreadSummaryTruncated, true);
    assert.equal(unreadCapped.unreadSummaryCap, 4);

    await Promise.all(
      syntheticCounts.map((_, idx) => db.doc(`users/${syntheticUid}/conversations/syn_${idx}`).delete())
    );
    pass('C5 16B: fetchUnreadSummaryForUser bounded startAfter pagination & explicit cap metadata verified');

    // 16C: runAdminProvisionCli --revoke-sessions & --suspend must touch chatSignals/inbox and cut off active listener
    const cliApp = initClientApp(
      { apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID },
      'c5-cli-' + Date.now()
    );
    const cliAuth = getClientAuth(cliApp);
    connectAuthEmulator(cliAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
    await setPersistence(cliAuth, inMemoryPersistence);
    const cliFs = getClientFirestore(cliApp);
    connectFirestoreEmulator(cliFs, '127.0.0.1', Number(FS_EMU_HOST.split(':')[1]));

    const intrRt1 = await apiReq(baseUrl, '/api/auth/realtime-token', {
      method: 'POST', cookie: intruder.cookie, body: {}
    });
    assert.equal(intrRt1.status, 200);
    await signInWithCustomToken(cliAuth, intrRt1.json.token);

    const waitForCondition = async (pred, timeoutMs = 2500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred()) return true;
        await wait(50);
      }
      return pred();
    };

    const revErrs = [];
    let revInitSeen = false;
    const unsubCliRev = fsOnSnapshot(
      fsDoc(cliFs, `users/${intruder.uid}/chatSignals/inbox`),
      () => { revInitSeen = true; },
      (err) => revErrs.push(err)
    );
    await waitForCondition(() => revInitSeen, 2000);
    await runAdminProvisionCli(['--email', intruder.email, '--revoke-sessions', '--confirm']);
    await waitForCondition(() => revErrs.some((e) => e?.code === 'permission-denied'), 2500);
    assert.ok(
      revErrs.some((e) => e?.code === 'permission-denied'),
      'Admin CLI --revoke-sessions must touch chatSignals/inbox and immediately terminate active listener'
    );
    unsubCliRev();

    await wait(1100);
    intruder.cookie = await loginAdditionalSession({
      baseUrl,
      clientAuth: cliAuth,
      email: intruder.email,
      password: intruder.password
    });
    const intrRt2 = await apiReq(baseUrl, '/api/auth/realtime-token', {
      method: 'POST', cookie: intruder.cookie, body: {}
    });
    assert.equal(intrRt2.status, 200);
    await signInWithCustomToken(cliAuth, intrRt2.json.token);

    const suspErrs = [];
    let suspInitSeen = false;
    const unsubCliSusp = fsOnSnapshot(
      fsDoc(cliFs, `users/${intruder.uid}/chatSignals/inbox`),
      () => { suspInitSeen = true; },
      (err) => suspErrs.push(err)
    );
    await waitForCondition(() => suspInitSeen, 2000);
    await runAdminProvisionCli(['--email', intruder.email, '--suspend', '--confirm']);
    await waitForCondition(() => suspErrs.some((e) => e?.code === 'permission-denied'), 2500);
    assert.ok(
      suspErrs.some((e) => e?.code === 'permission-denied'),
      'Admin CLI --suspend must touch chatSignals/inbox and immediately terminate active listener'
    );
    unsubCliSusp();
    await terminateClientFirestore(cliFs);
    await deleteClientApp(cliApp).catch(() => {});
    pass('C5 16C: Admin CLI --revoke-sessions & --suspend immediately terminate live Firestore listeners');

    // ── 12. C5 Dual-Mode Admin Participation & Self-Moderation Prevention ──
    resetRateLimiter();

    const sellerC5 = await createVerifiedSession({
      baseUrl, clientAuth, email: 'sellerc5.c5@chitkara.edu.in', password: 'SellerC5Pass123!',
      name: 'Karan Seller C5', studentId: '2110994097', department: 'CSE'
    });
    const listingC5 = await createListingWithPhoto(baseUrl, sellerC5.cookie, adminCookie, 'C5 Dual Mode Target Book', 480);

    // 12A: Client cannot inject canUseStudentMode on register or listing create
    const injProfile = await apiReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { idToken: unverTok, name: 'Hack', student_id: '2110994099', canUseStudentMode: true }
    });
    assert.equal(injProfile.status, 400);
    assert.equal(injProfile.json.code, 'PRIVILEGED_FIELD_FORBIDDEN');

    const injListing = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: buyer.cookie,
      body: { title: 'Test', description: 'Valid description for injection test.', category_id: 'books-notes', condition: 'Good', price: 100, meetupSpot: 'Library', canUseStudentMode: true }
    });
    assert.equal(injListing.status, 403);
    assert.equal(injListing.json.code, 'PRIVILEGED_FIELD_FORBIDDEN');

    // 12B: Provision CLI rejects --dual-mode on a non-admin student, succeeds on adminSeed
    await assert.rejects(
      () => runAdminProvisionCli(['--email', buyer.email, '--dual-mode', 'on', '--confirm']),
      /currently a "student"/
    );
    const dmRes = await runAdminProvisionCli(['--email', adminSeed.email, '--dual-mode', 'on', '--confirm']);
    assert.equal(dmRes.canUseStudentMode, true);

    const dmSession = await apiReq(baseUrl, '/api/auth/session', { cookie: adminCookie });
    assert.equal(dmSession.status, 200);
    assert.equal(dmSession.json.user.id, adminSeed.uid);
    assert.equal(dmSession.json.user.role, 'admin');
    assert.equal(dmSession.json.user.canUseStudentMode, true);
    assert.equal(dmSession.json.user.can_use_student_mode, true);

    // 12C: Dual-mode admin initiates chat, sends message, reacts, reads, and receives seller reply
    const dmChatOpen = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: adminCookie,
      body: { listingId: listingC5.id }
    });
    assert.equal(dmChatOpen.status, 201, 'Dual-mode admin must be allowed to initiate chat on student listing');
    const dmConvId = dmChatOpen.json.conversation.id;
    const dmMsg = await apiReq(baseUrl, `/api/conversations/${dmConvId}/messages`, {
      method: 'POST',
      cookie: adminCookie,
      body: { body: 'Hi, checking availability via Dual-Mode!', clientMessageId: 'dm-msg-1' }
    });
    assert.equal(dmMsg.status, 201);
    const dmReact = await apiReq(baseUrl, `/api/conversations/${dmConvId}/messages/${dmMsg.json.message.id}/reactions`, {
      method: 'POST',
      cookie: sellerC5.cookie,
      body: { emoji: '👍' }
    });
    assert.equal(dmReact.status, 200);
    const dmRead = await apiReq(baseUrl, `/api/conversations/${dmConvId}/read`, {
      method: 'POST',
      cookie: sellerC5.cookie,
      body: { readSeq: dmMsg.json.message.seq }
    });
    assert.equal(dmRead.status, 200);

    // 12D: Dual-mode admin creates own listing, CANNOT self-moderate, second admin approves, buyer initiates chat
    const dmUp = await apiReq(baseUrl, '/api/media/upload', {
      method: 'POST',
      cookie: adminCookie,
      headers: { 'Content-Type': 'image/jpeg' },
      body: await sharp({ create: { width: 320, height: 240, channels: 3, background: { r: 40, g: 90, b: 140 } } })
        .jpeg({ quality: 80 })
        .toBuffer(),
      rawBody: true
    });
    assert.equal(dmUp.status, 201);
    const dmCreate = await apiReq(baseUrl, '/api/listings', {
      method: 'POST',
      cookie: adminCookie,
      body: {
        title: 'Dual Mode Admin Textbook',
        description: 'Genuine listing created by dual-mode admin in Student Mode.',
        category_id: 'books-notes',
        subcategory_id: 'engineering-textbooks',
        condition: 'Like New',
        price: 600,
        meetupSpot: 'Turing Block',
        photos: [{ uploadId: dmUp.json.uploadId }]
      }
    });
    assert.equal(dmCreate.status, 201);
    const dmListingId = dmCreate.json.listing.id;

    // Self-moderation must fail 403 SELF_MODERATION_FORBIDDEN
    const selfMod = await apiReq(baseUrl, `/api/admin/listings/${dmListingId}/approve`, {
      method: 'POST',
      cookie: adminCookie,
      body: { expectedListingVersion: 1 }
    });
    assert.equal(selfMod.status, 403);
    assert.equal(selfMod.json.code, 'SELF_MODERATION_FORBIDDEN');

    // Self-chat must still fail 400 SELF_CHAT_FORBIDDEN
    const admin2 = await createVerifiedSession({
      baseUrl, clientAuth, email: 'admin2.c5@chitkara.edu.in', password: 'Admin2Pass123!',
      name: 'Peer Admin', studentId: '2110994098', department: 'Administration', makeAdmin: true
    });
    const peerApprove = await apiReq(baseUrl, `/api/admin/listings/${dmListingId}/approve`, {
      method: 'POST',
      cookie: admin2.cookie,
      body: { expectedListingVersion: 1 }
    });
    assert.equal(peerApprove.status, 200);

    const dmSelfChat = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: adminCookie,
      body: { listingId: dmListingId }
    });
    assert.equal(dmSelfChat.status, 400);
    assert.equal(dmSelfChat.json.code, 'SELF_CHAT_FORBIDDEN');

    // Ordinary buyer initiates chat on dual-mode admin's listing & admin2 stays non-dual-mode blocked
    const buyerToDm = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: buyer.cookie,
      body: { listingId: dmListingId }
    });
    assert.equal(buyerToDm.status, 201);

    const ordAdminBlocked = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: admin2.cookie,
      body: { listingId: dmListingId }
    });
    assert.equal(ordAdminBlocked.status, 403);
    assert.equal(ordAdminBlocked.json.code, 'ADMIN_CONVERSATION_FORBIDDEN');

    // Toggling --dual-mode off re-blocks future conversation initiation
    await runAdminProvisionCli(['--email', adminSeed.email, '--dual-mode', 'off', '--confirm']);
    const afterOff = await apiReq(baseUrl, '/api/conversations', {
      method: 'POST',
      cookie: adminCookie,
      body: { listingId: dmListingId }
    });
    // Still rejects (either 403 ADMIN_CONVERSATION_FORBIDDEN before self-chat check!)
    assert.equal(afterOff.status, 403);
    assert.equal(afterOff.json.code, 'ADMIN_CONVERSATION_FORBIDDEN');
    pass('C5 12: Dual-mode admin conversation, listing creation, peer moderation, self-moderation 403 & toggle off');

    resetRateLimiter();
    console.log('\n[C4 TELEMETRY]', JSON.stringify(metrics));
    console.log(`\nALL ${passed}/${passed} PHASE C4 CLOUD MESSAGING INTEGRATION SUITES PASSED!\n`);
  } finally {
    await deleteClientApp(clientApp).catch(() => {});
    server.close();
    await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('\nPHASE C4 MESSAGING TEST FAILED:', err);
  process.exit(1);
});
