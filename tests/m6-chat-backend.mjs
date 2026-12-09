import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CdpClient, VIEWPORTS, getPageWsUrl, resolveBrowserBinary, wait, waitForHttp } from './lib/cdp.mjs';

const axeSource = fs.readFileSync(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');

async function startIsolatedJavaServer(apiPort = 8092, testDbName = 'unimart_test') {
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
    throw new Error(`Expected /api/ready 200 (V007 schema) on ${testDbName}, got ${readyRes.status}: ${body}`);
  }
  const readyJson = await readyRes.json();
  assert.equal(readyJson.schemaVersion, 'V007', `Expected V007 migration, got ${JSON.stringify(readyJson)}`);
  return proc;
}

async function launchBrowserContext(browserBin, cdpPort, prefix) {
  const userDataDir = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', prefix));
  const browserProc = spawn(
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
  const consoleErrors = [];
  client.ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = msg.params.args?.map((a) => a.value || a.description).join(' ') || 'console.error';
      if (!/401|403|404|409|429|503|Failed to load resource/.test(text)) {
        consoleErrors.push(text);
      }
    }
  });
  return { browserProc, client, userDataDir, consoleErrors };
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
  const signInBtnReady = await client.waitForCondition(
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null))`,
    8000
  );
  if (signInBtnReady) {
    await client.evalExpr(`(() => {
      if (!document.getElementById('login-email')) {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null);
        btn?.click();
      }
    })()`);
  }
  const emailReady = await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
  assert.ok(emailReady, `Expected #login-email on /login for ${email}`);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
  const signedIn = await client.waitForCondition(
    `(document.getElementById('unimart-navbar-profile-chip')?.innerText || '').includes(${JSON.stringify(expectedName)})`,
    10000
  );
  assert.ok(signedIn, `Expected ${expectedName} to be signed in`);
}

async function apiLoginCookie(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ email, password })
  });
  assert.equal(res.status, 200, `Login failed for ${email}: ${res.status}`);
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

async function createSampleJpegDataUri(client) {
  return client.evalExpr(`(() => {
    const c = document.createElement('canvas');
    c.width = 400;
    c.height = 300;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#70182c';
    ctx.fillRect(0, 0, 400, 300);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 28px sans-serif';
    ctx.fillText('UNIMART M6', 95, 160);
    return c.toDataURL('image/jpeg', 0.86);
  })()`);
}

async function seedListingViaApi(baseUrl, sellerCookie, adminCookie, photoDataUri, { title, price, origPrice = 1000 }) {
  const createRes = await fetch(`${baseUrl}/api/listings`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      'Content-Type': 'application/json',
      Cookie: sellerCookie
    },
    body: JSON.stringify({
      title,
      description: `Genuine M6 test listing for ${title} verified buyer-seller chat.`,
      category_id: 'books-notes',
      subcategory_id: 'engineering-textbooks',
      condition: 'Like New',
      price,
      origPrice,
      meetupSpot: 'Central Library',
      hasNotes: false,
      photos: [{ data: photoDataUri }]
    })
  });
  const createJson = await createRes.json();
  assert.equal(createRes.status, 201, `Create listing failed: ${JSON.stringify(createJson)}`);
  const listingId = String(createJson.listing.id);

  const approveRes = await fetch(`${baseUrl}/api/admin/listings/${listingId}/approve`, {
    method: 'POST',
    headers: {
      Origin: baseUrl,
      'X-Requested-With': 'UniMart',
      'Content-Type': 'application/json',
      Cookie: adminCookie
    },
    body: JSON.stringify({ expectedListingVersion: 1 })
  });
  assert.equal(approveRes.status, 200, `Approve listing failed: ${approveRes.status}`);
  return listingId;
}

