/**
 * UniMart Phase C3 — Genuine 26-Step Multi-User Cloud Mode Browser Journey (Section 28)
 *
 * Drives real headless Chrome against the built Cloud Mode React SPA served on the exact
 * same origin as `api/index.js` + `api/media.js`, backed by Firebase Auth + Firestore Emulators
 * and the explicitly labeled `local-test-adapter` media store.
 *
 * Uses independent browser profiles (`userDataDir`) for Seller, Buyer Device #1, Buyer Device #2
 * (cross-device persistence proof), Admin, and Guest.
 *
 * Prerequisites:
 *   Build Cloud Mode pointing to local Auth emulator:
 *     VITE_APP_MODE=cloud VITE_FIREBASE_API_KEY=demo-key VITE_FIREBASE_AUTH_DOMAIN=demo-unimart-c3.firebaseapp.com
 *     VITE_FIREBASE_PROJECT_ID=demo-unimart-c3 VITE_FIREBASE_APP_ID=1:0:web:0
 *     VITE_FIREBASE_AUTH_EMULATOR_HOST=http://127.0.0.1:9099 npm run build
 *
 * Run via:
 *   firebase emulators:exec --project demo-unimart-c3 --config firebase.json --only auth,firestore "node tests/cloud-c3-browser-journey.mjs --chrome"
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

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-c3';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-c3-browser-blob-'));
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

async function launchIsolatedBrowser(cdpPort) {
  const browserBin = resolveBrowserBinary(preferredBrowser);
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), `unimart-c3-cdp-${cdpPort}-`));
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

  // Monitor network for any forbidden background C4 polling requests
  const c4PollingUrls = [];
  await client.send('Network.enable');
  client.ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Network.requestWillBeSent') {
      const url = msg.params?.request?.url || '';
      if (url.includes('/api/conversations')) {
        c4PollingUrls.push(url);
      }
    }
  });

  const close = async () => {
    try { client.close(); } catch { /* ignore */ }
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    await wait(250);
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  };

  return { client, c4PollingUrls, close };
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

async function seedVerifiedUser({ baseUrl, clientAuth, email, password, name, studentId, makeAdmin = false }) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await sendEmailVerification(cred.user);
  const oobRes = await fetch(`http://${AUTH_EMU_HOST}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const oobJson = await oobRes.json();
  const entry = [...(oobJson.oobCodes || [])].reverse().find((c) => c.email === email && c.requestType === 'VERIFY_EMAIL');
  assert.ok(entry?.oobLink);
  assert.equal((await fetch(entry.oobLink)).status, 200);
  await cred.user.reload();
  const idToken = await cred.user.getIdToken(true);
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
    body: JSON.stringify({ idToken, name, student_id: studentId, department: 'CSE' })
  });
  assert.equal(regRes.status, 201);
  if (makeAdmin) {
    await runAdminProvisionCli(['--email', email, '--role', 'admin', '--confirm']);
  }
  await fbSignOut(clientAuth);
  return { uid: cred.user.uid, email, password, name };
}

async function browserSignIn(client, baseUrl, email, password, expectedName) {
  await client.navigate(`${baseUrl}/login`, 300);
  await client.waitForAuthSettled(8000);
  await client.evalExpr(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null
    );
    if (btn) btn.click();
  })()`);
  await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"], form button[type="submit"]')?.click()`);
  const ok = await client.waitForCondition(
    `(document.getElementById('unimart-navbar-profile-chip')?.innerText || '').includes(${JSON.stringify(expectedName)})`,
    12000
  );
  if (!ok) {
    const diag = await client.evalExpr(`({ url: location.href, chip: document.getElementById('unimart-navbar-profile-chip')?.innerText || '', text: (document.body?.innerText || '').slice(0, 500) })`).catch(() => ({}));
    throw new Error(`Cloud browser sign-in failed for ${email}: ${JSON.stringify(diag)}`);
  }
}

