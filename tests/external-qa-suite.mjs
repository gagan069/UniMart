import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { CdpClient, getPageWsUrl, resolveBrowserBinary, wait, waitForHttp } from './lib/cdp.mjs';

const require = createRequire(import.meta.url);
const axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const args = process.argv.slice(2);
const browser = args.includes('--edge') ? 'edge' : args.includes('--chrome') ? 'chrome' : 'auto';
const cdpPort = Number(process.env.CDP_PORT || (browser === 'edge' ? 9253 : 9252));
const apiPort = Number(process.env.UNIMART_QA_API_PORT || 8091);
const previewPort = Number(process.env.UNIMART_PREVIEW_PORT || 4181);

async function startIsolatedJavaServer() {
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
      '-Dunimart.test.db.name=unimart_test',
      `-Dunimart.test.port=${apiPort}`,
      '-cp',
      cp,
      'com.unimart.testutil.IsolatedAuthBrowserServer'
    ],
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let startupErr = '';
  proc.stderr.on('data', (d) => { startupErr += d.toString(); });
  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 40, 250).catch((err) => {
    throw new Error(`IsolatedAuthBrowserServer failed (${err.message}): ${startupErr}`);
  });
  const readyRes = await fetch(`http://127.0.0.1:${apiPort}/api/ready`);
  assert.equal(readyRes.status, 200, 'Expected /api/ready 200 on unimart_test');
  return proc;
}

async function setInputValue(client, selector, value) {
  await client.evalExpr(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing ' + ${JSON.stringify(selector)});
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function registerStudentViaApi(baseUrl, { name, studentId, email, password }) {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, studentId, email, password })
  });
  assert.equal(regRes.status, 201, `Register failed for ${email}`);
  const otpRes = await (await fetch(`http://127.0.0.1:${apiPort}/_test/last-otp?email=${encodeURIComponent(email)}&kind=verification`)).json();
  const verRes = await fetch(`${baseUrl}/api/auth/email/verify`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, otp: otpRes.otp })
  });
  assert.equal(verRes.status, 200, `Verify failed for ${email}`);
}

async function apiCookie(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(res.status, 200, `API login failed for ${email}`);
  const sc = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return sc.map((c) => c.split(';')[0]).join('; ');
}

async function signInWithCredentials(client, baseUrl, email, password, remember = true) {
  await client.navigate(`${baseUrl}/login`, 300);
  await client.waitForAuthSettled(8000);
  await client.evalExpr(`(() => {
    if (!document.getElementById('login-email')) {
      const trigger = Array.from(document.querySelectorAll('button')).find(
        (b) => /sign in/i.test(b.textContent || '') && b.offsetParent !== null
      );
      if (trigger) trigger.click();
    }
  })()`);
  await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 5000);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`(() => {
    const remChk = document.getElementById('modalRemember');
    if (remChk && remChk.checked !== ${JSON.stringify(remember)}) remChk.click();
  })()`);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
  const ok = await client.waitForCondition(`Boolean(document.getElementById('unimart-navbar-profile-chip'))`, 8000);
  assert.ok(ok, `Expected browser sign-in for ${email}`);
}