async function runSuite() {
  const apiPort = Number(process.env.UNIMART_M6_API_PORT || 8092);
  const previewPort = Number(process.env.UNIMART_M6_PREVIEW_PORT || 4181);
  const buyerCdpPort = Number(process.env.CDP_PORT_BUYER || 9261);
  const sellerCdpPort = Number(process.env.CDP_PORT_SELLER || 9262);
  const preferredBrowser = process.argv.includes('--edge')
    ? 'edge'
    : process.argv.includes('--chrome')
    ? 'chrome'
    : process.env.UNIMART_BROWSER || 'auto';

  const distPath = path.resolve('dist/index.html');
  assert.ok(fs.existsSync(distPath), 'Ordinary dist/ build must exist before running m6-chat-backend.mjs');

  let javaProc = null;
  let previewProc = null;
  let buyerCtx = null;
  let sellerCtx = null;
  const results = [];
  const pass = (group, name, ok, detail = '') => {
    results.push({ group, name, ok: Boolean(ok), detail });
    assert.ok(ok, `[${group}] ${name}${detail ? ` — ${detail}` : ''}`);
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
    buyerCtx = await launchBrowserContext(browserBin, buyerCdpPort, 'unimart-m6-buyer-');
    sellerCtx = await launchBrowserContext(browserBin, sellerCdpPort, 'unimart-m6-seller-');
    const buyer = buyerCtx.client;
    const seller = sellerCtx.client;

    // 1. Register Student A (Seller), Student B (Buyer), Student C (3rd unauthorized user), Student D (2nd Seller)
    await registerAndVerifyStudent(seller, baseUrl, apiPort, {
      name: 'Ananya Seller',
      studentId: '2310997701',
      email: 'seller.m6@chitkara.edu.in',
      password: 'SellerPass#2026'
    });
    await registerAndVerifyStudent(buyer, baseUrl, apiPort, {
      name: 'Rohan Buyer',
      studentId: '2310997702',
      email: 'buyer.m6@chitkara.edu.in',
      password: 'BuyerPass#2026'
    });

    // Register 3rd user and 2nd seller via buyer browser quickly then restore buyer session
    await signOut(buyer);
    await registerAndVerifyStudent(buyer, baseUrl, apiPort, {
      name: 'Charlie Third',
      studentId: '2310997703',
      email: 'third.m6@chitkara.edu.in',
      password: 'ThirdPass#2026'
    });
    await signOut(buyer);
    await registerAndVerifyStudent(buyer, baseUrl, apiPort, {
      name: 'Kabir Vendor',
      studentId: '2310997704',
      email: 'vendor2.m6@chitkara.edu.in',
      password: 'Vendor2Pass#2026'
    });
    await signOut(buyer);

    const adminCookie = await apiLoginCookie(baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026');
    const sellerCookie = await apiLoginCookie(baseUrl, 'seller.m6@chitkara.edu.in', 'SellerPass#2026');
    const seller2Cookie = await apiLoginCookie(baseUrl, 'vendor2.m6@chitkara.edu.in', 'Vendor2Pass#2026');
    const thirdCookie = await apiLoginCookie(baseUrl, 'third.m6@chitkara.edu.in', 'ThirdPass#2026');

    const photoDataUri = await createSampleJpegDataUri(seller);
    const calcListingId = await seedListingViaApi(baseUrl, sellerCookie, adminCookie, photoDataUri, {
      title: 'M6 Graphing Calculator',
      price: 450,
      origPrice: 900
    });
    const arduinoListingId = await seedListingViaApi(baseUrl, sellerCookie, adminCookie, photoDataUri, {
      title: 'M6 Arduino Kit',
      price: 600,
      origPrice: 1100
    });
    const coatListingId = await seedListingViaApi(baseUrl, seller2Cookie, adminCookie, photoDataUri, {
      title: 'M6 Lab Coat',
      price: 300,
      origPrice: 500
    });

    // Sign Buyer back in and verify guest auth intent open_chat on ListingDetailsPage first
    await buyer.navigate(`${baseUrl}/listing/${calcListingId}`, 200);
    await buyer.waitForAuthSettled(8000);
    await buyer.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /chat with seller/i.test(b.textContent || '')))`, 6000);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /chat with seller/i.test(b.textContent || ''))?.click()`);
    const atLogin = await buyer.waitForCondition(`window.location.pathname === '/login'`, 6000);
    assert.ok(atLogin, 'Expected guest chat action to redirect to /login');
    await buyer.waitForAuthSettled(8000);
    const signInBtnReady = await buyer.waitForCondition(
      `Boolean(document.getElementById('login-email')) || Boolean(document.querySelector('.unimart-signin-pill'))`,
      8000
    );
    assert.ok(signInBtnReady, 'Expected /login controls to mount');
    const emailReady = await buyer.waitForCondition(
      `(() => {
        if (document.getElementById('login-email')) return true;
        document.querySelector('.unimart-signin-pill')?.click();
        return Boolean(document.getElementById('login-email'));
      })()`,
      8000
    );
    assert.ok(emailReady, 'Expected #login-email input during guest chat intent login');
    await setInputValue(buyer, '#login-email', 'buyer.m6@chitkara.edu.in');
    await setInputValue(buyer, '#login-password', 'BuyerPass#2026');
    await buyer.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
    const intentChatOpened = Boolean(await buyer.waitForCondition(
      `Boolean(document.querySelector('.unimart-airbnb-chat-window-card')) && /M6 Graphing Calculator/i.test(document.querySelector('.unimart-chat-header-title')?.textContent || '')`,
      10000
    ));
    pass('EntryIntent', 'Guest open_chat intent replays after login and opens exact listing conversation', intentChatOpened);

    const calcConvId = await buyer.evalExpr(`(() => {
      const m = document.querySelectorAll('.unimart-chat-sidebar-item');
      return m.length;
    })()`);
    assert.equal(calcConvId, 1, 'Expected 1 genuine conversation created on first open');

    // Reopening the same listing must reuse the exact existing conversation without creating duplicates
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    await buyer.waitForCondition(`!document.querySelector('.unimart-airbnb-chat-window-card')`, 4000);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /chat with seller/i.test(b.textContent || ''))?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-airbnb-chat-window-card'))`, 6000);
    const sidebarCountAfterReopen = await buyer.evalExpr(`document.querySelectorAll('.unimart-chat-sidebar-item').length`);
    pass('Conversation', 'Reopening same listing reuses existing conversation without duplicates', sidebarCountAfterReopen === 1);

    // 2. Buyer sends message including HTML-like text & Unicode emoji -> Seller sees plain text + unread badge -> Read receipt updates
    const buyerMsgText = 'Hi <b>Ananya</b>! Is the calculator still available? 👋🏽';
    await setInputValue(buyer, '.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]', buyerMsgText);
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Send message"]')?.click()`);
    const buyerSentOk = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-bubble-text')).some(el => el.textContent === ${JSON.stringify(buyerMsgText)})`,
      6000
    ));
    pass('Messaging', 'Buyer sends genuine message persisted on backend with safe plain text rendering', buyerSentOk);

    // Verify zero HTML injection in bubble
    const injectedBoldCount = await buyer.evalExpr(`document.querySelectorAll('.unimart-chat-bubble-text b').length`);
    pass('Security', 'Message body renders via React text nodes with zero HTML/DOM injection', injectedBoldCount === 0);

    // Seller polls unread count in independent browser and opens inbox + conversation
    await seller.navigate(`${baseUrl}/`, 200);
    await seller.waitForAuthSettled(8000);
    const sellerUnreadSeen = Boolean(await seller.waitForCondition(
      `Number(document.querySelector('.unimart-chat-floating-btn .unimart-chat-unread-badge')?.textContent || 0) >= 1`,
      15000
    ));
    pass('Unread', 'Independent Seller browser receives genuine backend unread badge via polling', sellerUnreadSeen);

    await seller.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await seller.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await seller.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    const sellerReceivedMsg = Boolean(await seller.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-bubble-text')).some(el => el.textContent === ${JSON.stringify(buyerMsgText)})`,
      6000
    ));
    pass('CrossAccount', 'Seller opens inbox conversation and sees Buyer message verbatim across accounts', sellerReceivedMsg);

    // Buyer observes genuine Read receipt after Seller views the thread (no new message required!)
    const buyerSawReadReceipt = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line')).some(el => el.textContent?.trim() === 'Read')`,
      8000
    ));
    pass('Receipts', 'Buyer sees genuine Read receipt after Seller reads the conversation', buyerSawReadReceipt);

    // Seller replies -> Buyer receives reply live via active 2s polling without reloading
    const sellerReplyText = 'Yes Rohan! Meet at Central Library today at 4 PM.';
    await setInputValue(seller, '.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]', sellerReplyText);
    await seller.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Send message"]')?.click()`);
    const buyerReceivedReply = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-bubble-text')).some(el => el.textContent === ${JSON.stringify(sellerReplyText)})`,
      8000
    ));
    pass('Polling', 'Buyer receives Seller live reply automatically through adaptive 2s REST polling', buyerReceivedReply);

    // 3. Reload persistence (Issue 8): both users reload -> open chat -> messages persist
    await buyer.navigate(`${baseUrl}/`, 200);
    await buyer.waitForAuthSettled(8000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    const persistedAfterReload = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-bubble-text')).some(el => el.textContent === ${JSON.stringify(sellerReplyText)})`,
      6000
    ));
    pass('Persistence', 'Genuine conversation & messages persist cleanly across full page reload', persistedAfterReload);

    // 4. Single reaction per user per message: add -> highlight -> replace -> multi-user -> badge/picker remove -> rapid/failure/stale poll -> reload
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await seller.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('❤️'))?.click()`);
    const sellerReactionShown = Boolean(await seller.waitForCondition(
      `document.body.innerText.includes('❤️')`,
      5000
    ));
    const buyerObservedReaction = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('❤️'))`,
      9000
    ));
    pass('Reactions', 'Seller reaction on existing message propagates to Buyer without sending new message', sellerReactionShown && buyerObservedReaction);

    // Picker highlights Seller's currently selected ❤️ and selecting 👍 atomically replaces ❤️ -> 👍
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await seller.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    const pickerHighlightedHeart = await seller.evalExpr(`(() => {
      const activeBtns = Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button.reaction-pick-btn.active'));
      return activeBtns.length === 1 && activeBtns[0].textContent?.trim() === '❤️' && activeBtns[0].getAttribute('aria-pressed') === 'true';
    })()`);
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('👍'))?.click()`);
    const sellerReplacedWithThumbs = Boolean(await seller.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && !el.textContent?.includes('❤️'))`,
      5000
    ));
    const buyerObservedReplacement = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && !el.textContent?.includes('❤️'))`,
      9000
    ));
    pass('Reactions', 'Selecting a different reaction highlights active emoji and replaces previous reaction for both users',
      pickerHighlightedHeart && sellerReplacedWithThumbs && buyerObservedReplacement);

    // Buyer reacts independently with 🔥 -> both 👍 and 🔥 coexist -> clicking Buyer's badge removes ONLY 🔥
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('🔥'))?.click()`);
    const bothParticipantsVisible = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && el.textContent?.includes('🔥'))`,
      5000
    ));
    const buyerBadgeClickable = Boolean(await buyer.waitForCondition(
      `Boolean(document.querySelector('button.reaction-emoji-mine')) && document.querySelector('button.reaction-emoji-mine')?.textContent?.includes('🔥')`,
      4000
    ));
    await buyer.evalExpr(`document.querySelector('button.reaction-emoji-mine')?.click()`);
    const buyerBadgeRemovedOk = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && !el.textContent?.includes('🔥'))`,
      5000
    ));
    const sellerObservedRemoval = Boolean(await seller.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && !el.textContent?.includes('🔥'))`,
      9000
    ));
    // Seller also verifies removing own active reaction by re-selecting 👍 in picker, then adds 😊 -> 👍 rapidly
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await seller.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('👍'))?.click()`);
    const removedViaPicker = Boolean(await seller.waitForCondition(
      `document.querySelectorAll('.unimart-chat-reaction-badge-pill').length === 0`,
      5000
    ));
    // Re-add 👍 rapidly (😊 then 👍) to verify serialized order preserves 👍 cleanly
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await seller.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('😊'))?.click()`);
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await seller.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    await seller.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('👍'))?.click()`);
    const rapidFinalOk = Boolean(await seller.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && !el.textContent?.includes('😊'))`,
      6000
    ));
    pass('Reactions', 'Independent reactions, badge removal, picker toggle-off, and rapid sequential picks converge accurately',
      bothParticipantsVisible && buyerBadgeClickable && buyerBadgeRemovedOk && sellerObservedRemoval && removedViaPicker && rapidFinalOk);

    // Failed reaction request must not leave misleading reaction state on Buyer
    await buyer.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/conversations/*/messages/*/reactions', requestStage: 'Request' }]
    });
    const failReactOnce = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      await buyer.send('Fetch.fulfillRequest', {
        requestId: msg.params.requestId,
        responseCode: 503,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ message: 'Simulated reaction failure' })).toString('base64')
      }).catch(() => {});
    };
    buyer.ws.addEventListener('message', failReactOnce);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-airbnb-bubble')).find(b => b.textContent?.includes('Ananya'))?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-reaction-picker'))`, 4000);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-reaction-picker button')).find(b => b.textContent?.includes('👏'))?.click()`);
    await wait(500);
    const noFakeReactionOnFail = await buyer.evalExpr(
      `!Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👏'))`
    );
    buyer.ws.removeEventListener('message', failReactOnce);
    await buyer.send('Fetch.disable');
    pass('Reactions', 'Failed reaction request leaves no misleading phantom reaction state', noFakeReactionOnFail);

    // Reload Buyer -> verify single persisted 👍 reaction survived in MySQL across full reload
    await buyer.navigate(`${baseUrl}/`, 200);
    await buyer.waitForAuthSettled(8000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    const reactionPersistedAfterReload = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('👍') && !el.textContent?.includes('❤️'))`,
      6000
    ));
    pass('Reactions', 'Single persistent reaction survives reload', reactionPersistedAfterReload);

    // 5. Controlled post-commit network failure & Idempotent Retry regression (Section 37)
    // Intercept POST /messages: forward body to real backend directly via Node fetch so DB commits,
    // then fail the browser's Fetch response so the browser thinks network dropped after server commit!
    await buyer.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/conversations/*/messages', requestStage: 'Request' }]
    });
    const retryTestText = 'Idempotent retry message after simulated response drop';
    let interceptedClientMessageId = null;
    let interceptedConvId = null;

    const handleRetryIntercept = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqId = msg.params.requestId;
      const url = msg.params.request?.url || '';
      const method = msg.params.request?.method || 'GET';

      if (method === 'POST' && /\/api\/conversations\/(\d+)\/messages$/.test(url) && !interceptedClientMessageId) {
        const match = url.match(/\/api\/conversations\/(\d+)\/messages$/);
        interceptedConvId = match[1];
        const parsedBody = JSON.parse(msg.params.request.postData || '{}');
        interceptedClientMessageId = parsedBody.clientMessageId;

        // Forward genuinely to server via Buyer's real cookies so DB commits the row
        const buyerCookies = await apiLoginCookie(baseUrl, 'buyer.m6@chitkara.edu.in', 'BuyerPass#2026');
        const upstreamRes = await fetch(`${baseUrl}/api/conversations/${interceptedConvId}/messages`, {
          method: 'POST',
          headers: {
            Origin: baseUrl,
            'X-Requested-With': 'UniMart',
            'Content-Type': 'application/json',
            Cookie: buyerCookies
          },
          body: msg.params.request.postData
        });
        assert.equal(upstreamRes.status, 201, `Upstream commit expected 201, got ${upstreamRes.status}`);

        // Simulate browser losing connection BEFORE receiving server 201 response!
        await buyer.send('Fetch.failRequest', { requestId: reqId, errorReason: 'ConnectionReset' });
      } else {
        await buyer.send('Fetch.continueRequest', { requestId: reqId });
      }
    };
    buyer.ws.addEventListener('message', handleRetryIntercept);

    await setInputValue(buyer, '.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]', retryTestText);
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Send message"]')?.click()`);
    const retryBtnAppeared = Boolean(await buyer.waitForCondition(
      `Boolean(Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line button')).find(b => b.textContent?.trim() === 'Retry'))`,
      6000
    ));
    await buyer.send('Fetch.disable');
    buyer.ws.removeEventListener('message', handleRetryIntercept);

    assert.ok(interceptedClientMessageId && interceptedConvId, 'Expected intercepted POST with clientMessageId');

    // Now click Retry and inspect that exact same clientMessageId returns HTTP 200 idempotentReplay: true
    let replayClientMsgId = null;
    await buyer.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/conversations/*/messages', requestStage: 'Request' }]
    });
    const inspectRetryPayload = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqId = msg.params.requestId;
      if (msg.params.request?.method === 'POST') {
        const payload = JSON.parse(msg.params.request.postData || '{}');
        replayClientMsgId = payload.clientMessageId;
      }
      await buyer.send('Fetch.continueRequest', { requestId: reqId });
    };
    buyer.ws.addEventListener('message', inspectRetryPayload);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line button')).find(b => b.textContent?.trim() === 'Retry')?.click()`);
    const retryCleared = Boolean(await buyer.waitForCondition(
      `!Array.from(document.querySelectorAll('.unimart-chat-read-receipt-line button')).some(b => b.textContent?.trim() === 'Retry')`,
      6000
    ));
    await buyer.send('Fetch.disable');
    buyer.ws.removeEventListener('message', inspectRetryPayload);

    // Wait briefly for Seller poll then count occurrences of retryTestText across Seller & Buyer
    await wait(2500);
    const buyerCopyCount = await buyer.evalExpr(
      `Array.from(document.querySelectorAll('.unimart-chat-bubble-text')).filter(el => el.textContent === ${JSON.stringify(retryTestText)}).length`
    );
    const sellerCopyCount = await seller.evalExpr(
      `Array.from(document.querySelectorAll('.unimart-chat-bubble-text')).filter(el => el.textContent === ${JSON.stringify(retryTestText)}).length`
    );
    pass(
      'Idempotency',
      'Simulated post-commit response failure shows Retry, reuses exact clientMessageId, and guarantees zero duplicate rows',
      retryBtnAppeared && retryCleared && replayClientMsgId === interceptedClientMessageId && buyerCopyCount === 1 && sellerCopyCount === 1,
      `clientMsgId=${interceptedClientMessageId} buyerCopies=${buyerCopyCount} sellerCopies=${sellerCopyCount}`
    );

    // 6. Unauthorized 3rd student check (Section 14)
    const unauthConvRes = await fetch(`${baseUrl}/api/conversations/${interceptedConvId}`, {
      headers: { Cookie: thirdCookie }
    });
    const unauthMsgRes = await fetch(`${baseUrl}/api/conversations/${interceptedConvId}/messages`, {
      headers: { Cookie: thirdCookie }
    });
    pass('Authorization', 'Unauthorized 3rd student receives HTTP 404 on private conversation & messages', unauthConvRes.status === 404 && unauthMsgRes.status === 404);

    // 7. History pagination (beforeSeq) + scroll preservation + multi-page catch-up (Sections 13, 14)
    // Seed 44 extra messages directly into calcConv so total > 40 page size
    const buyerSeedCookie = await apiLoginCookie(baseUrl, 'buyer.m6@chitkara.edu.in', 'BuyerPass#2026');
    for (let i = 1; i <= 44; i++) {
      const c = i % 2 === 1 ? buyerSeedCookie : sellerCookie;
      const r = await fetch(`${baseUrl}/api/conversations/${interceptedConvId}/messages`, {
        method: 'POST',
        headers: {
          Origin: baseUrl,
          'X-Requested-With': 'UniMart',
          'Content-Type': 'application/json',
          Cookie: c
        },
        body: JSON.stringify({
          body: `Pagination seed message #${i}`,
          clientMessageId: `m6-seed-page-${i}`
        })
      });
      // Throttle-safe: stop before 30/min limit per user (22 buyer + 22 seller = 22 each < 30!)
      assert.equal(r.status, 201, `Seed message ${i} failed with ${r.status}`);
    }

    await buyer.navigate(`${baseUrl}/`, 200);
    await buyer.waitForAuthSettled(8000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    const hasLoadOlderBtn = Boolean(await buyer.waitForCondition(
      `Boolean(Array.from(document.querySelectorAll('button')).find(b => /load earlier messages/i.test(b.textContent || '')))`,
      6000
    ));
    const initialCount = await buyer.evalExpr(`document.querySelectorAll('.unimart-chat-bubble-text').length`);

    // Scroll to top, load older messages, verify count increases AND scrollTop does not snap back to bottom
    await buyer.evalExpr(`(() => {
      const stream = document.querySelector('.unimart-chat-stream');
      if (stream) stream.scrollTop = 0;
    })()`);
    await buyer.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /load earlier messages/i.test(b.textContent || ''))?.click()`);
    const olderLoadedOk = Boolean(await buyer.waitForCondition(
      `document.querySelectorAll('.unimart-chat-bubble-text').length > ${initialCount}`,
      6000
    ));
    const scrollPosAfterPrepend = await buyer.evalExpr(`(() => {
      const stream = document.querySelector('.unimart-chat-stream');
      return stream ? { top: stream.scrollTop, max: stream.scrollHeight - stream.clientHeight } : null;
    })()`);
    pass(
      'Pagination',
      'Initial history loads bounded 40 messages and beforeSeq loads earlier history without jumping to bottom',
      hasLoadOlderBtn && initialCount === 40 && olderLoadedOk && scrollPosAfterPrepend && scrollPosAfterPrepend.top < scrollPosAfterPrepend.max - 100
    );

    // 8. Adaptive polling lifecycle checks (Section 38 & 45): cadence, hidden pause, visibility resume, logout stop
    const pollStats = { activeCount: 0, hiddenCount: 0, resumeCount: 0, postLogoutCount: 0 };
    let pollPhase = 'active';
    await seller.send('Network.enable');
    const trackPoll = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Network.requestWillBeSent') return;
      const url = msg.params.request?.url || '';
      if (!/\/api\/conversations/.test(url)) return;
      if (pollPhase === 'active') pollStats.activeCount += 1;
      else if (pollPhase === 'hidden') pollStats.hiddenCount += 1;
      else if (pollPhase === 'resumed') pollStats.resumeCount += 1;
      else if (pollPhase === 'logged_out') pollStats.postLogoutCount += 1;
    };
    seller.ws.addEventListener('message', trackPoll);
    await wait(4500);
    pollPhase = 'hidden';
    await seller.evalExpr(`(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    await wait(3500);
    pollPhase = 'resumed';
    await seller.evalExpr(`(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`);
    await wait(800);
    seller.ws.removeEventListener('message', trackPoll);

    pass(
      'Polling',
      'Adaptive polling runs ~2s when active, pauses when tab hidden, and resumes immediately on visibility',
      pollStats.activeCount >= 2 && pollStats.hiddenCount <= 1 && pollStats.resumeCount >= 1,
      JSON.stringify(pollStats)
    );

    // 9. Draft isolation + MeetupReviewModal seller grouping (Section 39)
    // Add Arduino (Seller A) + Lab Coat (Seller B) to Cart and verify MeetupReviewModal drafts
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    await buyer.navigate(`${baseUrl}/listing/${arduinoListingId}`, 200);
    await buyer.waitForAuthSettled(6000);
    await buyer.waitForCondition(`Boolean(document.getElementById('detail-add-to-cart-btn'))`, 6000);
    await buyer.evalExpr(`document.getElementById('detail-add-to-cart-btn')?.click()`);
    const cartCount1 = await buyer.waitForCondition(`document.querySelector('button[title="Your Campus Cart"] .unimart-badge-count')?.textContent?.trim() === '1'`, 5000);
    assert.ok(cartCount1, 'Expected Cart count to reach 1 after adding Arduino Kit');

    await buyer.navigate(`${baseUrl}/listing/${coatListingId}`, 200);
    await buyer.waitForAuthSettled(6000);
    await buyer.waitForCondition(`Boolean(document.getElementById('detail-add-to-cart-btn'))`, 6000);
    await buyer.evalExpr(`document.getElementById('detail-add-to-cart-btn')?.click()`);
    const cartCount2 = await buyer.waitForCondition(`document.querySelector('button[title="Your Campus Cart"] .unimart-badge-count')?.textContent?.trim() === '2'`, 5000);
    assert.ok(cartCount2, 'Expected Cart count to reach 2 after adding Lab Coat');

    await buyer.evalExpr(`document.querySelector('button[title="Your Campus Cart"]')?.click()`);
    const reviewBtnReady = await buyer.waitForCondition(`Boolean(document.getElementById('cart-review-meetup-btn'))`, 5000);
    assert.ok(reviewBtnReady, 'Expected #cart-review-meetup-btn inside cart popover');
    await buyer.evalExpr(`document.getElementById('cart-review-meetup-btn')?.click()`);
    const meetupGroupsOk = Boolean(await buyer.waitForCondition(
      `document.querySelectorAll('.unimart-meetup-seller-card').length === 2`,
      5000
    ));
    await buyer.evalExpr(`document.querySelector('.unimart-meetup-seller-card button.unimart-meetup-cta-btn')?.click()`);
    const meetupDraftPrefilled = Boolean(await buyer.waitForCondition(
      `Boolean(document.querySelector('.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]')?.value?.includes('interested'))`,
      8000
    ));
    const cartCountStill2 = await buyer.evalExpr(`document.querySelector('button[title="Your Campus Cart"] .unimart-badge-count')?.textContent?.trim()`);
    const diagAlert = await buyer.evalExpr(`document.querySelector('.unimart-meetup-modal-box .alert')?.innerText || ''`);
    pass(
      'Meetup',
      'MeetupReviewModal groups multiple sellers, prefills editable draft without auto-sending or clearing cart',
      meetupGroupsOk && meetupDraftPrefilled && cartCountStill2 === '2',
      JSON.stringify({ meetupGroupsOk, meetupDraftPrefilled, cartCountStill2, diagAlert })
    );

    // Draft isolation between two conversations (Issue 16)
    const twoThreadsReady = await buyer.waitForCondition(
      `document.querySelectorAll('.unimart-chat-sidebar-item').length >= 2`,
      6000
    );
    assert.ok(twoThreadsReady, 'Expected both conversations loaded in sidebar for draft isolation test');
    const firstDraftTitle = await buyer.evalExpr(`document.querySelector('.unimart-chat-header-title')?.textContent?.trim() || ''`);
    await setInputValue(buyer, '.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]', 'Draft unique to Conv A');
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item:not(.active)')?.click()`);
    const switchedToSecond = await buyer.waitForCondition(
      `document.querySelector('.unimart-chat-header-title')?.textContent?.trim() !== ${JSON.stringify(firstDraftTitle)}`,
      5000
    );
    assert.ok(switchedToSecond, 'Expected header title to change when selecting second conversation');
    const secondDraftVal = await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]')?.value || ''`);
    await setInputValue(buyer, '.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]', 'Draft unique to Conv B');
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-sidebar-item')).find(el => el.textContent?.includes(${JSON.stringify(firstDraftTitle)}))?.click()`);
    const switchedBackToFirst = await buyer.waitForCondition(
      `document.querySelector('.unimart-chat-header-title')?.textContent?.trim() === ${JSON.stringify(firstDraftTitle)}`,
      5000
    );
    assert.ok(switchedBackToFirst, 'Expected header title to restore first conversation');
    const restoredFirstDraft = await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]')?.value || ''`);
    pass(
      'Drafts',
      'Conversation drafts stay strictly isolated across conversations (QA Issue 16)',
      !secondDraftVal.includes('Conv A') && restoredFirstDraft === 'Draft unique to Conv A',
      JSON.stringify({ firstDraftTitle, secondDraftVal, restoredFirstDraft })
    );

    // 10. Listing lifecycle: Sold continues meetup coordination -> Admin removal while open transitions thread to read-only history
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-sidebar-item')).find(el => el.textContent?.includes('M6 Graphing Calculator'))?.click()`);
    await buyer.waitForCondition(`/M6 Graphing Calculator/i.test(document.querySelector('.unimart-chat-header-title')?.textContent || '')`, 5000);

    const soldRes = await fetch(`${baseUrl}/api/listings/${calcListingId}/sold`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({ expectedListingVersion: 2 })
    });
    assert.equal(soldRes.status, 200, `Expected 200 marking sold, got ${soldRes.status}`);
    const buyerSawSoldNotice = Boolean(await buyer.waitForCondition(
      `document.querySelector('.unimart-airbnb-chat-window-card')?.innerText.includes('Sold')`,
      8000
    ));

    // Switch Buyer to M6 Arduino Kit conversation before Admin removes it
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-sidebar-item')).find(el => el.textContent?.includes('M6 Arduino Kit'))?.click()`);
    await buyer.waitForCondition(`/M6 Arduino Kit/i.test(document.querySelector('.unimart-chat-header-title')?.textContent || '')`, 5000);

    const remRes = await fetch(`${baseUrl}/api/admin/listings/${arduinoListingId}/remove`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ expectedListingVersion: 2, reason: 'M6 removed-listing read-only lifecycle verification' })
    });
    assert.equal(remRes.status, 200, `Expected 200 removing listing, got ${remRes.status}`);

    const removedReadOnlyOk = Boolean(await buyer.waitForCondition(
      `!document.querySelector('.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]') && /Removed Listing|removed|read-only/i.test(document.querySelector('.unimart-airbnb-chat-window-card')?.innerText || '')`,
      8000
    ));
    pass(
      'Lifecycle',
      'Sold listings remain visible and removed listings dynamically transition open chat to read-only history',
      buyerSawSoldNotice && removedReadOnlyOk,
      JSON.stringify({ buyerSawSoldNotice, removedReadOnlyOk })
    );

    // 11. Responsive layout & axe-core WCAG 2.1 AA across chat views in Light & Dark themes (Section 44)
    await buyer.evalExpr(`Array.from(document.querySelectorAll('.unimart-chat-sidebar-item')).find(el => el.textContent?.includes('M6 Graphing Calculator'))?.click()`);
    await wait(300);

    let overflowFailures = 0;
    for (const [w, h] of [VIEWPORTS[0], VIEWPORTS[1], VIEWPORTS[2], VIEWPORTS[5], VIEWPORTS[6], VIEWPORTS[7], VIEWPORTS[8]]) {
      await buyer.setViewport(w, h);
      await wait(120);
      const ok = await buyer.evalExpr(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
      if (!ok) overflowFailures++;
    }
    await buyer.setViewport(1366, 768);
    pass('Responsive', 'Zero horizontal overflow with ChatModal open across 320px..1920px viewports', overflowFailures === 0);

    const axeFailures = [];
    for (const theme of ['light', 'dark']) {
      await buyer.evalExpr(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      await wait(150);
      const violations = await buyer.evalExpr(`(async () => {
        if (!window.axe) { ${axeSource} }
        const res = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
        return res.violations.map(v => ({ id: v.id, count: v.nodes.length, targets: v.nodes.map(n => n.target) }));
      })()`);
      if (Array.isArray(violations) && violations.length > 0) {
        axeFailures.push({ theme, violations });
      }
    }
    await buyer.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
    pass('Accessibility', 'axe-core WCAG 2.1 AA scan passes with open active chat + badges (0 violations)', axeFailures.length === 0, JSON.stringify(axeFailures));

    // Close modal cleanly, test logout stops polling
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    pollPhase = 'logged_out';
    seller.ws.addEventListener('message', trackPoll);
    await signOut(seller);
    await wait(3000);
    seller.ws.removeEventListener('message', trackPoll);
    pass('Polling', 'Logout stops background polling immediately', pollStats.postLogoutCount === 0);

    // 12. Account-switch isolation race: delayed Buyer conversation list must NEVER populate Charlie after account switch
    await signOut(buyer);
    await signIn(buyer, baseUrl, 'buyer.m6@chitkara.edu.in', 'BuyerPass#2026', 'Rohan Buyer');
    await buyer.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/conversations*', requestStage: 'Request' }]
    });
    let delayedConvReqId = null;
    const onConvRace = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqId = msg.params.requestId;
      if (msg.params.request?.url?.endsWith('/api/conversations?page=1&pageSize=20') && !delayedConvReqId) {
        delayedConvReqId = reqId;
        return; // hold until Charlie signs in!
      }
      await buyer.send('Fetch.continueRequest', { requestId: reqId });
    };
    buyer.ws.addEventListener('message', onConvRace);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await wait(300);
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    await signOut(buyer);
    await signIn(buyer, baseUrl, 'third.m6@chitkara.edu.in', 'ThirdPass#2026', 'Charlie Third');
    if (delayedConvReqId) {
      await buyer.send('Fetch.fulfillRequest', {
        requestId: delayedConvReqId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        body: Buffer.from(JSON.stringify({ items: [{ id: 999999, listing: { id: 999, title: 'STALE_BUYER_LEAK' }, participant: { id: 1, name: 'LeakUser' } }] })).toString('base64')
      }).catch(() => {});
    }
    await buyer.send('Fetch.disable');
    buyer.ws.removeEventListener('message', onConvRace);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await wait(600);
    const leaked = await buyer.evalExpr(`document.body.innerText.includes('STALE_BUYER_LEAK')`);
    pass('AccountIsolation', 'Delayed Student A conversation response arriving after Student C login is discarded by epoch guard', !leaked);

    assert.equal(buyer.pageErrors.length, 0, `Buyer pageErrors: ${buyer.pageErrors.join(' | ')}`);
    assert.equal(seller.pageErrors.length, 0, `Seller pageErrors: ${seller.pageErrors.join(' | ')}`);
    assert.equal(buyerCtx.consoleErrors.length, 0, `Buyer consoleErrors: ${buyerCtx.consoleErrors.join(' | ')}`);
    assert.equal(sellerCtx.consoleErrors.length, 0, `Seller consoleErrors: ${sellerCtx.consoleErrors.join(' | ')}`);

    console.log(`\nM6 Genuine Multi-User Messaging Suite passed (${results.length} assertions) on ${browserBin}`);
    for (const r of results) {
      console.log(`  PASS [${r.group}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    }
  } finally {
    for (const ctx of [buyerCtx, sellerCtx]) {
      if (!ctx) continue;
      try { ctx.client.close(); } catch {}
      try { ctx.browserProc.kill('SIGKILL'); } catch {}
      try { fs.rmSync(ctx.userDataDir, { recursive: true, force: true }); } catch {}
    }
    for (const p of [previewProc, javaProc]) {
      if (!p) continue;
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(p.pid)], { stdio: 'ignore' });
      } else {
        p.kill('SIGKILL');
      }
    }
  }
}

runSuite()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nM6 CHAT BACKEND SUITE FAILED:', err);
    process.exit(1);
  });
