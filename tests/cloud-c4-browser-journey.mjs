/**
 * UniMart Phase C4 — 30-Step Multi-User Cloud Mode Browser Journey (Sections 23, 27 & 30)
 *
 * Drives real headless Chrome OR Edge (`--chrome` / `--edge`) across 4 independent isolated
 * browser profiles (`Seller`, `Buyer`, `Admin`, `Unauthorized Student C`) against the built
 * Cloud Mode React SPA served on the exact same origin as `api/index.js` + `api/media.js`.
 *
 * Prerequisites:
 *   Build Cloud Mode pointing to BOTH local Auth & Firestore Emulators:
 *     VITE_APP_MODE=cloud VITE_FIREBASE_API_KEY=demo-key VITE_FIREBASE_AUTH_DOMAIN=demo-unimart-c4.firebaseapp.com
 *     VITE_FIREBASE_PROJECT_ID=demo-unimart-c4 VITE_FIREBASE_APP_ID=1:0:web:0
 *     VITE_FIREBASE_AUTH_EMULATOR_HOST=http://127.0.0.1:9099
 *     VITE_FIRESTORE_EMULATOR_HOST=127.0.0.1:8085 npm run build
 *
 * Run via:
 *   firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c4-browser-journey.mjs --chrome"
 *   firebase emulators:exec --project demo-unimart-c4 --config firebase.json --only auth,firestore "node tests/cloud-c4-browser-journey.mjs --edge"
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-c4-browser-blob-'));
process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_EMU_HOST;
process.env.FIRESTORE_EMULATOR_HOST = FS_EMU_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.UNIMART_CLOUD_COOKIE_SECURE = 'false';
process.env.UNIMART_CLOUD_LOCAL_BLOB_DIR = LOCAL_BLOB_DIR;
delete process.env.BLOB_READ_WRITE_TOKEN;

import { startCloudLocalServer } from '../server/cloud/localDevServer.mjs';
import { getCloudAdmin } from '../server/cloud/firebaseAdmin.js';
import { ensureCloudSchemaMetadata } from '../server/cloud/schemaBootstrap.js';
import { sendCloudMessage } from '../server/cloud/handlers/messagingHandlers.js';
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

async function reloadPage(client, settleMs = 400) {
  await client.send('Page.reload', { ignoreCache: true });
  await wait(settleMs);
  await client.waitForAuthSettled(8000);
}

async function waitForCondition(fn, { timeoutMs = 12000, intervalMs = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < timeoutMs + (deadline - timeoutMs) && Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await wait(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

async function launchIsolatedBrowser(cdpPort) {
  const browserBin = resolveBrowserBinary(preferredBrowser);
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), `unimart-c4-cdp-${cdpPort}-`));
  const proc = spawn(
    browserBin,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1366,768',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );
  const wsUrl = await getPageWsUrl(cdpPort);
  const client = new CdpClient(wsUrl);
  await client.connect();

  const recordedUrls = [];
  await client.send('Network.enable');
  client.ws.addEventListener('message', (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Network.requestWillBeSent') {
        const url = msg.params?.request?.url || '';
        recordedUrls.push(url);
      }
    } catch {
      // ignore
    }
  });

  const close = async () => {
    try { client.close(); } catch { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await wait(250);
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  };

  return { client, recordedUrls, close };
}

async function setInputValue(client, selector, value) {
  await client.evalExpr(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing element ' + ${JSON.stringify(selector)});
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function setupVerifiedAccount({ baseUrl, clientAuth, email, password, name, studentId, department, makeAdmin = false }) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await sendEmailVerification(cred.user);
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

async function createAndUploadListingViaBrowserUi(client, { title, description, price, meetupSpot, category = 'books-notes', color = '#70182c' }) {
  await clickSelector(client, '.unimart-sell-btn');
  await waitForSelector(client, '#listing-title', 6000);
  await setInputValue(client, '#listing-title', title);
  await setInputValue(client, '#listing-category', category);
  await setInputValue(client, '#listing-price', String(price));
  await setInputValue(client, '#listing-orig-price', String(price + 200));
  await client.evalExpr(`document.getElementById('listing-condition-trigger')?.click()`);
  await waitForCondition(
    () => client.evalExpr(`Boolean(Array.from(document.querySelectorAll('.unimart-condition-item')).find((o) => o.textContent.includes('Like New')))`),
    { timeoutMs: 4000, label: 'condition dropdown open' }
  );
  await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-condition-item')).find((o) => o.textContent.includes('Like New'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
  await setInputValue(client, '#listing-meetup', meetupSpot);
  await setInputValue(client, '#listing-description', description);
  await wait(80);
  await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
  const step2Ready = await client.waitForCondition(`Boolean(document.querySelector('.unimart-photo-dropzone'))`, 6000);
  if (!step2Ready) {
    const diag = await client.evalExpr(`({
      errors: Array.from(document.querySelectorAll('.invalid-feedback')).map((e) => e.innerText),
      titleVal: document.getElementById('listing-title')?.value,
      catVal: document.getElementById('listing-category')?.value,
      priceVal: document.getElementById('listing-price')?.value,
      meetupVal: document.getElementById('listing-meetup')?.value,
      descVal: document.getElementById('listing-description')?.value,
      condText: document.getElementById('listing-condition-trigger')?.innerText
    })`);
    throw new Error(`Sell Step 1 did not advance to photo dropzone for ${title}: ${JSON.stringify(diag)}`);
  }

  await client.evalExpr(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = ${JSON.stringify(color)};
    ctx.fillRect(0, 0, 480, 360);
    ctx.fillStyle = '#fdf8ef';
    ctx.fillRect(50, 50, 180, 120);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    const file = new File([blob], 'campus_photo.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.querySelector('input[type="file"]');
    if (!input) throw new Error('File input missing');
    Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  await waitForCondition(
    () => client.evalExpr(`/1\\s*\\/\\s*4/.test(document.body.innerText)`),
    { timeoutMs: 8000, label: `Photo uploaded for ${title}` }
  );
  await clickSelector(client, '#save-changes-btn');
  await waitForCondition(
    () => client.evalExpr(`/submitted for approval/i.test(document.body.innerText)`),
    { timeoutMs: 12000, label: `Listing submission confirmation for ${title}` }
  );
  await waitForCondition(
    () => client.evalExpr(`!document.querySelector('.unimart-sell-modal-overlay')`),
    { timeoutMs: 6000, label: `Sell modal closes for ${title}` }
  );
}

async function main() {
  console.log(`\n=== UniMart Phase C4 30-Step Browser Journey (${preferredBrowser.toUpperCase()}) ===\n`);

  const distDir = path.resolve('dist');
  const distHtml = await fs.readFile(path.join(distDir, 'index.html'), 'utf8');
  assert.ok(distHtml.length > 100, 'Built dist/index.html required');

  const { server, baseUrl } = await startCloudLocalServer({ port: 0, host: '127.0.0.1', staticDir: distDir });
  const { db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);

  const clientApp = initClientApp(
    { apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID },
    'c4-browser-setup'
  );
  const clientAuth = getClientAuth(clientApp);
  connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  await setPersistence(clientAuth, inMemoryPersistence);

  const browsers = [];
  const basePort = 9440 + Math.floor(Math.random() * 40);

  try {
    const sellerAcct = await setupVerifiedAccount({
      baseUrl, clientAuth, email: 'seller.c4ui@chitkara.edu.in', password: 'SellerUi123!',
      name: 'Kabir Seller', studentId: '2110995001', department: 'CSE'
    });
    const buyerAcct = await setupVerifiedAccount({
      baseUrl, clientAuth, email: 'buyer.c4ui@chitkara.edu.in', password: 'BuyerUi123!',
      name: 'Neha Buyer', studentId: '2110995002', department: 'ECE'
    });
    const adminAcct = await setupVerifiedAccount({
      baseUrl, clientAuth, email: 'admin.c4ui@chitkara.edu.in', password: 'AdminUi123!',
      name: 'Campus Moderator', studentId: '2110995009', department: 'Administration', makeAdmin: true
    });
    const intruderAcct = await setupVerifiedAccount({
      baseUrl, clientAuth, email: 'intruder.c4ui@chitkara.edu.in', password: 'IntruderUi123!',
      name: 'Outsider Student', studentId: '2110995003', department: 'BBA'
    });

    const sellerB = await launchIsolatedBrowser(basePort + 1);
    const buyerB = await launchIsolatedBrowser(basePort + 2);
    const adminB = await launchIsolatedBrowser(basePort + 3);
    const intruderB = await launchIsolatedBrowser(basePort + 4);
    browsers.push(sellerB, buyerB, adminB, intruderB);

    // 1. Seller signs in
    await signInViaBrowserUi(sellerB.client, baseUrl, sellerAcct.email, sellerAcct.password, sellerAcct.name);
    passStep('1. Seller signs in via Cloud Mode UI');

    // 2. Seller creates listing 1 & listing 2 with photographs
    await createAndUploadListingViaBrowserUi(sellerB.client, {
      title: 'Cloud C4 Physics Textbook',
      description: 'Clean engineering physics reference book with solved examples for campus pickup.',
      price: 420,
      meetupSpot: 'Library Entrance',
      color: '#70182c'
    });
    await createAndUploadListingViaBrowserUi(sellerB.client, {
      title: 'Cloud C4 Soldering Station',
      description: 'Working lab soldering kit gently used for semester electronics project.',
      price: 680,
      meetupSpot: 'Turing Block',
      category: 'lab-engineering-gear',
      color: '#2b5944'
    });

    const listingsSnap = await db.collection('listings').where('sellerId', '==', sellerAcct.uid).get();
    assert.equal(listingsSnap.size, 2);
    const docA = listingsSnap.docs.find((d) => d.data().title === 'Cloud C4 Physics Textbook');
    const docB = listingsSnap.docs.find((d) => d.data().title === 'Cloud C4 Soldering Station');
    const listingAId = docA.id;
    const listingBId = docB.id;
    passStep('2. Seller creates two listings with real JPEG photos');

    // 3. Admin signs in and approves both listings
    await signInViaBrowserUi(adminB.client, baseUrl, adminAcct.email, adminAcct.password, adminAcct.name);
    await adminB.client.navigate(`${baseUrl}/admin`, 300);
    for (const targetTitle of ['Cloud C4 Physics Textbook', 'Cloud C4 Soldering Station']) {
      await waitForCondition(
        () => adminB.client.evalExpr(`Boolean(Array.from(document.querySelectorAll('tr')).find((r) => (r.innerText || '').includes(${JSON.stringify(targetTitle)})))`),
        { timeoutMs: 10000, label: `Admin sees pending ${targetTitle}` }
      );
      await adminB.client.evalExpr(`(() => {
        const row = Array.from(document.querySelectorAll('tr')).find((r) => (r.innerText || '').includes(${JSON.stringify(targetTitle)}));
        row?.querySelector('[id^="admin-approve-btn-"]')?.click();
      })()`);
      await waitForSelector(adminB.client, '#admin-modal-confirm-btn', 5000);
      await clickSelector(adminB.client, '#admin-modal-confirm-btn');
      await waitForCondition(
        () => adminB.client.evalExpr(`/approved and live in catalog/i.test(document.body.innerText)`),
        { timeoutMs: 10000, label: `Approve toast for ${targetTitle}` }
      );
      await wait(250);
    }
    const approvedA = await db.doc(`listings/${listingAId}`).get();
    const approvedB = await db.doc(`listings/${listingBId}`).get();
    assert.equal(approvedA.data().status, 'approved');
    assert.equal(approvedB.data().status, 'approved');
    passStep('3. Administrator approves both listings in Admin Console');

    // 4. Buyer signs in & discovers approved listing
    await signInViaBrowserUi(buyerB.client, baseUrl, buyerAcct.email, buyerAcct.password, buyerAcct.name);
    await waitForCondition(
      () => buyerB.client.evalExpr(`document.body.innerText.includes('Cloud C4 Physics Textbook')`),
      { timeoutMs: 10000, label: 'Buyer discovers approved listing A' }
    );
    passStep('4. Buyer discovers approved campus listing');

    // 5. Buyer opens conversation via Chat button on listing A
    await buyerB.client.evalExpr(`(() => {
      const cards = Array.from(document.querySelectorAll('.unimart-product-card'));
      const cardA = cards.find((c) => (c.innerText || '').includes('Cloud C4 Physics Textbook'));
      const anyChat = Array.from(cardA?.querySelectorAll('button') || []).find((b) => /chat/i.test(b.textContent || b.title || b.getAttribute('aria-label') || ''));
      if (!anyChat) throw new Error('Missing Chat button on listing A');
      anyChat.click();
    })()`);
    await waitForSelector(buyerB.client, '.unimart-chat-airbnb-textarea');
    passStep('5. Buyer opens listing-specific Cloud conversation');

    // 6. Buyer sends initial message
    const msg1Text = 'Hi Kabir! Is the Physics textbook still available near Library?';
    await setInputValue(buyerB.client, '.unimart-chat-airbnb-textarea', msg1Text);
    await clickSelector(buyerB.client, '.unimart-chat-airbnb-send-btn');
    await waitForCondition(
      () => buyerB.client.evalExpr(`document.body.innerText.includes(${JSON.stringify(msg1Text)}) && document.querySelectorAll('.unimart-chat-read-receipt-line').length > 0`),
      { timeoutMs: 10000, label: 'Buyer sees committed message & Sent receipt' }
    );
    passStep('6. Buyer sends message cleanly');

    // 7 & 8. Seller receives message & unread badge updates in real time WITHOUT reload!
    await waitForCondition(
      () => sellerB.client.evalExpr(`document.querySelector('.unimart-chat-unread-badge')?.textContent?.trim() === '1'`),
      { timeoutMs: 12000, label: 'Seller unread badge updates to 1 via realtime signal' }
    );
    passStep('7–8. Seller unread badge updates in real time without polling');

    // 9. Seller opens floating chat button and sees message #1
    await clickSelector(sellerB.client, '.unimart-chat-floating-btn');
    await waitForSelector(sellerB.client, '.unimart-chat-sidebar-item');
    await clickSelector(sellerB.client, '.unimart-chat-sidebar-item');
    await waitForCondition(
      () => sellerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes(${JSON.stringify(msg1Text)}))`),
      { timeoutMs: 10000, label: 'Seller loads incoming message #1 bubble' }
    );
    passStep('9. Seller opens conversation and receives message');

    // 10. Buyer observes real-time `Read` receipt WITHOUT reload!
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line')).some((el) => el.textContent.trim() === 'Read')`),
      { timeoutMs: 12000, label: 'Buyer observes live Read receipt' }
    );
    passStep('10. Buyer observes realtime Read receipt');

    // 11 & 12. Seller replies & Buyer receives reply in real time!
    const msg2Text = 'Yes Neha, available! Can meet at 4 PM.';
    await setInputValue(sellerB.client, '.unimart-chat-airbnb-textarea', msg2Text);
    await clickSelector(sellerB.client, '.unimart-chat-airbnb-send-btn');
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes(${JSON.stringify(msg2Text)}))`),
      { timeoutMs: 12000, label: 'Buyer receives seller reply bubble via realtime sync' }
    );
    passStep('11–12. Seller replies and Buyer receives live update');

    // 13. Buyer adds 👍 reaction to Seller's message
    await buyerB.client.evalExpr(`(() => {
      const bubbles = Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble'));
      const target = bubbles.find((b) => (b.textContent || '').includes(${JSON.stringify(msg2Text)}));
      target.click();
    })()`);
    await waitForSelector(buyerB.client, '.unimart-chat-reaction-picker');
    await buyerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('.reaction-pick-btn')).find((b) => b.textContent.includes('👍'));
      btn.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`document.querySelector('.unimart-chat-reaction-badge-pill')?.textContent?.includes('👍')`),
      { timeoutMs: 8000, label: 'Buyer adds 👍 reaction' }
    );
    passStep('13. Buyer adds reaction');

    // 14. Buyer replaces 👍 with 🔥 (Single reaction per user enforced!)
    await buyerB.client.evalExpr(`(() => {
      const bubbles = Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble'));
      const target = bubbles.find((b) => (b.textContent || '').includes(${JSON.stringify(msg2Text)}));
      target.click();
    })()`);
    await waitForSelector(buyerB.client, '.unimart-chat-reaction-picker');
    await buyerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('.reaction-pick-btn')).find((b) => b.textContent.includes('🔥'));
      btn.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`(() => {
        const pill = document.querySelector('.unimart-chat-reaction-badge-pill')?.textContent || '';
        return pill.includes('🔥') && !pill.includes('👍');
      })()`),
      { timeoutMs: 8000, label: 'Buyer replaces 👍 with 🔥' }
    );
    passStep('14. Buyer replaces reaction (V007 single reaction per user)');

    // 15. Seller adds independent ❤️ reaction to the same message
    await waitForCondition(
      () => sellerB.client.evalExpr(`document.querySelector('.unimart-chat-reaction-badge-pill')?.textContent?.includes('🔥')`),
      { timeoutMs: 12000, label: 'Seller sees buyer 🔥 live' }
    );
    await sellerB.client.evalExpr(`(() => {
      const bubbles = Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble'));
      const target = bubbles.find((b) => (b.textContent || '').includes(${JSON.stringify(msg2Text)}));
      target.click();
    })()`);
    await waitForSelector(sellerB.client, '.unimart-chat-reaction-picker');
    await sellerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('.reaction-pick-btn')).find((b) => b.textContent.includes('❤️'));
      btn.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`(() => {
        const pill = document.querySelector('.unimart-chat-reaction-badge-pill')?.textContent || '';
        return pill.includes('❤️') && pill.includes('🔥');
      })()`),
      { timeoutMs: 12000, label: 'Buyer sees both ❤️ and 🔥' }
    );
    passStep('15. Seller adds independent ❤️ reaction synchronized across browsers');

    // 16. Buyer removes their own reaction (🔥), leaving Seller's ❤️ intact
    await clickSelector(buyerB.client, '.reaction-emoji-mine');
    await waitForCondition(
      () => buyerB.client.evalExpr(`(() => {
        const pill = document.querySelector('.unimart-chat-reaction-badge-pill')?.textContent || '';
        return pill.includes('❤️') && !pill.includes('🔥');
      })()`),
      { timeoutMs: 8000, label: 'Buyer removes 🔥 while ❤️ remains' }
    );
    passStep('16. Buyer removes own reaction cleanly');

    // 17 & 18. Both browsers reload -> history & reactions persist from Firestore
    await Promise.all([reloadPage(buyerB.client), reloadPage(sellerB.client)]);
    await clickSelector(buyerB.client, '.unimart-chat-floating-btn');
    await waitForSelector(buyerB.client, '.unimart-chat-sidebar-item');
    await clickSelector(buyerB.client, '.unimart-chat-sidebar-item');
    await clickSelector(sellerB.client, '.unimart-chat-floating-btn');
    await waitForSelector(sellerB.client, '.unimart-chat-sidebar-item');
    await clickSelector(sellerB.client, '.unimart-chat-sidebar-item');
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes(${JSON.stringify(msg1Text)})) && Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes(${JSON.stringify(msg2Text)})) && (document.querySelector('.unimart-chat-reaction-badge-pill')?.textContent || '').includes('❤️')`),
      { timeoutMs: 10000, label: 'Persisted history & reactions after full reload' }
    );
    passStep('17–18. Both browsers reload cleanly with persistent Firestore messages & reactions');

    // 19. Pagination (>40 messages -> Load earlier messages)
    const convSnap = await db.collection('conversations').where('listingId', '==', listingAId).get();
    assert.equal(convSnap.size, 1);
    const convAId = convSnap.docs[0].id;
    for (let i = 1; i <= 42; i += 1) {
      await sendCloudMessage({
        db,
        actorUid: i % 2 === 0 ? sellerAcct.uid : buyerAcct.uid,
        actorName: i % 2 === 0 ? sellerAcct.name : buyerAcct.name,
        conversationId: convAId,
        body: `Historical Batch Msg #${i}`,
        clientMessageId: `cm_ui_hist_${i}`
      });
    }
    await reloadPage(buyerB.client);
    await clickSelector(buyerB.client, '.unimart-chat-floating-btn');
    await waitForSelector(buyerB.client, '.unimart-chat-sidebar-item');
    await clickSelector(buyerB.client, '.unimart-chat-sidebar-item');
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('button')).some((b) => /Load earlier messages/i.test(b.textContent || ''))`),
      { timeoutMs: 10000, label: 'Load earlier messages button appears' }
    );
    await buyerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /Load earlier messages/i.test(b.textContent || ''));
      btn.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`document.body.innerText.includes(${JSON.stringify(msg1Text)})`),
      { timeoutMs: 10000, label: 'Older message #1 prepended via pagination' }
    );
    passStep('19. Older message pagination loads earlier messages smoothly');

    // 20 & 21. Temporary network failure -> Failed state + Retry succeeds without duplicate!
    const failedText = 'Offline retry verification message';
    await buyerB.client.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0
    });
    await setInputValue(buyerB.client, '.unimart-chat-airbnb-textarea', failedText);
    await clickSelector(buyerB.client, '.unimart-chat-airbnb-send-btn');
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line button')).some((b) => b.textContent.trim() === 'Retry')`),
      { timeoutMs: 10000, label: 'Offline send shows Retry button' }
    );
    await buyerB.client.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1
    });
    await wait(250);
    await buyerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line button')).find((b) => b.textContent.trim() === 'Retry');
      btn.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes(${JSON.stringify(failedText)})) && !Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line')).some((el) => /Retry|Sending/i.test(el.textContent || ''))`),
      { timeoutMs: 12000, label: 'Retried message commits to Sent/Read cleanly' }
    );
    const msgsAfterRetry = await db.collection(`conversations/${convAId}/messages`).where('body', '==', failedText).get();
    assert.equal(msgsAfterRetry.size, 1, 'Retried send must persist exact 1 Firestore message (0 duplicates)');
    passStep('20–21. Network failure simulated -> Retry commits cleanly with 0 duplicates');

    // 22. Historical reaction change synchronizes live!
    await reloadPage(sellerB.client);
    await clickSelector(sellerB.client, '.unimart-chat-floating-btn');
    await waitForSelector(sellerB.client, '.unimart-chat-sidebar-item');
    await clickSelector(sellerB.client, '.unimart-chat-sidebar-item');
    await waitForCondition(
      () => sellerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes('Historical Batch Msg #10'))`),
      { timeoutMs: 10000, label: 'Seller loads Historical Batch Msg #10 bubble' }
    );
    await sellerB.client.evalExpr(`(() => {
      const target = Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find((b) => (b.textContent || '').includes('Historical Batch Msg #10'));
      target.click();
    })()`);
    await waitForSelector(sellerB.client, '.unimart-chat-reaction-picker');
    await sellerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('.reaction-pick-btn')).find((b) => b.textContent.includes('👏'));
      btn.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`(() => {
        const bubble = Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find((b) => (b.textContent || '').includes('Historical Batch Msg #10'));
        return bubble && (bubble.textContent || '').includes('👏');
      })()`),
      { timeoutMs: 12000, label: 'Buyer receives historical reaction 👏 live' }
    );
    passStep('22. Historical message reaction synchronizes via updatedAfterMs delta');

    // 23. Buyer switches to second conversation (Listing B via Cart -> MeetupReviewModal!)
    await clickSelector(buyerB.client, 'button[aria-label="Close chat"]');
    await wait(250);
    // Test MeetupReviewModal inquiry flow on Listing B as well!
    await buyerB.client.navigate(`${baseUrl}/listing/${listingBId}`, 300);
    await buyerB.client.waitForAuthSettled(8000);
    await waitForSelector(buyerB.client, '#detail-add-to-cart-btn', 8000);
    await clickSelector(buyerB.client, '#detail-add-to-cart-btn');
    await waitForSelector(buyerB.client, 'button[aria-label^="Shopping Cart"]', 5000);
    await clickSelector(buyerB.client, 'button[aria-label^="Shopping Cart"]');
    await waitForSelector(buyerB.client, '#cart-review-meetup-btn', 6000);
    await clickSelector(buyerB.client, '#cart-review-meetup-btn');
    await waitForSelector(buyerB.client, '.unimart-meetup-cta-btn', 6000);
    await clickSelector(buyerB.client, '.unimart-meetup-cta-btn');
    await waitForSelector(buyerB.client, '.unimart-chat-airbnb-textarea', 10000);
    await waitForCondition(
      () => buyerB.client.evalExpr(`document.body.innerText.includes('Cloud C4 Soldering Station') && document.querySelectorAll('.unimart-chat-sidebar-item').length >= 2`),
      { timeoutMs: 10000, label: 'MeetupReviewModal opens genuine Cloud chat for Listing B' }
    );
    passStep('23. Cart/MeetupReviewModal opens & Buyer switches cleanly to second conversation');

    // 24. Unauthorized Student C cannot read either participant's messages
    await signInViaBrowserUi(intruderB.client, baseUrl, intruderAcct.email, intruderAcct.password, intruderAcct.name);
    const intruderApiCheck = await intruderB.client.evalExpr(`(async () => {
      const r1 = await fetch('/api/conversations/${convAId}');
      const r2 = await fetch('/api/conversations/${convAId}/messages');
      return { s1: r1.status, s2: r2.status };
    })()`);
    assert.equal(intruderApiCheck.s1, 404);
    assert.equal(intruderApiCheck.s2, 404);
    passStep('24. Unauthorized third-party student blocked (404) from conversation & messages');

    // 25 & 26. Seller marks Listing A sold -> existing conversation still allows messaging!
    await sellerB.client.navigate(`${baseUrl}/listing/${listingAId}`, 300);
    await sellerB.client.waitForAuthSettled(8000);
    await waitForCondition(
      () => sellerB.client.evalExpr(`Array.from(document.querySelectorAll('button')).some((b) => /Mark as Sold/i.test(b.textContent || ''))`),
      { timeoutMs: 8000, label: 'Mark as Sold button visible' }
    );
    await sellerB.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /Mark as Sold/i.test(b.textContent || ''));
      btn.click();
    })()`);
    await waitForCondition(
      () => sellerB.client.evalExpr(`Array.from(document.querySelectorAll('button')).some((b) => /Mark as Available|Relist/i.test(b.textContent || ''))`),
      { timeoutMs: 8000, label: 'Listing A marked Sold in UI' }
    );

    await buyerB.client.evalExpr(`(() => {
      const items = Array.from(document.querySelectorAll('.unimart-chat-sidebar-item'));
      const itemA = items.find((i) => (i.textContent || '').includes('Physics'));
      itemA.click();
    })()`);
    const soldFollowup = 'Great, meeting at Library Entrance now!';
    await waitForSelector(buyerB.client, '.unimart-chat-airbnb-textarea', 8000);
    await setInputValue(buyerB.client, '.unimart-chat-airbnb-textarea', soldFollowup);
    await clickSelector(buyerB.client, '.unimart-chat-airbnb-send-btn');
    await waitForCondition(
      () => buyerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).some((b) => (b.textContent || '').includes(${JSON.stringify(soldFollowup)})) && !Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line')).some((el) => /Retry|Sending/i.test(el.textContent || ''))`),
      { timeoutMs: 10000, label: 'Sold listing continuity message committed' }
    );
    passStep('25–26. Seller marks listing Sold & existing conversation continues cleanly');

    // 27 & 28. Admin removes Listing A -> conversation becomes read-only
    await adminB.client.navigate(`${baseUrl}/admin`, 300);
    await adminB.client.waitForAuthSettled(8000);
    const removeStatus = await adminB.client.evalExpr(`(async () => {
      const listing = await fetch('/api/listings/${listingAId}').then((r) => r.json());
      const ver = listing.listing.version;
      const res = await fetch('/api/admin/listings/${listingAId}/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
        body: JSON.stringify({ expectedListingVersion: ver, reason: 'C4 moderation removal check' })
      });
      return res.status;
    })()`);
    assert.equal(removeStatus, 200);

    await reloadPage(buyerB.client);
    await clickSelector(buyerB.client, '.unimart-chat-floating-btn');
    await waitForSelector(buyerB.client, '.unimart-chat-sidebar-item');
    await buyerB.client.evalExpr(`(() => {
      const items = Array.from(document.querySelectorAll('.unimart-chat-sidebar-item'));
      const removed = items.find((i) => (i.textContent || '').includes('Removed Listing'));
      if (removed) removed.click();
    })()`);
    await waitForCondition(
      () => buyerB.client.evalExpr(`!document.querySelector('.unimart-chat-airbnb-textarea') && /removed/i.test(document.body.innerText)`),
      { timeoutMs: 10000, label: 'Conversation switches to read-only after removal' }
    );
    passStep('27–28. Admin removes listing & conversation transitions to read-only');

    // 29 & 30. Both users log out -> listeners & fallback requests STOP completely!
    for (const b of [buyerB, sellerB]) {
      await b.client.evalExpr(`(async () => {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
          body: JSON.stringify({})
        });
      })()`);
      await reloadPage(b.client);
    }
    buyerB.recordedUrls.length = 0;
    sellerB.recordedUrls.length = 0;
    await wait(3500);

    const buyerPostLogoutChat = buyerB.recordedUrls.filter((u) => u.includes('/api/conversations') || u.includes('Listen/channel'));
    const sellerPostLogoutChat = sellerB.recordedUrls.filter((u) => u.includes('/api/conversations') || u.includes('Listen/channel'));
    assert.equal(buyerPostLogoutChat.length, 0, `Buyer post-logout network must be 0, got ${buyerPostLogoutChat}`);
    assert.equal(sellerPostLogoutChat.length, 0, `Seller post-logout network must be 0, got ${sellerPostLogoutChat}`);

    const totalPageErrors = browsers.reduce((sum, b) => sum + (b.client.pageErrors?.length || 0), 0);
    assert.equal(totalPageErrors, 0, 'Expected 0 uncaught runtime page errors across all 4 browser profiles');
    passStep('29–30. Both users logged out; realtime listeners & fallback polling completely stopped (0 requests)');

    // Final Firestore record integrity check
    const finalConvA = (await db.doc(`conversations/${convAId}`).get()).data();
    assert.equal(finalConvA.lastMessageSeq, 46, 'Expected exact 46 contiguous messages in Conversation A');
    console.log(`\nALL ${stepNum} CHECKPOINT GROUPS (ALL 30 JOURNEY STEPS) PASSED ON ${preferredBrowser.toUpperCase()}!\n`);
  } finally {
    for (const b of browsers) {
      await b.close();
    }
    await deleteClientApp(clientApp).catch(() => {});
    server.close();
    await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('\nPHASE C4 BROWSER JOURNEY FAILED:', err);
  process.exit(1);
});