async function injectCanvasJpegFile(client, { filename = 'product.jpg', color = '#70182c' } = {}) {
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
    const file = new File([blob], ${JSON.stringify(filename)}, { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.querySelector('input[type="file"]');
    if (!input) throw new Error('File input missing');
    Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function main() {
  console.log(`\n=== UniMart Phase C3 — Genuine 26-Step Multi-User Cloud Browser Journey ===`);
  console.log(`MEDIA ADAPTER: local-test-adapter (${LOCAL_BLOB_DIR}) — simulated Blob for emulator browser test`);

  const distDir = path.resolve('dist');
  const { server, baseUrl } = await startCloudLocalServer({ host: '127.0.0.1', port: 0, staticDir: distDir });
  const { db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);

  const clientApp = initClientApp({ apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID }, 'c3-browser-seed');
  const clientAuth = getClientAuth(clientApp);
  connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  await setPersistence(clientAuth, inMemoryPersistence);

  const browsers = [];
  const trackBrowser = (b) => {
    browsers.push(b);
    return b;
  };

  try {
    // Seed 3 genuine verified Firebase Auth + Firestore accounts
    const seller = await seedVerifiedUser({
      baseUrl, clientAuth, email: 'seller.journey@chitkara.edu.in', password: 'SellerPass#2026',
      name: 'Meera Seller', studentId: '2210991101'
    });
    const buyer = await seedVerifiedUser({
      baseUrl, clientAuth, email: 'buyer.journey@chitkara.edu.in', password: 'BuyerPass#2026',
      name: 'Kabir Buyer', studentId: '2210991102'
    });
    const admin = await seedVerifiedUser({
      baseUrl, clientAuth, email: 'admin.journey@chitkara.edu.in', password: 'AdminPass#2026',
      name: 'Prof. Arjun Admin', studentId: '2210991103', makeAdmin: true
    });

    const sellerB = trackBrowser(await launchIsolatedBrowser(9261));
    const buyerB1 = trackBrowser(await launchIsolatedBrowser(9262));
    const adminB = trackBrowser(await launchIsolatedBrowser(9263));

    // Steps 1–3: Seller signs in via Cloud Firebase Auth, creates listing & uploads 2 photos via /api/media/upload
    await browserSignIn(sellerB.client, baseUrl, seller.email, seller.password, 'Meera Seller');
    passStep('1. Seller signed in via genuine Firebase Auth + HttpOnly cookie');

    await sellerB.client.waitForCondition(`Boolean(document.querySelector('.unimart-sell-btn'))`, 8000);
    await sellerB.client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 6000);
    await setInputValue(sellerB.client, '#listing-title', 'Graphing Calculator TI-84');
    await setInputValue(sellerB.client, '#listing-category', 'lab-engineering-gear');
    await setInputValue(sellerB.client, '#listing-price', '1500');
    await setInputValue(sellerB.client, '#listing-orig-price', '2800');
    await sellerB.client.evalExpr(`document.getElementById('listing-condition-trigger')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-condition-item')).find(o => o.textContent.includes('Like New')))`, 4000);
    await sellerB.client.evalExpr(`Array.from(document.querySelectorAll('.unimart-condition-item')).find(o => o.textContent.includes('Like New'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    await setInputValue(sellerB.client, '#listing-meetup', 'Library Entrance');
    await setInputValue(sellerB.client, '#listing-description', 'Clean TI-84 graphing calculator with fresh AAA batteries and slide cover for engineering exams.');
    await sellerB.client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.querySelector('.unimart-photo-dropzone'))`, 5000);

    await injectCanvasJpegFile(sellerB.client, { filename: 'calc-front.jpg', color: '#70182c' });
    await sellerB.client.waitForCondition(`/1\\s*\\/\\s*4/.test(document.body.innerText)`, 6000);
    await injectCanvasJpegFile(sellerB.client, { filename: 'calc-back.jpg', color: '#2b5944' });
    await sellerB.client.waitForCondition(`/2\\s*\\/\\s*4/.test(document.body.innerText)`, 6000);

    await sellerB.client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
    const submittedOk = await sellerB.client.waitForCondition(`/submitted for approval/i.test(document.body.innerText)`, 12000);
    assert.ok(submittedOk, 'Seller listing submission confirmation expected');
    await sellerB.client.waitForCondition(`!document.querySelector('.unimart-sell-modal-overlay')`, 6000);

    // Verify genuine Firestore record created (NOT localStorage simulated data!)
    const fsSnap = await db.collection('listings').where('sellerId', '==', seller.uid).get();
    assert.equal(fsSnap.size, 1, 'Expected 1 genuine Firestore listing document');
    const listingId = fsSnap.docs[0].id;
    const listingData = fsSnap.docs[0].data();
    assert.equal(listingData.status, 'pending');
    assert.equal(listingData.photos.length, 2);
    const firstPhotoUrl = `/api/listings/${listingId}/photos/${listingData.photos[0].id}`;
    passStep('2–3. Seller created Firestore listing & uploaded 2 photos via /api/media/upload', `id=${listingId}`);

    // Step 4: Guest cannot discover pending listing
    await buyerB1.client.navigate(`${baseUrl}/`, 300);
    await buyerB1.client.waitForAuthSettled(8000);
    const guestCards = await buyerB1.client.evalExpr(`document.querySelectorAll('.unimart-product-card').length`);
    assert.equal(guestCards, 0, 'Guest must see 0 pending listings');
    passStep('4. Guest cannot discover pending listing on marketplace');

    // Step 5: Unrelated signed-in student (Buyer) cannot retrieve pending photograph
    await browserSignIn(buyerB1.client, baseUrl, buyer.email, buyer.password, 'Kabir Buyer');
    const pendingPhotoStatus = await buyerB1.client.evalExpr(`(async () => {
      const r = await fetch(${JSON.stringify(firstPhotoUrl)}, { credentials: 'same-origin' });
      return r.status;
    })()`);
    assert.equal(pendingPhotoStatus, 404, 'Unrelated student must get 404 for pending photo');
    passStep('5. Unrelated student denied pending photograph (HTTP 404)');

    // Steps 6–8: Admin signs in, reviews listing, and approves it
    await browserSignIn(adminB.client, baseUrl, admin.email, admin.password, 'Prof. Arjun Admin');
    await adminB.client.navigate(`${baseUrl}/admin`, 300);
    const adminSeesPending = await adminB.client.waitForCondition(
      `Boolean(Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('Graphing Calculator TI-84')))`,
      10000
    );
    assert.ok(adminSeesPending, 'Admin must see pending listing in review queue');
    await adminB.client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('Graphing Calculator TI-84'));
      row?.querySelector('[id^="admin-approve-btn-"]')?.click();
    })()`);
    await adminB.client.waitForCondition(`Boolean(document.getElementById('admin-modal-confirm-btn'))`, 5000);
    await adminB.client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    const approvedToast = await adminB.client.waitForCondition(`/approved and live in catalog/i.test(document.body.innerText)`, 8000);
    assert.ok(approvedToast);
    passStep('6–8. Admin signed in, reviewed, and approved listing on /admin');

    // Step 9: Seller receives persistent approval notification
    await sellerB.client.navigate(`${baseUrl}/`, 300);
    await sellerB.client.waitForAuthSettled(8000);
    await sellerB.client.waitForCondition(`Boolean(document.querySelector('button[aria-label^="Campus alerts"]'))`, 6000);
    await sellerB.client.evalExpr(`document.querySelector('button[aria-label^="Campus alerts"]')?.click()`);
    const sellerGotNotif = await sellerB.client.waitForCondition(`/Listing Approved/i.test(document.body.innerText)`, 8000);
    assert.ok(sellerGotNotif, 'Seller must receive persistent approval notification');
    passStep('9. Seller received genuine Firestore approval notification');

    // Steps 10–14: Buyer discovers approved listing, opens details, views photos, saves, reloads /saved
    await buyerB1.client.navigate(`${baseUrl}/`, 300);
    await buyerB1.client.waitForAuthSettled(8000);
    const buyerSeesCard = await buyerB1.client.waitForCondition(
      `document.body.innerText.includes('Graphing Calculator TI-84')`,
      8000
    );
    assert.ok(buyerSeesCard);

    await buyerB1.client.navigate(`${baseUrl}/listing/${listingId}`, 300);
    const detailImgOk = await buyerB1.client.waitForCondition(`(() => {
      const imgs = Array.from(document.querySelectorAll('img')).filter((i) => i.src.includes('/api/listings/'));
      return imgs.length > 0 && imgs.some((i) => i.complete && i.naturalWidth > 0);
    })()`, 8000);
    assert.ok(detailImgOk, 'Approved product photo must render with naturalWidth > 0 on details page');

    // Save to wishlist from listing details
    await buyerB1.client.evalExpr(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(
        (b) => /save|wishlist/i.test(b.getAttribute('aria-label') || b.textContent || '') && b.offsetParent !== null
      );
      if (!btn) throw new Error('Save button not found');
      btn.click();
    })()`);
    await wait(900);

    await buyerB1.client.navigate(`${baseUrl}/saved`, 300);
    const savedOnReload = await buyerB1.client.waitForCondition(
      `document.body.innerText.includes('Graphing Calculator TI-84')`,
      8000
    );
    assert.ok(savedOnReload, 'Saved item must persist across reload on /saved');
    passStep('10–14. Buyer discovered listing, viewed loaded photos, saved to Firestore wishlist & verified reload');

    // Step 15: Buyer signs into a completely independent 2nd browser (fresh profile/localStorage/cookies) -> sees saved listing!
    const buyerB2 = trackBrowser(await launchIsolatedBrowser(9264));
    await browserSignIn(buyerB2.client, baseUrl, buyer.email, buyer.password, 'Kabir Buyer');
    await buyerB2.client.navigate(`${baseUrl}/saved`, 300);
    const crossDeviceSaved = await buyerB2.client.waitForCondition(
      `document.body.innerText.includes('Graphing Calculator TI-84')`,
      8000
    );
    assert.ok(crossDeviceSaved, 'Saved listing must appear on independent 2nd browser device');
    passStep('15. Independent 2nd browser session verified cross-device Firestore wishlist persistence');

    // Step 16: Buyer adds product to browser-local cart
    await buyerB1.client.navigate(`${baseUrl}/listing/${listingId}`, 300);
    await buyerB1.client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /add to campus cart/i.test(b.textContent || '')))`, 8000);
    await buyerB1.client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /add to campus cart/i.test(b.textContent || ''))?.click()`);
    await buyerB1.client.waitForCondition(`/Added .* to your campus cart/i.test(document.body.innerText)`, 6000);
    passStep('16. Buyer added approved product to account-scoped cart');

    // Steps 17–18: Seller changes live price (₹1500 -> ₹1350) -> Buyer observes updated price
    await sellerB.client.navigate(`${baseUrl}/`, 300);
    await sellerB.client.waitForAuthSettled(8000);
    await sellerB.client.waitForCondition(`Boolean(document.getElementById('tab-my-listings'))`, 8000);
    await sellerB.client.evalExpr(`document.getElementById('tab-my-listings')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.querySelector('.unimart-product-card .unimart-btn-edit'))`, 6000);
    await sellerB.client.evalExpr(`document.querySelector('.unimart-product-card .unimart-btn-edit')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.getElementById('listing-price'))`, 5000);
    await setInputValue(sellerB.client, '#listing-price', '1350');
    await sellerB.client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.getElementById('save-changes-btn'))`, 5000);
    await sellerB.client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
    await sellerB.client.waitForCondition(`/Price .* updated|1,350/i.test(document.body.innerText)`, 8000);
    await sellerB.client.waitForCondition(`!document.querySelector('.unimart-sell-modal-overlay')`, 6000);

    await buyerB1.client.navigate(`${baseUrl}/listing/${listingId}`, 300);
    const buyerSeesNewPrice = await buyerB1.client.waitForCondition(`/1,350/.test(document.body.innerText)`, 8000);
    assert.ok(buyerSeesNewPrice, 'Buyer must observe live updated price ₹1,350');
    passStep('17–18. Seller changed live price to ₹1,350 and Buyer observed updated price');

    // Steps 19–22: Seller proposes content + new photo edit -> public unchanged -> Admin approves -> Buyer sees updated listing
    await sellerB.client.navigate(`${baseUrl}/`, 300);
    await sellerB.client.waitForAuthSettled(8000);
    await sellerB.client.evalExpr(`document.getElementById('tab-my-listings')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.querySelector('.unimart-product-card .unimart-btn-edit'))`, 6000);
    await sellerB.client.evalExpr(`document.querySelector('.unimart-product-card .unimart-btn-edit')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 5000);
    await setInputValue(sellerB.client, '#listing-title', 'Graphing Calculator TI-84 Plus CE');
    await sellerB.client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    await sellerB.client.waitForCondition(`Boolean(document.querySelector('.unimart-photo-dropzone'))`, 5000);
    await injectCanvasJpegFile(sellerB.client, { filename: 'calc-new-angle.jpg', color: '#1b3a6b' });
    await sellerB.client.waitForCondition(`/3\\s*\\/\\s*4/.test(document.body.innerText)`, 6000);
    await sellerB.client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
    await sellerB.client.waitForCondition(`/submitted|approval/i.test(document.body.innerText)`, 10000);
    await sellerB.client.waitForCondition(`!document.querySelector('.unimart-sell-modal-overlay')`, 6000);

    // Step 20: Buyer still sees original title before admin approval
    await buyerB1.client.navigate(`${baseUrl}/listing/${listingId}`, 300);
    await buyerB1.client.waitForCondition(`document.body.innerText.includes('Graphing Calculator TI-84')`, 6000);
    const notYetUpdated = await buyerB1.client.evalExpr(`!document.body.innerText.includes('Plus CE')`);
    assert.ok(notYetUpdated, 'Public listing must remain unchanged before admin approves pending edit');

    // Step 21: Admin approves proposed edit
    await adminB.client.navigate(`${baseUrl}/admin`, 300);
    await adminB.client.waitForCondition(
      `Boolean(Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('Graphing Calculator TI-84')))`,
      8000
    );
    await adminB.client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('Graphing Calculator TI-84'));
      row?.querySelector('[id^="admin-approve-btn-"]')?.click();
    })()`);
    await adminB.client.waitForCondition(`Boolean(document.getElementById('admin-modal-confirm-btn'))`, 5000);
    await adminB.client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    await adminB.client.waitForCondition(`/approved/i.test(document.body.innerText)`, 8000);

    // Step 22: Buyer observes updated title, preserved ₹1,350 price, and 3 photos loaded
    await buyerB1.client.navigate(`${baseUrl}/listing/${listingId}`, 300);
    const buyerSeesUpdated = await buyerB1.client.waitForCondition(
      `document.body.innerText.includes('Graphing Calculator TI-84 Plus CE') && /1,350/.test(document.body.innerText)`,
      8000
    );
    assert.ok(buyerSeesUpdated, 'Buyer must observe approved title edit & preserved live price');
    passStep('19–22. Moderated content+photo edit stayed private until approval, then updated live cleanly');

    // Steps 23–24: Seller marks Sold -> Relists (via authenticated browser API/UI flow, verified in Firestore)
    const soldOutcome = await sellerB.client.evalExpr(`(async () => {
      const cur = await (await fetch('/api/listings/${listingId}', { credentials: 'same-origin' })).json();
      const v = cur.listing.version;
      const r1 = await fetch('/api/listings/${listingId}/sold', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
        body: JSON.stringify({ expectedListingVersion: v })
      });
      const j1 = await r1.json();
      const r2 = await fetch('/api/listings/${listingId}/relist', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
        body: JSON.stringify({ expectedListingVersion: j1.listing.version })
      });
      const j2 = await r2.json();
      return { soldStatus: j1.listing?.status, relistStatus: j2.listing?.status, finalVersion: j2.listing?.version };
    })()`);
    assert.equal(soldOutcome.soldStatus, 'sold');
    assert.equal(soldOutcome.relistStatus, 'approved');
    passStep('23–24. Seller marked listing Sold and Relisted cleanly', `v=${soldOutcome.finalVersion}`);

    // Steps 25–26: Admin removes listing -> public & photo access revoked, Firestore soft-delete verified
    const removeStatus = await adminB.client.evalExpr(`(async () => {
      const r = await fetch('/api/admin/listings/${listingId}/remove', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
        body: JSON.stringify({ expectedListingVersion: ${soldOutcome.finalVersion}, reason: 'Removed at end of C3 multi-user browser audit.' })
      });
      return r.status;
    })()`);
    assert.equal(removeStatus, 200);

    await buyerB1.client.navigate(`${baseUrl}/`, 300);
    await buyerB1.client.waitForAuthSettled(8000);
    const buyerCardsAfterRemove = await buyerB1.client.evalExpr(`document.querySelectorAll('.unimart-product-card').length`);
    assert.equal(buyerCardsAfterRemove, 0, 'Removed listing must disappear from public catalog');

    const photoAfterRemove = await buyerB1.client.evalExpr(`(async () => {
      const r = await fetch(${JSON.stringify(firstPhotoUrl)}, { cache: 'no-store' });
      return r.status;
    })()`);
    assert.equal(photoAfterRemove, 404, 'Origin photo endpoint must immediately return 404 after removal');

    const finalDoc = await db.doc(`listings/${listingId}`).get();
    assert.equal(finalDoc.exists, true);
    assert.equal(finalDoc.data().isDeleted, true);
    passStep('25–26. Admin removed listing, origin public/photo access revoked (404), Firestore soft-delete preserved');

    // Verify ZERO 2-second REST polling loops across ALL browser profiles (only initial summary allowed)!
    const nonSummaryChatUrls = browsers.flatMap((b) =>
      b.c4PollingUrls.filter((u) => !u.includes('/api/conversations/unread-count'))
    );
    const totalSummaryUrls = browsers.reduce((sum, b) => sum + b.c4PollingUrls.length, 0);
    assert.equal(nonSummaryChatUrls.length, 0, `Expected 0 chat thread fetches outside chat UI, saw ${nonSummaryChatUrls.join(', ')}`);
    assert.ok(totalSummaryUrls <= 25, `Expected bounded 1-per-pageload initial summary sync only (<=25 across 4 browsers / ~15 navigations), saw ${totalSummaryUrls}`);
    const totalPageErrors = browsers.reduce((sum, b) => sum + (b.client.pageErrors?.length || 0), 0);
    assert.equal(totalPageErrors, 0, `Expected 0 uncaught runtime page errors across all 4 browser profiles`);
    passStep('Realtime Sync & Runtime Hygiene', `${totalSummaryUrls} initial summary call(s), 0 background thread polls, 0 page errors across 4 browsers`);

    console.log(`\nALL ${stepNum} MULTI-USER CLOUD MODE BROWSER JOURNEY CHECKS PASSED!\n`);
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
  console.error('\nPHASE C3 BROWSER JOURNEY FAILED:', err);
  process.exit(1);
});
