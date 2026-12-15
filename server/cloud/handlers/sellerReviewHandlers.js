/**
 * UniMart Cloud Mode — Student-to-Seller Ratings & Reviews Handlers (F2 Stage 3)
 *
 * Implements:
 *   - GET    /api/sellers/{id}/reviews        (Seller profile, bounded aggregate rating, paginated visible reviews, eligibility)
 *   - POST   /api/sellers/{id}/reviews        (Create review — 1 active per reviewer-seller pair, two-way chat required)
 *   - PUT    /api/sellers/{id}/reviews/mine   (Update own non-moderated review + adjust sum/histogram atomically)
 *   - DELETE /api/sellers/{id}/reviews/mine   (Remove own review + decrement sum/count/histogram atomically)
 *   - POST   /api/admin/reviews/{id}/moderate (Hide/unhide abusive review with reason; self-moderation forbidden)
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  requireAdmin,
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
import {
  validateCloudId,
  validateModerationReason
} from '../listingValidators.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';

const MAX_REVIEW_COMMENT_LENGTH = 1000;
const DEFAULT_REVIEWS_PAGE_SIZE = 10;
const MAX_REVIEWS_PAGE_SIZE = 25;

function parsePositiveInt(raw, fallback, label) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  if (!/^\d+$/.test(String(raw).trim())) {
    throw ApiError.badRequest('INVALID_PAGINATION', `${label} must be a positive integer.`);
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (n < 1) {
    throw ApiError.badRequest('INVALID_PAGINATION', `${label} must be at least 1.`);
  }
  return n;
}

function validateStarRating(raw) {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 5) {
    throw ApiError.badRequest('INVALID_RATING', 'Star rating must be an integer between 1 and 5.');
  }
  return num;
}

function validateReviewComment(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw ApiError.badRequest('INVALID_REVIEW_COMMENT', 'Review text must be a string.');
  }
  const trimmed = raw.trim();
  if (trimmed.length > MAX_REVIEW_COMMENT_LENGTH) {
    throw ApiError.badRequest(
      'REVIEW_COMMENT_TOO_LONG',
      `Review text cannot exceed ${MAX_REVIEW_COMMENT_LENGTH} characters.`
    );
  }
  return trimmed;
}

function normalizeHistogram(raw) {
  const base = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
  if (!raw || typeof raw !== 'object') return base;
  for (const star of ['1', '2', '3', '4', '5']) {
    base[star] = Math.max(0, Number(raw[star] || 0));
  }
  return base;
}

function computeAggregateUpdate(userDoc, { deltaSum = 0, deltaCount = 0, addStar = null, removeStar = null }) {
  const prevSum = Math.max(0, Number(userDoc?.sellerRatingSum || 0));
  const prevCount = Math.max(0, Number(userDoc?.sellerRatingCount || 0));
  const hist = normalizeHistogram(userDoc?.sellerRatingHistogram);

  if (removeStar != null) {
    const k = String(removeStar);
    hist[k] = Math.max(0, (hist[k] || 0) - 1);
  }
  if (addStar != null) {
    const k = String(addStar);
    hist[k] = (hist[k] || 0) + 1;
  }

  const nextSum = Math.max(0, prevSum + deltaSum);
  const nextCount = Math.max(0, prevCount + deltaCount);
  const nextAvg = nextCount > 0 ? Number((nextSum / nextCount).toFixed(2)) : 0;

  return {
    sellerRatingSum: nextSum,
    sellerRatingCount: nextCount,
    sellerRatingAvg: nextAvg,
    sellerRatingHistogram: hist
  };
}

function toPublicReviewResponse(doc, { viewerUid = null, isAdminViewer = false } = {}) {
  const isOwner = viewerUid && String(doc.reviewerUid) === String(viewerUid);
  return {
    id: String(doc.id),
    sellerUid: String(doc.sellerUid),
    reviewerUid: isOwner || isAdminViewer ? String(doc.reviewerUid) : null,
    reviewerName: doc.reviewerName || 'Campus Student',
    rating: Number(doc.rating || 0),
    comment: doc.comment || '',
    interactionLabel: 'Interacted with seller',
    isOwnReview: Boolean(isOwner),
    hidden: Boolean(doc.hidden),
    ...(isAdminViewer && doc.moderationReason ? { moderationReason: doc.moderationReason } : {}),
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

/**
 * Checks if `reviewerUid` and `sellerUid` have an established two-way marketplace
 * chat interaction without retrieving deleted message bodies or scanning full history.
 */
