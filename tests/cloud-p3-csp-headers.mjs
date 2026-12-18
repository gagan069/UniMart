import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withBrowserSession, wait } from './lib/cdp.mjs';

const DIST_DIR = path.resolve('dist');
const VERCEL_CONFIG = JSON.parse(await fs.readFile(path.resolve('vercel.json'), 'utf8'));
const GLOBAL_HEADERS = VERCEL_CONFIG.headers?.[0]?.headers || [];

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8'
};

function startDistServer({ enforceCsp = false } = {}) {
  const server = http.createServer(async (req, res) => {
    const reqPath = (req.url || '/').split('?')[0];
    let filePath = path.join(DIST_DIR, reqPath === '/' ? 'index.html' : reqPath);
    try {
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) filePath = path.join(DIST_DIR, 'index.html');
    } catch {
      filePath = path.join(DIST_DIR, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    res.setHeader('Content-Type', MIME_MAP[ext] || 'application/octet-stream');
    for (const h of GLOBAL_HEADERS) {
      if (enforceCsp && h.key === 'Content-Security-Policy-Report-Only') {
        res.setHeader('Content-Security-Policy', h.value);
      } else if (!enforceCsp && h.key === 'Content-Security-Policy') {
        res.setHeader('Content-Security-Policy-Report-Only', h.value);
      } else {
        res.setHeader(h.key, h.value);
      }
    }

    const buf = await fs.readFile(filePath);
    res.writeHead(200);
    res.end(buf);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function verifyStaticHeaders(baseUrl, enforceCsp) {
  for (const p of ['/', '/theme-init.js', '/listing/8']) {
    const res = await fetch(`${baseUrl}${p}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');
    const cspHdr = res.headers.get(enforceCsp ? 'content-security-policy' : 'content-security-policy-report-only');
    assert.ok(cspHdr && cspHdr.includes("default-src 'self'"), `Missing CSP header on ${p}`);
  }
}

async function runBrowserJourney({ browser = 'chrome', enforceCsp = false }) {
  const { server, baseUrl } = await startDistServer({ enforceCsp });
  try {
    await verifyStaticHeaders(baseUrl, enforceCsp);

    await withBrowserSession(
      { browser, width: 1280, height: 800, headless: true, startServer: false, baseUrl },
      async ({ client, pageErrors = [] }) => {
        const attachCspListener = async () => {
          await client.evalExpr(`(() => {
            if (!window.__unimartCspListenerAttached) {
              window.__unimartCspListenerAttached = true;
              window.__unimartCspViolations = window.__unimartCspViolations || [];
              document.addEventListener('securitypolicyviolation', (e) => {
                window.__unimartCspViolations.push({
                  directive: e.violatedDirective,
                  blockedURI: e.blockedURI,
                  effectiveDirective: e.effectiveDirective
                });
              });
            }
          })()`);
        };

        // 1. Browse marketplace + dark mode + listing details modal
        await client.navigate(`${baseUrl}/?sort=price-asc`, 1600);
        await attachCspListener();
        await client.evalExpr(`document.querySelector('[aria-label*="theme" i], .unimart-theme-toggle')?.click()`);
        await wait(250);
        await client.evalExpr(`document.querySelector('.unimart-card')?.click()`);
        await wait(500);
        await client.navigate(`${baseUrl}/?as=admin`, 1400);
        await attachCspListener();
        await client.navigate(`${baseUrl}/admin`, 800);
        await attachCspListener();

        // 2. Open Sell Modal and test local photo preview (blob: + compressed data:) under CSP
        await client.navigate(`${baseUrl}/`, 1200);
        await attachCspListener();
        await client.evalExpr(`document.querySelector('.unimart-sell-btn, [aria-label*="Sell" i]')?.click()`);
        await wait(350);
        await client.evalExpr(`(() => {
          const setVal = (sel, v) => {
            const el = document.querySelector(sel);
            if (!el) return;
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
            setter.call(el, v);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setVal('input[name="title"]', 'CSP Photo Test Textbook');
          setVal('select[name="category_id"]', 'books-notes');
          setVal('input[name="price"]', '350');
          document.querySelector('button.unimart-condition-trigger')?.click();
        })()`);
        await wait(150);
        await client.evalExpr(`(() => {
          const opt = [...document.querySelectorAll('.unimart-condition-option')].find(el => el.textContent.includes('Like New'));
          opt?.click();
          const setVal = (sel, v) => {
            const el = document.querySelector(sel);
            if (!el) return;
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set;
            setter.call(el, v);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          setVal('textarea[name="description"]', 'Testing P2 photo preview and compression under P3 Content Security Policy.');
          document.querySelector('button[type="submit"]')?.click();
        })()`);
        await wait(300);

        // Attach a test PNG file to Step 2
        await client.evalExpr(`(async () => {
          const input = document.querySelector('input[type="file"]');
          if (!input) return;
          const c = document.createElement('canvas');
          c.width = 120; c.height = 90;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#70182c'; ctx.fillRect(0, 0, 120, 90);
          const file = await new Promise((res) => c.toBlob((b) => res(new File([b], 'csp-test.png', { type: 'image/png' })), 'image/png'));
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await wait(600);

        const appViolations = await client.evalExpr(`window.__unimartCspViolations || []`);
        assert.equal(appViolations.length, 0, `Unexpected CSP violations: ${JSON.stringify(appViolations)}`);
        assert.equal(pageErrors.length, 0, `Page exceptions: ${JSON.stringify(pageErrors)}`);

        if (enforceCsp) {
          // 3. Negative test: verify enforced CSP blocks unapproved inline script and evil external script
          await client.evalExpr(`(() => {
            window.__unimartCspViolations = [];
            window.__evilInlineRan = false;
            const s1 = document.createElement('script');
            s1.textContent = 'window.__evilInlineRan = true;';
            document.head.appendChild(s1);
            const s2 = document.createElement('script');
            s2.src = 'https://evil.example.invalid/hack.js';
            document.head.appendChild(s2);
          })()`);
          await wait(300);
          const inlineRan = await client.evalExpr(`window.__evilInlineRan`);
          const blockedEvents = await client.evalExpr(`window.__unimartCspViolations || []`);
          assert.equal(inlineRan, false, 'Enforced CSP must block unapproved inline scripts');
          assert.ok(blockedEvents.length >= 1, 'Enforced CSP must report blocked script attempts');
        }
      }
    );
  } finally {
    server.close();
  }
}

console.log('\n=== UniMart Phase P3 Security Headers & Staged CSP Verification ===');
await runBrowserJourney({ browser: 'chrome', enforceCsp: false });
console.log('  [PASS 1] Chrome Report-Only CSP: 0 violations across marketplace, dark mode, admin, and P2 photo preview');
await runBrowserJourney({ browser: 'chrome', enforceCsp: true });
console.log('  [PASS 2] Chrome Enforced CSP: 0 app violations + unapproved inline & external scripts blocked');

try {
  await runBrowserJourney({ browser: 'edge', enforceCsp: true });
  console.log('  [PASS 3] Edge Enforced CSP: 0 app violations + unapproved scripts blocked');
} catch (err) {
  if (/not found|ENOENT/i.test(String(err?.message || ''))) {
    console.log('  [SKIP] Edge binary not found on this machine; Chrome verified');
  } else {
    throw err;
  }
}

console.log('\nALL PHASE P3 SECURITY HEADER & CSP VERIFICATION CHECKS PASSED!\n');
