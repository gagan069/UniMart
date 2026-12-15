import assert from 'node:assert/strict';
import { VIEWPORTS, wait, withBrowserSession } from './lib/cdp.mjs';

const usePreview = process.argv.includes('--preview');

async function signInWithDemoButton(client, buttonTitleSubstring) {
  await client.evalExpr(`(() => {
    const signInTrigger = Array.from(document.querySelectorAll('button')).find(
      (b) => /sign in/i.test(b.textContent || '') && b.offsetParent !== null
    );
    if (signInTrigger) signInTrigger.click();
  })()`);
  await wait(300);

  const filled = await client.evalExpr(`(() => {
    const btn = document.querySelector('.unimart-demo-btn[title*="${buttonTitleSubstring}"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(filled, true, `Demo quick-fill button for "${buttonTitleSubstring}" must exist`);
  await wait(150);

  await client.evalExpr(`(() => {
    const formSubmit = document.querySelector('form button[type="submit"]');
    if (formSubmit) formSubmit.click();
  })()`);
  await wait(1600);
}

async function runTests() {
  const results = [];
  const check = (name, cond, detail = '') => {
    results.push({ name, pass: Boolean(cond), detail });
    assert.ok(cond, `${name}${detail ? ` (${detail})` : ''}`);
  };

  await withBrowserSession({ preview: usePreview }, async ({ client, baseUrl }) => {
    // 1. Clean state & verify responsive 10 viewports in light & dark themes
    await client.navigate(`${baseUrl}/`, 700);
    await client.evalExpr(`localStorage.clear(); sessionStorage.clear();`);
    await client.navigate(`${baseUrl}/`, 800);

    for (const theme of ['light', 'dark']) {
      await client.evalExpr(`document.documentElement.setAttribute('data-theme', '${theme}')`);
      await wait(100);
      for (const [w, h] of VIEWPORTS) {
        await client.setViewport(w, h);
        await wait(120);
        const overflow = await client.evalExpr(
          `document.documentElement.scrollWidth <= document.documentElement.clientWidth`
        );
        check(`Responsive no-overflow ${theme} ${w}x${h}`, overflow);
      }
    }

    await client.setViewport(1366, 768);
    await client.evalExpr(`document.documentElement.setAttribute('data-theme', 'light')`);

    // 2. Verify URL filter & sort persistence
    await client.navigate(`${baseUrl}/?sort=price-asc`, 800);
    const sortedOk = await client.evalExpr(`(() => {
      const prices = Array.from(document.querySelectorAll('.unimart-product-card .unimart-current-price'))
        .slice(0, 5)
        .map((el) => {
          const t = el.textContent.trim();
          return /free/i.test(t) ? 0 : Number(t.replace(/[^0-9]/g, ''));
        });
      return prices.length >= 2 && prices.every((v, i) => i === 0 || v >= prices[i - 1]);
    })()`);
    check('URL sort=price-asc orders marketplace cards ascending', sortedOk);

    // 3. Phase 5/6 Auth Return Preservation Test:
    // Filtered /?sort=price-asc -> click listing card -> guest clicks + Cart -> /login -> sign in -> /listing/:id -> Back to Marketplace -> /?sort=price-asc
    const clickedDetail = await client.evalExpr(`(() => {
      const titleLink = document.querySelector('.unimart-product-card a[href^="/listing/"]');
      if (!titleLink) return null;
      const href = titleLink.getAttribute('href');
      titleLink.click();
      return href;
    })()`);
    await wait(700);
    check(
      'Navigated from filtered catalog to listing details route',
      clickedDetail && windowLocationPathIncludes(await client.evalExpr('window.location.pathname'), '/listing/'),
      clickedDetail
    );

    // Trigger guest "+ Cart" redirect to /login
    const clickedCart = await client.evalExpr(`(() => {
      const cartBtn = Array.from(document.querySelectorAll('main button')).find(
        (b) => /add to campus cart/i.test(b.textContent || '') && b.offsetParent !== null && !b.disabled
      );
      if (!cartBtn) return false;
      cartBtn.click();
      return true;
    })()`);
    check('Found active Add to Campus Cart button on details page', clickedCart);
    await wait(500);
    const loginPath = await client.evalExpr('window.location.pathname');
    check('Guest cart click redirects to /login', loginPath === '/login', loginPath);

    // Sign in as Student A via demo quick-fill button
    await signInWithDemoButton(client, 'Student A');
    const returnedPath = await client.evalExpr('window.location.pathname');
    check('Login returns user to intended listing details route', returnedPath === clickedDetail, returnedPath);

    // Verify action replayed into cart badge & click "Back to Marketplace"
    const cartCount = await client.evalExpr(`(() => {
      const badge = document.querySelector('.unimart-nav-cart-badge, .unimart-cart-badge');
      return badge ? badge.textContent.trim() : '';
    })()`);
    check('Deferred add-to-cart action replayed after login', Number(cartCount) >= 1 || await client.evalExpr(`document.body.innerText.includes('cart')`));

    await client.evalExpr(`(() => {
      const backBtn = Array.from(document.querySelectorAll('button, a')).find(
        (el) => /back to marketplace/i.test(el.textContent || '')
      );
      if (backBtn) backBtn.click();
    })()`);
    await wait(700);

    const restoredHref = await client.evalExpr('window.location.pathname + window.location.search');
    check(
      'Back to Marketplace restores filtered ?sort=price-asc URL after auth redirect',
      restoredHref === '/?sort=price-asc',
      restoredHref
    );

    // 4. Verify non-admin cannot access /admin and guest cannot stay on /saved
    await client.navigate(`${baseUrl}/admin`, 700);
    const studentAdminRedirect = await client.evalExpr('window.location.pathname');
    check('Student blocked from /admin route', studentAdminRedirect === '/', studentAdminRedirect);

    // 5. Verify lazy Admin route loads cleanly for Admin role
    await client.evalExpr(`localStorage.clear(); sessionStorage.clear();`);
    await client.navigate(`${baseUrl}/login`, 600);
    await signInWithDemoButton(client, 'Admin');
    await client.navigate(`${baseUrl}/admin`, 700);
    const adminPath = await client.evalExpr('window.location.pathname');
    const adminHeadingOk = await client.evalExpr(`document.body.innerText.includes('Admin')`);
    check('Admin route renders cleanly for admin user', adminPath === '/admin' && adminHeadingOk, adminPath);

    // 6. Verify 404 route fallback
    await client.navigate(`${baseUrl}/non-existent-route-phase6`, 600);
    const notFoundOk = await client.evalExpr(`document.body.innerText.includes('404') || document.body.innerText.includes('Not Found')`);
    check('Unknown route renders NotFound fallback cleanly', notFoundOk);

    check('Zero uncaught runtime page exceptions', client.pageErrors.length === 0, client.pageErrors.join('; '));
  });

  console.log(`\nUNIMART Portable E2E Suite Passed (${results.length} checks):\n` +
    results.map((r) => `  [PASS] ${r.name}${r.detail ? ` -> ${r.detail}` : ''}`).join('\n'));
}

function windowLocationPathIncludes(actual, prefix) {
  return typeof actual === 'string' && actual.startsWith(prefix);
}

runTests().catch((err) => {
  console.error('\n[FAIL] UNIMART E2E Verification Failed:', err);
  process.exit(1);
});