async function checkTwoWayInteraction(db, reviewerUid, sellerUid) {
  const [asBuyerSnap, asSellerSnap] = await Promise.all([
    db
      .collection('conversations')
      .where('buyerId', '==', String(reviewerUid))
      .where('sellerId', '==', String(sellerUid))
      .limit(10)
      .get(),
    db
      .collection('conversations')
      .where('buyerId', '==', String(sellerUid))
      .where('sellerId', '==', String(reviewerUid))
      .limit(10)
      .get()
  ]);

  const convDocs = [...asBuyerSnap.docs, ...asSellerSnap.docs];
  if (convDocs.length === 0) {
    return { eligible: false, reason: 'NO_INTERACTION', conversationId: null };
  }

  let hasUnansweredThread = false;
  for (const cDoc of convDocs) {
    const c = cDoc.data() || {};
    if (c.twoWayInteracted === true || (Number(c.buyerSentCount || 0) > 0 && Number(c.sellerSentCount || 0) > 0)) {
      return { eligible: true, reason: 'TWO_WAY_CHAT', conversationId: cDoc.id };
    }
    if (Number(c.lastMessageSeq || 0) > 0) {
      hasUnansweredThread = true;
    }

    // Backward compatibility for pre-F2 threads without buyerSentCount/sellerSentCount counters:
    // Inspect senderId only (never message body!) of up to 30 messages to verify both UIDs sent at least 1 message.
    if (c.buyerSentCount === undefined && Number(c.lastMessageSeq || 0) >= 2) {
      const senderSnap = await db
        .collection(`conversations/${cDoc.id}/messages`)
        .select('senderId')
        .limit(30)
        .get();
      const senders = new Set(senderSnap.docs.map((m) => String(m.data()?.senderId || '')));
      if (senders.has(String(reviewerUid)) && senders.has(String(sellerUid))) {
        return { eligible: true, reason: 'TWO_WAY_CHAT', conversationId: cDoc.id };
      }
    }
  }

  return {
    eligible: false,
    reason: hasUnansweredThread ? 'NO_TWO_WAY_REPLY' : 'EMPTY_CONVERSATION',
    conversationId: null
  };
}

export function buildSellerProfileSummary(sellerUid, sellerDoc, soldCount = 0) {
  return {
    id: String(sellerUid),
    name: sellerDoc?.name || 'Campus Member',
    department: sellerDoc?.department || null,
    verifiedStudent: Boolean(sellerDoc?.emailVerified && sellerDoc?.profileComplete),
    ratingAvg: Number(sellerDoc?.sellerRatingAvg || 0),
    ratingCount: Number(sellerDoc?.sellerRatingCount || 0),
    ratingHistogram: normalizeHistogram(sellerDoc?.sellerRatingHistogram),
    soldCount: Math.max(0, Number(soldCount || 0))
  };
}

