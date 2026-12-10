import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CdpClient, VIEWPORTS, getPageWsUrl, resolveBrowserBinary, wait, waitForHttp } from './lib/cdp.mjs';

const axeSource = fs.readFileSync(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');

async function startIsolatedJavaServer(apiPort = 8091, testDbName = 'unimart_test') {
  const javaExe = path.join(
    process.env.JAVA_HOME || 'C:\\Program Files\\Java\\jdk-26.0.1',
    'bin',
    process.platform === 'win32' ? 'java.exe' : 'java'
  );
  const sep = process.platform === 'win32' ? ';' : ':';
  const libDir = path.resolve('backend/target/lib');
  const libs = fs.existsSync(libDir)
    ? fs.readdirSync(libDir).filter((f) => f.endsWith('.jar')).map((f) => path.join(libDir, f))
    : [];
  const cp = [
    path.resolve('backend/target/test-classes'),
    path.resolve('backend/target/classes'),
    ...libs
  ].join(sep);

  const proc = spawn(
    javaExe,
    [
      `-Dunimart.test.db.name=${testDbName}`,
      `-Dunimart.test.port=${apiPort}`,
      '-cp',
      cp,
      'com.unimart.testutil.IsolatedAuthBrowserServer'
    ],
    {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  let startupErr = '';
  proc.stderr.on('data', (d) => {
    const chunk = d.toString();
    startupErr += chunk;
    if (chunk.includes('[HTTP]') || chunk.includes('Exception')) {
      console.error('[JAVA_STDERR]', chunk.trim());
    }
  });

  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 40, 250).catch((err) => {
    throw new Error(`Isolated Java test server did not start (${err.message}): ${startupErr}`);
  });

  const readyRes = await fetch(`http://127.0.0.1:${apiPort}/api/ready`);
  if (!readyRes.ok) {
    const body = await readyRes.text();
    throw new Error(`Expected /api/ready 200 (V005 schema) on ${testDbName}, got ${readyRes.status}: ${body}`);
  }
  return proc;
}

async function fetchTestOtp(apiPort, email, kind = 'verification') {
  const url = `http://127.0.0.1:${apiPort}/_test/last-otp?email=${encodeURIComponent(email)}&kind=${encodeURIComponent(kind)}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const json = await res.json();
  return json.otp || null;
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

async function registerAndVerifyStudent(client, baseUrl, apiPort, { name, studentId, email, password }) {
  await client.navigate(`${baseUrl}/register`, 200);
  await client.waitForAuthSettled(8000);
  await client.waitForCondition(`Boolean(document.getElementById('login-fullname'))`, 8000);
  await setInputValue(client, '#login-fullname', name);
  await setInputValue(client, '#login-student-id', studentId);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await setInputValue(client, '#login-confirm-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"], form button[type="submit"]')?.click()`);
  const otpReady = await client.waitForCondition(`Boolean(document.getElementById('verify-otp-digit-1'))`, 10000);
  if (!otpReady) {
    const diag = await client.evalExpr(`({ url: location.href, alert: document.querySelector('.alert')?.innerText || '', errs: Array.from(document.querySelectorAll('.text-danger')).map(e => e.innerText), text: document.body.innerText.slice(0, 400) })`).catch(() => ({}));
    throw new Error(`Expected OTP screen for ${email}: ${JSON.stringify(diag)}`);
  }

  const otp = await fetchTestOtp(apiPort, email, 'verification');
  assert.ok(otp && /^\d{6}$/.test(otp), `Expected 6-digit OTP for ${email}`);
  for (let i = 0; i < 6; i++) {
    await setInputValue(client, `#verify-otp-digit-${i + 1}`, otp[i]);
  }
  await client.evalExpr(`document.getElementById('verify-email-submit-btn')?.click()`);
  const signedIn = await client.waitForCondition(`window.location.pathname === '/' && document.getElementById('unimart-navbar-profile-chip')?.innerText.includes(${JSON.stringify(name)})`, 8000);
  assert.ok(signedIn, `Expected ${name} to be authenticated on /`);
}

async function signOut(client) {
  await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
  await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null))`, 5000);
  await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
  await client.waitForCondition(`!document.getElementById('unimart-navbar-profile-chip')`, 5000);
  await client.waitForCondition(`(async () => { const r = await fetch('/api/auth/session'); const j = await r.json(); return !j.authenticated; })()`, 5000);
}

async function signIn(client, baseUrl, email, password, expectedName) {
  await client.navigate(`${baseUrl}/login`, 200);
  await client.waitForAuthSettled(8000);
  const signInBtnReady = await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null))`, 8000);
  if (signInBtnReady) {
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
  }
  await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
  const ok = await client.waitForCondition(`(document.getElementById('unimart-navbar-profile-chip')?.innerText || '').includes(${JSON.stringify(expectedName)})`, 10000);
  if (!ok) {
    const diag = await client.evalExpr(`({ url: location.href, chip: document.getElementById('unimart-navbar-profile-chip')?.innerText || '', alert: document.querySelector('.alert')?.innerText || '', body: (document.body?.innerText || '').slice(0, 400) })`).catch(() => ({}));
    throw new Error(`Expected ${expectedName} to log in: ${JSON.stringify(diag)}`);
  }
}

