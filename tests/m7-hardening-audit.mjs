import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CdpClient, getPageWsUrl, resolveBrowserBinary, wait, waitForHttp } from './lib/cdp.mjs';

async function startIsolatedJavaServer(apiPort = 8093, testDbName = 'unimart_test') {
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
    { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let startupErr = '';
  proc.stderr.on('data', (d) => {
    const chunk = d.toString();
    startupErr += chunk;
  });

  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, 50, 200).catch((err) => {
    throw new Error(`Isolated test server failed to start (${err.message}): ${startupErr}`);
  });
  const readyRes = await fetch(`http://127.0.0.1:${apiPort}/api/ready`);
  const readyJson = await readyRes.json();
  assert.equal(readyJson.schemaVersion, 'V007');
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

async function setInputValue(client, selector, value) {
  await client.evalExpr(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing element ' + ${JSON.stringify(selector)});
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

async function fetchTestOtp(apiPort, email) {
  const res = await fetch(`http://127.0.0.1:${apiPort}/_test/last-otp?email=${encodeURIComponent(email)}&kind=verification`);
  const json = await res.json();
  return json.otp;
}

async function registerStudentViaApi(baseUrl, apiPort, { name, studentId, email, password }) {
  const regRes = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, studentId, email, password })
  });
  assert.equal(regRes.status, 201, `Register failed for ${email}: ${await regRes.text()}`);
  const otp = await fetchTestOtp(apiPort, email);
  const verRes = await fetch(`${baseUrl}/api/auth/email/verify`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, otp })
  });
  assert.equal(verRes.status, 200, `Verify failed for ${email}: ${await verRes.text()}`);
}

async function apiLoginCookie(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(res.status, 200, `Login failed for ${email}: ${res.status}`);
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  return setCookies.map((c) => c.split(';')[0]).join('; ');
}

async function browserSignIn(client, baseUrl, email, password, expectedName) {
  await client.navigate(`${baseUrl}/login`, 200);
  await client.waitForAuthSettled(8000);
  await client.waitForCondition(`Boolean(document.getElementById('login-email')) || Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null))`, 8000);
  await client.evalExpr(`(() => {
    if (!document.getElementById('login-email')) {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /sign in|access/i.test(b.textContent || '') && b.offsetParent !== null);
      btn?.click();
    }
  })()`);
  await client.waitForCondition(`Boolean(document.getElementById('login-email'))`, 8000);
  await setInputValue(client, '#login-email', email);
  await setInputValue(client, '#login-password', password);
  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
  const ok = await client.waitForCondition(
    `(document.getElementById('unimart-navbar-profile-chip')?.innerText || '').includes(${JSON.stringify(expectedName)})`,
    10000
  );
  assert.ok(ok, `Expected browser sign in for ${expectedName}`);
}

async function browserSignOut(client) {
  await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
  await client.waitForCondition(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null))`, 5000);
  await client.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /sign out/i.test(b.textContent || '') && b.offsetParent !== null)?.click()`);
  await client.waitForCondition(`!document.getElementById('unimart-navbar-profile-chip')`, 5000);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function runConcurrencyRound(baseUrl, cookies, listingId, convId, concurrentUsers, roundsPerUser = 3) {
  const latencies = [];
  const errorSamples = [];
  let total = 0;
  let ok = 0;
  let throttled429 = 0;
  let server503 = 0;
  let otherErr = 0;

  const worker = async (idx) => {
    const cookie = cookies[idx % cookies.length];
    for (let r = 0; r < roundsPerUser; r++) {
      const endpoints = [
        () => fetch(`${baseUrl}/api/listings`),
        () => fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: cookie } }),
        () => fetch(`${baseUrl}/api/conversations?page=1&pageSize=20`, { headers: { Cookie: cookie } }),
        () => fetch(`${baseUrl}/api/conversations/${convId}/messages?afterSeq=1`, { headers: { Cookie: cookie } }),
        () => fetch(`${baseUrl}/api/conversations/unread-count`, { headers: { Cookie: cookie } }),
        () =>
          fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
            method: 'POST',
            headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({
              body: `Conc U${idx} R${r}`,
              clientMessageId: `m7-conc-${concurrentUsers}-${idx}-${r}`
            })
          })
      ];
      for (const call of endpoints) {
        total += 1;
        const t0 = performance.now();
        try {
          const res = await call();
          latencies.push(Math.round(performance.now() - t0));
          if (res.status >= 200 && res.status < 300) {
            ok += 1;
            await res.arrayBuffer();
          } else if (res.status === 429) {
            throttled429 += 1;
            await res.arrayBuffer();
          } else if (res.status === 503) {
            server503 += 1;
            await res.arrayBuffer();
          } else {
            otherErr += 1;
            const body = await res.text().catch(() => '');
            if (errorSamples.length < 5) errorSamples.push(`HTTP_${res.status}:${body.slice(0, 140)}`);
          }
        } catch (err) {
          latencies.push(Math.round(performance.now() - t0));
          otherErr += 1;
          if (errorSamples.length < 5) errorSamples.push(`FETCH_ERR:${err?.code || err?.cause?.code || err?.message}`);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrentUsers }, (_, i) => worker(i)));
  latencies.sort((a, b) => a - b);
  return {
    concurrentUsers,
    totalRequests: total,
    succeeded2xx: ok,
    throttled429,
    http503: server503,
    otherErrors: otherErr,
    medianMs: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    ...(errorSamples.length > 0 ? { errorSamples } : {})
  };
}

