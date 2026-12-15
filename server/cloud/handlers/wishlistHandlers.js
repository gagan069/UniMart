/**
 * UniMart Cloud Mode — Persistent Account-Scoped Wishlist Handlers
 *
 * Firestore structure: `users/{uid}/wishlist/{listingId}` (deterministic doc ID guarantees uniqueness).
 * Preserves exact Java WishlistService behavior:
 *   - Viewable `approved` and `sold` listings hydrate cleanly with `unavailable: false` + `savedAt`.
 *   - Deleted, pending, or rejected listings of other sellers return safe `{ unavailable: true }` stubs
 *     without leaking private listing details.
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  requireVerified,
  verifyCsrf
} from '../authGuard.js';
import {
  ApiError,
  applyNoStoreHeaders,
  sendJson
} from '../httpUtils.js';
import {
  canViewWishlistListing,
  toListingResponse,
  validateCloudId
} from '../listingValidators.js';

export function registerCloudWishlistRoutes(router) {
  router.register('GET', '/api/wishlist', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const snap = await db
      .collection(`users/${session.uid}/wishlist`)
      .orderBy('savedAtMs', 'desc')
      .limit(200)
      .get();

    if (snap.empty) {
      sendJson(res, 200, { items: [], listingIds: [] });
      return;
    }

    const entries = snap.docs.map((doc) => ({
      listingId: String(doc.id),
      savedAt: doc.data()?.savedAt || null
    }));

    const listingRefs = entries.map((e) => db.doc(`listings/${e.listingId}`));
    const listingSnaps = await db.getAll(...listingRefs);

    const items = [];
    const listingIds = [];

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const lSnap = listingSnaps[i];
      listingIds.push(entry.listingId);

      const listingDoc = lSnap?.exists ? { id: lSnap.id, ...lSnap.data() } : null;
      if (canViewWishlistListing(listingDoc, session)) {
        const includePrivate = session.userDoc?.role === 'admin' || String(listingDoc.sellerId) === String(session.uid);
        items.push({
          ...toListingResponse(listingDoc, { includePrivateFields: includePrivate }),
          unavailable: false,
          savedAt: entry.savedAt
        });
      } else {
        items.push({
          id: entry.listingId,
          listingId: entry.listingId,
          unavailable: true,
          status: 'unavailable',
          savedAt: entry.savedAt
        });
      }
    }

    sendJson(res, 200, { items, listingIds });
  });

  router.register('PUT', '/api/wishlist/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:wishlist:write:${session.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many saved item updates. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const listingSnap = await db.doc(`listings/${listingId}`).get();
    const listingDoc = listingSnap.exists ? { id: listingSnap.id, ...listingSnap.data() } : null;

    if (!canViewWishlistListing(listingDoc, session)) {
      throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found or unavailable.');
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const wishRef = db.doc(`users/${session.uid}/wishlist/${listingId}`);

    await db.runTransaction(async (tx) => {
      const existing = await tx.get(wishRef);
      if (!existing.exists) {
        tx.set(wishRef, {
          listingId,
          savedAt: nowIso,
          savedAtMs: nowMs
        });
      }
    });

    const includePrivate = session.userDoc?.role === 'admin' || String(listingDoc.sellerId) === String(session.uid);
    sendJson(res, 200, {
      listingId,
      saved: true,
      listing: toListingResponse(listingDoc, { includePrivateFields: includePrivate })
    });
  });

  router.register('DELETE', '/api/wishlist/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:wishlist:write:${session.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many saved item updates. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    await db.doc(`users/${session.uid}/wishlist/${listingId}`).delete();

    sendJson(res, 200, {
      listingId,
      saved: false
    });
  });
}
