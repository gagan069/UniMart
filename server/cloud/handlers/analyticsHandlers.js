/**
 * UniMart Cloud Mode — Seller Statistics & Deduplicated Listing Analytics (F2 Stage 6)
 *
 * Implements:
 *   - GET  /api/listings/mine/analytics  (Owner-only seller overview, per-listing stats, 7-day recorded view trend)
 *   - POST /api/listings/{id}/view       (Conservative 6-hour deduplicated detail-view counter; excludes seller & non-public items)
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  requireVerified,
  resolveAuthenticatedSession,
  verifyCsrf
} from '../authGuard.js';
import {
  ApiError,
  applyNoStoreHeaders,
  readJsonBody,
  sendJson
} from '../httpUtils.js';
import { validateCloudId } from '../listingValidators.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';

export const VIEW_DEDUP_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 hours
export const ANALYTICS_COLLECTION_START_DATE = '2026-12-15';

function utcYmd(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function lastNDaysUtc(n = 7, nowMs = Date.now()) {
  const days = [];
  for (let i = n - 1; i >= 0; i -= 1) {
    days.push(utcYmd(nowMs - i * 86_400_000));
  }
  return days;
}

export function registerCloudAnalyticsRoutes(router) {
  // ── 1. Authenticated Seller Overview & Per-Listing Analytics ───────────────
  router.register('GET', '/api/listings/mine/analytics', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const [listingsSnap, sellerSnap] = await Promise.all([
      db
        .collection('listings')
        .where('sellerId', '==', String(session.uid))
        .where('isDeleted', '==', false)
        .orderBy('createdAtMs', 'desc')
        .limit(100)
        .get(),
      db.doc(`users/${session.uid}`).get()
    ]);

    const sellerDoc = sellerSnap.exists ? sellerSnap.data() || {} : {};
    const days = lastNDaysUtc(7);
    const dayTotals = new Map(days.map((d) => [d, 0]));

    let totalListings = 0;
    let approvedListings = 0;
    let pendingListings = 0;
    let rejectedListings = 0;
    let soldListings = 0;
    let totalViews = 0;
    let totalWishlistSaves = 0;
    let totalEnquiries = 0;

    const listingRows = [];
    const activeTrendDocs = [];

    for (const doc of listingsSnap.docs) {
      const d = doc.data() || {};
      totalListings += 1;
      if (d.status === 'approved') approvedListings += 1;
      else if (d.status === 'pending') pendingListings += 1;
      else if (d.status === 'rejected') rejectedListings += 1;
      else if (d.status === 'sold') soldListings += 1;

      const viewCount = Math.max(0, Number(d.viewCount || 0));
      const wishlistCount = Math.max(0, Number(d.wishlistCount || 0));
      const enquiryCount = Math.max(0, Number(d.enquiryCount || 0));

      totalViews += viewCount;
      totalWishlistSaves += wishlistCount;
      totalEnquiries += enquiryCount;

      listingRows.push({
        id: String(doc.id),
        title: d.title || 'Untitled Listing',
        status: d.status || 'pending',
        price: Number(d.price || 0),
        createdAt: d.createdAt || null,
        viewCount,
        wishlistCount,
        enquiryCount
      });

      if (activeTrendDocs.length < 25) {
        activeTrendDocs.push(String(doc.id));
      }
    }

    // Read 7-day recorded daily view counters (only for up to 25 newest listings to bound Firestore reads)
    if (activeTrendDocs.length > 0) {
      const refs = [];
      for (const lid of activeTrendDocs) {
        for (const day of days) {
          refs.push(db.doc(`listings/${lid}/dailyViews/${day}`));
        }
      }
      // Firestore db.getAll supports batches cleanly
      const CHUNK = 100;
      for (let i = 0; i < refs.length; i += CHUNK) {
        const snaps = await db.getAll(...refs.slice(i, i + CHUNK));
        for (const s of snaps) {
          if (!s.exists) continue;
          const dateKey = s.id;
          if (dayTotals.has(dateKey)) {
            dayTotals.set(dateKey, dayTotals.get(dateKey) + Math.max(0, Number(s.data()?.count || 0)));
          }
        }
      }
    }

    const dailyTrend = days.map((date) => ({
      date,
      views: dayTotals.get(date) || 0
    }));

    sendJson(res, 200, {
      overview: {
        totalListings,
        approvedListings,
        pendingListings,
        rejectedListings,
        soldListings,
        totalViews,
        totalWishlistSaves,
        totalEnquiries,
        sellerRatingAvg: Number(sellerDoc.sellerRatingAvg || 0),
        sellerRatingCount: Number(sellerDoc.sellerRatingCount || 0),
        analyticsStartedAt: ANALYTICS_COLLECTION_START_DATE,
        dedupWindowHours: 6
      },
      dailyTrend,
      listings: listingRows
    });
  });

  // ── 2. Record Deduplicated Public Detail View ──────────────────────────────
  router.register('POST', '/api/listings/{id}/view', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });

    const session = await resolveAuthenticatedSession(req, res, { optional: true }).catch(() => null);
    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');

    let body = {};
    try {
      body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    } catch {
      body = {};
    }

    const rateKey = session?.uid
      ? `cloud:views:u:${session.uid}`
      : `cloud:views:s:${String(body?.viewerKey || 'anon').slice(0, 32)}`;
    await enforceDistributedRateLimit({
      db,
      key: rateKey,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many view requests.'
    });

    const rawViewerKey =
      typeof body?.viewerKey === 'string' && /^[A-Za-z0-9_-]{8,48}$/.test(body.viewerKey.trim())
        ? body.viewerKey.trim()
        : null;

    const dedupDocId = session?.uid
      ? `u_${session.uid}`
      : rawViewerKey
      ? `g_${rawViewerKey}`
      : null;

    if (!dedupDocId) {
      sendJson(res, 200, { counted: false, reason: 'NO_VIEWER_SESSION_KEY' });
      return;
    }

    const nowMs = Date.now();
    const todayKey = utcYmd(nowMs);
    const listingRef = db.doc(`listings/${listingId}`);
    const dedupRef = db.doc(`listings/${listingId}/viewDedup/${dedupDocId}`);
    const dailyRef = db.doc(`listings/${listingId}/dailyViews/${todayKey}`);

    const outcome = await db.runTransaction(async (tx) => {
      const [listingSnap, dedupSnap, dailySnap] = await tx.getAll(listingRef, dedupRef, dailyRef);
      if (!listingSnap.exists || listingSnap.data()?.isDeleted) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }

      const listingDoc = listingSnap.data() || {};
      if (listingDoc.status !== 'approved') {
        return { counted: false, reason: 'NON_PUBLIC_LISTING', viewCount: Number(listingDoc.viewCount || 0) };
      }

      if (session?.uid && String(listingDoc.sellerId) === String(session.uid)) {
        return { counted: false, reason: 'OWNER_EXCLUDED', viewCount: Number(listingDoc.viewCount || 0) };
      }

      if (dedupSnap.exists) {
        const lastMs = Number(dedupSnap.data()?.lastViewedAtMs || 0);
        if (nowMs - lastMs < VIEW_DEDUP_WINDOW_MS) {
          return { counted: false, reason: 'DEDUPLICATED', viewCount: Number(listingDoc.viewCount || 0) };
        }
      }

      const nextViewCount = Math.max(0, Number(listingDoc.viewCount || 0)) + 1;
      const prevDailyCount = dailySnap.exists ? Math.max(0, Number(dailySnap.data()?.count || 0)) : 0;

      tx.set(listingRef, { viewCount: nextViewCount }, { merge: true });
      tx.set(dedupRef, { lastViewedAtMs: nowMs, updatedAtMs: nowMs });
      tx.set(dailyRef, { date: todayKey, count: prevDailyCount + 1, updatedAtMs: nowMs });

      return { counted: true, reason: 'RECORDED', viewCount: nextViewCount };
    });

    sendJson(res, 200, outcome);
  });
}
