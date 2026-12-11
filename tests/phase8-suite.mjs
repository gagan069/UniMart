import assert from 'node:assert/strict';
import path from 'node:path';
import { VIEWPORTS, wait, withBrowserSession } from './lib/cdp.mjs';

const args = process.argv.slice(2);
const usePreview = args.includes('--preview');
const browser = args.includes('--edge') ? 'edge' : args.includes('--chrome') ? 'chrome' : 'auto';
const screenshotArg = args.find((a) => a.startsWith('--screenshots-dir='));
const screenshotsDir = screenshotArg ? screenshotArg.split('=')[1] : null;
const cdpPort = Number(process.env.CDP_PORT || (browser === 'edge' ? 9251 : 9250));
const previewPort = Number(process.env.UNIMART_PREVIEW_PORT || (browser === 'edge' ? 4177 : 4176));

async function signInDemo(client, baseUrl, labelSubstring) {
  await client.navigate(`${baseUrl}/login`, 700);
  await client.evalExpr(`(() => {
    const trigger = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign in/i.test(b.textContent || '') && b.offsetParent !== null
    );
    if (trigger) trigger.click();
  })()`);
  await wait(300);

  const filled = await client.evalExpr(`(() => {
    const btn = document.querySelector('.unimart-demo-btn[title*="${labelSubstring}"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(filled, true, `Demo fill button matching "${labelSubstring}" must exist`);
  await wait(150);

  await client.evalExpr(`document.querySelector('form button[type="submit"]')?.click()`);
  for (let i = 0; i < 40; i++) {
    await wait(150);
    const pathNow = await client.evalExpr(`window.location.pathname`);
    if (pathNow !== '/login' && pathNow !== '/register') break;
  }
  await wait(450);
}

async function signOut(client) {
  await client.evalExpr(`(() => {
    const chip = document.getElementById('unimart-navbar-profile-chip');
    if (chip) chip.click();
  })()`);
  await wait(200);
  await client.evalExpr(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(
      (b) => (/sign out/i.test(b.textContent || '') || /sign out/i.test(b.getAttribute('aria-label') || '')) && b.offsetParent !== null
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

      // Start completely clean
      await client.navigate(`${baseUrl}/`, 700);
      await client.evalExpr(`localStorage.clear(); sessionStorage.clear();`);
      await client.navigate(`${baseUrl}/`, 800);

      // ================= A. GUEST JOURNEY & DIRECT ROUTE CHECKS =================
      const guestState = await client.evalExpr(`(() => ({
        cards: document.querySelectorAll('.unimart-product-card').length,
        spotlights: document.querySelectorAll('.unimart-spotlight-card').length,
        catTabs: document.querySelectorAll('.unimart-cat-pills .unimart-pill-tab').length,
        cartBadge: document.querySelector('button[aria-label^="Shopping Cart"] .unimart-badge-count')?.textContent || '0',
        notifBadge: document.querySelector('button[aria-label^="Campus alerts"] .unimart-badge-count')?.textContent || '0'
      }))()`);
      pass('Guest', 'Homepage demo catalog and spotlight cards load cleanly', guestState.cards >= 8 && guestState.spotlights === 3 && guestState.catTabs >= 10);
      pass('Guest', 'Fresh guest starts with zero cart/notification badges', guestState.cartBadge === '0' && guestState.notifBadge === '0');

      // Capture final Desktop Light Marketplace screenshot
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_marketplace_desktop_light_1366.png'));
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'dark')`);
        await wait(250);
        await client.screenshot(path.join(screenshotsDir, 'p8_final_marketplace_desktop_dark_1366.png'));
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
        await wait(200);
      }

      // Spotlight filter click & reset
      await client.evalExpr(`document.querySelector('.unimart-spotlight-card')?.click()`);
      await wait(250);
      const spotlightFiltered = await client.evalExpr(`location.search.includes('category=books-notes') && document.querySelectorAll('.unimart-product-card').length >= 1`);
      pass('Guest', 'Spotlight card filters marketplace by category in URL', spotlightFiltered);
      await client.evalExpr(`document.getElementById('applied-filters-clear-all')?.click()`);
      await wait(250);

      // Filter min > max error validation + price bounds check
      await client.evalExpr(`document.getElementById('marketplace-filters-btn')?.click()`);
      await wait(200);
      const invalidPriceErr = await client.evalExpr(`(() => {
        const min = document.getElementById('filter-min-price');
        const max = document.getElementById('filter-max-price');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(min, '900'); min.dispatchEvent(new Event('input', { bubbles: true }));
        setter.call(max, '200'); max.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await wait(100);
      await client.evalExpr(`document.getElementById('filters-apply-btn')?.click()`);
      await wait(150);
      const minMaxAlert = await client.evalExpr(`document.querySelector('#marketplace-filters-panel [role="alert"]')?.textContent || ''`);
      pass('Guest', 'Filter validation rejects minPrice > maxPrice', invalidPriceErr && /cannot exceed/i.test(minMaxAlert), minMaxAlert);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await wait(150);

      // Footer safety modal open + Escape close
      await client.evalExpr(`(() => {
        const btn = Array.from(document.querySelectorAll('footer button')).find(b => /safety/i.test(b.textContent || ''));
        if (btn) btn.click();
      })()`);
      await wait(200);
      const infoOpen = await client.evalExpr(`Boolean(document.getElementById('campus-info-modal-title'))`);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await wait(150);
      const infoClosed = await client.evalExpr(`!document.getElementById('campus-info-modal-title')`);
      pass('Guest', 'Footer CampusInfoModal opens and closes on Escape', infoOpen && infoClosed);

      // Accessibility: Keyboard Enter on Navbar logo button triggers login navigation & Alt text check
      const a11yHome = await client.evalExpr(`(() => {
        const imgs = Array.from(document.querySelectorAll('img'));
        const missingAlt = imgs.filter(i => !i.hasAttribute('alt')).length;
        const h1h2 = document.querySelectorAll('h1, h2, h3').length;
        const logoBtn = document.querySelector('.unimart-logo-group[role="button"]');
        return { missingAlt, hasHeadings: h1h2 >= 2, hasLogoRole: Boolean(logoBtn) };
      })()`);
      pass('Accessibility', 'Marketplace images carry alt attributes and heading hierarchy exists', a11yHome.missingAlt === 0 && a11yHome.hasHeadings && a11yHome.hasLogoRole);

      // Edge: invalid URL search params & out-of-range pagination recover cleanly
      await client.navigate(`${baseUrl}/?category=bogus_cat&sort=invalid_sort&minPrice=-50&page=999`, 700);
      const edgeRecovered = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length >= 8`);
      pass('Edge', 'Invalid URL params and out-of-range page recover cleanly to catalog', edgeRecovered);

      // Edge: unknown route + dark-mode NotFound
      await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'dark')`);
      await client.navigate(`${baseUrl}/route-does-not-exist-phase8`, 600);
      const notFoundDark = await client.evalExpr(`document.body.innerText.includes('404') && !getComputedStyle(document.querySelector('main')).backgroundColor.includes('248, 250, 252')`);
      pass('Edge', '404 NotFound adapts cleanly to dark theme', notFoundDark);
      await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);

      // Guest protected /saved & /admin rejection
      await client.navigate(`${baseUrl}/saved`, 600);
      pass('Permissions', 'Guest accessing /saved redirects to /login', await client.evalExpr(`location.pathname === '/login'`));
      await client.navigate(`${baseUrl}/admin`, 600);
      pass('Permissions', 'Guest accessing /admin redirects to /', await client.evalExpr(`location.pathname === '/'`));

      // ================= B. AUTHENTICATION, WRONG PASSWORD, FORGOT PASSWORD & REGISTRATION =================
      // Reject external open-redirect in ?redirect=//evil.com
      await client.navigate(`${baseUrl}/login?redirect=//evil.com`, 700);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_login_desktop_light_1366.png'));
      }
      await client.evalExpr(`document.querySelector('.unimart-signin-pill')?.click()`);
      await wait(300);

      // Test wrong password for seeded admin account (MUST NOT create bogus @chitkara.edu.in session!)
      await client.evalExpr(`(() => {
        const emailIn = document.querySelector('input[type="email"]');
        const passIn = document.querySelector('input[type="password"], .unimart-form-field[placeholder="Enter password"]');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(emailIn, 'admin@chitkara.edu.in'); emailIn.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(passIn, 'WrongPassword999'); passIn.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await wait(100);
      await client.evalExpr(`document.querySelector('form button[type="submit"]')?.click()`);
      await wait(700);
      const wrongPassBlocked = await client.evalExpr(`location.pathname === '/login' && /invalid email or password/i.test(document.body.innerText) && !localStorage.getItem('unimart_active_session_user_v1')`);
      pass('Auth', 'Wrong password for existing @chitkara.edu.in account is rejected cleanly', wrongPassBlocked);

      // Test Password visibility toggle
      const toggleOk = await client.evalExpr(`(() => {
        const btn = document.querySelector('.unimart-input-toggle');
        const inp = document.querySelector('input[placeholder="Enter password"]');
        if (!btn || !inp) return false;
        const before = inp.type;
        btn.click();
        return before === 'password';
      })()`);
      await wait(100);
      const toggledType = await client.evalExpr(`document.querySelector('input[placeholder="Enter password"]')?.type === 'text'`);
      pass('Auth', 'Password visibility toggle switches input type cleanly', toggleOk && toggledType);

      // Test Forgot Password dialog open, email validation & Escape dismissal
      await client.evalExpr(`document.querySelector('.unimart-forgot-link')?.click()`);
      await wait(200);
      await client.evalExpr(`(() => {
        const inp = document.querySelector('.unimart-forgot-box input[type="email"]');
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(inp, 'nobody@chitkara.edu.in'); inp.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await client.evalExpr(`document.querySelector('.unimart-forgot-box form button[type="submit"]')?.click()`);
      await wait(150);
      const forgotCheckErr = await client.evalExpr(`/no account found/i.test(document.querySelector('.unimart-forgot-box')?.innerText || '')`);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await wait(200);
      const forgotEscaped = await client.evalExpr(`!document.querySelector('.unimart-forgot-box')`);
      pass('Auth', 'Forgot Password validates unknown email and closes on Escape', forgotCheckErr && forgotEscaped);

      // Test Registration -> real user persistence across refresh + safe open-redirect block
      await client.evalExpr(`document.querySelector('.unimart-signin-pill')?.click()`);
      await wait(200);
      await client.evalExpr(`Array.from(document.querySelectorAll('.unimart-tab-btn')).find(b => /register/i.test(b.textContent || ''))?.click()`);
      await wait(150);
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const nameIn = document.querySelector('input[placeholder="e.g. Satkar Singh"]');
        const idIn = document.querySelector('input[placeholder="e.g. 2110990696"]');
        const emailIn = document.querySelector('input[type="email"]');
        const passIn = document.querySelector('input[placeholder="Enter password"]');
        const confIn = document.querySelector('input[placeholder="Confirm password"]');
        set.call(nameIn, 'Aarav Mehta'); nameIn.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(idIn, '2210999888'); idIn.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(emailIn, 'aarav9888.becse25@chitkara.edu.in'); emailIn.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(passIn, 'campus123'); passIn.dispatchEvent(new Event('input', { bubbles: true }));
        set.call(confIn, 'campus123'); confIn.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await wait(100);
      await client.evalExpr(`document.querySelector('form button[type="submit"]')?.click()`);
      await wait(1400);
      const regSuccessUrl = await client.evalExpr(`location.pathname`);
      await client.navigate(`${baseUrl}/`, 700);
      const regPersisted = await client.evalExpr(`document.getElementById('unimart-navbar-profile-chip')?.innerText.includes('Aarav Mehta')`);
      pass('Auth', 'Registered student persists across reload and blocks open redirect to //evil.com', regSuccessUrl === '/' && regPersisted);

      // Auth Intents: Expired intent never replays, invalid intent rejected gracefully
      await signOut(client);
      await client.evalExpr(`(() => {
        sessionStorage.setItem('unimart_pending_auth_intent_v1', JSON.stringify({
          returnTo: '/',
          action: { type: 'save', listingId: '1' },
          createdAt: Date.now() - 20 * 60 * 1000
        }));
      })()`);
      await signInDemo(client, baseUrl, 'Student B');
      const expiredNotSaved = await client.evalExpr(`(() => {
        const navSaved = document.querySelector('.unimart-mobile-nav-badge');
        return !localStorage.getItem('unimart_db_wishlist_v6') || !JSON.parse(localStorage.getItem('unimart_db_wishlist_v6')).some(w => w.user_id === 'student_b');
      })()`);
      pass('Auth', 'Expired pending auth intent (20 min old) is discarded without replay', expiredNotSaved);

      // Sign out Student B cleanly & test invalid listing intent
      await signOut(client);
      await client.evalExpr(`(() => {
        sessionStorage.setItem('unimart_pending_auth_intent_v1', JSON.stringify({
          returnTo: '/',
          action: { type: 'add_to_cart', listingId: '999999' },
          createdAt: Date.now()
        }));
      })()`);
      await signInDemo(client, baseUrl, 'Student B');
      const invalidIntentHandled = await client.evalExpr(`/no longer available/i.test(document.body.innerText) && document.querySelector('button[aria-label^="Shopping Cart"] .unimart-badge-count') === null`);
      pass('Auth', 'Invalid listing auth intent shows clear warning and creates no cart item', invalidIntentHandled);
      await signOut(client);

      // ================= C. INTEGRATED LIFECYCLE (SELLER -> ADMIN -> BUYER -> SOLD/RELIST/DELETE) =================
      await signInDemo(client, baseUrl, 'Student A');
      await client.evalExpr(`document.querySelector('.unimart-dash-nav .unimart-sell-btn')?.click()`);
      await wait(450);

      // Capture Step 1 Screenshot & test whitespace validation + keyboard Condition selection
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const setTa = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        const t = document.getElementById('listing-title');
        set.call(t, '   '); t.dispatchEvent(new Event('input', { bubbles: true }));
        const cat = document.getElementById('listing-category');
        cat.value = 'books-notes'; cat.dispatchEvent(new Event('change', { bubbles: true }));
        const p = document.getElementById('listing-price');
        set.call(p, '-20'); p.dispatchEvent(new Event('input', { bubbles: true }));
        const d = document.getElementById('listing-description');
        setTa.call(d, 'short'); d.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
      await wait(150);
      const step1ValidationOk = await client.evalExpr(`(() => {
        const errs = Array.from(document.querySelectorAll('.unimart-sell-modal-box [role="alert"]')).map(el => el.textContent);
        return errs.some(e => /title is required/i.test(e)) && errs.some(e => /greater than 0/i.test(e)) && errs.some(e => /at least 20/i.test(e));
      })()`);
      pass('Seller', 'Selling form rejects whitespace title, negative price, and short description', step1ValidationOk);

      // Fill valid Step 1 details using Keyboard ArrowDown+Enter on Condition dropdown!
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const setTa = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        const t = document.getElementById('listing-title');
        set.call(t, 'Clean Code Paperback Phase 8'); t.dispatchEvent(new Event('input', { bubbles: true }));
        const sub = document.getElementById('listing-subcategory');
        sub.value = 'textbooks'; sub.dispatchEvent(new Event('change', { bubbles: true }));
        const notes = document.getElementById('listing-has-notes');
        if (notes && !notes.checked) notes.click();
        const p = document.getElementById('listing-price');
        set.call(p, '550'); p.dispatchEvent(new Event('input', { bubbles: true }));
        const op = document.getElementById('listing-orig-price');
        set.call(op, '1800'); op.dispatchEvent(new Event('input', { bubbles: true }));
        const mp = document.getElementById('listing-meetup');
        mp.value = 'Library Entrance'; mp.dispatchEvent(new Event('change', { bubbles: true }));
        const d = document.getElementById('listing-description');
        setTa.call(d, 'Clean paperback textbook with clean binding and minimal pencil margin notes.'); d.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('listing-condition-trigger')?.focus();
      })()`);
      await wait(100);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
      await wait(100);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown' });
      await wait(100);
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter' });
      await wait(150);
      const condKeyboardPicked = await client.evalExpr(`document.getElementById('listing-condition-trigger')?.innerText.includes('Brand New')`);
      pass('Accessibility', 'Condition dropdown in Selling form supports keyboard Arrow + Enter selection', condKeyboardPicked);

      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_sell_step1_desktop_light_1366.png'));
      }

      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
      await wait(200);

      // Step 2: Confirm zero sample-photo pills remain, upload 2 real PNG photos via input, reorder, capture Step 2 screenshot, submit
      const pillsCount = await client.evalExpr(`document.querySelectorAll('.unimart-sample-photo-pill').length`);
      assert.equal(pillsCount, 0, 'Sample photo pills must be removed from Step 2');
      await client.evalExpr(`(async () => {
        const input = document.querySelector('.unimart-sell-modal-box input[type="file"]');
        const makePng = async (bg) => {
          const c = document.createElement('canvas');
          c.width = 160; c.height = 120;
          const ctx = c.getContext('2d');
          ctx.fillStyle = bg; ctx.fillRect(0, 0, 160, 120);
          return await new Promise((res) => c.toBlob((b) => res(new File([b], bg.replace('#','') + '.png', { type: 'image/png' })), 'image/png'));
        };
        const dt = new DataTransfer();
        dt.items.add(await makePng('#70182c'));
        dt.items.add(await makePng('#1f4e78'));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await wait(600);
      await client.evalExpr(`document.querySelector('.unimart-photo-move-btn')?.click()`);
      await wait(150);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_sell_step2_desktop_light_1366.png'));
      }

      // Click submit twice quickly (duplicate protection)
      await client.evalExpr(`(() => {
        const b = document.getElementById('save-changes-btn');
        b?.click(); b?.click();
      })()`);
      await wait(1200);

      // Close modal or verify pending created strictly ONCE in My Listings
      const createdId = await client.evalExpr(`(() => {
        const raw = localStorage.getItem('unimart_db_listings_v6');
        const list = raw ? JSON.parse(raw) : [];
        const matches = list.filter(i => i.title === 'Clean Code Paperback Phase 8');
        return matches.length === 1 && matches[0].status === 'pending' ? String(matches[0].id) : null;
      })()`);
      pass('Seller', 'Listing created strictly once in Pending status (double-submit guarded)', Boolean(createdId), createdId);

      // Verify Edge case: logging out while viewing own pending listing locks access immediately!
      await client.navigate(`${baseUrl}/listing/${createdId}`, 700);
      const ownerSeesPending = await client.evalExpr(`document.body.innerText.includes('Clean Code Paperback Phase 8') && document.body.innerText.includes('Pending campus admin approval')`);
      await signOut(client);
      const guestLockedFromPending = await client.evalExpr(`!document.body.innerText.includes('Clean Code Paperback Phase 8') && /not publicly available/i.test(document.body.innerText)`);
      pass('Permissions', 'Logging out while viewing own pending listing hides listing immediately', ownerSeesPending && guestLockedFromPending);

      // Sign in as Admin -> review overview -> click metrics -> check docked & slide-over inspector -> approve
      await signInDemo(client, baseUrl, 'Admin');
      await client.navigate(`${baseUrl}/admin`, 800);

      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_admin_overview_light_1366.png'));
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'dark')`);
        await wait(250);
        await client.screenshot(path.join(screenshotsDir, 'p8_final_admin_overview_dark_1366.png'));
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
        await wait(200);
      }

      // Verify docked inspector at 1440px and slide-over inspector at 1280px
      await client.setViewport(1440, 900);
      await wait(250);
      await client.evalExpr(`document.querySelector('#admin-pending-table tbody tr.adm-row')?.click()`);
      await wait(250);
      const dockedPos = await client.evalExpr(`getComputedStyle(document.getElementById('admin-listing-inspector')).position`);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_admin_inspector_1440.png'));
      }
      await client.setViewport(1280, 768);
      await wait(250);
      const slidePos = await client.evalExpr(`getComputedStyle(document.getElementById('admin-listing-inspector')).position`);
      pass('Admin', 'Inspector renders sticky docked at 1440px and fixed slide-over at 1280px', dockedPos === 'sticky' && slidePos === 'fixed', `${dockedPos}/${slidePos}`);
      await client.setViewport(1366, 768);
      await wait(200);

      // Approve new listing
      await client.evalExpr(`document.getElementById('admin-approve-btn-${createdId}')?.click()`);
      await wait(200);
      await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
      await wait(900);
      const adminApprovedOk = await client.evalExpr(`JSON.parse(localStorage.getItem('unimart_db_listings_v6')).find(i => String(i.id) === '${createdId}')?.status === 'approved'`);
      pass('Lifecycle', 'Admin approves Student A submission and publishes to catalog', adminApprovedOk);

      // Switch to Student B -> discover -> open details -> save -> /saved -> cart -> duplicate blocked -> meetup review -> chat
      await signOut(client);
      await signInDemo(client, baseUrl, 'Student B');
      await client.navigate(`${baseUrl}/?q=Paperback+Phase+8`, 700);
      const buyerFound = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length === 1 && document.body.innerText.includes('Clean Code Paperback Phase 8')`);
      pass('Buyer', 'Student B discovers newly approved listing via search query', buyerFound);

      await client.navigate(`${baseUrl}/listing/${createdId}`, 700);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_details_desktop_light_1366.png'));
      }

      // Open & close fullscreen gallery
      await client.evalExpr(`document.querySelector('.unimart-gallery-expand-btn')?.click()`);
      await wait(200);
      const galleryOpen = await client.evalExpr(`Boolean(document.querySelector('.unimart-lightbox-overlay'))`);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_gallery_lightbox_1366.png'));
      }
      await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
      await wait(150);

      // Save + Add to Cart + Duplicate Cart check
      await client.waitForCondition(`Boolean(document.querySelector('.unimart-detail-wishlist-pill'))`, 5000);
      await client.evalExpr(`document.querySelector('.unimart-detail-wishlist-pill')?.click()`);
      await client.waitForCondition(`Boolean(document.querySelector('.unimart-detail-wishlist-pill.is-wishlisted'))`, 5000);
      await client.evalExpr(`document.getElementById('detail-add-to-cart-btn')?.click()`);
      await wait(250);
      await client.evalExpr(`document.getElementById('detail-add-to-cart-btn')?.click()`);
      await wait(200);
      const cartCountAfterDup = await client.evalExpr(`document.querySelector('button[aria-label^="Shopping Cart"] .unimart-badge-count')?.textContent?.trim()`);
      pass('Buyer', 'Fullscreen gallery works, wishlist saves, and duplicate cart add is blocked cleanly', galleryOpen && cartCountAfterDup === '1');

      // Visit /saved & open Cart -> Meetup Review -> Chat draft
      await client.navigate(`${baseUrl}/saved`, 700);
      await client.waitForCondition(`document.body.innerText.includes('Clean Code Paperback Phase 8')`, 5000);
      const savedHasItem = await client.evalExpr(`document.body.innerText.includes('Clean Code Paperback Phase 8')`);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_saved_desktop_light_1366.png'));
      }
      await client.evalExpr(`document.querySelector('button[aria-label^="Shopping Cart"]')?.click()`);
      await wait(250);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_cart_popover_1366.png'));
      }
      await client.evalExpr(`document.getElementById('cart-review-meetup-btn')?.click()`);
      await wait(250);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_meetup_review_1366.png'));
      }
      await client.evalExpr(`document.querySelector('.unimart-meetup-cta-btn')?.click()`);
      await wait(350);
      const chatDrafted = await client.evalExpr(`(() => {
        const ta = document.querySelector('.unimart-chat-airbnb-textarea');
        return Boolean(ta && ta.value.includes('Clean Code Paperback Phase 8') && ta.value.includes('550'));
      })()`);
      await client.evalExpr(`document.querySelector('.unimart-chat-airbnb-send-btn')?.click()`);
      await wait(250);
      const chatSentOk = await client.evalExpr(`document.body.innerText.includes('Clean Code Paperback Phase 8') && document.querySelector('.unimart-chat-airbnb-textarea')?.value === ''`);
      await client.evalExpr(`document.querySelector('button[aria-label="Close chat"]')?.click()`);
      await wait(150);
      pass('Buyer', '/saved, Cart, Meetup Review contextual draft, and local Chat composer work seamlessly', savedHasItem && chatDrafted && chatSentOk, `saved=${savedHasItem}, drafted=${chatDrafted}, sent=${chatSentOk}`);

      // Student A proposes non-price edit -> Admin inspects Diff & rejects -> live data untouched -> Student A resubmits price/title edit -> Admin approves -> Student B sees updated price in /saved & Cart!
      await signOut(client);
      await signInDemo(client, baseUrl, 'Student A');
      await client.navigate(`${baseUrl}/?tab=my`, 700);
      await client.evalExpr(`(() => {
        const cards = Array.from(document.querySelectorAll('.unimart-product-card'));
        const target = cards.find(c => c.innerText.includes('Clean Code Paperback Phase 8'));
        target?.querySelector('.unimart-btn-edit')?.click();
      })()`);
      await wait(350);
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const t = document.getElementById('listing-title');
        set.call(t, 'Clean Code Hardcover Rejected Edit'); t.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
      await wait(150);
      await client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
      await wait(1200);
      await signOut(client);

      await signInDemo(client, baseUrl, 'Admin');
      await client.navigate(`${baseUrl}/admin`, 800);
      await client.evalExpr(`document.getElementById('admin-view-changes-btn-${createdId}')?.click()`);
      await wait(250);
      const diffRendered = await client.evalExpr(`Boolean(document.getElementById('admin-diff-row-${createdId}') && document.getElementById('admin-diff-row-${createdId}').innerText.includes('Clean Code Hardcover Rejected Edit'))`);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_admin_diff_light_1366.png'));
      }
      await client.evalExpr(`document.getElementById('admin-reject-btn-${createdId}')?.click()`);
      await wait(150);
      await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
      await wait(800);
      const liveIntactAfterReject = await client.evalExpr(`(() => {
        const live = JSON.parse(localStorage.getItem('unimart_db_listings_v6')).find(i => String(i.id) === '${createdId}');
        return live && live.title === 'Clean Code Paperback Phase 8' && !JSON.parse(localStorage.getItem('unimart_db_listing_pending_edits_v6') || '[]').some(e => String(e.listing_id) === '${createdId}');
      })()`);
      pass('Lifecycle', 'Admin diff viewer shows proposed edit and Reject keeps live listing untouched', diffRendered && liveIntactAfterReject);

      // Student A submits title + price update -> Admin approves -> Student B sees live updated ₹490
      await signOut(client);
      await signInDemo(client, baseUrl, 'Student A');
      await client.navigate(`${baseUrl}/?tab=my`, 700);
      await client.evalExpr(`(() => {
        const cards = Array.from(document.querySelectorAll('.unimart-product-card'));
        const target = cards.find(c => c.innerText.includes('Clean Code Paperback Phase 8'));
        target?.querySelector('.unimart-btn-edit')?.click();
      })()`);
      await wait(350);
      await client.evalExpr(`(() => {
        const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        const t = document.getElementById('listing-title');
        set.call(t, 'Clean Code Revised Edition'); t.dispatchEvent(new Event('input', { bubbles: true }));
        const p = document.getElementById('listing-price');
        set.call(p, '490'); p.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await client.evalExpr(`document.querySelector('.unimart-sell-modal-box form button[type="submit"]')?.click()`);
      await wait(150);
      await client.evalExpr(`document.getElementById('save-changes-btn')?.click()`);
      await wait(1100);
      await signOut(client);

      await signInDemo(client, baseUrl, 'Admin');
      await client.navigate(`${baseUrl}/admin`, 750);
      await client.evalExpr(`document.getElementById('admin-approve-btn-${createdId}')?.click()`);
      await wait(150);
      await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
      await wait(800);
      await signOut(client);

      await signInDemo(client, baseUrl, 'Student B');
      await client.navigate(`${baseUrl}/saved`, 750);
      const buyerSeesUpdatedPrice = await client.evalExpr(`document.body.innerText.includes('Clean Code Revised Edition') && document.body.innerText.includes('490')`);
      pass('Lifecycle', 'Admin approval propagates new title & ₹490 price to Student B Saved & Cart', buyerSeesUpdatedPrice);

      // Student A marks Sold -> Buyer Cart reconciles & /saved hides non-public item per existing API visibility rules -> Relist -> Delete
      await signOut(client);
      await signInDemo(client, baseUrl, 'Student A');
      await client.navigate(`${baseUrl}/listing/${createdId}`, 800);
      await client.evalExpr(`Array.from(document.querySelectorAll('main button')).find(b => /mark as sold/i.test(b.textContent || ''))?.click()`);
      await wait(700);
      const ownerSeesSold = await client.evalExpr(`document.body.innerText.includes('marked as Sold') || Array.from(document.querySelectorAll('main button')).some(b => /mark as available/i.test(b.textContent || ''))`);
      await signOut(client);

      await signInDemo(client, baseUrl, 'Student B');
      await client.navigate(`${baseUrl}/saved`, 800);
      const savedPrunedNotice = await client.evalExpr(`/no longer publicly available/i.test(document.body.innerText)`);
      await client.navigate(`${baseUrl}/listing/${createdId}`, 750);
      const soldVisibilityForBuyer = await client.evalExpr(`(() => {
        const txt = document.body.innerText;
        const cartBtn = document.getElementById('detail-add-to-cart-btn');
        return (!cartBtn && /listing not found|not publicly available/i.test(txt)) || Boolean(cartBtn?.disabled && /sold/i.test(cartBtn.textContent || ''));
      })()`);
      await signOut(client);

      // Student A relists & deletes listing + verifies Seller Notification history
      await signInDemo(client, baseUrl, 'Student A');
      await client.navigate(`${baseUrl}/listing/${createdId}`, 850);
      await client.evalExpr(`Array.from(document.querySelectorAll('main button')).find(b => /mark as available/i.test(b.textContent || ''))?.click()`);
      await wait(800);
      const relistedOk = await client.evalExpr(`Array.from(document.querySelectorAll('main button')).some(b => /mark as sold/i.test(b.textContent || ''))`);
      await client.evalExpr(`Array.from(document.querySelectorAll('main button')).find(b => /delete/i.test(b.textContent || ''))?.click()`);
      await wait(900);
      const sellerNotifCount = await client.evalExpr(`JSON.parse(localStorage.getItem('unimart_notifs_v1_student_a') || '[]').length`);
      pass(
        'Lifecycle',
        'Sold visibility, buyer saved/cart reconciliation, relist, delete and notifications succeed',
        ownerSeesSold && savedPrunedNotice && soldVisibilityForBuyer && relistedOk && sellerNotifCount >= 3,
        JSON.stringify({ ownerSeesSold, savedPrunedNotice, soldVisibilityForBuyer, relistedOk, sellerNotifCount })
      );

      // ================= D. STORAGE CORRUPTION RESILIENCE =================
      await client.evalExpr(`(() => {
        localStorage.setItem('unimart_cart_v1_student_a', '{BAD_JSON');
        localStorage.setItem('unimart_notifs_v1_student_a', 'not-an-array');
        localStorage.setItem('unimart_recent_searches_v1', '{broken');
        localStorage.setItem('unimart_active_session_user_v1', '{corrupted');
      })()`);
      await client.navigate(`${baseUrl}/`, 700);
      const storageResilient = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length >= 8 && location.pathname === '/'`);
      pass('Storage', 'App recovers gracefully from malformed localStorage JSON entries', storageResilient);

      // ================= E. ?as=admin SEEDING, RESET DEMO DATA & MOBILE SCREENSHOTS =================
      await client.evalExpr(`localStorage.clear(); sessionStorage.clear();`);
      await client.navigate(`${baseUrl}/?as=admin`, 900);
      for (let i = 0; i < 20; i++) {
        const ready = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length >= 8`);
        if (ready) break;
        await wait(150);
      }
      const adminSeedState = await client.evalExpr(`(() => {
        const s = JSON.parse(localStorage.getItem('unimart_active_session_user_v1') || 'null');
        return {
          role: s?.role || '',
          hasPassword: s ? 'password' in s : true,
          cards: document.querySelectorAll('.unimart-product-card').length
        };
      })()`);
      pass(
        'Auth',
        '?as=admin initializes admin session without password and loads catalog',
        adminSeedState.role === 'admin' && !adminSeedState.hasPassword && adminSeedState.cards >= 8
      );

      await client.navigate(`${baseUrl}/admin`, 800);
      await client.evalExpr(`(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(
          (b) => /reset demo data/i.test(b.textContent || '') && b.offsetParent !== null
        );
        if (btn) btn.click();
      })()`);
      await wait(250);
      await client.evalExpr(`document.getElementById('admin-modal-confirm-btn')?.click()`);
      await wait(800);
      const resetState = await client.evalExpr(`(() => ({
        bodyText: document.body.innerText,
        needsReviewCount: document.querySelector('#admin-filter-approved .adm-tab-num')?.textContent?.trim() || ''
      }))()`);
      pass(
        'Admin',
        'Reset demo data restores factory catalog defaults cleanly',
        /reset to factory defaults/i.test(resetState.bodyText) && resetState.needsReviewCount === '8'
      );

      await client.setViewport(390, 844);
      await client.navigate(`${baseUrl}/`, 800);
      for (let i = 0; i < 20; i++) {
        const ready = await client.evalExpr(`document.querySelectorAll('.unimart-product-card').length >= 8`);
        if (ready) break;
        await wait(150);
      }
      await wait(250);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_marketplace_mobile_light_390.png'));
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'dark')`);
        await wait(250);
        await client.screenshot(path.join(screenshotsDir, 'p8_final_marketplace_mobile_dark_390.png'));
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);
        await wait(200);
      }
      await client.navigate(`${baseUrl}/admin`, 800);
      if (screenshotsDir) {
        await client.screenshot(path.join(screenshotsDir, 'p8_final_admin_mobile_light_390.png'));
      }

      // Sweep all 10 viewports across /admin (light+dark) inside this suite
      for (const theme of ['light', 'dark']) {
        await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${theme}')`);
        for (const [w, h] of VIEWPORTS) {
          await client.setViewport(w, h);
          await wait(90);
          const ok = await client.evalExpr(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`);
          pass('Responsive', `/admin zero overflow ${theme} ${w}x${h}`, ok);
        }
      }

      pass('Runtime', 'Zero uncaught runtime page exceptions', client.pageErrors.length === 0, client.pageErrors.join('; '));
    }
  );

  console.log(JSON.stringify({ ok: true, browser: testedBrowserBin, totalAssertions: results.length, groups: [...new Set(results.map((r) => r.group))], results }, null, 2));
}

runSuite().catch((err) => {
  console.error('\n[FAIL] Phase 8 Verification Suite Failed:', err);
  process.exit(1);
});