export function registerCloudSellerReviewRoutes(router) {
  // ── 1. Get Seller Profile, Aggregate Rating, Paginated Reviews & Eligibility ──
  router.register('GET', '/api/sellers/{id}/reviews', async ({ req, res, params, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const sellerUid = validateCloudId(params.id, 'INVALID_SELLER_ID', 'Seller ID');
    const session = await resolveAuthenticatedSession(req, res).catch(() => null);

    const page = parsePositiveInt(searchParams.get('page'), 1, 'page');
    const pageSize = Math.min(
      parsePositiveInt(searchParams.get('pageSize'), DEFAULT_REVIEWS_PAGE_SIZE, 'pageSize'),
      MAX_REVIEWS_PAGE_SIZE
    );
    const offset = (page - 1) * pageSize;

    const sellerSnap = await db.doc(`users/${sellerUid}`).get();
    if (!sellerSnap.exists) {
      throw ApiError.notFound('SELLER_NOT_FOUND', 'Seller not found.');
    }
    const sellerDoc = sellerSnap.data() || {};

    const reviewsCol = db.collection('sellerReviews');
    const isAdminViewer = session?.userDoc?.role === 'admin';
    const baseQuery = reviewsCol
      .where('sellerUid', '==', sellerUid)
      .where('status', '==', 'active')
      .where('hidden', '==', false);

    const [soldAgg, visibleCountAgg, pageSnap, ownReviewSnap] = await Promise.all([
      db
        .collection('listings')
        .where('sellerId', '==', sellerUid)
        .where('isDeleted', '==', false)
        .where('status', '==', 'sold')
        .count()
        .get(),
      baseQuery.count().get(),
      baseQuery.orderBy('createdAtMs', 'desc').offset(offset).limit(pageSize).get(),
      session?.uid && String(session.uid) !== sellerUid
        ? db.doc(`sellerReviews/${sellerUid}__${session.uid}`).get()
        : Promise.resolve(null)
    ]);

    const soldCount = Number(soldAgg.data()?.count || 0);
    const total = Number(visibleCountAgg.data()?.count || 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
    const items = pageSnap.docs.map((d) =>
      toPublicReviewResponse({ id: d.id, ...d.data() }, { viewerUid: session?.uid, isAdminViewer })
    );

    let eligibility = {
      eligible: false,
      reason: session?.uid ? 'CHECKING' : 'AUTH_REQUIRED',
      hasExistingReview: false,
      myReview: null
    };

    if (session?.uid) {
      if (String(session.uid) === sellerUid) {
        eligibility = { eligible: false, reason: 'SELF_REVIEW', hasExistingReview: false, myReview: null };
      } else {
        const ownDoc = ownReviewSnap?.exists && ownReviewSnap.data()?.status === 'active'
          ? { id: ownReviewSnap.id, ...ownReviewSnap.data() }
          : null;
        const inter = await checkTwoWayInteraction(db, session.uid, sellerUid);
        eligibility = {
          eligible: inter.eligible,
          reason: inter.reason,
          hasExistingReview: Boolean(ownDoc),
          myReview: ownDoc ? toPublicReviewResponse(ownDoc, { viewerUid: session.uid, isAdminViewer }) : null
        };
      }
    }

    sendJson(res, 200, {
      seller: buildSellerProfileSummary(sellerUid, sellerDoc, soldCount),
      items,
      eligibility,
      pagination: { page, pageSize, total, totalPages }
    });
  });

  // ── 2. Submit New Seller Review ────────────────────────────────────────────
  router.register('POST', '/api/sellers/{id}/reviews', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:reviews:write:${session.uid}`,
      maxAttempts: 20,
      windowSeconds: 900,
      message: 'Too many review submissions. Please wait before trying again.'
    });

    const sellerUid = validateCloudId(params.id, 'INVALID_SELLER_ID', 'Seller ID');
    if (sellerUid === String(session.uid)) {
      throw ApiError.forbidden('SELF_REVIEW_FORBIDDEN', 'You cannot review your own seller profile.');
    }

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const rating = validateStarRating(body.rating);
    const comment = validateReviewComment(body.comment);

    const interaction = await checkTwoWayInteraction(db, session.uid, sellerUid);
    if (!interaction.eligible) {
      throw ApiError.forbidden(
        'REVIEW_ELIGIBILITY_REQUIRED',
        'You can review a seller only after having a two-way marketplace chat with them.'
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const reviewId = `${sellerUid}__${session.uid}`;

    const created = await db.runTransaction(async (tx) => {
      const sellerRef = db.doc(`users/${sellerUid}`);
      const reviewRef = db.doc(`sellerReviews/${reviewId}`);
      const [sellerSnap, reviewSnap] = await tx.getAll(sellerRef, reviewRef);

      if (!sellerSnap.exists) {
        throw ApiError.notFound('SELLER_NOT_FOUND', 'Seller account not found.');
      }
      if (reviewSnap.exists && reviewSnap.data()?.status === 'active') {
        throw ApiError.conflict(
          'DUPLICATE_REVIEW',
          'You have already reviewed this seller. Please edit your existing review instead.'
        );
      }

      const sellerDoc = sellerSnap.data() || {};
      const agg = computeAggregateUpdate(sellerDoc, {
        deltaSum: rating,
        deltaCount: 1,
        addStar: rating
      });

      const reviewDoc = {
        id: reviewId,
        sellerUid,
        reviewerUid: String(session.uid),
        reviewerName: session.userDoc?.name || 'Campus Student',
        conversationId: interaction.conversationId,
        rating,
        comment,
        status: 'active',
        hidden: false,
        moderationReason: null,
        moderatedByUid: null,
        moderatedAt: null,
        createdAt: nowIso,
        createdAtMs: nowMs,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(reviewRef, reviewDoc);
      tx.set(sellerRef, agg, { merge: true });
      return { reviewDoc, agg, sellerDoc };
    });

    sendJson(res, 201, {
      review: toPublicReviewResponse(created.reviewDoc, { viewerUid: session.uid }),
      seller: buildSellerProfileSummary(sellerUid, { ...created.sellerDoc, ...created.agg })
    });
  });

  // ── 3. Edit Own Seller Review ──────────────────────────────────────────────
  router.register('PUT', '/api/sellers/{id}/reviews/mine', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:reviews:write:${session.uid}`,
      maxAttempts: 20,
      windowSeconds: 900,
      message: 'Too many review updates. Please wait briefly.'
    });

    const sellerUid = validateCloudId(params.id, 'INVALID_SELLER_ID', 'Seller ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const nextRating = validateStarRating(body.rating);
    const nextComment = validateReviewComment(body.comment);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const reviewId = `${sellerUid}__${session.uid}`;

    const updated = await db.runTransaction(async (tx) => {
      const sellerRef = db.doc(`users/${sellerUid}`);
      const reviewRef = db.doc(`sellerReviews/${reviewId}`);
      const [sellerSnap, reviewSnap] = await tx.getAll(sellerRef, reviewRef);

      if (!sellerSnap.exists) {
        throw ApiError.notFound('SELLER_NOT_FOUND', 'Seller account not found.');
      }
      if (!reviewSnap.exists || reviewSnap.data()?.status !== 'active') {
        throw ApiError.notFound('REVIEW_NOT_FOUND', 'You do not have an active review for this seller.');
      }

      const cur = reviewSnap.data();
      if (cur.hidden) {
        throw ApiError.forbidden(
          'REVIEW_MODERATED',
          'This review was hidden by an administrator and cannot be modified.'
        );
      }

      const oldRating = Number(cur.rating || 0);
      const sellerDoc = sellerSnap.data() || {};
      const agg =
        oldRating !== nextRating
          ? computeAggregateUpdate(sellerDoc, {
              deltaSum: nextRating - oldRating,
              deltaCount: 0,
              addStar: nextRating,
              removeStar: oldRating
            })
          : {
              sellerRatingSum: Number(sellerDoc.sellerRatingSum || 0),
              sellerRatingCount: Number(sellerDoc.sellerRatingCount || 0),
              sellerRatingAvg: Number(sellerDoc.sellerRatingAvg || 0),
              sellerRatingHistogram: normalizeHistogram(sellerDoc.sellerRatingHistogram)
            };

      const nextReview = {
        ...cur,
        id: reviewId,
        rating: nextRating,
        comment: nextComment,
        reviewerName: session.userDoc?.name || cur.reviewerName || 'Campus Student',
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(reviewRef, nextReview, { merge: true });
      if (oldRating !== nextRating) {
        tx.set(sellerRef, agg, { merge: true });
      }
      return { reviewDoc: nextReview, agg, sellerDoc };
    });

    sendJson(res, 200, {
      review: toPublicReviewResponse(updated.reviewDoc, { viewerUid: session.uid }),
      seller: buildSellerProfileSummary(sellerUid, { ...updated.sellerDoc, ...updated.agg })
    });
  });

  // ── 4. Delete Own Seller Review ────────────────────────────────────────────
  router.register('DELETE', '/api/sellers/{id}/reviews/mine', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    const sellerUid = validateCloudId(params.id, 'INVALID_SELLER_ID', 'Seller ID');
    const reviewId = `${sellerUid}__${session.uid}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const result = await db.runTransaction(async (tx) => {
      const sellerRef = db.doc(`users/${sellerUid}`);
      const reviewRef = db.doc(`sellerReviews/${reviewId}`);
      const [sellerSnap, reviewSnap] = await tx.getAll(sellerRef, reviewRef);

      if (!reviewSnap.exists || reviewSnap.data()?.status !== 'active') {
        throw ApiError.notFound('REVIEW_NOT_FOUND', 'Active review not found.');
      }

      const cur = reviewSnap.data();
      if (String(cur.reviewerUid) !== String(session.uid)) {
        throw ApiError.forbidden('REVIEW_OWNERSHIP_REQUIRED', 'You can only remove your own review.');
      }

      const sellerDoc = sellerSnap.exists ? sellerSnap.data() || {} : {};
      let agg = null;
      if (!cur.hidden && sellerSnap.exists) {
        const oldRating = Number(cur.rating || 0);
        agg = computeAggregateUpdate(sellerDoc, {
          deltaSum: -oldRating,
          deltaCount: -1,
          removeStar: oldRating
        });
        tx.set(sellerRef, agg, { merge: true });
      }

      tx.set(
        reviewRef,
        {
          status: 'deleted',
          deletedAt: nowIso,
          deletedAtMs: nowMs,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      return { sellerDoc, agg };
    });

    sendJson(res, 200, {
      deleted: true,
      seller: buildSellerProfileSummary(sellerUid, { ...result.sellerDoc, ...(result.agg || {}) })
    });
  });

  // ── 5. Admin Moderate (Hide / Unhide) Seller Review ────────────────────────
  router.register('POST', '/api/admin/reviews/{id}/moderate', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:reviews:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many moderation actions. Please wait.'
    });

    const reviewId = validateCloudId(params.id, 'INVALID_REVIEW_ID', 'Review ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (typeof body.hidden !== 'boolean') {
      throw ApiError.badRequest('INVALID_MODERATION_ACTION', "Field 'hidden' must be a boolean.");
    }
    const reason = validateModerationReason(body.reason, 'Moderation reason');

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const reviewRef = db.doc(`sellerReviews/${reviewId}`);
      const reviewSnap = await tx.get(reviewRef);
      if (!reviewSnap.exists || reviewSnap.data()?.status !== 'active') {
        throw ApiError.notFound('REVIEW_NOT_FOUND', 'Active review not found.');
      }
      const cur = reviewSnap.data();

      if (
        String(cur.sellerUid) === String(adminSession.uid) ||
        String(cur.reviewerUid) === String(adminSession.uid)
      ) {
        throw ApiError.forbidden(
          'SELF_MODERATION_FORBIDDEN',
          'Administrators cannot moderate reviews involving their own account.'
        );
      }

      const sellerRef = db.doc(`users/${cur.sellerUid}`);
      const sellerSnap = await tx.get(sellerRef);
      const sellerDoc = sellerSnap.exists ? sellerSnap.data() || {} : {};

      const wasHidden = Boolean(cur.hidden);
      const nextHidden = body.hidden;
      const rating = Number(cur.rating || 0);

      let agg = null;
      if (wasHidden !== nextHidden && sellerSnap.exists) {
        agg = nextHidden
          ? computeAggregateUpdate(sellerDoc, { deltaSum: -rating, deltaCount: -1, removeStar: rating })
          : computeAggregateUpdate(sellerDoc, { deltaSum: rating, deltaCount: 1, addStar: rating });
        tx.set(sellerRef, agg, { merge: true });
      }

      // Preserve reviewer text and rating verbatim — never alter author content
      const nextReview = {
        ...cur,
        id: reviewId,
        hidden: nextHidden,
        moderationReason: reason,
        moderatedByUid: String(adminSession.uid),
        moderatedAt: nowIso,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      tx.set(reviewRef, nextReview, { merge: true });
      return { nextReview, sellerDoc, agg };
    });

    sendJson(res, 200, {
      review: toPublicReviewResponse(updated.nextReview, { isAdminViewer: true }),
      seller: buildSellerProfileSummary(updated.nextReview.sellerUid, {
        ...updated.sellerDoc,
        ...(updated.agg || {})
      })
    });
  });
}
