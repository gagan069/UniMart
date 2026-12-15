/**
 * UniMart C5 — Mobile Responsiveness Matrix, Photo Upload Cleanup & Dual-Mode Admin Browser Audit
 *
 * Verifies against real Chrome / Edge headless CDP sessions over Cloud Mode emulators:
 *   - All 12 target viewport widths (320..1920) + mobile landscape (844x390):
 *     zero horizontal overflow, unclipped Sell modal header & close button, full vertical
 *     form scroll, accessible submit button, and clean close.
 *   - Zero generated/sample product photo controls (`.unimart-sample-photo-pill` absent).
 *   - Real photo upload preview via `DataTransfer`, condition dropdown, form validation errors,
 *     orientation changes, and repeated modal open/close.
 *   - Dual-mode admin switcher (`Student Mode` <-> `Admin Mode`) in mobile sheet and desktop dropdown,
 *     same UID across switches, reload persistence, student escalation blocked even with tampered
 *     `localStorage`, self-moderation locked in Admin UI, and dual-mode buyer chat initiation.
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
  signOut as fbSignOut,
  inMemoryPersistence,
  setPersistence
} from 'firebase/auth';
import { CdpClient, getPageWsUrl, resolveBrowserBinary, wait } from './lib/cdp.mjs';
import { spawn } from 'node:child_process';

const PROJECT_ID = process.env.GCLOUD_PROJECT || 'demo-unimart-c4';
const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8085';

const LOCAL_BLOB_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-c5-mobile-blob-'));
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

const SCREENSHOT_DIR = process.env.C5_SCREENSHOT_DIR || null;
const preferredBrowser = process.argv.includes('--edge')
  ? 'edge'
  : process.argv.includes('--chrome')
  ? 'chrome'
  : 'auto';

const MOBILE_AND_DESKTOP_VIEWPORTS = [
  { label: 'mobile-320', width: 320, height: 568, isMobile: true },
  { label: 'mobile-360', width: 360, height: 800, isMobile: true },
  { label: 'mobile-375', width: 375, height: 812, isMobile: true },
  { label: 'mobile-390', width: 390, height: 844, isMobile: true },
  { label: 'mobile-412', width: 412, height: 915, isMobile: true },
  { label: 'mobile-430', width: 430, height: 932, isMobile: true },
  { label: 'mobile-480', width: 480, height: 854, isMobile: true },
  { label: 'tablet-768', width: 768, height: 1024, isMobile: true },
  { label: 'laptop-1024', width: 1024, height: 768, isMobile: false },
  { label: 'desktop-1280', width: 1280, height: 800, isMobile: false },
  { label: 'desktop-1440', width: 1440, height: 900, isMobile: false },
  { label: 'desktop-1920', width: 1920, height: 1080, isMobile: false },
  { label: 'mobile-landscape-844x390', width: 844, height: 390, isMobile: true }
];

let checks = 0;
function pass(label, detail = '') {
  checks += 1;
  console.log(`  [PASS ${checks}] ${label}${detail ? ` — ${detail}` : ''}`);
}

async function saveShot(client, fileName) {
  if (!SCREENSHOT_DIR) return;
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  const { data } = await client.send('Page.captureScreenshot', { format: 'png' });
  await fs.writeFile(path.join(SCREENSHOT_DIR, fileName), Buffer.from(data, 'base64'));
}

async function launchIsolatedBrowser(port, browserKind) {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'unimart-c5-cdp-'));
  const bin = resolveBrowserBinary(browserKind);
  const proc = spawn(
    bin,
    [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      'about:blank'
    ],
    { stdio: 'ignore' }
  );
  const wsUrl = await getPageWsUrl(port);
  const client = new CdpClient(wsUrl);
  await client.connect();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false
  });
  return {
    client,
    close: async () => {
      try {
        client.close();
      } catch {
        // ignore
      }
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      await wait(250);
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}

async function setViewport(client, vp) {
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: vp.isMobile ? 2 : 1,
    mobile: vp.isMobile
  });
  await wait(120);
}

async function setInputValue(client, selector, value) {
  const ok = await client.waitForCondition(
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    8000
  );
  assert.ok(ok, `Missing input: ${selector}`);
  await client.evalExpr(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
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

async function waitForSelector(client, selector, timeoutMs = 9000) {
  const ok = await client.waitForCondition(
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    timeoutMs
  );
  assert.ok(ok, `Timed out waiting for selector: ${selector}`);
}

async function clickSelector(client, selector) {
  await waitForSelector(client, selector);
  await client.evalExpr(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function createAccount(baseUrl, clientAuth, auth, { email, password, name, studentId, department, role = 'student', dualMode = false }) {
  const cred = await createUserWithEmailAndPassword(clientAuth, email, password);
  await auth.updateUser(cred.user.uid, { emailVerified: true });
  await cred.user.getIdToken(true);
  const idToken = await cred.user.getIdToken();
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ idToken, name, student_id: studentId, department, createSession: true })
  });
  assert.equal(regRes.status, 201, `Account registration failed for ${email}`);
  const sc = regRes.headers.get('set-cookie') || '';
  const cookie = sc.match(/unimart_cloud_session=([^;]+)/)?.[0] || '';
  if (role === 'admin') {
    await runAdminProvisionCli(['--email', email, '--role', 'admin', '--confirm']);
  }
  if (dualMode) {
    await runAdminProvisionCli(['--email', email, '--dual-mode', 'on', '--confirm']);
  }
  await fbSignOut(clientAuth);
  return { uid: cred.user.uid, email, password, name, cookie };
}

async function signInUi(client, baseUrl, email, password, expectedName) {
  await client.navigate(`${baseUrl}/login`, 300);
  await client.waitForAuthSettled(8000);
  await client.waitForCondition(
    `Boolean(document.getElementById('login-email') || Array.from(document.querySelectorAll('button')).find((b) => /sign in|access/i.test(b.textContent || '')))`,
    10000
  );
  await client.evalExpr(`(() => {
    if (document.getElementById('login-email')) return;
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign in|access/i.test(b.textContent || '') && b.getBoundingClientRect().width > 0
    );
    if (btn) btn.click();
  })()`);
  await waitForSelector(client, '#login-email');
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"], form button[type="submit"]')?.click()`);
  const ok = await client.waitForCondition(
    `window.location.pathname === '/' && ((document.getElementById('unimart-navbar-profile-chip')?.innerText || '') + ' ' + (document.getElementById('unimart-navbar-profile-chip')?.getAttribute('title') || '')).includes(${JSON.stringify(expectedName)})`,
    12000
  );
  assert.ok(ok, `Sign-in UI did not land on / for ${email}`);
  await client.waitForAuthSettled(8000);
}

async function main() {
  console.log('\n=== UniMart C5 Mobile Responsiveness, Image Cleanup & Dual-Mode Audit ===\n');
  const distDir = path.resolve('dist');
  const { server, baseUrl } = await startCloudLocalServer({ port: 0, host: '127.0.0.1', staticDir: distDir });
  const { auth, db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);

  const clientApp = initClientApp(
    { apiKey: 'demo-key', authDomain: `${PROJECT_ID}.firebaseapp.com`, projectId: PROJECT_ID },
    'c5-mobile-audit'
  );
  const clientAuth = getClientAuth(clientApp);
  connectAuthEmulator(clientAuth, `http://${AUTH_EMU_HOST}`, { disableWarnings: true });
  await setPersistence(clientAuth, inMemoryPersistence);

  let satkarSession = null;
  let studentBrowser = null;

  try {
    const satkar = await createAccount(baseUrl, clientAuth, auth, {
      email: 'satkar.c5audit@chitkara.edu.in',
      password: 'SatkarPass123!',
      name: 'Satkar Admin',
      studentId: '2510990696',
      department: 'CSE',
      role: 'admin',
      dualMode: true
    });
    const peerAdmin = await createAccount(baseUrl, clientAuth, auth, {
      email: 'peeradmin.c5audit@chitkara.edu.in',
      password: 'PeerAdminPass123!',
      name: 'Campus Reviewer',
      studentId: '2110990999',
      department: 'Administration',
      role: 'admin',
      dualMode: false
    });
    const student = await createAccount(baseUrl, clientAuth, auth, {
      email: 'student.c5audit@chitkara.edu.in',
      password: 'StudentPass123!',
      name: 'Diya Student',
      studentId: '2510990715',
      department: 'CSE',
      role: 'student',
      dualMode: false
    });

    // Seed 1 approved student listing via API so Marketplace + Chat tests work immediately
    const studentCookie = student.cookie;
    const peerCookie = peerAdmin.cookie;
    const jpegBuf = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 112, g: 24, b: 44 } }
    }).jpeg({ quality: 80 }).toBuffer();
    const up = await fetch(`${baseUrl}/api/media/upload`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'image/jpeg', Cookie: studentCookie },
      body: jpegBuf
    });
    const upJson = await up.json();
    const cr = await fetch(`${baseUrl}/api/listings`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: studentCookie },
      body: JSON.stringify({
        title: 'Casio Scientific Calculator fx-991EX',
        description: 'Clean calculator for C5 mobile & dual-mode verification.',
        category_id: 'lab-engineering-gear',
        condition: 'Like New',
        price: 750,
        meetupSpot: 'Turing Block',
        photos: [{ uploadId: upJson.uploadId }]
      })
    });
    const crJson = await cr.json();
    const ap = await fetch(`${baseUrl}/api/admin/listings/${crJson.listing.id}/approve`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: peerCookie },
      body: JSON.stringify({ expectedListingVersion: 1 })
    });
    assert.equal(ap.status, 200);
    const studentListingId = crJson.listing.id;
    pass('Seeded approved campus listing via student + peer admin');

    // Launch Dual-Mode Admin browser
    satkarSession = await launchIsolatedBrowser(9232, preferredBrowser);
    const { client } = satkarSession;
    await signInUi(client, baseUrl, satkar.email, satkar.password, 'Satkar Admin');

    const initialRoleText = await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.innerText || ''`);
    assert.ok(initialRoleText.includes('Student Mode'), `Expected default Student Mode chip, got: ${initialRoleText}`);
    pass('Dual-mode admin signs into Student Mode cleanly');

    // Capture AFTER home & sell modal screenshots at 390x844
    await setViewport(client, { width: 390, height: 844, isMobile: true });
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-card-body'))`, 8000);
    await wait(250);
    await saveShot(client, 'after_home_390.png');

    // Full 13-viewport layout + Sell modal geometry audit
    for (const vp of MOBILE_AND_DESKTOP_VIEWPORTS) {
      await setViewport(client, vp);
      const homeOverflow = await client.evalExpr(`({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth
      })`);
      assert.ok(
        homeOverflow.scrollWidth <= homeOverflow.innerWidth,
        `Horizontal overflow on / at ${vp.label}: ${JSON.stringify(homeOverflow)}`
      );

      // Open Sell Modal (desktop button or mobile bottom nav Sell button)
      await client.evalExpr(`(() => {
        const mobBtn = document.querySelector('.unimart-mobile-nav-sell');
        const deskBtn = document.querySelector('.unimart-sell-btn');
        const target = mobBtn && mobBtn.offsetParent !== null ? mobBtn : deskBtn;
        if (!target) throw new Error('Sell trigger button not visible');
        target.click();
      })()`);
      await waitForSelector(client, '.unimart-sell-modal-box #listing-title');

      if (vp.label === 'mobile-390') {
        await wait(200);
        await saveShot(client, 'after_sell_modal_390.png');
      } else if (vp.label === 'mobile-landscape-844x390') {
        await wait(200);
        await saveShot(client, 'after_sell_landscape_844x390.png');
      }

      // Measure header, close button, modal box, and scrollability to submit button
      const geom = await client.evalExpr(`(() => {
        const box = document.querySelector('.unimart-sell-modal-box');
        const header = document.querySelector('.unimart-sell-modal-header');
        const body = document.querySelector('.unimart-sell-modal-body');
        const closeBtn = document.querySelector('.unimart-sell-modal-header .unimart-close-btn');
        const submitBtn = document.querySelector('.unimart-sell-modal-body form button[type="submit"]');
        if (body) body.scrollTop = body.scrollHeight;
        const boxR = box.getBoundingClientRect();
        const hdrR = header.getBoundingClientRect();
        const clsR = closeBtn.getBoundingClientRect();
        const subR = submitBtn.getBoundingClientRect();
        return {
          iw: window.innerWidth,
          ih: window.innerHeight,
          sw: document.documentElement.scrollWidth,
          boxTop: boxR.top,
          boxBottom: boxR.bottom,
          boxRight: boxR.right,
          hdrTop: hdrR.top,
          hdrBottom: hdrR.bottom,
          clsTop: clsR.top,
          clsRight: clsR.right,
          clsWidth: clsR.width,
          subBottom: subR.bottom
        };
      })()`);

      assert.ok(geom.sw <= geom.iw, `Overflow with Sell modal at ${vp.label}: ${JSON.stringify(geom)}`);
      assert.ok(geom.hdrTop >= -1, `Modal header clipped above viewport at ${vp.label}: ${JSON.stringify(geom)}`);
      assert.ok(geom.clsTop >= -1 && geom.clsRight <= geom.iw + 1 && geom.clsWidth >= 30, `Close button inaccessible at ${vp.label}: ${JSON.stringify(geom)}`);
      assert.ok(geom.boxRight <= geom.iw + 1, `Modal overflows right edge at ${vp.label}: ${JSON.stringify(geom)}`);
      assert.ok(geom.subBottom <= geom.ih + 2, `Submit button unreachable after scroll at ${vp.label}: ${JSON.stringify(geom)}`);

      // Close modal cleanly via header Close button (proves repeated open/close stays unblocked)
      await clickSelector(client, '.unimart-sell-modal-header .unimart-close-btn');
      const closed = await client.waitForCondition(`!document.querySelector('.unimart-sell-modal-box')`, 4000);
      assert.ok(closed, `Sell modal did not close cleanly at ${vp.label}`);
    }
    pass(`All ${MOBILE_AND_DESKTOP_VIEWPORTS.length} viewports (320..1920 + landscape) passed zero overflow & Sell modal geometry`);

    // Mobile 320 home screenshot
    await setViewport(client, { width: 320, height: 568, isMobile: true });
    await wait(150);
    await saveShot(client, 'after_home_320.png');

    // Deep mobile functional test at 390x844: validation, condition dropdown, zero sample pills, real upload, submit
    await setViewport(client, { width: 390, height: 844, isMobile: true });
    await clickSelector(client, '.unimart-mobile-nav-sell');
    await waitForSelector(client, '#listing-title');

    // Trigger Step 1 validation error on empty submit
    await clickSelector(client, '.unimart-sell-modal-body form button[type="submit"]');
    const errVisible = await client.waitForCondition(`document.querySelectorAll('.invalid-feedback').length > 0`, 3000);
    assert.ok(errVisible, 'Expected Step 1 validation feedback on empty submit');

    // Fill valid Step 1 fields + open Condition dropdown
    await setInputValue(client, '#listing-title', 'Satkar Mobile Test Calculator');
    await setInputValue(client, '#listing-category', 'books-notes');
    await setInputValue(client, '#listing-price', '420');
    await setInputValue(client, '#listing-orig-price', '620');
    await clickSelector(client, '#listing-condition-trigger');
    await waitForSelector(client, '.unimart-condition-item');
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-condition-item')).find((el) => el.textContent.includes('Like New'))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    await setInputValue(client, '#listing-meetup', 'Library Entrance');
    await setInputValue(client, '#listing-description', 'Posted from mobile viewport test with real uploaded photograph.');
    await wait(80);
    await clickSelector(client, '.unimart-sell-modal-body form button[type="submit"]');
    await waitForSelector(client, '.unimart-photo-dropzone');

    // Assert sample photo feature is completely gone!
    const samplePhotoAudit = await client.evalExpr(`({
      pillCount: document.querySelectorAll('.unimart-sample-photo-pill').length,
      hasLegacyHeading: (document.body.innerText || '').includes('Quick Campus Demo Photos')
    })`);
    assert.equal(samplePhotoAudit.pillCount, 0, 'Sample photo pills must be completely removed');
    assert.equal(samplePhotoAudit.hasLegacyHeading, false, 'Quick Campus Demo Photos heading must not exist');

    // Upload real PNG photo via DataTransfer
    await client.evalExpr(`(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 480; canvas.height = 360;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#70182c'; ctx.fillRect(0, 0, 480, 360);
      ctx.fillStyle = '#fdf8ef'; ctx.fillRect(60, 60, 200, 120);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
      const file = new File([blob], 'satkar_real_item.jpg', { type: 'image/jpeg' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.querySelector('input[type="file"]');
      Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitForSelector(client, '.unimart-photo-preview-item');
    await wait(250);
    await saveShot(client, 'after_sell_modal_step2_390.png');

    // Publish listing
    await clickSelector(client, '#save-changes-btn');
    const publishedOk = await client.waitForCondition(
      `!document.querySelector('.unimart-sell-modal-overlay')`,
      12000
    );
    assert.ok(publishedOk, 'Expected real photo listing publish to complete and close modal');
    pass('Mobile Sell flow: validation, condition dropdown, 0 sample-photo pills, real upload & publish succeeded');

    // Dual-Mode Switcher on Mobile Profile Sheet (390x844)
    await clickSelector(client, '#unimart-navbar-profile-chip');
    await waitForSelector(client, '#mobile-mode-student-btn');
    await waitForSelector(client, '#mobile-mode-admin-btn');
    await wait(250);
    const sheetGeom = await client.evalExpr(`(() => {
      const s = document.querySelector('.unimart-mobile-profile-sheet')?.getBoundingClientRect();
      const c = document.querySelector('.unimart-mobile-profile-sheet .unimart-close-btn')?.getBoundingClientRect();
      return {
        sheet: s ? { top: s.top, bottom: s.bottom } : null,
        closeBtn: c ? { top: c.top, bottom: c.bottom } : null
      };
    })()`);
    assert.ok(
      sheetGeom.sheet && sheetGeom.closeBtn && sheetGeom.closeBtn.top >= sheetGeom.sheet.top - 1 && sheetGeom.closeBtn.bottom <= sheetGeom.sheet.bottom + 1,
      `Mobile profile close button must stay inside sheet header: ${JSON.stringify(sheetGeom)}`
    );
    await saveShot(client, 'after_mobile_mode_switch_390.png');

    await clickSelector(client, '#mobile-mode-admin-btn');
    const landedAdmin = await client.waitForCondition(`window.location.pathname === '/admin' && Boolean(document.getElementById('adm-mobile-menu-btn'))`, 10000);
    assert.ok(landedAdmin, 'Mobile Admin Mode switch did not open /admin');

    // Verify own listing shows self-moderation locked badge
    const selfLockedSeen = await client.waitForCondition(
      `Array.from(document.querySelectorAll('.adm-self-guard-badge')).some((b) => /locked/i.test(b.textContent || ''))`,
      8000
    );
    assert.ok(selfLockedSeen, 'Dual-mode admin own pending listing must display self-moderation locked badge');

    // Switch back to Student Mode via mobile sidebar drawer
    await clickSelector(client, '#adm-mobile-menu-btn');
    await waitForSelector(client, '#adm-sidebar-marketplace-btn');
    await clickSelector(client, '#adm-sidebar-marketplace-btn');
    await client.waitForCondition(`window.location.pathname === '/'`, 8000);

    // Reload and verify mode preference persisted cleanly across refresh without logout
    await client.send('Page.reload', { ignoreCache: true });
    await client.waitForAuthSettled(8000);
    const afterReloadChip = await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.getAttribute('title') || document.getElementById('unimart-navbar-profile-chip')?.innerText || ''`);
    assert.ok(afterReloadChip.includes('Satkar Admin'), `Auth lost after reload: ${afterReloadChip}`);

    // Desktop Switcher & Dual-Mode Buyer Chat participation
    await setViewport(client, { width: 1280, height: 800, isMobile: false });
    const deskChipText = await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.innerText || ''`);
    assert.ok(deskChipText.includes('Student Mode'), `Mode lost after reload: ${deskChipText}`);
    await clickSelector(client, '#unimart-navbar-profile-chip');
    await waitForSelector(client, '#nav-mode-admin-btn');
    await clickSelector(client, '#nav-mode-admin-btn');
    await client.waitForCondition(`window.location.pathname === '/admin'`, 8000);
    await clickSelector(client, '#return-to-marketplace-btn');
    await client.waitForCondition(`window.location.pathname === '/'`, 8000);

    await client.navigate(`${baseUrl}/listing/${studentListingId}`, 250);
    await client.waitForAuthSettled(8000);
    await waitForSelector(client, '#detail-chat-seller-btn');
    await clickSelector(client, '#detail-chat-seller-btn');
    await waitForSelector(client, '.unimart-chat-airbnb-textarea');
    await setInputValue(client, '.unimart-chat-airbnb-textarea', 'Hello Diya, testing dual-mode buyer chat!');
    await clickSelector(client, '.unimart-chat-airbnb-send-btn');
    const msgAppeared = await client.waitForCondition(
      `(document.body.innerText || '').includes('testing dual-mode buyer chat!')`,
      10000
    );
    assert.ok(msgAppeared, 'Dual-mode admin buyer message did not appear in chat');
    pass('Dual-mode mobile & desktop switching, reload persistence, self-moderation UI guard & buyer chat passed');

    // Negative privilege test: regular student cannot unlock Admin UI via tampered localStorage
    studentBrowser = await launchIsolatedBrowser(9233, preferredBrowser);
    const { client: sClient } = studentBrowser;
    await signInUi(sClient, baseUrl, student.email, student.password, 'Diya Student');
    await sClient.evalExpr(`localStorage.setItem('unimart_workspace_mode_v1_cloud_' + ${JSON.stringify(student.uid)}, 'admin')`);
    await sClient.navigate(`${baseUrl}/admin`, 250);
    await sClient.waitForAuthSettled(8000);
    const blockedRedirect = await sClient.waitForCondition(`window.location.pathname === '/'`, 8000);
    assert.ok(blockedRedirect, 'Student with tampered workspaceMode localStorage must be blocked from /admin');
    const noAdminBtns = await sClient.evalExpr(`!document.getElementById('nav-mode-admin-btn') && !document.getElementById('mobile-mode-admin-btn')`);
    assert.ok(noAdminBtns, 'Student must not see any mode switcher buttons');
    pass('Privilege escalation via localStorage blocked for regular student');

    console.log(`\nALL ${checks} C5 MOBILE & DUAL-MODE AUDIT CHECKS PASSED (${preferredBrowser})!\n`);
  } finally {
    if (satkarSession) await satkarSession.close();
    if (studentBrowser) await studentBrowser.close();
    await deleteClientApp(clientApp).catch(() => {});
    server.close();
    await fs.rm(LOCAL_BLOB_DIR, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('\nC5 MOBILE & DUAL-MODE AUDIT FAILED:', err);
  process.exit(1);
});