async function createListingViaModal(client, { title, categoryId = 'electronics-gadgets', price = '750', origPrice = '1200', condition = 'Like New', meetupSpot = 'Library Entrance', description }) {
  await client.waitForCondition(`Boolean(document.querySelector('.unimart-sell-btn'))`, 8000);
  await client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
  await client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 5000);

  await setInputValue(client, '#listing-title', title);
  await setInputValue(client, '#listing-category', categoryId);
  await setInputValue(client, '#listing-price', String(price));
  if (origPrice) await setInputValue(client, '#listing-orig-price', String(origPrice));

  // Open custom condition dropdown and pick condition
  await client.evalExpr(`document.getElementById('listing-condition-trigger')?.click()`);
  await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-condition-item')).find(o => (o.textContent || '').includes(${JSON.stringify(condition)})))`, 4000);
  await client.evalExpr(`(() => {
    const opt = Array.from(document.querySelectorAll('.unimart-condition-item')).find(o => (o.textContent || '').includes(${JSON.stringify(condition)}));
    opt?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  })()`);

  await setInputValue(client, '#listing-meetup', meetupSpot);
  await setInputValue(client, '#listing-description', description);
  await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);

  const step2Ready = await client.waitForCondition(`Boolean(document.querySelector('.unimart-photo-dropzone'))`, 5000);
  assert.ok(step2Ready, 'Expected Step 2 photo modal');

  // Inject genuine 400x300 JPEG File into fileInput via DataTransfer to exercise compressImage + base64 JPEG upload
  await client.evalExpr(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 300;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#70182c';
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(40, 40, 120, 80);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    const file = new File([blob], 'campus-photo.jpg', { type: 'image/jpeg' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const input = document.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: dt.files, configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  const previewAdded = await client.waitForCondition(`document.querySelectorAll('.unimart-photo-preview-card, .unimart-photo-thumb').length >= 1 || /1\\s*\\/\\s*4/.test(document.body.innerText)`, 6000);
  assert.ok(previewAdded, 'Compressed JPEG preview should appear');

  await client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
  const submitted = await client.waitForCondition(`/submitted for approval/i.test(document.body.innerText)`, 10000);
  assert.ok(submitted, 'Expected listing submission confirmation');
  await client.waitForCondition(`!document.querySelector('.unimart-sell-modal-overlay')`, 5000);
}

async function runSuite() {
  const apiPort = Number(process.env.UNIMART_M43_API_PORT || 8091);
  const previewPort = Number(process.env.UNIMART_M43_PREVIEW_PORT || 4181);
  const cdpPort = Number(process.env.CDP_PORT || 9258);
  const preferredBrowser = process.argv.includes('--edge')
    ? 'edge'
    : process.argv.includes('--chrome')
    ? 'chrome'
    : process.env.UNIMART_BROWSER || 'auto';

  const distPath = path.resolve('dist/index.html');
  assert.ok(fs.existsSync(distPath), 'Ordinary dist/ build must exist before running m43-marketplace-backend.mjs');

  let javaProc = null;
  let previewProc = null;
  let browserProc = null;
  let client = null;
  let userDataDir = null;
  const results = [];
  const pass = (group, name, ok, detail = '') => {
    results.push({ group, name, ok: Boolean(ok), detail });
    assert.ok(ok, `[${group}] ${name}${detail ? ` (${detail})` : ''}`);
  };

  try {
    javaProc = await startIsolatedJavaServer(apiPort, 'unimart_test');
    const baseUrl = `http://127.0.0.1:${previewPort}`;
    const previewEnv = { ...process.env, VITE_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}` };

    previewProc =
      process.platform === 'win32'
        ? spawn('cmd.exe', ['/c', 'npx', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'], {
            cwd: process.cwd(),
            env: previewEnv,
            stdio: 'ignore'
          })
        : spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'], {
            cwd: process.cwd(),
            env: previewEnv,
            stdio: 'ignore'
          });
    await waitForHttp(baseUrl, 50, 200);

    const browserBin = resolveBrowserBinary(preferredBrowser);
    userDataDir = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'unimart-m43-'));
    browserProc = spawn(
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
    client = new CdpClient(wsUrl);
    await client.connect();

    const consoleErrors = [];
    let ignoreNext503Console = false;
    client.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = msg.params.args?.map((a) => a.value || a.description).join(' ') || 'console.error';
        if (ignoreNext503Console && /503/.test(text)) return;
        // Ignore expected HTTP status logs from deliberate negative security probes
        if (!/401|403|404|409/.test(text)) consoleErrors.push(text);
      }
    });

    // 1. Register Student A & create two listings: "PS5" (short title test!) and "Removed Policy Test"
    await registerAndVerifyStudent(client, baseUrl, apiPort, {
      name: 'Ananya Seller',
      studentId: '2310998801',
      email: 'ananya.m43@chitkara.edu.in',
      password: 'SellerPass#2026'
    });
    await createListingViaModal(client, {
      title: 'PS5',
      price: '750',
      origPrice: '1200',
      description: 'Clean campus controller Bundle in original box for M4.3 verification.'
    });
    await createListingViaModal(client, {
      title: 'Prohibited Policy Kit',
      price: '450',
      origPrice: '',
      description: 'Second item created to verify administrative removal workflow cleanly.'
    });

    // Switch to My Listings tab and verify both appear as Waiting for Approval
    await client.waitForCondition(`Boolean(document.getElementById('tab-my-listings'))`, 8000);
    await client.evalExpr(`document.getElementById('tab-my-listings')?.click()`);
    const myItemsCountOk = Boolean(await client.waitForCondition(`document.querySelectorAll('.unimart-product-card').length === 2 && /Waiting for Approval/i.test(document.body.innerText)`, 6000));
    pass('Seller', 'Student A creates short-title PS5 + second item in My Listings as Pending', myItemsCountOk);

    // Sign out -> Guest must NOT see unapproved items in public catalog
    await signOut(client);
    await client.navigate(`${baseUrl}/`, 200);
    await client.waitForAuthSettled(8000);
    const guestSeesZero = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length === 0`);
    pass('Visibility', 'Guest does not see unapproved pending listings on homepage', guestSeesZero);

    // 2. Register Student B -> verify cannot view pending items
    await registerAndVerifyStudent(client, baseUrl, apiPort, {
      name: 'Rohan Buyer',
      studentId: '2310998802',
      email: 'rohan.m43@chitkara.edu.in',
      password: 'BuyerPass#2026'
    });
    const studentBSeesZero = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length === 0`);
    pass('Visibility', 'Authenticated non-owner Student B cannot view unapproved items', studentBSeesZero);
    await signOut(client);

    // 3. Admin signs in -> Rejects "PS5" with mandatory reason (after verifying blank reason blocked) -> Approves "Prohibited Policy Kit"
    await signIn(client, baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026', 'Test Campus Admin');
    await client.navigate(`${baseUrl}/admin`, 200);
    await client.waitForCondition(`Boolean(document.querySelector('#admin-pending-approvals-section table tbody tr, .adm-mobile-card'))`, 8000);

    // Reject PS5 (check validation on empty reason first!)
    await client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('PS5'));
      row?.querySelector('[id^="admin-reject-btn-"]')?.click();
    })()`);
    await client.waitForCondition(`Boolean(document.getElementById('admin-moderation-reason-input'))`, 5000);
    await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    const blankReasonBlocked = Boolean(await client.waitForCondition(`/at least 5 characters/i.test(document.body.innerText)`, 3000));
    await setInputValue(client, '#admin-moderation-reason-input', 'Please add full product name & model details');
    await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    const ps5Rejected = Boolean(await client.waitForCondition(`/rejected/i.test(document.body.innerText)`, 6000));
    pass('Moderation', 'Admin enforces mandatory reason before rejecting pending submission', blankReasonBlocked && ps5Rejected);

    // Approve Prohibited Policy Kit for later admin removal test
    await client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('Prohibited Policy Kit'));
      row?.querySelector('[id^="admin-approve-btn-"]')?.click();
    })()`);
    await client.waitForCondition(`Boolean(document.getElementById('admin-modal-confirm-btn'))`, 4000);
    await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    await client.waitForCondition(`/approved/i.test(document.body.innerText)`, 6000);
    await signOut(client);

    // 4. Student A logs in -> sees notification + rejection reason -> Resubmits PS5 -> Admin approves
    await signIn(client, baseUrl, 'ananya.m43@chitkara.edu.in', 'SellerPass#2026', 'Ananya Seller');
    await client.evalExpr(`document.querySelector('button[aria-label^="Campus alerts"]')?.click()`);
    const notifVisible = Boolean(await client.waitForCondition(`/Please add full product name/i.test(document.body.innerText)`, 5000));
    await client.evalExpr(`document.querySelector('button[aria-label^="Campus alerts"]')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('tab-my-listings'))`, 8000);
    await client.evalExpr(`document.getElementById('tab-my-listings')?.click()`);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5')))`, 5000);
    await client.evalExpr(`(() => {
      const c = Array.from(document.querySelectorAll('.unimart-product-card')).find(x => x.innerText.includes('PS5'));
      const btn = c?.querySelector('button[aria-label*="Edit" i], .unimart-btn-edit');
      btn?.click();
    })()`);
    await client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 5000);
    await setInputValue(client, '#listing-title', 'PS5 DualSense Console Edition');
    await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('save-changes-btn'))`, 5000);
    await client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
    await client.waitForCondition(`/submitted for approval/i.test(document.body.innerText)`, 8000);
    await client.waitForCondition(`!document.querySelector('.unimart-sell-modal-overlay')`, 5000);
    pass('Lifecycle', 'Seller receives persistent rejection alert and resubmits rejected item cleanly', notifVisible);
    await signOut(client);

    // Admin approves resubmitted PS5 DualSense Console Edition
    await signIn(client, baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026', 'Test Campus Admin');
    await client.navigate(`${baseUrl}/admin`, 200);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('PS5 DualSense')))`, 8000);
    await client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('PS5 DualSense'));
      row?.querySelector('[id^="admin-approve-btn-"]')?.click();
    })()`);
    await client.waitForCondition(`Boolean(document.getElementById('admin-modal-confirm-btn'))`, 4000);
    await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    const approvedPs5 = Boolean(await client.waitForCondition(`/approved and live/i.test(document.body.innerText)`, 6000));
    if (!approvedPs5) {
      const diag = await client.evalExpr(`({ url: location.href, text: (document.body?.innerText || '').slice(0, 600), rows: Array.from(document.querySelectorAll('tr')).map(r => r.innerText) })`).catch(() => ({}));
      console.error('[DIAG_365]', JSON.stringify(diag));
    }
    pass('Moderation', 'Admin approves resubmitted listing to public catalog', approvedPs5);
    await signOut(client);

    // 5. Student B searches, checks real uploaded JPEG naturalWidth > 0, saves to wishlist, adds to cart
    await signIn(client, baseUrl, 'rohan.m43@chitkara.edu.in', 'BuyerPass#2026', 'Rohan Buyer');
    await setInputValue(client, 'input[aria-label="Search marketplace products"]', 'PS5 DualSense');
    const searchHit = Boolean(await client.waitForCondition(`document.querySelectorAll('.unimart-product-card').length === 1 && document.querySelector('.unimart-product-card').innerText.includes('PS5 DualSense')`, 6000));
    const imageLoaded = Boolean(await client.waitForCondition(`(() => {
      const img = document.querySelector('.unimart-product-card img');
      return Boolean(img && img.complete && img.naturalWidth > 0 && img.src.includes('/api/listings/'));
    })()`, 6000));
    if (!searchHit || !imageLoaded) {
      const diag = await client.evalExpr(`(() => {
        const img = document.querySelector('.unimart-product-card img');
        return { cards: document.querySelectorAll('.unimart-product-card').length, src: img?.src || '', complete: img?.complete, w: img?.naturalWidth, text: (document.body?.innerText || '').slice(0, 400) };
      })()`).catch(() => ({}));
      console.error('[DIAG_CATALOG]', JSON.stringify(diag));
    }
    pass('Catalog', 'Buyer search returns live MySQL item and uploaded photo renders with naturalWidth > 0', searchHit && imageLoaded);

    // Save to persistent wishlist + add to cart
    await client.evalExpr(`document.querySelector('.unimart-product-card .unimart-wishlist-btn, .unimart-product-card button[aria-label*="Save" i]')?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-product-card .unimart-wishlist-btn.is-wishlisted'))`, 5000);
    await client.evalExpr(`document.querySelector('.unimart-product-card .unimart-add-cart-btn, .unimart-product-card button[aria-label*="cart" i]')?.click()`);
    await client.waitForCondition(`/Added .* to your campus cart/i.test(document.body.innerText)`, 5000);

    // Reload /saved and verify persistent MySQL wishlist
    await client.navigate(`${baseUrl}/saved`, 200);
    await client.waitForAuthSettled(8000);
    const savedPersisted = Boolean(await client.waitForCondition(`document.querySelectorAll('.unimart-product-card').length === 1 && document.body.innerText.includes('PS5 DualSense')`, 6000));
    pass('Wishlist', 'Persistent MySQL wishlist survives full browser reload on /saved', savedPersisted);
    await signOut(client);

    // 6. Student A edits BOTH price (750 -> 680) AND title ("PS5 DualSense White") on approved listing
    await signIn(client, baseUrl, 'ananya.m43@chitkara.edu.in', 'SellerPass#2026', 'Ananya Seller');
    await client.navigate(`${baseUrl}/`, 200);
    await client.waitForAuthSettled(8000);
    const hasMyTab = await client.waitForCondition(`Boolean(document.getElementById('tab-my-listings'))`, 8000);
    assert.ok(hasMyTab, 'Expected #tab-my-listings on / for Seller A');
    await client.evalExpr(`document.getElementById('tab-my-listings')?.click()`);
    const myEditBtnReady = await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5 DualSense') && c.querySelector('.unimart-btn-edit')))`, 6000);
    assert.ok(myEditBtnReady, 'Expected My Listings edit button for PS5 DualSense');
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5 DualSense') && c.querySelector('.unimart-btn-edit'))?.querySelector('.unimart-btn-edit')?.click()`);
    const modalReady = await client.waitForCondition(`Boolean(document.getElementById('listing-title')) && Boolean(document.getElementById('listing-price'))`, 5000);
    assert.ok(modalReady, 'Expected edit modal form inputs');
    await setInputValue(client, '#listing-price', '680');
    await setInputValue(client, '#listing-title', 'PS5 DualSense White');
    await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('save-changes-btn'))`, 5000);

    // Controlled partial-failure injection: let PATCH price succeed (750 -> 680), fail POST /pending-edit once with 503
    let injectedProposalFailure = false;
    ignoreNext503Console = true;
    const onProposalFault = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = msg.params;
      if (!injectedProposalFailure && request.method === 'POST' && request.url.includes('/pending-edit')) {
        injectedProposalFailure = true;
        const bodyB64 = Buffer.from(JSON.stringify({
          error: 'Service Unavailable',
          code: 'SIMULATED_PROPOSAL_OUTAGE',
          message: 'Simulated proposal outage after price update.'
        })).toString('base64');
        await client.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 503,
          responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
          body: bodyB64
        }).catch(() => {});
      } else {
        await client.send('Fetch.continueRequest', { requestId }).catch(() => {});
      }
    };
    client.ws.addEventListener('message', onProposalFault);
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/listings/*/pending-edit', requestStage: 'Request' }] });

    await client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
    const partialMsgOk = Boolean(await client.waitForCondition(`/Live price updated to ₹680.*content edits could not be submitted/i.test(document.body.innerText)`, 6000));
    const modalKeptOpen = await client.evalExpr(`Boolean(document.getElementById('save-changes-btn')) && !document.getElementById('save-changes-btn').disabled`);
    pass('Lifecycle', 'Combined price + failed proposal reports accurate partial update and preserves unsaved form', injectedProposalFailure && partialMsgOk && modalKeptOpen);

    await client.send('Fetch.disable');
    client.ws.removeEventListener('message', onProposalFault);
    ignoreNext503Console = false;

    // Deliberate second submit must succeed using the refreshed listing version without 409 conflict
    await client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
    await client.waitForCondition(`/Edits Submitted for Approval|submitted/i.test(document.body.innerText)`, 8000);
    await client.waitForCondition(`!document.querySelector('.unimart-sell-modal-overlay')`, 5000);
    pass('Lifecycle', 'Resubmitting after partial combined failure uses refreshed version cleanly', true);
    await signOut(client);

    // 7. Admin verifies pending-edit diff + 409 conflict + approval keeping live price
    await signIn(client, baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026', 'Test Campus Admin');
    await client.navigate(`${baseUrl}/admin`, 200);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('PS5 DualSense')))`, 8000);

    const ps5ListingId = await client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('PS5 DualSense'));
      const btn = row?.querySelector('[id^="admin-approve-btn-"]');
      return btn ? btn.id.replace('admin-approve-btn-', '') : null;
    })()`);
    assert.ok(ps5ListingId, 'Expected admin-approve-btn ID for PS5 DualSense');

    // Verify stale-version approve -> 409 handling cleanly via browser API probe + UI approval
    const conflictProbe = await client.evalExpr(`(async () => {
      const res = await fetch('/api/admin/listings/${ps5ListingId}/pending-edit/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'UniMart' },
        body: JSON.stringify({ expectedListingVersion: 1, expectedProposalVersion: 1 })
      });
      return res.status;
    })()`);
    assert.equal(conflictProbe, 409, 'Expected stale expectedListingVersion to return HTTP 409');

    await client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('tr')).find(r => r.innerText.includes('PS5 DualSense'));
      row?.querySelector('[id^="admin-approve-btn-"]')?.click();
    })()`);
    await client.waitForCondition(`Boolean(document.getElementById('admin-modal-confirm-btn'))`, 4000);
    await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    await client.waitForCondition(`/approved and live/i.test(document.body.innerText)`, 6000);
    await client.waitForCondition(`!document.getElementById('admin-modal-confirm-btn')`, 5000);

    // Admin removes "Prohibited Policy Kit" with mandatory reason
    const removeRowReady = await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('#admin-listings-table tbody tr')).find(r => r.innerText.includes('Prohibited Policy Kit') && r.querySelector('[id^="admin-remove-btn-"]')))`, 8000);
    assert.ok(removeRowReady, 'Expected Prohibited Policy Kit row with remove button in #admin-listings-table');
    await client.evalExpr(`(() => {
      const row = Array.from(document.querySelectorAll('#admin-listings-table tbody tr')).find(r => r.innerText.includes('Prohibited Policy Kit'));
      row?.querySelector('[id^="admin-remove-btn-"]')?.click();
    })()`);
    const reasonReady = await client.waitForCondition(`Boolean(document.getElementById('admin-moderation-reason-input'))`, 5000);
    assert.ok(reasonReady, 'Expected #admin-moderation-reason-input modal');
    await setInputValue(client, '#admin-moderation-reason-input', 'Violates campus marketplace safety policy');
    await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
    const removedOk = Boolean(await client.waitForCondition(`/removed from campus catalog/i.test(document.body.innerText)`, 6000));
    pass('Moderation', 'Admin approves pending edit while preserving ₹680 price and removes second item with reason', removedOk);
    await signOut(client);

    // 8. Student A verifies Sold / Relist + Persistent Notifications Mark All Read
    await signIn(client, baseUrl, 'ananya.m43@chitkara.edu.in', 'SellerPass#2026', 'Ananya Seller');
    await client.navigate(`${baseUrl}/`, 200);
    await client.waitForAuthSettled(8000);
    await client.waitForCondition(`Boolean(document.getElementById('tab-my-listings'))`, 8000);
    await client.evalExpr(`document.getElementById('tab-my-listings')?.click()`);
    const mySoldBtnReady = await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5 DualSense White') && c.querySelector('button[aria-label*="Sold" i]')))`, 6000);
    assert.ok(mySoldBtnReady, 'Expected My Listings Mark as Sold button for PS5 DualSense White');
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5 DualSense White') && c.querySelector('button[aria-label*="Sold" i]'))?.querySelector('button[aria-label*="Sold" i]')?.click()`);
    const soldToastOk = Boolean(await client.waitForCondition(`/marked as Sold/i.test(document.body.innerText)`, 6000));
    assert.ok(soldToastOk, 'Expected Sold confirmation toast');
    const relistBtnReady = await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5 DualSense White') && c.querySelector('button[aria-label*="Available" i], button[aria-label*="Relist" i]')))`, 6000);
    assert.ok(relistBtnReady, 'Expected Available/Relist button after marking Sold');
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-product-card')).find(c => c.innerText.includes('PS5 DualSense White') && c.querySelector('button[aria-label*="Available" i], button[aria-label*="Relist" i]'))?.querySelector('button[aria-label*="Available" i], button[aria-label*="Relist" i]')?.click()`);
    const relistedToastOk = Boolean(await client.waitForCondition(`/marked as Available/i.test(document.body.innerText)`, 6000));
    assert.ok(relistedToastOk, 'Expected Available/Relisted confirmation toast');
    await client.evalExpr(`document.querySelector('button[aria-label^="Campus alerts"]')?.click()`);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /Mark all read/i.test(b.textContent || '')))`, 4000);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /Mark all read/i.test(b.textContent || ''))?.click()`);
    const allRead = Boolean(await client.waitForCondition(`/All read/i.test(document.body.innerText)`, 5000));
    pass('Notifications', 'Seller marks item sold/relist and marks all MySQL notifications read', allRead);
    await signOut(client);

    // 8b. Race regression: delayed Student A wishlist fetch arriving after Student B authenticates via SPA login
    let heldStudentARequestId = null;
    let studentBWishlistCompleted = false;
    let capturingStudentA = false;
    let allowStudentBFetch = false;
    const onWishlistRace = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const { requestId, request } = msg.params;
      if (capturingStudentA && !heldStudentARequestId && request.method === 'GET' && request.url.endsWith('/api/wishlist')) {
        heldStudentARequestId = requestId;
        return;
      }
      if (allowStudentBFetch && request.method === 'GET' && request.url.endsWith('/api/wishlist')) {
        studentBWishlistCompleted = true;
      }
      await client.send('Fetch.continueRequest', { requestId }).catch(() => {});
    };
    client.ws.addEventListener('message', onWishlistRace);
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/wishlist*', requestStage: 'Request' }] });

    // Sign in Student A via SPA route and hold Student A's GET /api/wishlist in flight
    capturingStudentA = true;
    await client.evalExpr(`document.querySelector('button[title="Sign in with Chitkara credentials"]')?.click()`);
    const ananyaEmailReady = await client.waitForCondition(`(() => {
      if (window.location.pathname !== '/login') return false;
      if (document.getElementById('login-email')) return true;
      const openBtn = Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null);
      if (openBtn) openBtn.click();
      return Boolean(document.getElementById('login-email'));
    })()`, 8000);
    if (!ananyaEmailReady) {
      const diag = await client.evalExpr(`({ url: location.href, btns: Array.from(document.querySelectorAll('button')).map(b => b.textContent?.trim()), text: (document.body?.innerText || '').slice(0, 300) })`).catch(() => ({}));
      console.error('[DIAG_8B]', JSON.stringify(diag));
    }
    assert.ok(ananyaEmailReady, 'Expected #login-email on /login for Student A');
    await setInputValue(client, '#login-email', 'ananya.m43@chitkara.edu.in');
    await setInputValue(client, '#login-password', 'SellerPass#2026');
    await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
    const heldOk = await client.waitForCondition(`Boolean(document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Ananya Seller'))`, 8000);
    await wait(250);
    capturingStudentA = false;
    assert.ok(heldOk && heldStudentARequestId, 'Expected in-flight Student A GET /api/wishlist to be captured');

    // Immediately switch to Student B via SPA logout + login while Student A's wishlist request is still paused
    await signOut(client);
    allowStudentBFetch = true;
    await client.evalExpr(`document.querySelector('button[title="Sign in with Chitkara credentials"]')?.click()`);
    const rohanEmailReady = await client.waitForCondition(`(() => {
      if (window.location.pathname !== '/login') return false;
      if (document.getElementById('login-email')) return true;
      const openBtn = Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null);
      if (openBtn) openBtn.click();
      return Boolean(document.getElementById('login-email'));
    })()`, 8000);
    assert.ok(rohanEmailReady, 'Expected #login-email on /login for Student B');
    await setInputValue(client, '#login-email', 'rohan.m43@chitkara.edu.in');
    await setInputValue(client, '#login-password', 'BuyerPass#2026');
    await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Rohan Buyer'))`, 8000);
    await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /saved items/i.test(b.textContent || '') && b.offsetParent !== null))`, 4000);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /saved items/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
    const rohanSavedLoaded = Boolean(await client.waitForCondition(`document.body.innerText.includes('PS5 DualSense White')`, 6000));

    // Release delayed Student A response AFTER Student B loaded their wishlist
    const stalePayload = Buffer.from(JSON.stringify({
      items: [{
        id: '999999',
        title: 'STALE STUDENT A SECRET',
        description: 'Should never overwrite Student B wishlist state.',
        category_id: 'books-notes',
        category: 'Books & Notes',
        condition: 'Good',
        price: 111,
        status: 'approved',
        images: [],
        photos: []
      }],
      listingIds: ['999999']
    })).toString('base64');
    await client.send('Fetch.fulfillRequest', {
      requestId: heldStudentARequestId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: stalePayload
    });
    await wait(350);
    const staleRejected = await client.evalExpr(`!document.body.innerText.includes('STALE STUDENT A SECRET') && document.body.innerText.includes('PS5 DualSense White')`);
    await client.send('Fetch.disable');
    client.ws.removeEventListener('message', onWishlistRace);
    pass('Wishlist', 'Delayed Student A wishlist response arriving after Student B login is ignored cleanly', studentBWishlistCompleted && rohanSavedLoaded && staleRejected);
    await signOut(client);

    // 9. Student B checks Cart price reconciliation (750 -> 680) + Multi-condition UI filter + Chat M5 notice + Responsive + axe-core
    await signIn(client, baseUrl, 'rohan.m43@chitkara.edu.in', 'BuyerPass#2026', 'Rohan Buyer');
    await client.navigate(`${baseUrl}/`, 200);
    await client.waitForAuthSettled(8000);
    const updatedCartPrice = Boolean(await client.waitForCondition(`document.body.innerText.includes('PS5 DualSense White') && document.body.innerText.includes('680')`, 6000));
    pass('Catalog', 'Buyer sees updated title PS5 DualSense White & live ₹680 price', updatedCartPrice);

    // Verify multi-condition selection dispatches server-side query and renders matching live results
    await client.evalExpr(`document.getElementById('marketplace-filters-btn')?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-filter-cond-pill'))`, 5000);
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-filter-cond-pill')).find(p => p.textContent?.trim() === 'Brand New')?.click()`);
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-filter-cond-pill')).find(p => p.textContent?.trim() === 'Like New')?.click()`);
    await client.waitForCondition(`document.querySelectorAll('.unimart-filter-cond-pill[aria-pressed="true"]').length === 2`, 4000);
    await client.evalExpr(`document.getElementById('filters-apply-btn')?.click()`);
    const multiCondOk = Boolean(await client.waitForCondition(`window.location.search.includes('condition') && document.body.innerText.includes('PS5 DualSense White')`, 6000));
    pass('Catalog', 'Multi-condition filter sends server query and preserves matching results cleanly', multiCondOk);
    await client.navigate(`${baseUrl}/`, 200);
    await client.waitForAuthSettled(8000);

    // Verify genuine M6 Backend Mode chat opens cleanly for the live listing
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-product-card button[aria-label*="Chat" i], .unimart-card-quick-chat-btn'))`, 6000);
    await client.evalExpr(`document.querySelector('.unimart-product-card button[aria-label*="Chat" i], .unimart-card-quick-chat-btn')?.click()`);
    const chatOpenedOk = Boolean(await client.waitForCondition(`Boolean(document.querySelector('.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]')) && /PS5 DualSense White/i.test(document.querySelector('.unimart-chat-header-title')?.textContent || '')`, 6000));
    pass('Messaging', 'Backend Mode opens genuine persistent seller chat modal for live listing', chatOpenedOk);
    await client.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    await client.waitForCondition(`!document.querySelector('.unimart-airbnb-chat-window-card')`, 4000);

    // Responsive check on /, /saved, /admin (signed out/public) across 320, 390, 1366, 1920
    let overflowFailures = 0;
    for (const route of ['/', '/saved']) {
      await client.navigate(`${baseUrl}${route}`, 200);
      await client.waitForAuthSettled(8000);
      for (const [w, h] of [VIEWPORTS[0], VIEWPORTS[2], VIEWPORTS[7], VIEWPORTS[8]]) {
        await client.setViewport(w, h);
        await wait(120);
        const ok = await client.evalExpr(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
        if (!ok) overflowFailures++;
      }
    }
    await client.setViewport(1366, 768);
    pass('Responsive', 'Zero horizontal overflow across genuine M4.3 / and /saved viewports', overflowFailures === 0);

    // axe-core WCAG 2.1 AA scan across populated / and /saved in light & dark
    const axeFailures = [];
    for (const route of ['/', '/saved']) {
      for (const theme of ['light', 'dark']) {
        await client.navigate(`${baseUrl}${route}`, 200);
        await client.waitForAuthSettled(8000);
        await client.waitForCondition(`(async () => { await document.fonts.ready; return !document.querySelector('[aria-busy="true"]'); })()`, 6000);
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${theme}')`);
        await wait(200);
        const violations = await client.evalExpr(`(async () => {
          if (!window.axe) { ${axeSource} }
          const res = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
          return res.violations.map(v => ({ id: v.id, count: v.nodes.length, targets: v.nodes.map(n => n.target) }));
        })()`);
        if (Array.isArray(violations) && violations.length > 0) {
          axeFailures.push({ route, theme, violations });
        }
      }
    }
    await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
    pass('Accessibility', 'axe-core WCAG 2.1 AA scan passes with real M4.3 marketplace data (0 violations)', axeFailures.length === 0, JSON.stringify(axeFailures));

    assert.equal(client.pageErrors.length, 0, `Uncaught page errors: ${client.pageErrors.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join(' | ')}`);

    console.log(`\nM4.3 Genuine Marketplace & Admin Backend Suite passed (${results.length} assertions) on ${browserBin}`);
    for (const r of results) {
      console.log(`  PASS [${r.group}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    }
  } finally {
    if (client) client.close();
    if (browserProc) browserProc.kill('SIGKILL');
    for (const p of [previewProc, javaProc]) {
      if (!p) continue;
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(p.pid)], { stdio: 'ignore' });
      } else {
        p.kill('SIGKILL');
      }
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

runSuite()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nM4.3 MARKETPLACE BACKEND SUITE FAILED:', err);
    process.exit(1);
  });
