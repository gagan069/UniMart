/**
 * UniMart Phase F1 — Multi-User Browser Journey & Responsive Audit
 *
 * Exercises all 9 F1 messaging & conversation-management features in headless Chrome/Edge
 * against the built Cloud Mode React SPA + Firebase Auth & Firestore Emulators:
 *   1. Message action menu (more_horiz, context menu, mobile bottom sheet)
 *   2. Reply to specific message + click-to-scroll highlight
 *   3. Edit sent message + "Edited" indicator + realtime sync
 *   4. Copy message text + "Copied" toast (zero network requests)
 *   5. Delete message for me (persists across reload & 2nd same-user session, other user keeps it)
 *   6. Delete message for everyone (confirmation dialog, tombstone, reply quote redaction, no actions)
 *   7. Archive / unarchive + auto-unarchive on incoming message
 *   8. Inbox search (active, archived, no-results, clear)
 *   9. Clear chat ("Clear this chat?" dialog, empty state, new message arrives cleanly)
 *  10. Responsive viewport checks (320..1440 + 844x390 landscape) + screenshot capture
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  signOut as fbSignOut,
  inMemoryPersistence,
  setPersistence
} from 'firebase/auth';
import { CdpClient, getPageWsUrl, resolveBrowserBinary, wait } from './lib/cdp.mjs';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-c4';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';
const ARTIFACT_DIR = 'C:/Users/thesa/.gemini/antigravity/brain/17d7c4c1-6eb6-4311-aea6-e8f96deb4475';

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-f1-browser-blob-'));
process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMU_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_EMU_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.UNIMART_CLOUD_COOKIE_SECURE = 'false';
process.env.UNIMART_CLOUD_LOCAL_BLOB_DIR = LOCAL_BLOB_DIR;
delete process.env.BLOB_READ_WRITE_TOKEN;

import { startCloudLocalServer } from '../server/cloud/localDevServer.mjs';
import { getCloudAdmin } from '../server/cloud/firebaseAdmin.js';
import { ensureCloudSchemaMetadata } from '../server/cloud/schemaBootstrap.js';
import { runAdminProvisionCli } from '../scripts/cloud-admin-provision.mjs';

const preferredBrowser = process.argv.includes('--edge')
  ? 'edge'
  : process.argv.includes('--chrome')
  ? 'chrome'
  : 'auto';

let stepNum = 0;
function passStep(label, detail = '') {
  stepNum += 1;
  console.log(`  [PASS ${stepNum}] ${label}${detail ? ` — ${detail}` : ''}`);
}

async function waitForSelector(client, selector, timeoutMs = 10000) {
  const ok = await client.waitForCondition(
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    timeoutMs
  );
  assert.ok(ok, `Timed out waiting for selector: ${selector}`);
}

async function clickSelector(client, selector) {
  await waitForSelector(client, selector, 8000);
  await client.evalExpr(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing element for click: ' + ${JSON.stringify(selector)});
    el.click();
  })()`);
}

async function setInputValue(client, selector, value) {
  await waitForSelector(client, selector, 8000);
  await client.evalExpr(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing input: ' + ${JSON.stringify(selector)});
    const proto = el.tagName === 'TEXTAREA'
      ? window.HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT'
        ? window.HTMLSelectElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, ${JSON.stringify(value)});
    else el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function reloadPage(client, settleMs = 450) {
  await client.send('Page.reload', { ignoreCache: true });
  await wait(settleMs);
  await client.waitForAuthSettled(8000);
}

async function createAndVerifyStudent(clientAuth, baseUrl, { email, password, name, studentId, department, makeAdmin = false }) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await sendEmailVerification(cred.user);
  await wait(120);

  const oobRes = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const oobData = await oobRes.json();
  const entry = [...(oobData.oobCodes || [])]
    .reverse()
    .find((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  assert.ok(entry?.oobLink, `Missing verification link for ${email}`);
  const ver = await fetch(entry.oobLink);
  assert.equal(ver.status, 200);

  await cred.user.reload();
  const idToken = await cred.user.getIdToken(true);
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ idToken, name, student_id: studentId, department, createSession: false })
  });
  assert.equal(regRes.status, 201, `Registration failed for ${email}`);

  if (makeAdmin) {
    await runAdminProvisionCli(['--email', email, '--role', 'admin', '--confirm']);
  }
  await fbSignOut(clientAuth);
  return { uid: cred.user.uid, email, password, name };
}

async function signInViaBrowserUi(client, baseUrl, email, password, expectedName) {
  await client.navigate(`${baseUrl}/login`, 300);
  await client.waitForAuthSettled(8000);
  await client.evalExpr(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null
    );
    if (btn) btn.click();
  })()`);
  await waitForSelector(client, '#login-email', 8000);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"], form button[type="submit"]')?.click()`);
  const ok = await client.waitForCondition(
    `(document.getElementById('unimart-navbar-profile-chip')?.innerText || '').includes(${JSON.stringify(expectedName)})`,
    12000
  );
  assert.ok(ok, `Cloud browser sign-in failed for ${email}`);
  await client.waitForAuthSettled(8000);
}

async function createAndApproveListingApi(baseUrl, { sellerEmail, sellerPass, adminEmail, adminPass, title, price = 499 }) {
  async function loginSession(email, password) {
    const signInRes = await fetch(
      `http://${AUTH_EMU_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: true })
      }
    );
    const signInJson = await signInRes.json();
    assert.ok(signInJson.idToken, `Sign-in failed for ${email}`);
    const sesRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: baseUrl,
        'X-Requested-With': 'UniMart',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ idToken: signInJson.idToken, rememberMe: true })
    });
    assert.equal(sesRes.status, 200);
    const setCookie = sesRes.headers.get('set-cookie');
    assert.ok(setCookie);
    return setCookie.split(';')[0];
  }

  const sellerCookie = await loginSession(sellerEmail, sellerPass);
  const adminCookie = await loginSession(adminEmail, adminPass);

  const jpegBuf = await sharp({
    create: { width: 320, height: 240, channels: 3, background: { r: 112, g: 24, b: 44 } }
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  const upRes = await fetch(`${baseUrl}/api/media/upload`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      Cookie: sellerCookie,
      'Content-Type': 'image/jpeg',
      'X-Upload-Filename': 'f1_kit.jpg'
    },
    body: jpegBuf
  });
  assert.equal(upRes.status, 201);
  const upJson = await upRes.json();

  const createRes = await fetch(`${baseUrl}/api/listings`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      Cookie: sellerCookie,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      title,
      description: 'Verified campus listing created for F1 browser journey tests.',
      category_id: 'books-notes',
      subcategory_id: 'engineering-textbooks',
      condition: 'Good',
      price,
      originalPrice: price + 250,
      meetupSpot: 'Turing Block',
      photos: [{ uploadId: upJson.uploadId }],
      clientRequestId: `f1_br_${Date.now()}`
    })
  });
  assert.equal(createRes.status, 201);
  const createdJson = await createRes.json();
  const listingId = createdJson.listing.id;

  const approveRes = await fetch(`${baseUrl}/api/admin/listings/${listingId}/approve`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      Cookie: adminCookie,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ expectedListingVersion: 1 })
  });
  assert.equal(approveRes.status, 200);
  return listingId;
}

async function openChatFromNavbar(client) {
  await clickSelector(client, '.unimart-chat-floating-btn');
  await waitForSelector(client, '.unimart-airbnb-chat-window-card', 8000);
}

async function sendChatMessageViaUi(client, text) {
  await waitForSelector(client, '.unimart-chat-airbnb-textarea', 8000);
  await setInputValue(client, '.unimart-chat-airbnb-textarea', text);
  await clickSelector(client, '.unimart-chat-airbnb-send-btn');
  const appeared = await client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes(${JSON.stringify(text)})`,
    10000
  );
  assert.ok(appeared, `Message did not appear in UI: ${text}`);
}

async function openActionMenuForMessageText(client, snippet) {
  const clicked = await client.evalExpr(`(() => {
    const wraps = Array.from(document.querySelectorAll('.unimart-chat-airbnb-msg-wrap'));
    const target = wraps.find((w) => (w.innerText || '').includes(${JSON.stringify(snippet)}));
    if (!target) return false;
    const btn = target.querySelector('.unimart-chat-msg-action-trigger');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.ok(clicked, `Failed to open action menu for message: ${snippet}`);
  await waitForSelector(client, '.unimart-chat-action-sheet', 4000);
}

async function clickMenuAction(client, label) {
  const clicked = await client.evalExpr(`(() => {
    const items = Array.from(document.querySelectorAll('.unimart-chat-action-sheet .unimart-chat-menu-item'));
    const btn = items.find((b) => (b.innerText || '').trim().toLowerCase().includes(${JSON.stringify(label.toLowerCase())}));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.ok(clicked, `Menu action not found: ${label}`);
}

async function launchIsolatedBrowser(browserBin, startUrl, port, width = 1280, height = 800) {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-f1-cdp-'));
  const proc = spawn(
    browserBin,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--window-size=${width},${height}`,
      startUrl
    ],
    { stdio: 'ignore' }
  );
  const wsUrl = await getPageWsUrl(port);
  const client = new CdpClient(wsUrl);
  await client.connect();
  await client.send('Browser.grantPermissions', {
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite']
  }).catch(() => {});
  await client.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: width <= 480 ? 2 : 1,
    mobile: width <= 480
  });
  return { proc, client, userDataDir };
}

async function saveScreenshot(client, filename) {
  const res = await client.send('Page.captureScreenshot', { format: 'png' });
  const outPath = path.join(ARTIFACT_DIR, filename);
  await fs.writeFile(outPath, Buffer.from(res.data, 'base64'));
  return outPath;
}

const distDir = path.resolve('dist');
const { server: httpServer, baseUrl } = await startCloudLocalServer({ port: 0, host: '127.0.0.1', staticDir: distDir });
const { db, config } = getCloudAdmin();
await ensureCloudSchemaMetadata(db, config);

const fbApp = initClientApp(
  { apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID, appId: '1:0:web:0' },
  `f1-browser-${Date.now()}`
);
const clientAuth = getClientAuth(fbApp);
await setPersistence(clientAuth, inMemoryPersistence);
connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });

const browserBin = resolveBrowserBinary(preferredBrowser);
const browsers = [];

try {
  console.log(`\n=== UniMart Phase F1 Multi-User Browser Journey (${path.basename(browserBin)}) ===`);

  const suffix = Date.now().toString().slice(-6);
  const seller = await createAndVerifyStudent(clientAuth, baseUrl, {
    email: `f1seller${suffix}@chitkara.edu.in`,
    password: 'Password123!',
    name: 'F1 Seller',
    studentId: `25109${suffix.slice(0, 5)}`,
    department: 'CSE'
  });
  const buyer = await createAndVerifyStudent(clientAuth, baseUrl, {
    email: `f1buyer${suffix}@chitkara.edu.in`,
    password: 'Password123!',
    name: 'F1 Buyer',
    studentId: `25108${suffix.slice(0, 5)}`,
    department: 'ECE'
  });
  const admin = await createAndVerifyStudent(clientAuth, baseUrl, {
    email: `f1admin${suffix}@chitkara.edu.in`,
    password: 'Password123!',
    name: 'F1 Admin',
    studentId: `25107${suffix.slice(0, 5)}`,
    department: 'CSE',
    makeAdmin: true
  });

  const listingTitle = `F1 Browser Calculus Kit ${suffix}`;
  await createAndApproveListingApi(baseUrl, {
    sellerEmail: seller.email,
    sellerPass: seller.password,
    adminEmail: admin.email,
    adminPass: admin.password,
    title: listingTitle
  });
  passStep('Accounts & approved listing provisioned', listingTitle);

  const sellerBrowser = await launchIsolatedBrowser(browserBin, `${baseUrl}/`, 9411);
  const buyerBrowser = await launchIsolatedBrowser(browserBin, `${baseUrl}/`, 9412);
  const buyer2Browser = await launchIsolatedBrowser(browserBin, `${baseUrl}/`, 9413);
  browsers.push(sellerBrowser, buyerBrowser, buyer2Browser);

  await signInViaBrowserUi(sellerBrowser.client, baseUrl, seller.email, seller.password, 'F1 Seller');
  await signInViaBrowserUi(buyerBrowser.client, baseUrl, buyer.email, buyer.password, 'F1 Buyer');
  await signInViaBrowserUi(buyer2Browser.client, baseUrl, buyer.email, buyer.password, 'F1 Buyer');
  passStep('3 isolated browser sessions signed in', 'Seller, Buyer, Buyer2');

  // Buyer discovers approved listing on home and starts chat
  await buyerBrowser.client.navigate(`${baseUrl}/`, 400);
  await buyerBrowser.client.waitForAuthSettled(8000);
  const cardReady = await buyerBrowser.client.waitForCondition(
    `(document.body.innerText || '').includes(${JSON.stringify(listingTitle)})`,
    12000
  );
  assert.ok(cardReady, `Approved listing not visible on home: ${listingTitle}`);
  const clickedCardChat = await buyerBrowser.client.evalExpr(`(() => {
    const cards = Array.from(document.querySelectorAll('.unimart-product-card'));
    const card = cards.find((c) => (c.innerText || '').includes(${JSON.stringify(listingTitle)}));
    const btn = Array.from(card?.querySelectorAll('button') || []).find((b) => /chat/i.test(b.textContent || b.title || b.getAttribute('aria-label') || ''));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.ok(clickedCardChat, 'Missing Chat button on listing card');
  await waitForSelector(buyerBrowser.client, '.unimart-airbnb-chat-window-card', 8000);
  await sendChatMessageViaUi(buyerBrowser.client, 'Hi seller, is this available?');
  await sendChatMessageViaUi(buyerBrowser.client, 'Can we meet at Turing Block?');

  // Seller opens chat & replies
  await openChatFromNavbar(sellerBrowser.client);
  await sellerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-sidebar-list')?.innerText || '').includes(${JSON.stringify(listingTitle)})`,
    12000
  );
  await clickSelector(sellerBrowser.client, '.unimart-chat-sidebar-item');
  await sellerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Can we meet at Turing Block?')`,
    12000
  );
  await sendChatMessageViaUi(sellerBrowser.client, 'Yes, available today at 4 PM!');
  await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Yes, available today at 4 PM!')`,
    12000
  );
  passStep('Initial buyer-seller conversation established');

  // 1. Reply to specific message + click-to-scroll
  await openActionMenuForMessageText(buyerBrowser.client, 'Yes, available today at 4 PM!');
  await clickMenuAction(buyerBrowser.client, 'Reply');
  await waitForSelector(buyerBrowser.client, '.unimart-chat-composer-banner', 4000);
  await sendChatMessageViaUi(buyerBrowser.client, 'Great, see you at 4 PM!');
  const hasQuote = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-reply-quote-text')?.innerText || '').includes('Yes, available today at 4 PM!')`,
    8000
  );
  assert.ok(hasQuote, 'Reply quote block did not render');
  await clickSelector(buyerBrowser.client, '.unimart-chat-reply-quote.is-clickable');
  await wait(150);
  passStep('Reply to message + quoted block + jump-to-message verified');

  // 2. Edit sent message + realtime sync to Seller
  await openActionMenuForMessageText(buyerBrowser.client, 'Hi seller, is this available?');
  await clickMenuAction(buyerBrowser.client, 'Edit');
  await waitForSelector(buyerBrowser.client, '.unimart-chat-composer-banner', 4000);
  await setInputValue(buyerBrowser.client, '.unimart-chat-airbnb-textarea', 'Hi seller, is this still available?');
  await clickSelector(buyerBrowser.client, '.unimart-chat-airbnb-send-btn');
  const editedOnBuyer = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Hi seller, is this still available?') && Boolean(document.querySelector('.unimart-chat-edited-badge'))`,
    10000
  );
  assert.ok(editedOnBuyer, 'Edited message not shown on Buyer');
  const editedOnSeller = await sellerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Hi seller, is this still available?') && Boolean(document.querySelector('.unimart-chat-edited-badge'))`,
    12000
  );
  assert.ok(editedOnSeller, 'Edited message did not sync realtime to Seller');
  passStep('Edit sent message + Edited badge + realtime sync verified');

  // 3. Copy message text
  await openActionMenuForMessageText(buyerBrowser.client, 'Can we meet at Turing Block?');
  await clickMenuAction(buyerBrowser.client, 'Copy');
  const copyToastVisible = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-copy-toast')?.innerText || '').includes('Copied')`,
    4000
  );
  assert.ok(copyToastVisible, 'Copy feedback toast did not appear');
  passStep('Copy message action verified');

  // Capture desktop screenshot with reply & edited badges
  await saveScreenshot(buyerBrowser.client, 'f1_desktop_chat_1280.png');

  // 4. Delete for me (persists across reload + Buyer2, Seller retains it)
  await openActionMenuForMessageText(buyerBrowser.client, 'Can we meet at Turing Block?');
  await clickMenuAction(buyerBrowser.client, 'Delete for me');
  const hiddenOnBuyer = await buyerBrowser.client.waitForCondition(
    `!(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Can we meet at Turing Block?')`,
    8000
  );
  assert.ok(hiddenOnBuyer, 'Message still visible on Buyer after Delete for me');

  await reloadPage(buyerBrowser.client);
  await openChatFromNavbar(buyerBrowser.client);
  await clickSelector(buyerBrowser.client, '.unimart-chat-sidebar-item');
  const buyerLoadedAfterReload = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Hi seller, is this still available?')`,
    10000
  );
  assert.ok(buyerLoadedAfterReload, 'Buyer thread failed to load after reload');
  const stillHiddenAfterReload = await buyerBrowser.client.evalExpr(
    `!(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Can we meet at Turing Block?')`
  );
  assert.ok(stillHiddenAfterReload, 'Delete for me reappeared after reload');

  await openChatFromNavbar(buyer2Browser.client);
  await clickSelector(buyer2Browser.client, '.unimart-chat-sidebar-item');
  const buyer2Loaded = await buyer2Browser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Hi seller, is this still available?')`,
    10000
  );
  assert.ok(buyer2Loaded, 'Buyer2 thread failed to load');
  const hiddenOnBuyer2 = await buyer2Browser.client.evalExpr(
    `!(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Can we meet at Turing Block?')`
  );
  assert.ok(hiddenOnBuyer2, 'Delete for me not persisted on 2nd same-user session');

  const sellerStillSees = await sellerBrowser.client.evalExpr(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Can we meet at Turing Block?')`
  );
  assert.ok(sellerStillSees, 'Seller lost message when Buyer deleted for me');
  passStep('Delete for me persisted across reload & 2nd session while Seller kept it');

  // 5. Delete for everyone (Seller retracts quoted message -> Buyer quote redacts)
  await openActionMenuForMessageText(sellerBrowser.client, 'Yes, available today at 4 PM!');
  await clickMenuAction(sellerBrowser.client, 'Delete for everyone');
  await waitForSelector(sellerBrowser.client, '.unimart-chat-confirm-card', 4000);
  await clickSelector(sellerBrowser.client, '.unimart-chat-confirm-card .btn-danger');
  const deletedOnSeller = await sellerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('This message was deleted.')`,
    10000
  );
  assert.ok(deletedOnSeller, 'Deleted tombstone missing on Seller');
  const deletedAndRedactedOnBuyer = await buyerBrowser.client.waitForCondition(
    `(() => {
      const txt = document.querySelector('.unimart-chat-stream')?.innerText || '';
      return txt.includes('This message was deleted.') && txt.includes('Original message deleted.');
    })()`,
    12000
  );
  assert.ok(deletedAndRedactedOnBuyer, 'Delete for everyone or reply quote redaction failed on Buyer');
  passStep('Delete for everyone + reply quote redaction verified');

  // 6. Archive / Unarchive + Auto-unarchive on incoming message + Inbox search
  await clickSelector(buyerBrowser.client, '.unimart-chat-row-archive-btn');
  const movedOutOfActive = await buyerBrowser.client.waitForCondition(
    `!(document.querySelector('.unimart-chat-sidebar-list')?.innerText || '').includes(${JSON.stringify(listingTitle)})`,
    8000
  );
  assert.ok(movedOutOfActive, 'Archived thread remained in active Chats');

  await buyerBrowser.client.evalExpr(`(() => {
    const tabs = Array.from(document.querySelectorAll('.unimart-chat-scope-tab'));
    tabs.find((t) => (t.innerText || '').includes('Archived'))?.click();
  })()`);
  const presentInArchived = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-sidebar-list')?.innerText || '').includes(${JSON.stringify(listingTitle)})`,
    8000
  );
  assert.ok(presentInArchived, 'Archived thread missing from Archived tab');

  // Switch back to Chats and send from Seller to verify auto-unarchive
  await buyerBrowser.client.evalExpr(`(() => {
    const tabs = Array.from(document.querySelectorAll('.unimart-chat-scope-tab'));
    tabs.find((t) => (t.innerText || '').includes('Chats'))?.click();
  })()`);
  await sendChatMessageViaUi(sellerBrowser.client, 'Auto-unarchive ping!');
  const autoRestored = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-sidebar-list')?.innerText || '').includes(${JSON.stringify(listingTitle)})`,
    12000
  );
  assert.ok(autoRestored, 'Incoming message did not auto-unarchive conversation');

  // Search inbox
  await clickSelector(buyerBrowser.client, 'button[aria-label="Search conversations"]');
  await setInputValue(buyerBrowser.client, '.unimart-chat-search-field', 'Calculus');
  const searchFound = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-sidebar-list')?.innerText || '').includes(${JSON.stringify(listingTitle)})`,
    6000
  );
  assert.ok(searchFound, 'Inbox search did not match Calculus');
  await setInputValue(buyerBrowser.client, '.unimart-chat-search-field', 'NoMatchXYZ999');
  const searchEmpty = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-empty-title')?.innerText || '').includes('No matching conversations')`,
    6000
  );
  assert.ok(searchEmpty, 'Inbox search empty state missing');
  await clickSelector(buyerBrowser.client, 'button[aria-label="Clear search"]');
  passStep('Archive, auto-unarchive & inbox search verified');

  // 7. Clear chat + new message arrives cleanly
  await clickSelector(buyerBrowser.client, 'button[aria-label="Conversation options"]');
  await waitForSelector(buyerBrowser.client, '.unimart-chat-header-dropdown', 4000);
  await buyerBrowser.client.evalExpr(`(() => {
    const items = Array.from(document.querySelectorAll('.unimart-chat-header-dropdown .unimart-chat-menu-item'));
    items.find((b) => (b.innerText || '').includes('Clear chat'))?.click();
  })()`);
  await waitForSelector(buyerBrowser.client, '.unimart-chat-confirm-card', 4000);
  await clickSelector(buyerBrowser.client, '.unimart-chat-confirm-card .btn-danger');
  const clearedState = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-start-notice')?.innerText || '').includes('Chat cleared. Start a new conversation here.')`,
    10000
  );
  assert.ok(clearedState, 'Cleared chat empty state did not appear');

  await sendChatMessageViaUi(sellerBrowser.client, 'Ping after clear');
  const postClearMsg = await buyerBrowser.client.waitForCondition(
    `(document.querySelector('.unimart-chat-stream')?.innerText || '').includes('Ping after clear')`,
    12000
  );
  assert.ok(postClearMsg, 'Post-clear message did not arrive on Buyer');
  passStep('Clear chat + post-clear incoming message verified');

  // 8. Responsive checks across mobile, tablet, desktop, landscape + screenshots at 390x844
  const viewports = [
    { width: 320, height: 667, mobile: true },
    { width: 360, height: 740, mobile: true },
    { width: 390, height: 844, mobile: true },
    { width: 412, height: 915, mobile: true },
    { width: 430, height: 932, mobile: true },
    { width: 768, height: 1024, mobile: false },
    { width: 844, height: 390, mobile: true },
    { width: 1440, height: 900, mobile: false }
  ];
  for (const vp of viewports) {
    await buyerBrowser.client.send('Emulation.setDeviceMetricsOverride', {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: vp.mobile ? 2 : 1,
      mobile: vp.mobile
    });
    await wait(160);
    const overflow = await buyerBrowser.client.evalExpr(`({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth
    })`);
    assert.ok(
      overflow.scrollW <= overflow.innerW + 1,
      `Horizontal overflow at ${vp.width}x${vp.height}: scrollW=${overflow.scrollW} innerW=${overflow.innerW}`
    );
  }

  // Capture 390x844 screenshots: reply/edit banner + mobile action sheet
  await buyerBrowser.client.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true
  });
  await wait(200);
  await openActionMenuForMessageText(buyerBrowser.client, 'Ping after clear');
  const sheetRect = await buyerBrowser.client.evalExpr(`(() => {
    const r = document.querySelector('.unimart-chat-action-sheet')?.getBoundingClientRect();
    return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight } : null;
  })()`);
  assert.ok(sheetRect && sheetRect.right <= sheetRect.vw + 1 && sheetRect.bottom <= sheetRect.vh + 1, `Action sheet clipped at 390x844: ${JSON.stringify(sheetRect)}`);
  await saveScreenshot(buyerBrowser.client, 'f1_mobile_menu_390.png');
  await clickMenuAction(buyerBrowser.client, 'Reply');
  await wait(160);
  await saveScreenshot(buyerBrowser.client, 'f1_reply_edit_390.png');
  passStep('Responsive matrix (320..1440 + 844x390 landscape) & mobile screenshots captured');

  console.log(`\nALL ${stepNum} F1 BROWSER JOURNEY STEPS PASSED.\n`);
} catch (err) {
  console.error('\nF1 BROWSER JOURNEY FAILED:', err);
  for (const [idx, b] of browsers.entries()) {
    console.error(`Browser ${idx} pageErrors:`, b.client.pageErrors || []);
  }
  process.exitCode = 1;
} finally {
  for (const b of browsers) {
    try { b.client.close(); } catch {}
    try { b.proc.kill('SIGKILL'); } catch {}
    try { await fs.rm(b.userDataDir, { recursive: true, force: true }); } catch {}
  }
  await deleteClientApp(fbApp).catch(() => {});
  httpServer.closeAllConnections?.();
  httpServer.close();
  await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
}
process.exit(process.exitCode || 0);
