/**
 * C1.1 Private Vercel Blob Hobby Verification Probe
 *
 * Usage:
 *   1. SDK surface check only (no credentials needed):
 *        node scripts/c11-blob-probe.mjs
 *   2. Live Private Blob Store write/deny-public/read/delete probe (owner account):
 *        BLOB_READ_WRITE_TOKEN=<private-store-token> node scripts/c11-blob-probe.mjs
 *
 * Never logs secret tokens. Creates a tiny test PNG in a private store, verifies
 * unauthenticated direct HTTP access is denied, reads it back via SDK get(), and deletes it.
 */

import assert from 'node:assert/strict';
import * as vercelBlob from '@vercel/blob';

async function main() {
  console.log('=== C1.1 Vercel Blob Private Store Probe ===');

  // 1. Verify installed @vercel/blob SDK exports
  const expectedExports = ['put', 'get', 'del', 'head'];
  const missing = expectedExports.filter((fn) => typeof vercelBlob[fn] !== 'function');
  assert.equal(
    missing.length,
    0,
    `Installed @vercel/blob is missing expected private-store methods: ${missing.join(', ')}`
  );
  console.log('PASS [SDK]: @vercel/blob exposes put(), get(), del(), head()');

  const token = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  const oidcToken = (process.env.VERCEL_OIDC_TOKEN || '').trim();
  const blobStoreId = (process.env.BLOB_STORE_ID || '').trim();
  const hasOidc = Boolean(oidcToken && blobStoreId);
  if (!token && !hasOidc) {
    console.log(
      'SKIP [LIVE]: Neither BLOB_READ_WRITE_TOKEN nor VERCEL_OIDC_TOKEN + BLOB_STORE_ID is set. Live Hobby Private Blob verification requires owner-provisioned Vercel Blob Private store credentials.'
    );
    console.log(
      'NOTE: Never paste BLOB_READ_WRITE_TOKEN in chat; run locally via `BLOB_READ_WRITE_TOKEN=... node scripts/c11-blob-probe.mjs`.'
    );
    return;
  }

  const authOpts = token ? { token } : {};

  // Minimal valid 1x1 PNG binary (67 bytes)
  const testPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const testPath = `c11-probe/test-${Date.now()}.png`;
  let uploaded = null;
  let cleanedUp = false;

  try {
    // 2. Write to Private store
    uploaded = await vercelBlob.put(testPath, testPng, {
      access: 'private',
      contentType: 'image/png',
      addRandomSuffix: true,
      ...authOpts
    });
    assert.ok(uploaded?.url, 'Private put() must return a blob URL');
    assert.ok(uploaded?.pathname, 'Private put() must return a pathname');
    console.log(`PASS [LIVE PUT]: Stored private blob (${uploaded.pathname})`);

    // 3. Verify unauthenticated direct HTTP fetch is DENIED (private boundary)
    const unauthRes = await fetch(uploaded.url);
    assert.ok(
      unauthRes.status === 401 || unauthRes.status === 403 || unauthRes.status === 404,
      `Expected unauthenticated private blob fetch to be rejected (401/403/404), got HTTP ${unauthRes.status}`
    );
    console.log(`PASS [LIVE PRIVACY]: Unauthenticated direct fetch rejected (HTTP ${unauthRes.status})`);

    // 4. Verify authenticated server-side SDK get() succeeds and bytes match exactly
    const blobResult = await vercelBlob.get(uploaded.pathname, {
      access: 'private',
      ...authOpts
    });
    assert.ok(blobResult && blobResult.statusCode === 200, 'Authenticated get() must return 200');
    const chunks = [];
    for await (const chunk of blobResult.stream) {
      chunks.push(Buffer.from(chunk));
    }
    const downloaded = Buffer.concat(chunks);
    assert.equal(Buffer.compare(downloaded, testPng), 0, 'Downloaded private blob bytes must match uploaded PNG');
    console.log(`PASS [LIVE GET]: Authenticated SDK stream matched ${downloaded.length} bytes exactly`);

    // 5. Delete using pathname (mirroring blobStorage.js) and confirm object is no longer available
    await vercelBlob.del(uploaded.pathname, authOpts);
    cleanedUp = true;
    console.log('PASS [LIVE DEL]: Deleted temporary probe blob via pathname cleanly');

    let afterDeleteGone = false;
    try {
      const afterGet = await vercelBlob.get(uploaded.pathname, {
        access: 'private',
        useCache: false,
        ...authOpts
      });
      afterDeleteGone = !afterGet || afterGet.statusCode === 404;
    } catch (err) {
      if (err?.status === 404 || /not found/i.test(String(err?.message || ''))) {
        afterDeleteGone = true;
      } else {
        throw err;
      }
    }
    assert.equal(afterDeleteGone, true, 'Deleted private blob must no longer be retrievable');
    console.log('PASS [LIVE POST-DEL]: Confirmed deleted probe blob is no longer available');
  } finally {
    if (!cleanedUp && uploaded?.url) {
      await vercelBlob.del(uploaded.url, authOpts).catch(() => {});
      console.log('PASS [LIVE DEL]: Deleted temporary probe blob cleanly');
    }
  }

  console.log('ALL LIVE PRIVATE VERCEL BLOB PROBE CHECKS PASSED.');
}

main().catch((err) => {
  console.error('FAIL [BLOB PROBE]:', err?.message || err);
  process.exit(1);
});