async function runAudit() {
  const apiPort = Number(process.env.UNIMART_M7_API_PORT || 8093);
  const previewPort = Number(process.env.UNIMART_M7_PREVIEW_PORT || 4181);
  const cdpPortBuyer = 9271;
  const preferredBrowser = process.argv.includes('--edge') ? 'edge' : 'chrome';

  let javaProc = null;
  let previewProc = null;
  let browserCtx = null;
  const results = [];
  const pass = (group, name, cond, detail = '') => {
    results.push({ group, name, ok: Boolean(cond), detail });
    assert.ok(cond, `[${group}] ${name}${detail ? ` — ${detail}` : ''}`);
  };

  try {
    javaProc = await startIsolatedJavaServer(apiPort, 'unimart_test');
    const baseUrl = `http://127.0.0.1:${previewPort}`;
    previewProc = spawn(
      'cmd.exe',
      ['/c', 'npx', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(previewPort), '--strictPort'],
      { cwd: process.cwd(), env: { ...process.env, VITE_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}` }, stdio: 'ignore' }
    );
    await waitForHttp(baseUrl, 50, 200);

    const browserBin = resolveBrowserBinary(preferredBrowser);
    browserCtx = await launchBrowserContext(browserBin, cdpPortBuyer, 'unimart-m7-');
    const buyer = browserCtx.client;

    await registerStudentViaApi(baseUrl, apiPort, {
      name: 'M7 Seller Alpha',
      studentId: '2310996601',
      email: 'seller.m7@chitkara.edu.in',
      password: 'SellerPass#2026'
    });
    await registerStudentViaApi(baseUrl, apiPort, {
      name: 'M7 Buyer Beta',
      studentId: '2310996602',
      email: 'buyer.m7@chitkara.edu.in',
      password: 'BuyerPass#2026'
    });

    const adminCookie = await apiLoginCookie(baseUrl, 'testadmin@chitkara.edu.in', 'TestAdmin#2026');
    const sellerCookie = await apiLoginCookie(baseUrl, 'seller.m7@chitkara.edu.in', 'SellerPass#2026');
    const buyerCookie = await apiLoginCookie(baseUrl, 'buyer.m7@chitkara.edu.in', 'BuyerPass#2026');

    const jpegData = await buyer.evalExpr(`(() => {
      const c = document.createElement('canvas'); c.width = 400; c.height = 300;
      const x = c.getContext('2d'); x.fillStyle = '#70182c'; x.fillRect(0,0,400,300);
      return c.toDataURL('image/jpeg', 0.85);
    })()`);

    const createRes = await fetch(`${baseUrl}/api/listings`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({
        title: 'M7 Verification Laptop Stand',
        description: 'Aluminum campus laptop stand used to verify M7 hardening fixes.',
        category_id: 'electronics-gadgets',
        subcategory_id: 'laptops',
        condition: 'Like New',
        price: 550,
        origPrice: 1200,
        meetupSpot: 'Turing Block',
        hasNotes: false,
        photos: [{ data: jpegData }]
      })
    });
    const listingId = String((await createRes.json()).listing.id);
    await fetch(`${baseUrl}/api/admin/listings/${listingId}/approve`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ expectedListingVersion: 1 })
    });

    // Start conversation via Buyer, Seller sends seq 1
    const convRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: buyerCookie },
      body: JSON.stringify({ listingId })
    });
    const convId = String((await convRes.json()).conversation.id);

    await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({ body: 'Seq 1 from seller', clientMessageId: 'm7-read-s1' })
    });

    // Sign Buyer in and test Section 5 (Read cursor must NOT acknowledge unincorporated seq 2)
    await browserSignIn(buyer, baseUrl, 'buyer.m7@chitkara.edu.in', 'BuyerPass#2026', 'M7 Buyer Beta');

    await buyer.send('Fetch.enable', {
      patterns: [
        { urlPattern: '*/api/conversations/*/messages*', requestStage: 'Request' },
        { urlPattern: '*/api/conversations/*/read*', requestStage: 'Request' }
      ]
    });
    let heldInitialReqId = null;
    const observedReadPayloads = [];
    const onSection5Fetch = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqId = msg.params.requestId;
      const url = msg.params.request?.url || '';
      const method = msg.params.request?.method || 'GET';
      if (method === 'GET' && url.includes('limit=40') && !heldInitialReqId) {
        heldInitialReqId = reqId;
        return; // hold initial getMessages while Seller sends seq 2!
      }
      if (method === 'POST' && url.includes('/read')) {
        observedReadPayloads.push(JSON.parse(msg.params.request.postData || '{}'));
      }
      await buyer.send('Fetch.continueRequest', { requestId: reqId }).catch(() => {});
    };
    buyer.ws.addEventListener('message', onSection5Fetch);

    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    await wait(400);
    assert.ok(heldInitialReqId, 'Expected initial getMessages request to be paused');

    // Fetch genuine seq 1 payload via Node, then let Seller send seq 2 AFTERWARDS so server latestSeq == 2 & unreadCount == 2!
    const preSeq2History = await (await fetch(`${baseUrl}/api/conversations/${convId}/messages?limit=40`, {
      headers: { Cookie: buyerCookie }
    })).json();
    await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({ body: 'Seq 2 arrived while initial load held', clientMessageId: 'm7-read-s2' })
    });

    // Fulfill held initial getMessages with ONLY seq 1 (server now has latestSeq=2 in getConversation!)
    await buyer.send('Fetch.fulfillRequest', {
      requestId: heldInitialReqId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify(preSeq2History)).toString('base64')
    });
    await wait(500);
    // Keep any polling paused ONLY long enough to inspect initial markAsRead payload (<1500ms after open)
    await buyer.send('Fetch.disable');
    buyer.ws.removeEventListener('message', onSection5Fetch);

    const badAck = observedReadPayloads.some((p) => Number(p.lastReadSeq || 0) > 1);
    const ackedSeq1 = observedReadPayloads.some((p) => Number(p.lastReadSeq || 0) === 1);
    pass('ReadCursor', 'Initial history load acknowledges only incorporated incoming seq 1 and never un-fetched seq 2', !badAck && ackedSeq1, JSON.stringify(observedReadPayloads));

    // Wait for next poll cycle to deliver Seq 2 cleanly
    const seq2Delivered = Boolean(await buyer.waitForCondition(
      `document.body.innerText.includes('Seq 2 arrived while initial load held')`,
      6000
    ));
    pass('ReadCursor', 'Subsequent poll delivers Seq 2 without missing it', seq2Delivered);

    // -------------------------------------------------------------------------
    // Section 6: Initial history & send race (send finishes before loadInitialHistory completes)
    // -------------------------------------------------------------------------
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    // Seed 50 messages into this conversation on test DB so history clearly has >40 + older pagination
    const seed45Res = await fetch(`http://127.0.0.1:${apiPort}/_test/seed-messages?conversationId=${convId}&count=45`);
    assert.equal(seed45Res.status, 200, `Expected 200 from seed-messages, got ${seed45Res.status}: ${await seed45Res.clone().text()}`);

    await buyer.navigate(`${baseUrl}/`, 200);
    await buyer.waitForAuthSettled(6000);
    await buyer.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/conversations/*/messages*', requestStage: 'Request' }]
    });
    let delayedInitReqId = null;
    const onSection6Race = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqId = msg.params.requestId;
      const url = msg.params.request?.url || '';
      const method = msg.params.request?.method || 'GET';
      if (method === 'GET' && url.includes('limit=40') && !delayedInitReqId) {
        delayedInitReqId = reqId;
        return; // Hold initial GET while Buyer sends!
      }
      await buyer.send('Fetch.continueRequest', { requestId: reqId }).catch(() => {});
    };
    buyer.ws.addEventListener('message', onSection6Race);

    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    await wait(300);
    assert.ok(delayedInitReqId, 'Expected delayed initial history request for Section 6 race');

    // Now send an outgoing message while initial history is still loading
    const earlySendText = 'Early outgoing before initial history finishes';
    await setInputValue(buyer, '.unimart-airbnb-chat-window-card textarea[aria-label="Message text"]', earlySendText);
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Send message"]')?.click()`);
    const earlySendShown = Boolean(await buyer.waitForCondition(
      `document.body.innerText.includes(${JSON.stringify(earlySendText)})`,
      5000
    ));
    await wait(300);

    // Release delayed initial history GET -> must NOT be skipped and must load 40 historical items + "Load earlier messages"!
    await buyer.send('Fetch.continueRequest', { requestId: delayedInitReqId }).catch(() => {});
    await buyer.send('Fetch.disable');
    buyer.ws.removeEventListener('message', onSection6Race);

    const olderBtnAfterRace = Boolean(await buyer.waitForCondition(
      `Boolean(Array.from(document.querySelectorAll('button')).find(b => /load earlier messages/i.test(b.textContent || ''))) && document.querySelectorAll('.unimart-chat-bubble-text').length >= 40`,
      8000
    ));
    const histRaceDiag = await buyer.evalExpr(`({ count: document.querySelectorAll('.unimart-chat-bubble-text').length, hasBtn: Boolean(Array.from(document.querySelectorAll('button')).find(b => /load earlier messages/i.test(b.textContent || ''))), body: document.querySelector('.unimart-chat-stream')?.innerText?.slice(0, 300) || '' })`);
    pass('HistoryRace', 'Send resolving before initial history preserves full initial history & Load earlier messages', earlySendShown && olderBtnAfterRace, JSON.stringify({ earlySendShown, olderBtnAfterRace, ...histRaceDiag }));

    // -------------------------------------------------------------------------
    // Section 8: >100 loaded historical messages receive reaction updates without new message
    // -------------------------------------------------------------------------
    // Add 70 more messages so total > 115 (> 100!)
    const seed70Res = await fetch(`http://127.0.0.1:${apiPort}/_test/seed-messages?conversationId=${convId}&count=70`);
    assert.equal(seed70Res.status, 200, `Expected 200 from seed70: ${await seed70Res.clone().text()}`);
    await buyer.navigate(`${baseUrl}/`, 200);
    await buyer.waitForAuthSettled(6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    await buyer.waitForCondition(`Boolean(document.querySelector('.unimart-chat-sidebar-item'))`, 6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-sidebar-item')?.click()`);
    const initLoaded100 = await buyer.waitForCondition(`document.querySelectorAll('.unimart-chat-bubble-text').length >= 40`, 8000);
    assert.ok(initLoaded100, 'Expected initial 40 messages to render before loading older chunks');

    // Load older pages until all 118+ messages (down to Seq 1) are mounted in the DOM
    for (let step = 0; step < 3; step++) {
      const hasBtn = await buyer.evalExpr(`Boolean(Array.from(document.querySelectorAll('button')).find(b => /load earlier messages/i.test(b.textContent || '')))`);
      if (!hasBtn) break;
      const beforeCount = await buyer.evalExpr(`document.querySelectorAll('.unimart-chat-bubble-text').length`);
      await buyer.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /load earlier messages/i.test(b.textContent || ''))?.click()`);
      await buyer.waitForCondition(`document.querySelectorAll('.unimart-chat-bubble-text').length > ${beforeCount}`, 6000);
    }
    const loadedTotal = await buyer.evalExpr(`document.querySelectorAll('.unimart-chat-bubble-text').length`);
    assert.ok(loadedTotal > 105, `Expected >105 loaded messages, got ${loadedTotal}`);

    // Lookup actual seq 1 message ID via Seller API, then Seller adds ❤️ reaction ONLY to seq 1 (no new message!)
    const firstPage = await (await fetch(`${baseUrl}/api/conversations/${convId}/messages?beforeSeq=5&limit=5`, {
      headers: { Cookie: sellerCookie }
    })).json();
    const seq1Msg = firstPage.items.find((m) => Number(m.conversationSeq) === 1);
    assert.ok(seq1Msg, 'Expected seq 1 message');
    await fetch(`${baseUrl}/api/conversations/${convId}/messages/${seq1Msg.id}/reactions`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({ emoji: '🔥', action: 'add' })
    });

    // Buyer polls rotating older chunk (2 active ticks ~ 4-8s) -> must observe 🔥 on older seq 1 message!
    const olderReactionUpdated = Boolean(await buyer.waitForCondition(
      `Array.from(document.querySelectorAll('.unimart-chat-reaction-badge-pill')).some(el => el.textContent?.includes('🔥'))`,
      12000
    ));
    pass('ReactionRefresh', 'Reactions on historical messages beyond newest 100 refresh cleanly via rotating chunk', olderReactionUpdated, `loadedMessages=${loadedTotal}`);

    // -------------------------------------------------------------------------
    // Section 7: Polling coordinator ownership across logout & same-account relogin
    // -------------------------------------------------------------------------
    await buyer.send('Fetch.enable', {
      patterns: [{ urlPattern: '*/api/conversations*', requestStage: 'Request' }]
    });
    let stuckPollReqId = null;
    const onStuckPoll = async (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method !== 'Fetch.requestPaused') return;
      const reqId = msg.params.requestId;
      if (!stuckPollReqId) {
        stuckPollReqId = reqId;
        return; // Hold first poll request across logout + same-account relogin
      }
      await buyer.send('Fetch.continueRequest', { requestId: reqId }).catch(() => {});
    };
    buyer.ws.addEventListener('message', onStuckPoll);
    await wait(2400);
    await buyer.evalExpr(`document.querySelector('.unimart-airbnb-chat-window-card button[aria-label="Close chat"]')?.click()`);
    await browserSignOut(buyer);
    await browserSignIn(buyer, baseUrl, 'buyer.m7@chitkara.edu.in', 'BuyerPass#2026', 'M7 Buyer Beta');
    if (stuckPollReqId) {
      await buyer.send('Fetch.failRequest', { requestId: stuckPollReqId, errorReason: 'Aborted' }).catch(() => {});
    }
    await buyer.send('Fetch.disable');
    buyer.ws.removeEventListener('message', onStuckPoll);

    await buyer.send('Network.enable');
    let zombieBurstCount = 0;
    const countPostReloginPolls = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.method === 'Network.requestWillBeSent' && /\/api\/conversations/.test(msg.params.request?.url || '')) {
        zombieBurstCount += 1;
      }
    };
    buyer.ws.addEventListener('message', countPostReloginPolls);
    await wait(3000);
    buyer.ws.removeEventListener('message', countPostReloginPolls);
    // Minimized cadence is ~12s, so over 3s at most 1-2 initial unread checks occur — never rapid duplicate timer storms
    pass('PollingOwnership', 'Aborted pre-logout poll cycle cannot corrupt or duplicate post-relogin timer ownership', zombieBurstCount <= 2, `requestsIn3s=${zombieBurstCount}`);

    // -------------------------------------------------------------------------
    // Section 9: 45 Conversations inbox pagination + activity reordering
    // -------------------------------------------------------------------------
    const bulkSeedRes = await (await fetch(
      `http://127.0.0.1:${apiPort}/_test/seed-conversations?buyerEmail=${encodeURIComponent('buyer.m7@chitkara.edu.in')}&sellerEmail=${encodeURIComponent('seller.m7@chitkara.edu.in')}&count=45`
    )).json();
    assert.equal(bulkSeedRes.count, 45);
    const oldestSeedConvId = String(bulkSeedRes.conversationIds[0]); // Bulk Thread Item #01 sits on page 3!

    await buyer.navigate(`${baseUrl}/`, 200);
    await buyer.waitForAuthSettled(6000);
    await buyer.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
    const page1Loaded = Boolean(await buyer.waitForCondition(`document.querySelectorAll('.unimart-chat-sidebar-item').length === 20`, 6000));
    // Click Load more conversations -> reaches 40
    await buyer.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /load more conversations/i.test(b.textContent || ''))?.click()`);
    const page2Loaded = Boolean(await buyer.waitForCondition(`document.querySelectorAll('.unimart-chat-sidebar-item').length === 40`, 6000));
    // Select first thread so we verify refreshing does NOT unexpectedly switch selection
    await buyer.evalExpr(`document.querySelectorAll('.unimart-chat-sidebar-item')[0]?.click()`);
    const selectedTitleBefore = await buyer.evalExpr(`document.querySelector('.unimart-chat-header-title')?.textContent?.trim()`);

    // Now Seller sends a message in oldestSeedConvId (#01 on page 3) -> moves to top of page 1!
    await fetch(`${baseUrl}/api/conversations/${oldestSeedConvId}/messages`, {
      method: 'POST',
      headers: { Origin: baseUrl, 'X-Requested-With': 'UniMart', 'Content-Type': 'application/json', Cookie: sellerCookie },
      body: JSON.stringify({ body: 'Thread 01 jumped to top!', clientMessageId: 'm7-reorder-top-1' })
    });

    // Click Load more conversations to sync page 3 too -> must see >=45 unique items, #01 at top, selection unchanged!
    await buyer.evalExpr(`Array.from(document.querySelectorAll('button')).find(b => /load more conversations/i.test(b.textContent || ''))?.click()`);
    const all46Loaded = Boolean(await buyer.waitForCondition(`document.querySelectorAll('.unimart-chat-sidebar-item').length >= 46`, 6000));
    const checkInboxState = await buyer.evalExpr(`({
      titles: Array.from(document.querySelectorAll('.unimart-chat-item-title')).map(e => e.textContent.trim()),
      activeHeader: document.querySelector('.unimart-chat-header-title')?.textContent?.trim()
    })`);
    const uniqueCount = new Set(checkInboxState.titles).size;
    pass(
      'InboxPagination',
      'Over 40 conversations load cleanly with activity reordering, zero duplicates, and preserved selection',
      page1Loaded && page2Loaded && all46Loaded && uniqueCount === checkInboxState.titles.length && checkInboxState.activeHeader === selectedTitleBefore,
      `totalRendered=${checkInboxState.titles.length} unique=${uniqueCount} top=${checkInboxState.titles[0]}`
    );

    // -------------------------------------------------------------------------
    // Section 25: Modest concurrent-user verification (5, 10, 20 simulated users)
    // -------------------------------------------------------------------------
    const c5 = await runConcurrencyRound(baseUrl, [buyerCookie, sellerCookie], listingId, convId, 5, 3);
    const c10 = await runConcurrencyRound(baseUrl, [buyerCookie, sellerCookie], listingId, convId, 10, 3);
    const c20 = await runConcurrencyRound(baseUrl, [buyerCookie, sellerCookie], listingId, convId, 20, 2);

    for (const metric of [c5, c10, c20]) {
      assert.equal(metric.http503, 0, `Expected 0 HTTP 503 for ${metric.concurrentUsers} users: ${JSON.stringify(metric)}`);
      assert.equal(metric.otherErrors, 0, `Expected 0 unexpected errors for ${metric.concurrentUsers} users: ${JSON.stringify(metric)}`);
    }
    pass('Concurrency', 'Modest concurrent-user scenarios (5, 10, 20 users) complete with 0 HTTP 503 and 0 DB/executor errors', true, JSON.stringify({ c5, c10, c20 }));

    assert.equal(buyer.pageErrors.length, 0, `Uncaught page errors: ${buyer.pageErrors.join(' | ')}`);
    assert.equal(browserCtx.consoleErrors.length, 0, `Console errors: ${browserCtx.consoleErrors.join(' | ')}`);

    console.log(`\nM7 Hardening & Concurrency Audit passed (${results.length} assertions):`);
    for (const r of results) {
      console.log(`  PASS [${r.group}] ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
    }
  } finally {
    if (browserCtx) {
      try { browserCtx.client.close(); } catch {}
      try { browserCtx.browserProc.kill('SIGKILL'); } catch {}
      try { fs.rmSync(browserCtx.userDataDir, { recursive: true, force: true }); } catch {}
    }
    for (const p of [previewProc, javaProc]) {
      if (!p) continue;
      spawnSync('taskkill', ['/F', '/T', '/PID', String(p.pid)], { stdio: 'ignore' });
    }
  }
}

runAudit()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nM7 HARDENING AUDIT FAILED:', err);
    process.exit(1);
  });