async function signOutViaNavbar(client) {
  await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
  await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null))`, 5000);
  await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
  await client.waitForCondition(`!document.getElementById('unimart-navbar-profile-chip')`, 5000);
}

async function runSuite() {
  const results = [];
  const pass = (group, name, cond, detail = '') => {
    assert.ok(cond, `[${group}] ${name}${detail ? ` (${detail})` : ''}`);
    results.push({ group, name, detail });
  };

  assert.ok(fs.existsSync(path.resolve('dist/index.html')), 'Run "npm run build" before external-qa-suite.mjs');

  let javaProc = null;
  let previewProc = null;
  let chromeProc = null;
  let client = null;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unimart-qa-'));
  const baseUrl = `http://127.0.0.1:${previewPort}`;

  try {
    javaProc = await startIsolatedJavaServer();
    previewProc = process.platform === 'win32'
      ? spawn('cmd.exe', ['/c', 'npx', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'], {
          cwd: process.cwd(),
          env: { ...process.env, VITE_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}` },
          stdio: 'ignore'
        })
      : spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'], {
          cwd: process.cwd(),
          env: { ...process.env, VITE_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}` },
          stdio: 'ignore'
        });
    await waitForHttp(baseUrl, 50, 200);

    const browserBin = resolveBrowserBinary(browser);
    chromeProc = spawn(browserBin, [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1366,768',
      'about:blank'
    ], { stdio: 'ignore' });
    const wsUrl = await getPageWsUrl(cdpPort);
    client = new CdpClient(wsUrl);
    await client.connect();

    await client.navigate(`${baseUrl}/`, 400);

    // Seed verified Seller, Buyer, and 3 approved catalog listings in MySQL (unimart_test)
    await registerStudentViaApi(baseUrl, {
      name: 'QA Seller',
      studentId: '2410998801',
      email: 'qa.seller@chitkara.edu.in',
      password: 'SellerPass#2026'
    });
    await registerStudentViaApi(baseUrl, {
      name: 'QA Buyer',
      studentId: '2410998802',
      email: 'qa.buyer@chitkara.edu.in',
      password: 'BuyerPass#2026'
    });
    const adminCookie = await apiCookie(baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026');
    const sellerCookie = await apiCookie(baseUrl, 'qa.seller@chitkara.edu.in', 'SellerPass#2026');
    const sampleJpg = await client.evalExpr(`(() => {
      const c = document.createElement('canvas'); c.width = 400; c.height = 300;
      const g = c.getContext('2d'); g.fillStyle = '#70182c'; g.fillRect(0, 0, 400, 300);
      return c.toDataURL('image/jpeg', 0.85);
    })()`);

    const seedSpecs = [
      { title: 'Engineering Calculus Textbook', cat: 'books-notes', sub: 'engineering-textbooks', price: 380, orig: 750, cond: 'Like New' },
      { title: 'Arduino Starter Kit Uno', cat: 'lab-engineering-gear', sub: 'arduino-robotics-kits', price: 850, orig: 1600, cond: 'Brand New' },
      { title: 'Fresh Lavender Room Spray', cat: 'hostel-room-essentials', sub: 'storage-organisers', price: 240, orig: 450, cond: 'Good' }
    ];
    let calculusId = null;
    for (const spec of seedSpecs) {
      const cr = await fetch(`${baseUrl}/api/listings`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
        body: JSON.stringify({
          title: spec.title,
          description: 'Clean campus item prepared for genuine external QA verification.',
          category_id: spec.cat,
          subcategory_id: spec.sub,
          condition: spec.cond,
          price: spec.price,
          origPrice: spec.orig,
          meetupSpot: 'Library Entrance',
          photos: [{ data: sampleJpg }]
        })
      });
      assert.equal(cr.status, 201, `Seed create failed for ${spec.title}`);
      const lid = (await cr.json()).listing.id;
      if (!calculusId) calculusId = lid;
      const ap = await fetch(`${baseUrl}/api/admin/listings/${lid}/approve`, {
        method: 'POST',
        headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ expectedListingVersion: 1 })
      });
      assert.equal(ap.status, 200, `Seed approve failed for ${spec.title}`);
    }

    // 1. PRODUCTION BUILD SECURITY & DEMO GATING
    await client.navigate(`${baseUrl}/admin?as=admin`, 400);
    await client.waitForAuthSettled(6000);
    const adminBlocked = await client.evalExpr(`window.location.pathname === '/' && !window.resetUniMartDemoData`);
    pass('Security', 'Ordinary build ignores ?as=admin and does not expose resetUniMartDemoData', adminBlocked);

    await client.navigate(`${baseUrl}/login`, 400);
    await client.waitForAuthSettled(6000);
    await client.evalExpr(`document.querySelector('.unimart-signin-pill')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 4000);
    const demoBtnsHidden = await client.evalExpr(`document.querySelectorAll('.unimart-demo-btn').length === 0`);
    const labelsOk = await client.evalExpr(`(() => {
      const emailIn = document.getElementById('login-email');
      const passIn = document.getElementById('login-password');
      const emailLbl = document.querySelector('label[for="login-email"]');
      const passLbl = document.querySelector('label[for="login-password"]');
      return Boolean(emailIn && passIn && emailLbl && passLbl && emailIn.autocomplete === 'email');
    })()`);
    pass('Security', 'Ordinary build hides demo quick-fill buttons on LoginPage', demoBtnsHidden);
    pass('Accessibility', 'Login inputs link labels via htmlFor/id and define autoComplete hints', labelsOk);

    // Registration strictness
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-tab-btn')).find(b => /register/i.test(b.textContent || ''))?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('login-fullname'))`, 4000);
    await setInputValue(client, '#login-fullname', 'Campus Admin');
    await setInputValue(client, '#login-student-id', '!!!');
    await setInputValue(client, '#login-email', '@chitkara.edu.in');
    await setInputValue(client, '#login-password', '      ');
    await setInputValue(client, '#login-confirm-password', '      ');
    await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
    await wait(250);
    const regBlocked = await client.evalExpr(`(() => {
      const txt = document.querySelector('.unimart-popup-box')?.innerText || '';
      return /reserved/i.test(txt) && /digits/i.test(txt) && /valid chitkara email/i.test(txt) && window.location.pathname === '/login';
    })()`);
    pass('Validation', 'Registration rejects reserved admin name, symbols ID, blank local email, and whitespace password', regBlocked);

    // Remember me unchecked stores session purely in HttpOnly cookie (never browser storage)
    await signInWithCredentials(client, baseUrl, 'qa.seller@chitkara.edu.in', 'SellerPass#2026', false);
    const httpOnlySessionOk = await client.evalExpr(`!sessionStorage.getItem('unimart_active_session_user_v1') && !localStorage.getItem('unimart_active_session_user_v1') && Boolean(document.getElementById('unimart-navbar-profile-chip'))`);
    pass('Auth', 'Backend session stays in HttpOnly cookies without persisting user credentials or roles in browser storage', httpOnlySessionOk);

    // Forged session / unprivileged student rejected from /admin
    await signOutViaNavbar(client);
    await client.evalExpr(`localStorage.setItem('unimart_active_session_user_v1', JSON.stringify({ id: 'forged_1', email: 'hack@gmail.com', role: 'admin', name: 'Hacker' }));`);
    await client.navigate(`${baseUrl}/admin`, 500);
    await client.waitForAuthSettled(6000);
    const forgedRejected = await client.evalExpr(`window.location.pathname === '/'`);
    pass('Security', 'Forged client storage object is ignored and denied /admin access', forgedRejected);
    await client.evalExpr(`localStorage.removeItem('unimart_active_session_user_v1')`);

    // 2. SEARCH, FILTERS, NAVIGATION & SEO
    await client.navigate(`${baseUrl}/`, 400);
    await client.waitForCondition(`document.querySelectorAll('.unimart-product-card').length >= 3`, 6000);
    const seoHome = await client.evalExpr(`(() => ({
      h1: document.querySelectorAll('h1').length >= 1,
      skip: Boolean(document.querySelector('a.unimart-skip-link[href="#main-content"]') && document.getElementById('main-content')),
      desc: Boolean(document.querySelector('meta[name="description"]')?.content),
      og: Boolean(document.querySelector('meta[property="og:title"]')?.content),
      ogImage: Boolean(document.querySelector('meta[property="og:image"]')?.content),
      titleOk: document.title.includes('UNIMART')
    }))()`);
    const ogImgRes = await fetch(`${baseUrl}/og-image.jpg`);
    pass('SEO/A11y', 'Homepage provides H1, skip link + #main-content landmark, meta description, OG tags + image, and dynamic title', Object.values(seoHome).every(Boolean) && ogImgRes.status === 200);

    // Two-word search space preservation (#3) & word-prefix matching (#48)
    await setInputValue(client, '.unimart-search-shell input.unimart-search-input', 'room spray');
    const twoWordOk = await client.waitForCondition(`(() => {
      const inp = document.querySelector('.unimart-search-shell input.unimart-search-input');
      return inp?.value === 'room spray' && document.querySelectorAll('.unimart-product-card').length === 1 && /Room Spray/i.test(document.body.innerText);
    })()`, 5000);
    pass('Search', 'Two-word query retains space while typing and matches Room Spray', twoWordOk);

    await client.navigate(`${baseUrl}/?q=approved`, 400);
    await wait(350);
    const statusExcluded = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length === 0`);
    await client.navigate(`${baseUrl}/?q=art`, 400);
    await wait(350);
    const wordPrefixOk = await client.evalExpr(`!/Arduino Starter Kit/i.test(document.body.innerText)`);
    pass('Search', 'Search excludes internal status token and avoids mid-word substring false positives', statusExcluded && wordPrefixOk);

    // Picking category autocomplete suggestion clears stale query parameter (#26)
    await client.navigate(`${baseUrl}/`, 400);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-search-shell input.unimart-search-input'))`, 5000);
    await setInputValue(client, '.unimart-search-shell input.unimart-search-input', 'lab');
    await client.evalExpr(`document.querySelector('.unimart-search-shell input.unimart-search-input')?.focus()`);
    const labSugReady = await client.waitForCondition(`Array.from(document.querySelectorAll('#desktop-search-suggestions [role="option"]')).some(b => /Lab/i.test(b.textContent || ''))`, 5000);
    if (labSugReady) {
      await client.evalExpr(`(() => {
        const match = Array.from(document.querySelectorAll('#desktop-search-suggestions [role="option"]')).find(b => /Lab/i.test(b.textContent || ''));
        if (match) match.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      })()`);
    }
    const catClearedSearch = await client.waitForCondition(`window.location.search.includes('category=lab-engineering-gear') && !window.location.search.includes('q=')`, 4000);
    pass('Search', 'Category autocomplete selection clears stale q parameter (#26)', Boolean(labSugReady && catClearedSearch));

    // Filter panel has zero duplicate DOM IDs (#52)
    await client.navigate(`${baseUrl}/`, 400);
    await client.waitForCondition(`document.querySelectorAll('.unimart-product-card').length >= 3`, 6000);
    await client.evalExpr(`document.getElementById('marketplace-filters-btn')?.click()`);
    await wait(200);
    const noDupIds = await client.evalExpr(`(() => {
      const ids = Array.from(document.querySelectorAll('[id]')).map(el => el.id).filter(Boolean);
      return ids.length === new Set(ids).size;
    })()`);
    pass('Accessibility', 'Open MarketplaceFilters renders zero duplicate element IDs', noDupIds);

    // Category dropdown from listing detail works (#14) & title updates (#49)
    await client.navigate(`${baseUrl}/listing/${calculusId}`, 500);
    const detailTitleOk = await client.waitForCondition(`document.title.includes('Calculus') && document.title.includes('UNIMART')`, 5000);
    await client.evalExpr(`(() => {
      const sel = document.querySelector('select.unimart-search-cat-select');
      const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      set.call(sel, 'handmade-art');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const dropdownNavOk = await client.waitForCondition(`window.location.pathname === '/' && window.location.search.includes('category=handmade-art')`, 5000);
    pass('Navigation', 'Category dropdown on ListingDetailsPage navigates cleanly with category param and dynamic title', detailTitleOk && dropdownNavOk);

    // 3. PHONE STICKY CART BAR & THUMBNAILS (#9, #18)
    await client.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await client.navigate(`${baseUrl}/listing/${calculusId}`, 500);
    const mobileStickyOk = await client.waitForCondition(`(() => {
      const bar = document.querySelector('.unimart-detail-mobile-sticky-bar');
      const cartBtn = Array.from(bar?.querySelectorAll('button') || []).find(b => /Cart/i.test(b.textContent || ''));
      const r = cartBtn?.getBoundingClientRect();
      return Boolean(r && r.width > 0 && r.right <= 390 && document.documentElement.scrollWidth <= window.innerWidth);
    })()`, 5000);
    pass('Layout', '390px phone sticky Cart bar keeps action buttons fully inside viewport', mobileStickyOk);
    await client.send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });

    await client.send('Network.enable');
    const loadedImgs = [];
    client.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.method === 'Network.responseReceived') {
        const u = msg.params?.response?.url || '';
        if (u.includes('/photos/')) loadedImgs.push(u);
      }
    });
    await client.navigate(`${baseUrl}/`, 500);
    const thumbsOk = await client.waitForCondition(`(() => {
      const imgs = Array.from(document.querySelectorAll('.unimart-card-image'));
      return imgs.length >= 3 && imgs.every(img => img.complete && img.naturalWidth > 0);
    })()`, 6000);
    pass('Performance', 'Homepage cards load bounded backend thumbnails (?variant=thumb) cleanly', thumbsOk && loadedImgs.some((u) => u.includes('variant=thumb')));

    // Blocked external CDN test (#27)
    await client.send('Network.setBlockedURLs', { urls: ['*cdn.jsdelivr.net*', '*fonts.googleapis.com*', '*fonts.gstatic.com*'] });
    await client.navigate(`${baseUrl}/`, 500);
    const offlineFontsOk = await client.waitForCondition(`(() => {
      const nav = document.querySelector('.unimart-dash-nav');
      const sellBtn = document.querySelector('.unimart-sell-btn');
      return Boolean(nav && sellBtn && nav.getBoundingClientRect().height < 140 && sellBtn.getBoundingClientRect().height > 20);
    })()`, 5000);
    await client.send('Network.setBlockedURLs', { urls: [] });
    pass('Reliability', 'Navbar & local Bootstrap/Material Symbols render properly when external CDNs are blocked', offlineFontsOk);

    // 4. DATA SAFETY, SELL VALIDATIONS & MESSAGING CONTINUITY
    await signInWithCredentials(client, baseUrl, 'qa.seller@chitkara.edu.in', 'SellerPass#2026', true);
    await client.navigate(`${baseUrl}/`, 400);
    await client.waitForCondition(`document.querySelectorAll('.unimart-product-card').length >= 3`, 6000);
    const safePriceGuard = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length >= 3 && !document.body.innerText.includes('NaN')`);
    pass('Stability', 'Marketplace catalog renders clean INR prices without NaN or card crashes', safePriceGuard);

    await client.evalExpr(`document.querySelector('.unimart-logo-group')?.click()`);
    await wait(250);
    const logoKeepsSession = await client.evalExpr(`window.location.pathname === '/' && Boolean(document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('QA Seller'))`);
    pass('Navigation', 'Navbar logo navigates home while keeping active signed-in session', logoKeepsSession);

    // Sell modal validations (#23, #24, #43, #44, #45, #46)
    await client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 5000);
    await setInputValue(client, '#listing-title', '!!!!!!!!');
    await setInputValue(client, '#listing-price', '99.5');
    await setInputValue(client, '#listing-orig-price', '50');
    await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    const sellValidationOk = await client.waitForCondition(`(() => {
      const txt = document.querySelector('.unimart-sell-modal-box')?.innerText || '';
      return /at least 2 letters|at least 3 letters/i.test(txt) && /whole rupee/i.test(txt) && /greater than your selling price/i.test(txt);
    })()`, 4000);
    pass('Validation', 'Sell Step 1 blocks punctuation-only titles, decimals, and MRP <= selling price', sellValidationOk);

    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
    const unsavedPromptShown = await client.waitForCondition(`Boolean(document.getElementById('sell-unsaved-warning')) && Boolean(document.getElementById('sell-discard-confirm-btn'))`, 4000);
    pass('Forms', 'Pressing Escape on dirty Sell form displays unsaved-changes confirmation instead of losing input', unsavedPromptShown);
    await client.evalExpr(`document.getElementById('sell-discard-confirm-btn')?.click()`);
    await wait(200);

    await client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 4000);
    await setInputValue(client, '#listing-title', 'Engineering Calculus Textbook');
    await setInputValue(client, '#listing-category', 'lab-engineering-gear');
    await setInputValue(client, '#listing-meetup', 'Library Entrance');
    await setInputValue(client, '#listing-price', '500');
    await setInputValue(client, '#listing-description', 'Complete student engineering kit checked before handoff.');
    const dupWarningOk = await client.waitForCondition(`Boolean(document.getElementById('sell-duplicate-title-warning'))`, 4000);
    await client.evalExpr(`document.getElementById('listing-condition-trigger')?.click()`);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('.unimart-condition-dropdown [role="option"]')).find(b => /Good/i.test(b.textContent || '')))`, 3000);
    await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-condition-dropdown [role="option"]')).find(b => /Good/i.test(b.textContent || ''))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
    const dropzoneIsBtn = await client.waitForCondition(`document.querySelector('.unimart-photo-dropzone')?.tagName === 'BUTTON'`, 4000);
    pass('Forms', 'Step 1 warns on duplicate active listing title and Step 2 dropzone is a keyboard-focusable <button>', dupWarningOk && dropzoneIsBtn);
    await client.evalExpr(`document.querySelector('.unimart-sell-modal-box .unimart-close-btn')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('sell-discard-confirm-btn'))`, 3000);
    await client.evalExpr(`document.getElementById('sell-discard-confirm-btn')?.click()`);
    await wait(200);

    // Chat post-reload send + maxLength + MySQL persistence as Buyer (#8, #16, #33, #47)
    await signOutViaNavbar(client);
    await signInWithCredentials(client, baseUrl, 'qa.buyer@chitkara.edu.in', 'BuyerPass#2026', true);
    await client.navigate(`${baseUrl}/listing/${calculusId}`, 500);
    await client.waitForCondition(`Boolean(document.getElementById('detail-chat-seller-btn'))`, 5000);
    await client.evalExpr(`document.getElementById('detail-chat-seller-btn')?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-chat-airbnb-textarea'))`, 6000);
    await setInputValue(client, '.unimart-chat-airbnb-textarea', 'First QA message before reload');
    await client.evalExpr(`document.querySelector('.unimart-chat-airbnb-send-btn')?.click()`);
    await client.waitForCondition(`document.body.innerText.includes('First QA message before reload')`, 6000);

    await client.navigate(`${baseUrl}/`, 500);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-chat-floating-btn'))`, 5000);
    await client.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await client.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-chat-airbnb-textarea'))`, 6000);
    const chatLimitOk = await client.evalExpr(`document.querySelector('.unimart-chat-airbnb-textarea')?.maxLength === 1000`);
    await setInputValue(client, '.unimart-chat-airbnb-textarea', 'Second QA message after reload');
    await client.evalExpr(`document.querySelector('.unimart-chat-airbnb-send-btn')?.click()`);
    const postReloadSent = await client.waitForCondition(`(() => {
      const txt = document.querySelector('.unimart-airbnb-chat-window-card')?.innerText || '';
      return txt.includes('Second QA message after reload') && !/15 mins/i.test(txt);
    })()`, 6000);
    pass('Chat', 'Post-reload follow-up message persists in MySQL cleanly with 1000-char limit and no hardcoded 15 mins text', chatLimitOk && postReloadSent);
    await client.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);

    // 5. WCAG AXE-CORE SCAN ON /admin AND STUDENT ROUTES IN LIGHT & DARK THEMES (#35)
    await signOutViaNavbar(client);
    await signInWithCredentials(client, baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026', true);
    await client.navigate(`${baseUrl}/admin`, 500);
    await client.waitForCondition(`Boolean(document.getElementById('admin-pending-table') || document.querySelector('.adm-page'))`, 6000);
    const axeFailures = [];
    const scanCurrent = async (route, themeMode) => {
      await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${themeMode}')`);
      await wait(200);
      const scanResult = await client.evalExpr(`(async () => {
        if (!window.axe) { ${axeSource} }
        const r = await window.axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] }
        });
        return r.violations.map(v => ({ id: v.id, impact: v.impact, count: v.nodes.length, nodes: v.nodes.slice(0, 3).map(n => ({ t: n.target, h: n.html.slice(0, 120) })) }));
      })()`);
      if (Array.isArray(scanResult) && scanResult.length > 0) {
        axeFailures.push({ route, themeMode, violations: scanResult });
      }
    };
    await scanCurrent('/admin', 'light');
    await scanCurrent('/admin', 'dark');
    await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);

    await signOutViaNavbar(client);
    await signInWithCredentials(client, baseUrl, 'qa.buyer@chitkara.edu.in', 'BuyerPass#2026', true);
    for (const route of ['/', `/listing/${calculusId}`, '/saved', '/login']) {
      for (const themeMode of ['light', 'dark']) {
        await client.navigate(`${baseUrl}${route}`, 450);
        await client.waitForAuthSettled(5000);
        await scanCurrent(route, themeMode);
      }
    }
    await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
    pass('Accessibility', 'axe-core WCAG 2.1 AA scan across 5 routes in light & dark modes', axeFailures.length === 0, axeFailures.length ? JSON.stringify(axeFailures) : '0 violations across 10 route/theme pairs');

    assert.equal(client.pageErrors.length, 0, `Uncaught page errors: ${client.pageErrors.join(' | ')}`);
    console.log(`\nExternal QA Suite passed (${results.length} assertions) on ${path.basename(browserBin)}`);
    for (const item of results) {
      console.log(`  PASS [${item.group}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
    }
  } finally {
    if (client) try { client.close(); } catch {}
    if (chromeProc) try { chromeProc.kill('SIGKILL'); } catch {}
    if (previewProc) try { previewProc.kill('SIGKILL'); } catch {}
    if (javaProc) try { javaProc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

runSuite().catch((err) => {
  console.error('\nEXTERNAL QA SUITE FAILED:', err);
  process.exit(1);
});
