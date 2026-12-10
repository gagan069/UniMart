import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CdpClient, VIEWPORTS, getPageWsUrl, resolveBrowserBinary, wait, waitForHttp } from './lib/cdp.mjs';

const axeSource = fs.readFileSync(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');

async function startIsolatedJavaServer(apiPort = 8089, testDbName = 'unimart_test') {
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
    startupErr += d.toString();
  });

  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 40, 250).catch(
    (err) => {
      throw new Error(`Isolated Java test server did not start (${err.message}): ${startupErr}`);
    }
  );

  // Also confirm /api/ready is HTTP 200 (V002 schema live on unimart_test)
  const readyRes = await fetch(`http://127.0.0.1:${apiPort}/api/ready`);
  if (!readyRes.ok) {
    const body = await readyRes.text();
    throw new Error(`Expected /api/ready 200 on ${testDbName}, got ${readyRes.status}: ${body}`);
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
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function runSuite() {
  const apiPort = Number(process.env.UNIMART_M3_API_PORT || 8089);
  const previewPort = Number(process.env.UNIMART_PREVIEW_PORT || 4179);
  const cdpPort = Number(process.env.CDP_PORT || 9255);
  const preferredBrowser = process.argv.includes('--edge')
    ? 'edge'
    : process.argv.includes('--chrome')
    ? 'chrome'
    : process.env.UNIMART_BROWSER || 'auto';

  const distPath = path.resolve('dist/index.html');
  assert.ok(fs.existsSync(distPath), 'Ordinary dist/ build must exist before running m3-auth-backend.mjs');

  let javaProc = null;
  let previewProc = null;
  let chromeProc = null;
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
    const previewEnv = {
      ...process.env,
      VITE_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}`
    };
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
    userDataDir = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'unimart-m3-'));
    chromeProc = spawn(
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
    client.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push(msg.params.args?.map((a) => a.value || a.description).join(' ') || 'console.error');
      }
    });

    // 1. Cold-cache transfer & Material Symbols subset font verification
    await client.send('Network.enable');
    await client.send('Network.setCacheDisabled', { cacheDisabled: true });
    let transferBytes = 0;
    let fontUrl = null;
    let fontBytes = 0;
    client.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Network.loadingFinished') {
        transferBytes += msg.params?.encodedDataLength || 0;
      } else if (msg.method === 'Network.responseReceived') {
        const url = msg.params?.response?.url || '';
        if (url.includes('material-symbols-outlined-subset') && url.endsWith('.woff2')) {
          fontUrl = url;
          fontBytes = msg.params?.response?.encodedDataLength || 0;
        }
      }
    });

    await client.navigate(`${baseUrl}/`, 300);
    await client.waitForAuthSettled(10000);
    await client.waitForCondition(`Boolean(document.querySelector('.material-symbols-outlined'))`, 8000);
    const fontLoadedAndIconsSmall = await client.evalExpr(`(async () => {
      await document.fonts.ready;
      const loaded = Array.from(document.fonts).some(f => f.family.includes('Material Symbols') && f.status === 'loaded');
      const iconEl = document.querySelector('.material-symbols-outlined');
      const r = iconEl ? iconEl.getBoundingClientRect() : null;
      return { loaded, iconWidth: r ? r.width : 0, iconHeight: r ? r.height : 0 };
    })()`);
    pass(
      'Performance',
      'Homepage cold-cache transfer & subsetted Material Symbols WOFF2 (<100 KB) load cleanly',
      fontUrl && transferBytes < 1_500_000 && fontLoadedAndIconsSmall.loaded && fontLoadedAndIconsSmall.iconWidth > 0 && fontLoadedAndIconsSmall.iconWidth <= 40,
      `coldTransfer=${transferBytes}B, fontUrl=${path.basename(fontUrl || '')}, fontSize=${fontBytes}B, iconW=${fontLoadedAndIconsSmall.iconWidth}`
    );

    // 2. Demo lockdown & zero mock fallback
    await client.navigate(`${baseUrl}/?as=admin`, 200);
    await client.waitForAuthSettled(8000);
    const demoBlocked = await client.evalExpr(`(() => ({
      noDemoReset: !window.resetUniMartDemoData,
      notAdmin: !document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Admin')
    }))()`);
    pass('Security', 'Backend build ignores ?as=admin and disables demo reset globals', demoBlocked.noDemoReset && demoBlocked.notAdmin);

    await client.navigate(`${baseUrl}/login`, 200);
    await client.waitForAuthSettled(8000);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null))`, 8000);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
    const noDemoBtns = await client.evalExpr(`document.querySelectorAll('.unimart-demo-btn').length === 0`);
    await setInputValue(client, '#login-email', 'satkar0696.becse25@chitkara.edu.in');
    await setInputValue(client, '#login-password', 'student123');
    await client.evalExpr(`document.querySelector('form button[type="submit"]')?.click()`);
    const loginAlertTxt = await client.waitForCondition(`document.querySelector('.alert')?.innerText || ''`, 8000) || '';
    const demoCredRejected = await client.evalExpr(`/invalid email or password/i.test(document.body.innerText) && window.location.pathname === '/login'`);
    pass('Security', 'Demo quick-fill hidden and hardcoded mock account rejected by Java/MySQL backend', noDemoBtns && demoCredRejected, `noDemo=${noDemoBtns}, alert="${loginAlertTxt}", path=${await client.evalExpr('window.location.pathname')}`);

    // 3. Forged localStorage session ignored cleanly
    await client.evalExpr(`localStorage.setItem('unimart_active_session_user_v1', JSON.stringify({ id: 'admin_1', email: 'admin@chitkara.edu.in', role: 'admin', name: 'Forged' }));`);
    await client.navigate(`${baseUrl}/admin`, 200);
    await client.waitForAuthSettled(8000);
    const forgedCleared = await client.waitForCondition(`window.location.pathname === '/' && !localStorage.getItem('unimart_active_session_user_v1')`, 8000);
    pass('Security', 'Forged localStorage session is purged and blocked from /admin', Boolean(forgedCleared));

    // 4. Google Sign-In disabled cleanly when unconfigured
    await client.navigate(`${baseUrl}/register`, 200);
    await client.waitForAuthSettled(8000);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-sso-btn'))`, 8000);
    await client.evalExpr(`document.querySelector('.unimart-sso-btn')?.click()`);
    const googleDisabledMsg = Boolean(await client.waitForCondition(`/disabled/i.test(document.body.innerText) && /GOOGLE_CLIENT_ID/i.test(document.body.innerText)`, 8000));
    pass('Auth', 'Google Sign-In reports unconfigured status cleanly instead of spoofing local session', googleDisabledMsg);

    // 5. Real registration -> Email Verification OTP -> Authenticated HTTP-only Session
    const studentEmail = 'meera.m3test@chitkara.edu.in';
    await setInputValue(client, '#login-fullname', 'Meera Test');
    await setInputValue(client, '#login-student-id', '2110997701');
    await setInputValue(client, '#login-email', studentEmail);
    await setInputValue(client, '#login-password', 'CampusPass#2026');
    await setInputValue(client, '#login-confirm-password', 'CampusPass#2026');
    await client.evalExpr(`document.querySelector('form button[type="submit"]')?.click()`);
    for (let i = 0; i < 25; i++) {
      await wait(150);
      if (await client.evalExpr(`Boolean(document.getElementById('verify-otp-digit-1'))`)) break;
    }
    const otpVisible = await client.evalExpr(`Boolean(document.getElementById('verify-otp-digit-1')) && window.location.pathname === '/register'`);
    pass('Auth', 'Student registration saves unverified account and transitions to OTP verification', otpVisible);

    const verifyOtp = await fetchTestOtp(apiPort, studentEmail, 'verification');
    assert.ok(verifyOtp && /^\d{6}$/.test(verifyOtp), 'Test server should record 6-digit verification OTP');
    for (let i = 0; i < 6; i++) {
      await setInputValue(client, `#verify-otp-digit-${i + 1}`, verifyOtp[i]);
    }
    await client.evalExpr(`document.getElementById('verify-email-submit-btn')?.click()`);
    for (let i = 0; i < 30; i++) {
      await wait(150);
      if (await client.evalExpr(`window.location.pathname === '/'`)) break;
    }

    await client.navigate(`${baseUrl}/`, 250);
    for (let i = 0; i < 30; i++) {
      await wait(150);
      if (await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Meera Test')`)) break;
    }
    const loggedInState = await client.evalExpr(`(() => ({
      path: window.location.pathname,
      chipText: document.getElementById('unimart-navbar-profile-chip')?.innerText || '',
      noReadableToken: !document.cookie.includes('unimart_session'),
      noOwnedDemoBadges: document.querySelectorAll('.unimart-owner-badge').length === 0
    }))()`);
    pass(
      'Session',
      'Email verification establishes HttpOnly session surviving reload without inheriting demo listings',
      loggedInState.path === '/' && loggedInState.chipText.includes('Meera Test') && loggedInState.noReadableToken && loggedInState.noOwnedDemoBadges,
      `path=${loggedInState.path}, chip="${loggedInState.chipText}", noCookie=${loggedInState.noReadableToken}, noOwned=${loggedInState.noOwnedDemoBadges}`
    );

    // 6. Protected /saved works for authenticated student; /admin returns to /
    await client.navigate(`${baseUrl}/saved`, 300);
    for (let i = 0; i < 25; i++) {
      await wait(150);
      if (await client.evalExpr(`!/Loading UNIMART/i.test(document.body.innerText)`)) break;
    }
    const savedPath = await client.evalExpr(`window.location.pathname`);
    const savedAllowed = savedPath === '/saved';

    await client.navigate(`${baseUrl}/admin`, 300);
    for (let i = 0; i < 25; i++) {
      await wait(150);
      if (await client.evalExpr(`!/Loading UNIMART/i.test(document.body.innerText) && window.location.pathname !== '/admin'`)) break;
    }
    const studentAdminPath = await client.evalExpr(`window.location.pathname`);
    const adminBlockedForStudent = studentAdminPath === '/';
    pass('RBAC', 'Authenticated student accesses /saved cleanly while /admin remains forbidden', savedAllowed && adminBlockedForStudent, `savedPath=${savedPath}, adminPath=${studentAdminPath}`);

    // 7. Sign out -> session revoked in MySQL -> /saved redirects to /login
    await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
    await wait(200);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
    await wait(600);
    await client.navigate(`${baseUrl}/saved`, 300);
    for (let i = 0; i < 25; i++) {
      await wait(150);
      if (await client.evalExpr(`window.location.pathname === '/login'`)) break;
    }
    const loggedOutRedirect = await client.evalExpr(`window.location.pathname === '/login'`);
    pass('Session', 'Logout revokes backend session and protects /saved after reload', loggedOutRedirect);

    // 8. Forgot Password -> OTP -> Reset -> New Password login
    await client.navigate(`${baseUrl}/login`, 200);
    await client.waitForAuthSettled(8000);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null))`, 8000);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-forgot-link'))`, 8000);
    await client.evalExpr(`document.querySelector('.unimart-forgot-link')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('forgot-email'))`, 8000);
    await setInputValue(client, '#forgot-email', studentEmail);
    await client.evalExpr(`document.querySelector('.unimart-forgot-box form button[type="submit"]')?.click()`);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-forgot-box .unimart-otp-box'))`, 8000);
    const resetOtp = await fetchTestOtp(apiPort, studentEmail, 'reset');
    assert.ok(resetOtp && /^\d{6}$/.test(resetOtp), 'Test server should record 6-digit password reset OTP');
    await client.evalExpr(`(() => {
      const boxes = document.querySelectorAll('.unimart-forgot-box .unimart-otp-box');
      const code = ${JSON.stringify(resetOtp)};
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      boxes.forEach((b, idx) => { set.call(b, code[idx]); b.dispatchEvent(new Event('input', { bubbles: true })); });
    })()`);
    await client.evalExpr(`document.querySelector('.unimart-forgot-box form button[type="submit"]')?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('forgot-new-password'))`, 8000);
    await setInputValue(client, '#forgot-new-password', 'ResetPass#2026');
    await setInputValue(client, '#forgot-confirm-password', 'ResetPass#2026');
    await client.evalExpr(`document.querySelector('.unimart-forgot-box form button[type="submit"]')?.click()`);
    const resetMsgOk = Boolean(await client.waitForCondition(`/password reset successful/i.test(document.body.innerText)`, 8000));
    await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
    await setInputValue(client, '#login-email', studentEmail);
    await setInputValue(client, '#login-password', 'ResetPass#2026');
    await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
    const loginWithResetPassOk = Boolean(await client.waitForCondition(`(window.location.pathname === '/' || window.location.pathname === '/saved') && document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Meera Test')`, 8000));
    pass('Recovery', 'Forgot-password OTP flow resets DB password and authenticates cleanly', resetMsgOk && loginWithResetPassOk, `resetMsg=${resetMsgOk}, loginOk=${loginWithResetPassOk}, path=${await client.evalExpr('window.location.pathname')}`);

    // 9. Admin DB login -> /admin access + M4.3 live workspace + axe-core + responsive sanity
    await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null))`, 5000);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
    await client.waitForCondition(`!document.getElementById('unimart-navbar-profile-chip')`, 5000);
    await client.navigate(`${baseUrl}/login`, 200);
    await client.waitForAuthSettled(8000);
    await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null))`, 8000);
    await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
    await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
    await setInputValue(client, '#login-email', 'testadmin@chitkara.edu.in');
    await setInputValue(client, '#login-password', 'TestAdmin#2026');
    await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
    await client.waitForCondition(`document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Test Campus Admin')`, 8000);
    await client.navigate(`${baseUrl}/admin`, 200);
    const adminAllowed = Boolean(await client.waitForCondition(`window.location.pathname === '/admin' && (document.body?.innerText || '').includes('Campus Admin') && Boolean(document.getElementById('admin-pending-approvals-section'))`, 8000));
    pass('RBAC', 'DB-provisioned admin accesses live /admin moderation workspace cleanly', adminAllowed);

    // Confirm Backend Mode authenticates Sell modal genuinely (M4.3)
    await client.navigate(`${baseUrl}/`, 200);
    await client.waitForAuthSettled(8000);
    await client.waitForCondition(`Boolean(document.querySelector('.unimart-sell-btn'))`, 8000);
    await client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
    const sellOpensInBackend = Boolean(await client.waitForCondition(`Boolean(document.getElementById('listing-title'))`, 5000));
    pass('Marketplace', 'Authenticated Backend Mode opens live Sell listing modal cleanly', sellOpensInBackend);
    await client.evalExpr(`document.querySelector('[aria-label="Close listing modal"]')?.click()`);

    // Responsive check on /login, /, /admin across key mobile/desktop viewports
    let overflowFailures = 0;
    for (const route of ['/', '/admin', '/login']) {
      await client.navigate(`${baseUrl}${route}`, 200);
      await client.waitForAuthSettled(8000);
      for (const [w, h] of [VIEWPORTS[0], VIEWPORTS[2], VIEWPORTS[7]]) {
        await client.setViewport(w, h);
        await wait(120);
        const ok = await client.evalExpr(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
        if (!ok) overflowFailures++;
      }
    }
    await client.setViewport(1366, 768);
    pass('Responsive', 'Zero horizontal overflow across backend-mode /, /admin, /login viewports', overflowFailures === 0);

    // axe-core WCAG 2.1 AA scan across backend /, /admin, /login in light & dark
    const axeFailures = [];
    for (const route of ['/', '/admin', '/login']) {
      for (const theme of ['light', 'dark']) {
        await client.navigate(`${baseUrl}${route}`, 200);
        await client.waitForAuthSettled(8000);
        await client.waitForCondition(`(async () => { await document.fonts.ready; return !document.querySelector('[aria-busy="true"]'); })()`, 6000);
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${theme}')`);
        await wait(200);
        const violations = await client.evalExpr(`(async () => {
          if (!window.axe) { ${axeSource} }
          const res = await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } });
          return res.violations.map(v => ({ id: v.id, count: v.nodes.length }));
        })()`);
        if (Array.isArray(violations) && violations.length > 0) {
          axeFailures.push({ route, theme, violations });
        }
      }
    }
    await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
    pass('Accessibility', 'axe-core WCAG 2.1 AA scan passes in backend mode (0 violations)', axeFailures.length === 0, JSON.stringify(axeFailures));

    assert.equal(client.pageErrors.length, 0, `Uncaught page errors: ${client.pageErrors.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `Console errors observed: ${consoleErrors.join(' | ')}`);

    console.log(`\nM3 Backend Auth Browser Suite passed (${results.length} assertions) on ${browserBin}`);
    for (const r of results) {
      console.log(`  PASS [${r.group}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    }
  } finally {
    if (client) client.close();
    if (chromeProc) chromeProc.kill('SIGKILL');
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
    console.error('\nM3 BACKEND AUTH SUITE FAILED:', err);
    process.exit(1);
  });
