import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { wait, withBrowserSession } from './lib/cdp.mjs';

const require = createRequire(import.meta.url);
const axeSource = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const args = process.argv.slice(2);
const usePreview = args.includes('--preview');
const browser = args.includes('--edge') ? 'edge' : args.includes('--chrome') ? 'chrome' : 'auto';
const cdpPort = Number(process.env.CDP_PORT || (browser === 'edge' ? 9253 : 9252));
const previewPort = Number(process.env.UNIMART_PREVIEW_PORT || (browser === 'edge' ? 4179 : 4178));

async function signInWithCredentials(client, baseUrl, email, password, remember = true) {
  await client.navigate(`${baseUrl}/login`, 700);
  await client.evalExpr(`(() => {
    const trigger = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign in/i.test(b.textContent || '') && b.offsetParent !== null
    );
    if (trigger) trigger.click();
  })()`);
  await wait(250);

  await client.evalExpr(`(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const emailIn = document.getElementById('login-email');
    const passIn = document.getElementById('login-password');
    const remChk = document.getElementById('modalRemember');
    if (emailIn) { set.call(emailIn, ${JSON.stringify(email)}); emailIn.dispatchEvent(new Event('input', { bubbles: true })); }
    if (passIn) { set.call(passIn, ${JSON.stringify(password)}); passIn.dispatchEvent(new Event('input', { bubbles: true })); }
    if (remChk && remChk.checked !== ${JSON.stringify(remember)}) remChk.click();
  })()`);
  await wait(150);

  await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
  for (let i = 0; i < 40; i++) {
    await wait(150);
    const p = await client.evalExpr(`window.location.pathname`);
    if (p !== '/login' && p !== '/register') break;
  }
  await wait(450);
}

async function signOutViaNavbar(client) {
  await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.click()`);
  await wait(200);
  await client.evalExpr(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign out/i.test(b.textContent || '') && b.offsetParent !== null
    );
    if (btn) btn.click();
  })()`);
  await wait(450);
}

