/**
 * UniMart Cloud Mode — Trust Reports & Website Feedback Handlers (F2 Stage 2)
 *
 * Implements:
 *   - POST  /api/reports             (Listing & Seller reports with server-derived targets & duplicate guard)
 *   - GET   /api/reports/mine        (Private status summary for the reporter — no internal admin notes)
 *   - GET   /api/admin/reports       (Paginated, filtered admin report queue)
 *   - PATCH /api/admin/reports/{id}  (Optimistic state transitions + self-moderation conflict block)
 *   - POST  /api/feedback            (Authenticated website feedback with idempotency & minimal context)
 *   - GET   /api/feedback/mine       (Private status summary for the submitter)
 *   - GET   /api/admin/feedback      (Paginated, filtered admin feedback queue)
 *   - PATCH /api/admin/feedback/{id} (Admin feedback review/status/notes update)
 */

import crypto from 'node:crypto';
import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  requireAdmin,
  requireVerified,
  verifyCsrf
} from '../authGuard.js';
import {
  ApiError,
  applyNoStoreHeaders,
  readJsonBody,
  sendJson
} from '../httpUtils.js';
import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  validateCloudId,
  validatePositiveVersion
} from '../listingValidators.js';
import {
  bumpAdminSummarySignals,
  notifyActiveAdmins
} from '../notificationsHelper.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';

export const LISTING_REPORT_REASONS = new Set([
  'misleading_info',
  'incorrect_condition',
  'suspected_scam',
  'prohibited_item',
  'duplicate_spam',
  'other'
]);

export const SELLER_REPORT_REASONS = new Set([
  'suspected_fraud',
  'harassment',
  'misleading_identity',
  'repeated_spam',
  'unsafe_conduct',
  'other'
]);

export const REPORT_STATUSES = new Set(['open', 'under_review', 'resolved', 'dismissed']);

export const FEEDBACK_CATEGORIES = new Set([
  'feature_suggestion',
  'bug_report',
  'design_usability',
  'performance_issue',
  'general'
]);

export const FEEDBACK_STATUSES = new Set(['new', 'reviewed', 'resolved', 'archived']);

const REPORT_EXPLANATION_MIN = 10;
const REPORT_EXPLANATION_MAX = 1000;
const FEEDBACK_BODY_MIN = 10;
const FEEDBACK_BODY_MAX = 2000;
const FEEDBACK_SUBJECT_MAX = 120;
const ADMIN_NOTE_MAX = 1000;
const SCAN_CAP = 300;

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

function sanitizeSafeFeedbackContext(rawContext) {
  if (!rawContext || typeof rawContext !== 'object' || Array.isArray(rawContext)) {
    return null;
  }
  const route =
    typeof rawContext.route === 'string'
      ? rawContext.route.trim().slice(0, 140)
      : null;
  const mode =
    typeof rawContext.mode === 'string' && ['cloud', 'demo', 'backend'].includes(rawContext.mode.trim())
      ? rawContext.mode.trim()
      : null;
  const viewport =
    typeof rawContext.viewport === 'string' && ['mobile', 'tablet', 'desktop'].includes(rawContext.viewport.trim())
      ? rawContext.viewport.trim()
      : null;
  const version =
    typeof rawContext.version === 'string'
      ? rawContext.version.trim().slice(0, 40)
      : null;

  if (!route && !mode && !viewport && !version) return null;
  return { route, mode, viewport, version };
}

