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
      savedAt: doc.data()?.savedAt || null,
      savedAtMs: Number(doc.data()?.savedAtMs || 0)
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
        const curPrice = Number(listingDoc.price || 0);
        const prevPubPrice = Number(listingDoc.previousPublicPrice || 0);
        const droppedAtMs = Number(listingDoc.priceDroppedAtMs || 0);
        let priceDrop = null;
        if (
          listingDoc.status === 'approved' &&
          !listingDoc.isDeleted &&
          prevPubPrice > curPrice &&
          droppedAtMs >= entry.savedAtMs
        ) {
          const amountSaved = prevPubPrice - curPrice;
          const pctSaved = Math.round((amountSaved * 100) / prevPubPrice);
          priceDrop = {
            previousPrice: prevPubPrice,
            currentPrice: curPrice,
            amountSaved,
            pctSaved
          };
        }
        items.push({
          ...toListingResponse(listingDoc, { includePrivateFields: includePrivate }),
          unavailable: false,
          savedAt: entry.savedAt,
          ...(priceDrop ? { priceDrop } : {})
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
    const subRef = db.doc(`listingWishlistSubscribers/${listingId}/users/${session.uid}`);
    const listRef = db.doc(`listings/${listingId}`);

    await db.runTransaction(async (tx) => {
      const [existing, subSnap, listSnap] = await tx.getAll(wishRef, subRef, listRef);
      if (!existing.exists) {
        tx.set(wishRef, {
          listingId,
          savedAt: nowIso,
          savedAtMs: nowMs,
          savedPrice: Number(listingDoc.price || 0)
        });
        if (!subSnap.exists) {
          tx.set(subRef, {
            uid: String(session.uid),
            savedAtMs: nowMs,
            savedPrice: Number(listingDoc.price || 0)
          });
        }
        if (listSnap.exists) {
          tx.set(
            listRef,
            { wishlistCount: Math.max(0, Number(listSnap.data()?.wishlistCount || 0)) + 1 },
            { merge: true }
          );
        }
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
    const wishRef = db.doc(`users/${session.uid}/wishlist/${listingId}`);
    const subRef = db.doc(`listingWishlistSubscribers/${listingId}/users/${session.uid}`);
    const listRef = db.doc(`listings/${listingId}`);

    await db.runTransaction(async (tx) => {
      const [wishSnap, subSnap, listSnap] = await tx.getAll(wishRef, subRef, listRef);
      if (wishSnap.exists) {
        tx.delete(wishRef);
        if (listSnap.exists) {
          tx.set(
            listRef,
            { wishlistCount: Math.max(0, Number(listSnap.data()?.wishlistCount || 0) - 1) },
            { merge: true }
          );
        }
      }
      if (subSnap.exists) {
        tx.delete(subRef);
      }
    });

    sendJson(res, 200, {
      listingId,
      saved: false
    });
  });
}