async function runSuite() {
  const results = [];
  const pass = (group, name, cond, detail = '') => {
    assert.ok(cond, `[${group}] ${name}${detail ? ` (${detail})` : ''}`);
    results.push({ group, name, detail });
  };

  let testedBrowserBin = '';

  await withBrowserSession(
    { preview: usePreview, port: cdpPort, previewPort, browser },
    async ({ client, baseUrl, browserBin }) => {
      testedBrowserBin = path.basename(browserBin);

      await client.navigate(`${baseUrl}/`, 700);
      await client.evalExpr(`localStorage.clear(); sessionStorage.clear();`);
      await client.navigate(`${baseUrl}/`, 800);

      // 1. PRODUCTION BUILD SECURITY & DEMO GATING
      await client.navigate(`${baseUrl}/admin?as=admin`, 700);
      const adminBlocked = await client.evalExpr(`window.location.pathname === '/' && !window.resetUniMartDemoData`);
      pass('Security', 'Ordinary build ignores ?as=admin and does not expose resetUniMartDemoData', adminBlocked);

      await client.navigate(`${baseUrl}/login`, 600);
      await client.evalExpr(`document.querySelector('.unimart-signin-pill')?.click()`);
      await wait(250);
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
      await wait(200);
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const n = document.getElementById('login-fullname');
        const id = document.getElementById('login-student-id');
        const em = document.getElementById('login-email');
        const pw = document.getElementById('login-password');
        const cp = document.getElementById('login-confirm-password');
        set.call(n, 'Campus Admin'); n.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(id, '!!!'); id.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(em, '@chitkara.edu.in'); em.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(pw, '      '); pw.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(cp, '      '); cp.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await wait(100);
      await client.evalExpr(`document.querySelector('.unimart-popup-box form button[type="submit"]')?.click()`);
      await wait(250);
      const regBlocked = await client.evalExpr(`(() => {
        const txt = document.querySelector('.unimart-popup-box')?.innerText || '';
        return /reserved/i.test(txt) && /digits/i.test(txt) && /valid chitkara email/i.test(txt) && window.location.pathname === '/login';
      })()`);
      pass('Validation', 'Registration rejects reserved admin name, symbols ID, blank local email, and whitespace password', regBlocked);

      // Remember me unchecked stores in sessionStorage cleanly
      await client.navigate(`${baseUrl}/`, 500);
      await signInWithCredentials(client, baseUrl, 'satkar0696.becse25@chitkara.edu.in', 'student123', false);
      const sessionStorageCheck = await client.evalExpr(`Boolean(sessionStorage.getItem('unimart_active_session_user_v1')) && !localStorage.getItem('unimart_active_session_user_v1')`);
      pass('Auth', 'Unchecked Remember me scopes session to sessionStorage only', sessionStorageCheck);

      // Invalid/forged session rejected
      await signOutViaNavbar(client);
      await client.evalExpr(`localStorage.setItem('unimart_active_session_user_v1', JSON.stringify({ id: 'forged_1', email: 'hack@gmail.com', role: 'admin', name: 'Hacker' }));`);
      await client.navigate(`${baseUrl}/admin`, 700);
      const forgedRejected = await client.evalExpr(`window.location.pathname === '/' && !localStorage.getItem('unimart_active_session_user_v1')`);
      pass('Security', 'Forged or invalid session object is cleared and denied /admin access', forgedRejected);

      // 2. SEARCH, FILTERS, NAVIGATION & SEO
      await client.navigate(`${baseUrl}/`, 700);
      const seoHome = await client.evalExpr(`(() => ({
        h1: document.querySelectorAll('h1').length >= 1,
        skip: Boolean(document.querySelector('a.unimart-skip-link[href="#main-content"]') && document.getElementById('main-content')),
        desc: Boolean(document.querySelector('meta[name="description"]')?.content),
        og: Boolean(document.querySelector('meta[property="og:title"]')?.content),
        titleOk: document.title.includes('UNIMART')
      }))()`);
      pass('SEO/A11y', 'Homepage provides H1, skip link + #main-content landmark, meta description, OG tags, and dynamic title', Object.values(seoHome).every(Boolean));

      // Two-word search space preservation (#3) & word-prefix matching (#48)
      await client.evalExpr(`(() => {
        const inp = document.querySelector('.unimart-search-shell input.unimart-search-input');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(inp, 'room spray');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await wait(350);
      const twoWordOk = await client.evalExpr(`(() => {
        const inp = document.querySelector('.unimart-search-shell input.unimart-search-input');
        return inp?.value === 'room spray' && document.querySelectorAll('.unimart-product-card').length === 1 && /Room Spray/i.test(document.body.innerText);
      })()`);
      pass('Search', 'Two-word query retains space while typing and matches Room Spray', twoWordOk);

      await client.navigate(`${baseUrl}/?q=approved`, 600);
      const statusExcluded = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length === 0`);
      await client.navigate(`${baseUrl}/?q=art`, 600);
      const wordPrefixOk = await client.evalExpr(`!/Arduino Starter Kit/i.test(document.body.innerText)`);
      pass('Search', 'Search excludes internal status token and avoids mid-word substring false positives', statusExcluded && wordPrefixOk);

      // Filter panel has zero duplicate DOM IDs (#52)
      await client.navigate(`${baseUrl}/`, 600);
      await client.evalExpr(`document.getElementById('marketplace-filters-btn')?.click()`);
      await wait(200);
      const noDupIds = await client.evalExpr(`(() => {
        const ids = Array.from(document.querySelectorAll('[id]')).map(el => el.id).filter(Boolean);
        return ids.length === new Set(ids).size;
      })()`);
      pass('Accessibility', 'Open MarketplaceFilters renders zero duplicate element IDs', noDupIds);

      // Category dropdown from listing detail works (#14) & title updates (#49)
      await client.navigate(`${baseUrl}/listing/1`, 700);
      const detailTitleOk = await client.evalExpr(`document.title.includes('Calculus') && document.title.includes('UNIMART')`);
      await client.evalExpr(`(() => {
        const sel = document.querySelector('select.unimart-search-cat-select');
        const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        set.call(sel, 'handmade-art');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await wait(500);
      const dropdownNavOk = await client.evalExpr(`window.location.pathname === '/' && window.location.search.includes('category=handmade-art')`);
      pass('Navigation', 'Category dropdown on ListingDetailsPage navigates cleanly with category param and dynamic title', detailTitleOk && dropdownNavOk);

      // 3. PHONE STICKY CART BAR & WEBP THUMBNAILS (#9, #18)
      await client.setViewport(390, 844);
      await client.navigate(`${baseUrl}/listing/1`, 700);
      const mobileStickyOk = await client.evalExpr(`(() => {
        const bar = document.querySelector('.unimart-detail-mobile-sticky-bar');
        const cartBtn = Array.from(bar?.querySelectorAll('button') || []).find(b => /Cart/i.test(b.textContent || ''));
        const r = cartBtn?.getBoundingClientRect();
        return Boolean(r && r.width > 0 && r.right <= 390 && document.documentElement.scrollWidth <= window.innerWidth);
      })()`);
      pass('Layout', '390px phone sticky Cart bar keeps action buttons fully inside viewport', mobileStickyOk);
      await client.setViewport(1366, 768);

      // WebP thumbnails transfer verification
      await client.send('Network.enable');
      const loadedAssets = [];
      client.ws.addEventListener('message', (event) => {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Network.responseReceived') {
          const r = msg.params?.response;
          if (r?.url && /\.(webp|jpg|jpeg|png)/i.test(r.url)) {
            loadedAssets.push({ url: r.url, mime: r.mimeType, encodedDataLength: r.encodedDataLength || 0 });
          }
        }
      });
      await client.navigate(`${baseUrl}/`, 900);
      const webpCheck = await client.evalExpr(`(() => {
        const imgs = Array.from(document.querySelectorAll('.unimart-card-image'));
        return imgs.length > 0 && imgs.every(img => img.complete && img.naturalWidth > 0 && /\\.webp/i.test(img.currentSrc || img.src));
      })()`);
      const homeProductImgs = loadedAssets.filter((a) => /assets\/.*\.webp/i.test(a.url));
      const noBigJpgOnHome = !loadedAssets.some((a) => /(calculus|arduino_kit|tote_bag|matcha_mug).*\.jpg/i.test(a.url));
      pass('Performance', 'Homepage cards load compressed .webp thumbnails instead of 6.8 MB full JPEGs', webpCheck && homeProductImgs.length >= 6 && noBigJpgOnHome);

      // Blocked external CDN test (#27)
      await client.send('Network.setBlockedURLs', { urls: ['*cdn.jsdelivr.net*', '*fonts.googleapis.com*', '*fonts.gstatic.com*'] });
      await client.navigate(`${baseUrl}/`, 800);
      const offlineFontsOk = await client.evalExpr(`(() => {
        const nav = document.querySelector('.unimart-dash-nav');
        const sellBtn = document.querySelector('.unimart-sell-btn');
        const rNav = nav?.getBoundingClientRect();
        return Boolean(nav && sellBtn && rNav.height < 140 && sellBtn.getBoundingClientRect().height > 20);
      })()`);
      await client.send('Network.setBlockedURLs', { urls: [] });
      pass('Reliability', 'Navbar & local Bootstrap/Material Symbols render properly when external CDNs are blocked', offlineFontsOk);

      // 4. DATA INTEGRITY, NULL PRICE, QUOTA ROLLBACK, SELL VALIDATIONS & MODERATION (#1, #10, #11, #12, #13, #15, #17, #23, #24, #43-#46, #53)
      await signInWithCredentials(client, baseUrl, 'satkar0696.becse25@chitkara.edu.in', 'student123', true);
      await client.navigate(`${baseUrl}/`, 600);

      // Inject null price listing safely
      await client.evalExpr(`(() => {
        const list = JSON.parse(localStorage.getItem('unimart_db_listings_v6') || '[]');
        list.unshift({
          id: 9991,
          seller_id: 'student_a',
          title: 'Free Null Price Test Item',
          category_id: 'other',
          price: null,
          original_price: null,
          item_condition: 'Good',
          meetup_spot: 'Library Entrance',
          description: 'Testing null price safety fallback without crashing cards.',
          status: 'approved',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        });
        localStorage.setItem('unimart_db_listings_v6', JSON.stringify(list));
      })()`);
      await client.navigate(`${baseUrl}/`, 700);
      const nullPriceSafe = await client.evalExpr(`document.body.innerText.includes('Price unavailable') && document.querySelectorAll('.unimart-product-card').length >= 8`);
      pass('Stability', 'Listing with null price renders fallback without crashing marketplace grid', nullPriceSafe);

      // Logo click while signed in stays signed in (#20)
      await client.evalExpr(`document.querySelector('.unimart-logo-group')?.click()`);
      await wait(300);
      const logoKeepsSession = await client.evalExpr(`window.location.pathname === '/' && Boolean(document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Satkar'))`);
      pass('Navigation', 'Navbar logo navigates home while keeping active signed-in session', logoKeepsSession);

      // Sell modal validations & unsaved changes guard (#23, #24, #43, #44, #45, #46)
      await client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
      for (let i = 0; i < 25; i++) {
        await wait(120);
        if (await client.evalExpr(`Boolean(document.getElementById('listing-title'))`)) break;
      }
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const t = document.getElementById('listing-title');
        const p = document.getElementById('listing-price');
        const m = document.getElementById('listing-orig-price');
        if (t) { set.call(t, '!!!!!!!!'); t.dispatchEvent(new Event('input', { bubbles: true })); }
        if (p) { set.call(p, '99.5'); p.dispatchEvent(new Event('input', { bubbles: true })); }
        if (m) { set.call(m, '50'); m.dispatchEvent(new Event('input', { bubbles: true })); }
      })()`);
      await wait(150);
      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
      await wait(200);
      const sellValidationOk = await client.evalExpr(`(() => {
        const txt = document.querySelector('.unimart-sell-modal-box')?.innerText || '';
        return /at least 3 letters/i.test(txt) && /whole rupee/i.test(txt) && /greater than your selling price/i.test(txt);
      })()`);
      pass('Validation', 'Sell Step 1 blocks punctuation-only titles, decimals, and MRP <= selling price', sellValidationOk);

      // Unsaved changes guard on Escape
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await wait(200);
      const unsavedPromptShown = await client.evalExpr(`Boolean(document.getElementById('sell-unsaved-warning')) && Boolean(document.getElementById('sell-discard-confirm-btn'))`);
      pass('Forms', 'Pressing Escape on dirty Sell form displays unsaved-changes confirmation instead of losing input', unsavedPromptShown);
      await client.evalExpr(`document.getElementById('sell-discard-confirm-btn')?.click()`);
      await wait(200);

      // Step 2 keyboard dropzone is a native <button> (#24) & duplicate title warning (#46)
      await client.evalExpr(`document.querySelector('.unimart-sell-btn')?.click()`);
      await wait(200);
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const setTxt = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        const t = document.getElementById('listing-title');
        set.call(t, 'Free Null Price Test Item'); t.dispatchEvent(new Event('input', { bubbles: true }));
        const c = document.getElementById('listing-category');
        c.value = 'lab-engineering-gear'; c.dispatchEvent(new Event('change', { bubbles: true }));
        const p = document.getElementById('listing-price');
        set.call(p, '500'); p.dispatchEvent(new Event('input', { bubbles: true }));
        const ms = document.getElementById('listing-meetup');
        ms.value = 'Library Entrance'; ms.dispatchEvent(new Event('change', { bubbles: true }));
        const d = document.getElementById('listing-description');
        setTxt.call(d, 'Complete student engineering kit checked before handoff.'); d.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await wait(150);
      const dupWarningOk = await client.evalExpr(`Boolean(document.getElementById('sell-duplicate-title-warning'))`);
      await client.evalExpr(`document.getElementById('listing-condition-trigger')?.click()`);
      await wait(120);
      await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-condition-dropdown [role="option"]')).find(b => /Good/i.test(b.textContent || ''))?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
      await wait(100);
      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
      await wait(200);
      const dropzoneIsBtn = await client.evalExpr(`document.querySelector('.unimart-photo-dropzone')?.tagName === 'BUTTON'`);
      pass('Forms', 'Step 1 warns on duplicate active listing title and Step 2 dropzone is a keyboard-focusable <button>', dupWarningOk && dropzoneIsBtn, `dup=${dupWarningOk}, dropBtn=${dropzoneIsBtn}, alerts=${await client.evalExpr(`JSON.stringify(Array.from(document.querySelectorAll('.unimart-sell-modal-box [role="alert"]')).map(el => el.textContent))`)}`);
      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box .unimart-close-btn')?.click()`);
      await wait(150);
      await client.evalExpr(`document.getElementById('sell-discard-confirm-btn')?.click()`);
      await wait(200);

      // Chat post-reload send + date + draft isolation (#8, #16, #33, #47)
      await client.navigate(`${baseUrl}/listing/1`, 700);
      await client.evalExpr(`document.getElementById('detail-chat-seller-btn')?.click()`);
      for (let i = 0; i < 25; i++) {
        await wait(120);
        if (await client.evalExpr(`Boolean(document.querySelector('.unimart-chat-airbnb-textarea'))`)) break;
      }
      await client.evalExpr(`(() => {
        const ta = document.querySelector('.unimart-chat-airbnb-textarea');
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        if (ta) { set.call(ta, 'First message before reload'); ta.dispatchEvent(new Event('input', { bubbles: true })); }
      })()`);
      await wait(100);
      await client.evalExpr(`document.querySelector('.unimart-chat-airbnb-send-btn')?.click()`);
      await wait(300);
      // Navigate and reload cleanly -> open chat again -> send second message + inspect date + maxLength
      await client.navigate(`${baseUrl}/`, 800);
      await client.evalExpr(`document.querySelector('.unimart-chat-floating-btn')?.click()`);
      for (let i = 0; i < 25; i++) {
        await wait(120);
        if (await client.evalExpr(`Boolean(document.querySelector('.unimart-chat-airbnb-textarea'))`)) break;
      }
      const chatFeaturesOk = await client.evalExpr(`(() => {
        const ta = document.querySelector('.unimart-chat-airbnb-textarea');
        return ta?.maxLength === 1000;
      })()`);
      await client.evalExpr(`(() => {
        const ta = document.querySelector('.unimart-chat-airbnb-textarea');
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        if (ta) { set.call(ta, 'Second message after reload'); ta.dispatchEvent(new Event('input', { bubbles: true })); }
      })()`);
      await wait(100);
      await client.evalExpr(`document.querySelector('.unimart-chat-airbnb-send-btn')?.click()`);
      await wait(300);
      const postReloadSent = await client.evalExpr(`(() => {
        const txt = document.querySelector('.unimart-airbnb-chat-window-card')?.innerText || '';
        return txt.includes('Second message after reload') && !/15 mins/i.test(txt);
      })()`);
      pass('Chat', 'Post-reload follow-up message persists cleanly with 1000-char limit and no hardcoded 15 mins text', chatFeaturesOk && postReloadSent, `maxLenOk=${chatFeaturesOk}, sentOk=${postReloadSent}, winOpen=${await client.evalExpr(`Boolean(document.querySelector('.unimart-airbnb-chat-window-card'))`)}, convCount=${await client.evalExpr(`document.querySelectorAll('.unimart-chat-sidebar-item').length`)}`);

      // 5. ADMIN MODERATION INTEGRITY + AXE-CORE ON /admin (#1, #11, #12, #13, #17, #35, #53)
      await signOutViaNavbar(client);
      await signInWithCredentials(client, baseUrl, 'admin@chitkara.edu.in', 'Unimart@123', true);
      await client.navigate(`${baseUrl}/admin`, 800);
      const adminAxe = await (async () => {
        const fails = [];
        for (const themeMode of ['light', 'dark']) {
          await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${themeMode}')`);
          await wait(250);
          const scanResult = await client.evalExpr(`(async () => {
            if (!window.axe) { ${axeSource} }
            const r = await window.axe.run(document, {
              runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] }
            });
            return r.violations.map(v => ({ id: v.id, impact: v.impact, count: v.nodes.length, nodes: v.nodes.slice(0, 5).map(n => ({ t: n.target, h: n.html.slice(0, 140), s: n.failureSummary })) }));
          })()`);
          if (Array.isArray(scanResult) && scanResult.length > 0) {
            fails.push({ route: '/admin', themeMode, violations: scanResult });
          }
        }
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
        return fails;
      })();

      // 6. WCAG AXE-CORE SCAN ON PUBLIC/STUDENT SCREENS IN LIGHT & DARK THEMES (#35)
      await signOutViaNavbar(client);
      await signInWithCredentials(client, baseUrl, 'satkar0696.becse25@chitkara.edu.in', 'student123', true);
      const axeRoutes = ['/', '/listing/1', '/saved', '/login'];
      let axeFailures = [...adminAxe];
      for (const route of axeRoutes) {
        for (const themeMode of ['light', 'dark']) {
          await client.navigate(`${baseUrl}${route}`, 700);
          await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${themeMode}')`);
          await wait(250);
          const scanResult = await client.evalExpr(`(async () => {
            if (!window.axe) { ${axeSource} }
            const r = await window.axe.run(document, {
              runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] }
            });
            return r.violations.map(v => ({ id: v.id, impact: v.impact, count: v.nodes.length, nodes: v.nodes.slice(0, 5).map(n => ({ t: n.target, h: n.html.slice(0, 140), s: n.failureSummary })) }));
          })()`);
          if (Array.isArray(scanResult) && scanResult.length > 0) {
            axeFailures.push({ route, themeMode, violations: scanResult });
          }
        }
      }
      await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
      pass('Accessibility', 'axe-core WCAG 2.1 AA scan across 5 routes in light & dark modes', axeFailures.length === 0, axeFailures.length ? JSON.stringify(axeFailures) : '0 violations across 10 route/theme pairs');

      // Reset browser state & inspect zero uncaught runtime errors
      assert.equal(client.pageErrors.length, 0, `Uncaught page errors: ${client.pageErrors.join(' | ')}`);

      console.log(`\nExternal QA Suite passed (${results.length} assertions) on ${testedBrowserBin}`);
      for (const item of results) {
        console.log(`  PASS [${item.group}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
      }
    }
  );
}

runSuite().catch((err) => {
  console.error('\nEXTERNAL QA SUITE FAILED:', err);
  process.exit(1);
});