function toMyReportResponse(doc) {
  return {
    id: String(doc.id),
    type: doc.type,
    targetListingId: doc.targetListingId ? String(doc.targetListingId) : null,
    targetTitle: doc.targetTitle || null,
    targetSellerId: doc.targetSellerId ? String(doc.targetSellerId) : null,
    targetSellerName: doc.targetSellerName || null,
    reasonCategory: doc.reasonCategory,
    status: doc.status,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

function toAdminReportResponse(doc) {
  return {
    id: String(doc.id),
    type: doc.type,
    reporterUid: String(doc.reporterUid),
    reporterName: doc.reporterName || 'Student',
    targetListingId: doc.targetListingId ? String(doc.targetListingId) : null,
    targetTitle: doc.targetTitle || null,
    targetSellerId: doc.targetSellerId ? String(doc.targetSellerId) : null,
    targetSellerName: doc.targetSellerName || null,
    conversationId: doc.conversationId ? String(doc.conversationId) : null,
    reasonCategory: doc.reasonCategory,
    explanation: doc.explanation || '',
    status: doc.status,
    version: Number(doc.version || 1),
    resolutionNote: doc.resolutionNote || null,
    resolvedByUid: doc.resolvedByUid || null,
    resolvedByName: doc.resolvedByName || null,
    resolvedAt: doc.resolvedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

function toMyFeedbackResponse(doc) {
  return {
    id: String(doc.id),
    category: doc.category,
    subject: doc.subject || null,
    body: doc.body || '',
    status: doc.status,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

function toAdminFeedbackResponse(doc) {
  return {
    id: String(doc.id),
    submitterUid: String(doc.submitterUid),
    submitterName: doc.submitterName || 'Student',
    category: doc.category,
    subject: doc.subject || null,
    body: doc.body || '',
    context: doc.context || null,
    status: doc.status,
    version: Number(doc.version || 1),
    adminNote: doc.adminNote || null,
    reviewedByUid: doc.reviewedByUid || null,
    reviewedByName: doc.reviewedByName || null,
    reviewedAt: doc.reviewedAt || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

export function registerCloudReportAndFeedbackRoutes(router) {
  // ── 1. Submit Report (Listing or Seller) ───────────────────────────────────
  router.register('POST', '/api/reports', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:reports:create:${session.uid}`,
      maxAttempts: 10,
      windowSeconds: 900,
      message: 'Too many reports submitted recently. Please wait before submitting another.'
    });

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const type = String(body.type || '').trim().toLowerCase();
    if (type !== 'listing' && type !== 'seller') {
      throw ApiError.badRequest('INVALID_REPORT_TYPE', "Report type must be 'listing' or 'seller'.");
    }

    const reasonCategory = String(body.reasonCategory || body.reason_category || '').trim().toLowerCase();
    const validReasons = type === 'listing' ? LISTING_REPORT_REASONS : SELLER_REPORT_REASONS;
    if (!validReasons.has(reasonCategory)) {
      throw ApiError.badRequest('INVALID_REPORT_REASON', 'Please select a valid report reason category.');
    }

    const explanation = typeof body.explanation === 'string' ? body.explanation.trim() : '';
    if (explanation.length < REPORT_EXPLANATION_MIN || explanation.length > REPORT_EXPLANATION_MAX) {
      throw ApiError.badRequest(
        'INVALID_REPORT_EXPLANATION',
        `Explanation must be between ${REPORT_EXPLANATION_MIN} and ${REPORT_EXPLANATION_MAX} characters.`
      );
    }

    let targetListingId = null;
    let targetSellerId = null;
    let conversationId = null;

    if (type === 'listing') {
      targetListingId = validateCloudId(
        body.targetListingId ?? body.listingId,
        'INVALID_LISTING_ID',
        'Listing ID'
      );
    } else {
      targetSellerId = validateCloudId(
        body.targetSellerId ?? body.sellerId,
        'INVALID_SELLER_ID',
        'Seller ID'
      );
      if (body.conversationId) {
        conversationId = validateCloudId(body.conversationId, 'INVALID_CONVERSATION_ID', 'Conversation ID');
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const newReportId = `rep_${crypto.randomBytes(10).toString('hex')}`;

    const createdReport = await db.runTransaction(async (tx) => {
      let resolvedListing = null;
      let resolvedSeller = null;

      if (type === 'listing') {
        const listingSnap = await tx.get(db.doc(`listings/${targetListingId}`));
        if (!listingSnap.exists || listingSnap.data()?.isDeleted) {
          throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
        }
        resolvedListing = { id: listingSnap.id, ...listingSnap.data() };
        if (resolvedListing.status === 'pending' || resolvedListing.status === 'rejected') {
          throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
        }
        targetSellerId = String(resolvedListing.sellerId);
        if (targetSellerId === String(session.uid)) {
          throw ApiError.forbidden('SELF_REPORT_FORBIDDEN', 'You cannot report your own listing.');
        }
      } else {
        if (targetSellerId === String(session.uid)) {
          throw ApiError.forbidden('SELF_REPORT_FORBIDDEN', 'You cannot report your own account.');
        }
        const sellerSnap = await tx.get(db.doc(`users/${targetSellerId}`));
        if (!sellerSnap.exists) {
          throw ApiError.notFound('SELLER_NOT_FOUND', 'Seller account not found.');
        }
        resolvedSeller = { id: sellerSnap.id, ...sellerSnap.data() };

        if (conversationId) {
          const convSnap = await tx.get(db.doc(`conversations/${conversationId}`));
          if (!convSnap.exists) {
            throw ApiError.notFound('CONVERSATION_NOT_FOUND', 'Referenced conversation not found.');
          }
          const conv = convSnap.data();
          const isReporterParticipant =
            String(conv.buyerId) === String(session.uid) || String(conv.sellerId) === String(session.uid);
          const isTargetParticipant =
            String(conv.buyerId) === String(targetSellerId) || String(conv.sellerId) === String(targetSellerId);
          if (!isReporterParticipant || !isTargetParticipant) {
            throw ApiError.forbidden(
              'CONVERSATION_ACCESS_DENIED',
              'You can only reference a conversation between yourself and the reported seller.'
            );
          }
          targetListingId = conv.listingId ? String(conv.listingId) : null;
        }
      }

      const targetKey = type === 'listing' ? targetListingId : targetSellerId;
      const lockId = `${session.uid}__${type}__${targetKey}`;
      const lockRef = db.doc(`reportLocks/${lockId}`);
      const lockSnap = await tx.get(lockRef);

      if (lockSnap.exists && lockSnap.data()?.activeReportId) {
        const existingReportSnap = await tx.get(db.doc(`reports/${lockSnap.data().activeReportId}`));
        if (existingReportSnap.exists) {
          const exStatus = existingReportSnap.data()?.status;
          if (exStatus === 'open' || exStatus === 'under_review') {
            throw ApiError.conflict(
              'DUPLICATE_REPORT_PENDING',
              'You already have an active report under review for this target.'
            );
          }
        }
      }

      const targetSellerName =
        resolvedListing?.sellerName || resolvedSeller?.name || 'Campus Member';
      const targetTitle = resolvedListing?.title || null;

      const reportDoc = {
        id: newReportId,
        type,
        reporterUid: String(session.uid),
        reporterName: session.userDoc?.name || 'Student',
        targetListingId: targetListingId || null,
        targetTitle,
        targetSellerId,
        targetSellerName,
        conversationId: conversationId || null,
        reasonCategory,
        explanation,
        status: 'open',
        version: 1,
        resolutionNote: null,
        resolvedByUid: null,
        resolvedByName: null,
        resolvedAt: null,
        createdAt: nowIso,
        createdAtMs: nowMs,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(db.doc(`reports/${newReportId}`), reportDoc);
      tx.set(lockRef, {
        activeReportId: newReportId,
        reporterUid: String(session.uid),
        type,
        targetKey,
        updatedAtMs: nowMs
      });

      return reportDoc;
    });

    await notifyActiveAdmins(db, {
      eventId: `admin_report_${createdReport.id}`,
      category: 'admin_report',
      type: type === 'listing' ? 'admin_listing_report' : 'admin_seller_report',
      title: type === 'listing' ? 'New Listing Report' : 'New Seller Report',
      message:
        type === 'listing'
          ? `Report filed for listing "${createdReport.targetTitle || createdReport.targetListingId}" (${reasonCategory.replace(/_/g, ' ')}).`
          : `Report filed against seller ${createdReport.targetSellerName} (${reasonCategory.replace(/_/g, ' ')}).`,
      listingId: createdReport.targetListingId,
      reportId: createdReport.id,
      linkTo: `/admin?view=reports&reportId=${encodeURIComponent(createdReport.id)}`,
      nowIso,
      nowMs
    }).catch(() => {});

    sendJson(res, 201, {
      report: toMyReportResponse(createdReport),
      message: 'Report submitted for campus administration review.'
    });
  });

  // ── 2. My Submitted Reports (Private Status Only) ──────────────────────────
  router.register('GET', '/api/reports/mine', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const snap = await db
      .collection('reports')
      .where('reporterUid', '==', String(session.uid))
      .orderBy('createdAtMs', 'desc')
      .limit(50)
      .get();

    const items = snap.docs.map((d) => toMyReportResponse({ id: d.id, ...d.data() }));
    sendJson(res, 200, { items });
  });

  // ── 3. Admin Reports Queue (Paginated + Filtered) ──────────────────────────
  router.register('GET', '/api/admin/reports', async ({ req, res, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    await requireAdmin(req, res);

    const typeFilter = String(searchParams.get('type') || 'all').trim().toLowerCase();
    const statusFilter = String(searchParams.get('status') || 'all').trim().toLowerCase();
    const reasonFilter = String(searchParams.get('reasonCategory') || 'all').trim().toLowerCase();
    const page = parsePositiveInt(searchParams.get('page'), DEFAULT_PAGE, 'page');
    const pageSize = Math.min(
      parsePositiveInt(searchParams.get('pageSize'), DEFAULT_PAGE_SIZE, 'pageSize'),
      MAX_PAGE_SIZE
    );

    const [openAgg, reviewAgg, resolvedAgg, dismissedAgg, scanSnap] = await Promise.all([
      db.collection('reports').where('status', '==', 'open').count().get(),
      db.collection('reports').where('status', '==', 'under_review').count().get(),
      db.collection('reports').where('status', '==', 'resolved').count().get(),
      db.collection('reports').where('status', '==', 'dismissed').count().get(),
      db.collection('reports').orderBy('createdAtMs', 'desc').limit(SCAN_CAP).get()
    ]);

    const filtered = scanSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((r) => {
        if (typeFilter !== 'all' && r.type !== typeFilter) return false;
        if (statusFilter !== 'all' && r.status !== statusFilter) return false;
        if (reasonFilter !== 'all' && r.reasonCategory !== reasonFilter) return false;
        return true;
      });

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;
    const items = filtered.slice(offset, offset + pageSize).map(toAdminReportResponse);

    sendJson(res, 200, {
      items,
      counts: {
        open: Number(openAgg.data()?.count || 0),
        under_review: Number(reviewAgg.data()?.count || 0),
        resolved: Number(resolvedAgg.data()?.count || 0),
        dismissed: Number(dismissedAgg.data()?.count || 0)
      },
      pagination: { page, pageSize, total, totalPages }
    });
  });

  // ── 4. Admin Report Resolution / Status Transition ─────────────────────────
  router.register('PATCH', '/api/admin/reports/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:reports:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many report moderation updates. Please wait.'
    });

    const reportId = validateCloudId(params.id, 'INVALID_REPORT_ID', 'Report ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const nextStatus = String(body.status || '').trim().toLowerCase();
    if (!['under_review', 'resolved', 'dismissed'].includes(nextStatus)) {
      throw ApiError.badRequest(
        'INVALID_REPORT_STATUS',
        "Status must be 'under_review', 'resolved', or 'dismissed'."
      );
    }
    const expectedVersion = validatePositiveVersion(body.expectedVersion ?? body.version, 'expectedVersion');
    const resolutionNote =
      typeof body.resolutionNote === 'string' ? body.resolutionNote.trim().slice(0, ADMIN_NOTE_MAX) : null;

    if ((nextStatus === 'resolved' || nextStatus === 'dismissed') && (!resolutionNote || resolutionNote.length < 3)) {
      throw ApiError.badRequest(
        'RESOLUTION_NOTE_REQUIRED',
        'Please provide a brief resolution note (at least 3 characters).'
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const ref = db.doc(`reports/${reportId}`);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw ApiError.notFound('REPORT_NOT_FOUND', 'Report not found.');
      }
      const cur = { id: snap.id, ...snap.data() };

      // Self-moderation conflict-of-interest safeguard
      if (
        String(cur.reporterUid) === String(adminSession.uid) ||
        String(cur.targetSellerId) === String(adminSession.uid)
      ) {
        throw ApiError.forbidden(
          'SELF_MODERATION_FORBIDDEN',
          'You cannot moderate a report involving your own account, submission, or listing.'
        );
      }

      if (Number(cur.version || 1) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_REPORT_VERSION',
          'This report was updated by another administrator. Refresh and try again.'
        );
      }

      const curStatus = cur.status;
      if (curStatus === 'resolved' || curStatus === 'dismissed') {
        throw ApiError.conflict(
          'REPORT_ALREADY_FINALIZED',
          `This report has already been marked ${curStatus}.`
        );
      }

      const isFinal = nextStatus === 'resolved' || nextStatus === 'dismissed';
      const nextDoc = {
        ...cur,
        status: nextStatus,
        version: Number(cur.version || 1) + 1,
        resolutionNote: resolutionNote || cur.resolutionNote || null,
        resolvedByUid: isFinal ? String(adminSession.uid) : cur.resolvedByUid || null,
        resolvedByName: isFinal ? adminSession.userDoc?.name || 'Admin' : cur.resolvedByName || null,
        resolvedAt: isFinal ? nowIso : cur.resolvedAt || null,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(ref, nextDoc, { merge: true });
      return nextDoc;
    });

    await bumpAdminSummarySignals(db, { nowMs }).catch(() => {});

    sendJson(res, 200, {
      report: toAdminReportResponse(updated),
      message: `Report updated to ${nextStatus.replace(/_/g, ' ')}.`
    });
  });

  // ── 5. Submit Website Feedback ─────────────────────────────────────────────
  router.register('POST', '/api/feedback', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:feedback:create:${session.uid}`,
      maxAttempts: 8,
      windowSeconds: 900,
      message: 'Too many feedback submissions recently. Please wait before submitting again.'
    });

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const category = String(body.category || '').trim().toLowerCase();
    if (!FEEDBACK_CATEGORIES.has(category)) {
      throw ApiError.badRequest('INVALID_FEEDBACK_CATEGORY', 'Please select a valid feedback category.');
    }

    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    if (subject.length > FEEDBACK_SUBJECT_MAX) {
      throw ApiError.badRequest(
        'INVALID_FEEDBACK_SUBJECT',
        `Subject cannot exceed ${FEEDBACK_SUBJECT_MAX} characters.`
      );
    }

    const feedbackBody = typeof body.body === 'string' ? body.body.trim() : '';
    if (feedbackBody.length < FEEDBACK_BODY_MIN || feedbackBody.length > FEEDBACK_BODY_MAX) {
      throw ApiError.badRequest(
        'INVALID_FEEDBACK_BODY',
        `Feedback must be between ${FEEDBACK_BODY_MIN} and ${FEEDBACK_BODY_MAX} characters.`
      );
    }

    const clientRequestId =
      typeof body.clientRequestId === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(body.clientRequestId.trim())
        ? body.clientRequestId.trim()
        : null;
    const safeContext = sanitizeSafeFeedbackContext(body.context);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const newFeedbackId = `fb_${crypto.randomBytes(10).toString('hex')}`;

    const outcome = await db.runTransaction(async (tx) => {
      let idempRef = null;
      if (clientRequestId) {
        idempRef = db.doc(`feedbackIdempotency/${session.uid}__${clientRequestId}`);
        const idempSnap = await tx.get(idempRef);
        if (idempSnap.exists && idempSnap.data()?.feedbackId) {
          const existingSnap = await tx.get(db.doc(`feedback/${idempSnap.data().feedbackId}`));
          if (existingSnap.exists) {
            return { created: false, feedback: { id: existingSnap.id, ...existingSnap.data() } };
          }
        }
      }

      const doc = {
        id: newFeedbackId,
        submitterUid: String(session.uid),
        submitterName: session.userDoc?.name || 'Student',
        category,
        subject: subject || null,
        body: feedbackBody,
        context: safeContext,
        status: 'new',
        version: 1,
        adminNote: null,
        reviewedByUid: null,
        reviewedByName: null,
        reviewedAt: null,
        createdAt: nowIso,
        createdAtMs: nowMs,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(db.doc(`feedback/${newFeedbackId}`), doc);
      if (idempRef) {
        tx.set(idempRef, {
          uid: String(session.uid),
          feedbackId: newFeedbackId,
          createdAtMs: nowMs
        });
      }

      return { created: true, feedback: doc };
    });

    if (outcome.created) {
      await notifyActiveAdmins(db, {
        eventId: `admin_feedback_${outcome.feedback.id}`,
        category: 'admin_feedback',
        type: 'admin_feedback',
        title: 'New Website Feedback',
        message: `${outcome.feedback.submitterName} sent ${category.replace(/_/g, ' ')}${subject ? `: "${subject}"` : '.'}`,
        feedbackId: outcome.feedback.id,
        linkTo: `/admin?view=feedback&feedbackId=${encodeURIComponent(outcome.feedback.id)}`,
        nowIso,
        nowMs
      }).catch(() => {});
    }

    sendJson(res, outcome.created ? 201 : 200, {
      feedback: toMyFeedbackResponse(outcome.feedback),
      message: 'Thank you for helping improve UniMart!'
    });
  });

  // ── 6. My Submitted Feedback ───────────────────────────────────────────────
  router.register('GET', '/api/feedback/mine', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const snap = await db
      .collection('feedback')
      .where('submitterUid', '==', String(session.uid))
      .orderBy('createdAtMs', 'desc')
      .limit(50)
      .get();

    const items = snap.docs.map((d) => toMyFeedbackResponse({ id: d.id, ...d.data() }));
    sendJson(res, 200, { items });
  });

  // ── 7. Admin Feedback Queue ────────────────────────────────────────────────
  router.register('GET', '/api/admin/feedback', async ({ req, res, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    await requireAdmin(req, res);

    const statusFilter = String(searchParams.get('status') || 'all').trim().toLowerCase();
    const categoryFilter = String(searchParams.get('category') || 'all').trim().toLowerCase();
    const page = parsePositiveInt(searchParams.get('page'), DEFAULT_PAGE, 'page');
    const pageSize = Math.min(
      parsePositiveInt(searchParams.get('pageSize'), DEFAULT_PAGE_SIZE, 'pageSize'),
      MAX_PAGE_SIZE
    );

    const [newAgg, reviewedAgg, resolvedAgg, archivedAgg, scanSnap] = await Promise.all([
      db.collection('feedback').where('status', '==', 'new').count().get(),
      db.collection('feedback').where('status', '==', 'reviewed').count().get(),
      db.collection('feedback').where('status', '==', 'resolved').count().get(),
      db.collection('feedback').where('status', '==', 'archived').count().get(),
      db.collection('feedback').orderBy('createdAtMs', 'desc').limit(SCAN_CAP).get()
    ]);

    const filtered = scanSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }))
      .filter((f) => {
        if (statusFilter !== 'all' && f.status !== statusFilter) return false;
        if (categoryFilter !== 'all' && f.category !== categoryFilter) return false;
        return true;
      });

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;
    const items = filtered.slice(offset, offset + pageSize).map(toAdminFeedbackResponse);

    sendJson(res, 200, {
      items,
      counts: {
        new: Number(newAgg.data()?.count || 0),
        reviewed: Number(reviewedAgg.data()?.count || 0),
        resolved: Number(resolvedAgg.data()?.count || 0),
        archived: Number(archivedAgg.data()?.count || 0)
      },
      pagination: { page, pageSize, total, totalPages }
    });
  });

  // ── 8. Admin Feedback Review / Update ──────────────────────────────────────
  router.register('PATCH', '/api/admin/feedback/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:feedback:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many feedback review updates. Please wait.'
    });

    const feedbackId = validateCloudId(params.id, 'INVALID_FEEDBACK_ID', 'Feedback ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const nextStatus = String(body.status || '').trim().toLowerCase();
    if (!FEEDBACK_STATUSES.has(nextStatus)) {
      throw ApiError.badRequest(
        'INVALID_FEEDBACK_STATUS',
        "Status must be 'new', 'reviewed', 'resolved', or 'archived'."
      );
    }
    const expectedVersion = validatePositiveVersion(body.expectedVersion ?? body.version, 'expectedVersion');
    const adminNote =
      typeof body.adminNote === 'string' ? body.adminNote.trim().slice(0, ADMIN_NOTE_MAX) : null;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const ref = db.doc(`feedback/${feedbackId}`);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw ApiError.notFound('FEEDBACK_NOT_FOUND', 'Feedback entry not found.');
      }
      const cur = { id: snap.id, ...snap.data() };
      if (Number(cur.version || 1) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_FEEDBACK_VERSION',
          'This feedback was updated by another administrator. Refresh and try again.'
        );
      }

      const nextDoc = {
        ...cur,
        status: nextStatus,
        version: Number(cur.version || 1) + 1,
        adminNote: adminNote !== null ? adminNote : cur.adminNote || null,
        reviewedByUid: String(adminSession.uid),
        reviewedByName: adminSession.userDoc?.name || 'Admin',
        reviewedAt: nowIso,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(ref, nextDoc, { merge: true });
      return nextDoc;
    });

    await bumpAdminSummarySignals(db, { nowMs }).catch(() => {});

    sendJson(res, 200, {
      feedback: toAdminFeedbackResponse(updated),
      message: `Feedback marked as ${nextStatus}.`
    });
  });
}
