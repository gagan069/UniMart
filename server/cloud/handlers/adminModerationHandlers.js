/**
 * UniMart Cloud Mode — Server-Authoritative Administrative Moderation Handlers (Phase C3)
 *
 * Implements complete parity with AdminModerationHandlers.java + ModerationService.java + ModerationDao.java:
 *   - GET  /api/admin/summary
 *   - GET  /api/admin/listings
 *   - GET  /api/admin/listings/{id}
 *   - GET  /api/admin/listings/{id}/pending-edit
 *   - POST /api/admin/listings/{id}/approve
 *   - POST /api/admin/listings/{id}/reject
 *   - POST /api/admin/listings/{id}/remove
 *   - POST /api/admin/listings/{id}/pending-edit/approve
 *   - POST /api/admin/listings/{id}/pending-edit/reject
 *
 * Security & Transaction Invariants:
 *   - Authoritative `users/{uid}.role === 'admin'` checked on every route.
 *   - Self-moderation strictly prohibited (`403 SELF_MODERATION_FORBIDDEN`).
 *   - Deterministic notification IDs (`notif_{listingId}_v{nextVersion}_{type}`) guarantee
 *     retryable Firestore transactions NEVER create duplicate notifications.
 *   - External Blob cleanup ALWAYS runs post-commit, never inside transaction callbacks.
 */

import crypto from 'node:crypto';
import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  requireAdmin,
  verifyCsrf
} from '../authGuard.js';
import {
  ApiError,
  applyNoStoreHeaders,
  readJsonBody,
  sendJson
} from '../httpUtils.js';
import {
  buildSearchPrefixes,
  VALID_ADMIN_STATUS_FILTERS
} from '../listingCatalog.js';
import {
  assertAdminCanModerate,
  toListingResponse,
  toPendingEditResponse,
  validateCloudId,
  validateFullListingInput,
  validateListingSearchQuery,
  validateModerationReason,
  validatePositiveVersion
} from '../listingValidators.js';
import {
  filterListingDocs,
  hydrateActivePendingEdits,
  sortListingDocs
} from './listingHandlers.js';
import { cleanupUnreferencedUploadsPostCommit } from '../mediaCleanup.js';
import {
  bumpAdminSummarySignals,
  bumpRecipientNotificationSignal
} from '../notificationsHelper.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';

const ADMIN_CATALOG_CAP = 500;

function writeDeterministicNotification(tx, db, { recipientUid, listingId, nextVersion, type, title, message, nowIso, nowMs }) {
  const notifId = `notif_${listingId}_v${nextVersion}_${type}`;
  const notifRef = db.doc(`users/${recipientUid}/notifications/${notifId}`);
  const linkTo = listingId && type !== 'listing_removed' ? `/listing/${encodeURIComponent(listingId)}` : null;
  tx.set(notifRef, {
    id: notifId,
    recipientUid,
    category: 'moderation',
    listingId,
    type,
    title,
    message,
    linkTo,
    workspaceModeRequired: null,
    read: false,
    readAt: null,
    createdAt: nowIso,
    createdAtMs: nowMs
  });
  return {
    notifId,
    recipientUid,
    category: 'moderation',
    type,
    title,
    message,
    linkTo,
    nowMs
  };
}

export function registerCloudAdminModerationRoutes(router) {
  // ── 1. Admin Summary Counters ──────────────────────────────────────────────
  router.register('GET', '/api/admin/summary', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    await requireAdmin(req, res);

    const [snap, openReportsAgg, underReviewReportsAgg, newFeedbackAgg] = await Promise.all([
      db
        .collection('listings')
        .where('isDeleted', '==', false)
        .select('status', 'price', 'hasPendingEdit')
        .limit(2000)
        .get(),
      db.collection('reports').where('status', '==', 'open').count().get(),
      db.collection('reports').where('status', '==', 'under_review').count().get(),
      db.collection('feedback').where('status', '==', 'new').count().get()
    ]);

    const openReportsCount = Number(openReportsAgg.data()?.count || 0);
    const underReviewReportsCount = Number(underReviewReportsAgg.data()?.count || 0);
    const totalOpenReportsCount = openReportsCount + underReviewReportsCount;
    const unreviewedFeedbackCount = Number(newFeedbackAgg.data()?.count || 0);

    let totalListings = 0;
    let pendingListings = 0;
    let approvedListings = 0;
    let rejectedListings = 0;
    let soldListings = 0;
    let pendingEditsCount = 0;
    let needsReviewCount = 0;
    let approvedListingsValue = 0;

    for (const doc of snap.docs) {
      const d = doc.data();
      totalListings += 1;
      const isPending = d.status === 'pending';
      const hasEdit = d.hasPendingEdit === true;
      if (isPending) pendingListings += 1;
      else if (d.status === 'approved') {
        approvedListings += 1;
        approvedListingsValue += Number(d.price || 0);
      } else if (d.status === 'rejected') {
        rejectedListings += 1;
      } else if (d.status === 'sold') {
        soldListings += 1;
      }
      if (hasEdit) pendingEditsCount += 1;
      if (isPending || hasEdit) needsReviewCount += 1;
    }

    sendJson(res, 200, {
      summary: {
        totalListings,
        pendingListings,
        approvedListings,
        rejectedListings,
        soldListings,
        pendingEditsCount,
        needsReviewCount,
        approvedListingsValue,
        openReportsCount,
        underReviewReportsCount,
        totalOpenReportsCount,
        unreviewedFeedbackCount
      }
    });
  });

  // ── 2. Status-Filtered Admin Listing Queue ─────────────────────────────────
  router.register('GET', '/api/admin/listings', async ({ req, res, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    await requireAdmin(req, res);

    const rawStatus = String(searchParams.get('status') || 'all').trim().toLowerCase() || 'all';
    if (!VALID_ADMIN_STATUS_FILTERS.has(rawStatus)) {
      throw ApiError.badRequest('INVALID_STATUS_FILTER', 'Unsupported admin status filter.');
    }

    const query = validateListingSearchQuery(searchParams);
    let ref = db.collection('listings').where('isDeleted', '==', false);

    if (rawStatus === 'pending' || rawStatus === 'approved' || rawStatus === 'rejected' || rawStatus === 'sold') {
      ref = ref.where('status', '==', rawStatus);
    } else if (rawStatus === 'pending_edits' || rawStatus === 'edit_pending') {
      ref = ref.where('hasPendingEdit', '==', true);
    }

    if (query.categoryId) {
      ref = ref.where('categoryId', '==', query.categoryId);
    }

    const snap = await ref.limit(ADMIN_CATALOG_CAP + 1).get();
    const truncated = snap.size > ADMIN_CATALOG_CAP;
    let docs = snap.docs.slice(0, ADMIN_CATALOG_CAP).map((d) => ({ id: d.id, ...d.data() }));

    if (rawStatus === 'pending_queue' || rawStatus === 'needs_review') {
      docs = docs.filter((d) => d.status === 'pending' || d.hasPendingEdit === true);
    }

    const filtered = sortListingDocs(filterListingDocs(docs, query), query.sort);
    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
    const offset = (query.page - 1) * query.pageSize;
    const pageDocs = filtered.slice(offset, offset + query.pageSize);
    const pendingMap = await hydrateActivePendingEdits(db, pageDocs);

    const items = pageDocs.map((doc) =>
      toListingResponse(doc, {
        includePrivateFields: true,
        activePendingEdit: pendingMap.get(String(doc.id)) || null
      })
    );

    sendJson(res, 200, {
      items,
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages,
        truncated
      }
    });
  });

  // ── 3. Admin Listing Detail ────────────────────────────────────────────────
  router.register('GET', '/api/admin/listings/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    await requireAdmin(req, res);

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const snap = await db.doc(`listings/${listingId}`).get();
    if (!snap.exists || snap.data()?.isDeleted) {
      throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
    }
    const doc = { id: snap.id, ...snap.data() };
    const pendingMap = await hydrateActivePendingEdits(db, [doc]);

    sendJson(res, 200, {
      listing: toListingResponse(doc, {
        includePrivateFields: true,
        activePendingEdit: pendingMap.get(listingId) || null
      })
    });
  });

  // ── 4. Admin Pending Edit Inspection ───────────────────────────────────────
  router.register('GET', '/api/admin/listings/{id}/pending-edit', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    await requireAdmin(req, res);

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const [listingSnap, editSnap] = await db.getAll(
      db.doc(`listings/${listingId}`),
      db.doc(`listings/${listingId}/pendingEdits/active`)
    );

    if (!listingSnap.exists || listingSnap.data()?.isDeleted) {
      throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
    }
    if (!editSnap.exists || editSnap.data()?.reviewStatus !== 'pending') {
      throw ApiError.notFound('PENDING_EDIT_NOT_FOUND', 'No active pending edit proposal for this listing.');
    }

    const live = { id: listingSnap.id, ...listingSnap.data() };
    const edit = { id: editSnap.id, ...editSnap.data() };

    sendJson(res, 200, {
      listing: toListingResponse(live, { includePrivateFields: true, activePendingEdit: edit }),
      pendingEdit: toPendingEditResponse(edit, live)
    });
  });

  // ── 5. Approve Initial Pending Listing ─────────────────────────────────────
  router.register('POST', '/api/admin/listings/{id}/approve', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:moderate:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many administrative moderation requests. Please wait.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const expectedVersion = validatePositiveVersion(
      body.expectedListingVersion ?? body.version,
      'expectedListingVersion'
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const ref = db.doc(`listings/${listingId}`);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const live = { id: snap.id, ...snap.data() };
      assertAdminCanModerate(live, adminSession);

      if (live.status !== 'pending') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          `Only pending listings can be approved (current status: ${live.status}).`
        );
      }
      if (Number(live.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_REVIEW_VERSION',
          `Listing changed since review opened (expected version ${live.version}).`
        );
      }
      if (!Array.isArray(live.photos) || live.photos.length === 0) {
        throw ApiError.conflict('MISSING_PHOTOS', 'Cannot approve a listing that has no valid photos.');
      }

      validateFullListingInput({
        title: live.title,
        description: live.description,
        categoryId: live.categoryId,
        subcategoryId: live.subcategoryId,
        condition: live.condition,
        price: live.price,
        originalPrice: live.originalPrice,
        meetupSpot: live.meetupSpot,
        hasNotes: live.hasNotes
      });

      const nextVersion = Number(live.version) + 1;
      const nextDoc = {
        ...live,
        status: 'approved',
        rejectionReason: null,
        lastApprovedAt: nowIso,
        lastModeratedBy: adminSession.uid,
        lastModeratedAt: nowIso,
        version: nextVersion,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(
        ref,
        {
          status: 'approved',
          rejectionReason: null,
          lastApprovedAt: nowIso,
          lastModeratedBy: adminSession.uid,
          lastModeratedAt: nowIso,
          version: nextVersion,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      const notifMeta = writeDeterministicNotification(tx, db, {
        recipientUid: live.sellerId,
        listingId,
        nextVersion,
        type: 'listing_approved',
        title: 'Listing Approved',
        message: `"${live.title}" is now live on the campus marketplace.`,
        nowIso,
        nowMs
      });

      return { listing: nextDoc, notifMeta };
    });

    await Promise.allSettled([
      bumpRecipientNotificationSignal(db, updated.notifMeta),
      bumpAdminSummarySignals(db, { nowMs })
    ]);

    sendJson(res, 200, {
      listing: toListingResponse(updated.listing, { includePrivateFields: true }),
      message: 'Listing approved and published.'
    });
  });

  // ── 6. Reject Initial Pending Listing ──────────────────────────────────────
  router.register('POST', '/api/admin/listings/{id}/reject', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:moderate:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many administrative moderation requests. Please wait.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const expectedVersion = validatePositiveVersion(
      body.expectedListingVersion ?? body.version,
      'expectedListingVersion'
    );
    const reason = validateModerationReason(body.reason, 'Rejection reason');

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const ref = db.doc(`listings/${listingId}`);
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const live = { id: snap.id, ...snap.data() };
      assertAdminCanModerate(live, adminSession);

      if (live.status !== 'pending') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          `Only pending listings can be rejected (current status: ${live.status}).`
        );
      }
      if (Number(live.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_REVIEW_VERSION',
          `Listing changed since review opened (expected version ${live.version}).`
        );
      }

      const nextVersion = Number(live.version) + 1;
      const nextDoc = {
        ...live,
        status: 'rejected',
        rejectionReason: reason,
        lastModeratedBy: adminSession.uid,
        lastModeratedAt: nowIso,
        version: nextVersion,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(
        ref,
        {
          status: 'rejected',
          rejectionReason: reason,
          lastModeratedBy: adminSession.uid,
          lastModeratedAt: nowIso,
          version: nextVersion,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      const notifMeta = writeDeterministicNotification(tx, db, {
        recipientUid: live.sellerId,
        listingId,
        nextVersion,
        type: 'listing_rejected',
        title: 'Listing Needs Revision',
        message: `"${live.title}" was rejected: ${reason}`,
        nowIso,
        nowMs
      });

      return { listing: nextDoc, notifMeta };
    });

    await Promise.allSettled([
      bumpRecipientNotificationSignal(db, updated.notifMeta),
      bumpAdminSummarySignals(db, { nowMs })
    ]);

    sendJson(res, 200, {
      listing: toListingResponse(updated.listing, { includePrivateFields: true }),
      message: 'Listing rejected with feedback.'
    });
  });

  // ── 7. Admin Remove Listing (Soft Delete Preserving C4 History) ────────────
  router.register('POST', '/api/admin/listings/{id}/remove', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:moderate:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many administrative moderation requests. Please wait.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const expectedVersion = validatePositiveVersion(
      body.expectedListingVersion ?? body.version,
      'expectedListingVersion'
    );
    const reason = validateModerationReason(body.reason, 'Removal reason');

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const obsoletePendingUploads = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const editRef = db.doc(`listings/${listingId}/pendingEdits/active`);
      const [listingSnap, editSnap] = await Promise.all([tx.get(listingRef), tx.get(editRef)]);

      if (!listingSnap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const live = { id: listingSnap.id, ...listingSnap.data() };
      assertAdminCanModerate(live, adminSession);

      if (Number(live.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_REVIEW_VERSION',
          `Listing changed since review opened (expected version ${live.version}).`
        );
      }

      const nextVersion = Number(live.version) + 1;
      const liveKeys = new Set((live.photos || []).map((p) => p.storageKey).filter(Boolean));
      const pendingToClean = [];

      if (editSnap.exists && editSnap.data()?.reviewStatus === 'pending') {
        for (const pePhoto of editSnap.data()?.photos || []) {
          if (pePhoto.isNewUpload && pePhoto.storageKey && !liveKeys.has(pePhoto.storageKey)) {
            pendingToClean.push({
              uploadId: pePhoto.uploadId || null,
              storageKey: pePhoto.storageKey,
              thumbnailStorageKey: pePhoto.thumbnailStorageKey || null,
              totalBytes: Number(pePhoto.totalBytes || pePhoto.fileSize || 0),
              wasStaged: true
            });
          }
        }
        tx.set(
          editRef,
          {
            reviewStatus: 'invalidated',
            reviewReason: 'Listing was removed by campus administration.',
            reviewedBy: adminSession.uid,
            reviewedAt: nowIso,
            updatedAt: nowIso
          },
          { merge: true }
        );
      }

      tx.set(
        listingRef,
        {
          isDeleted: true,
          deletedAt: nowIso,
          deletedAtMs: nowMs,
          removalReason: reason,
          hasPendingEdit: false,
          proposalVersion: null,
          lastModeratedBy: adminSession.uid,
          lastModeratedAt: nowIso,
          version: nextVersion,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      const notifMeta = writeDeterministicNotification(tx, db, {
        recipientUid: live.sellerId,
        listingId,
        nextVersion,
        type: 'listing_removed',
        title: 'Listing Removed by Admin',
        message: `"${live.title}" was removed: ${reason}`,
        nowIso,
        nowMs
      });

      return { pendingToClean, notifMeta };
    });

    await cleanupUnreferencedUploadsPostCommit(db, config, obsoletePendingUploads.pendingToClean);
    await Promise.allSettled([
      bumpRecipientNotificationSignal(db, obsoletePendingUploads.notifMeta),
      bumpAdminSummarySignals(db, { nowMs })
    ]);

    sendJson(res, 200, {
      removed: true,
      id: listingId,
      message: 'Listing removed by administration.'
    });
  });

  // ── 8. Approve Pending Edit Proposal (Preserves Live Price & Sold Status) ──
  router.register('POST', '/api/admin/listings/{id}/pending-edit/approve', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:moderate:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many administrative moderation requests. Please wait.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const expectedListingVersion = validatePositiveVersion(body.expectedListingVersion, 'expectedListingVersion');
    const expectedProposalVersion = validatePositiveVersion(
      body.expectedProposalVersion,
      'expectedProposalVersion',
      'INVALID_PROPOSAL_VERSION'
    );

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const editRef = db.doc(`listings/${listingId}/pendingEdits/active`);
      const quotaRef = db.doc('cloudMeta/storageQuota');
      const [listingSnap, editSnap, quotaSnap] = await Promise.all([
        tx.get(listingRef),
        tx.get(editRef),
        tx.get(quotaRef)
      ]);

      if (!listingSnap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const live = { id: listingSnap.id, ...listingSnap.data() };
      assertAdminCanModerate(live, adminSession);

      const edit = editSnap.exists ? editSnap.data() : null;
      if (!edit || edit.reviewStatus !== 'pending') {
        throw ApiError.notFound('PENDING_EDIT_NOT_FOUND', 'No active pending edit proposal exists for this listing.');
      }
      if (live.status !== 'approved' && live.status !== 'sold') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          `Pending edit cannot be applied to listing in status ${live.status}.`
        );
      }
      if (
        Number(live.version) !== expectedListingVersion ||
        Number(edit.proposalVersion) !== expectedProposalVersion
      ) {
        throw ApiError.conflict(
          'STALE_REVIEW_VERSION',
          'Listing or pending edit proposal changed since you opened it. Refresh and review the latest version.'
        );
      }

      const nextTitle = edit.title ?? live.title;
      const nextDesc = edit.description ?? live.description;
      const nextCat = edit.categoryId ?? live.categoryId;
      let nextSubcat;
      if (edit.subcategoryId !== null && edit.subcategoryId !== undefined) {
        nextSubcat = edit.subcategoryId === '' ? null : edit.subcategoryId;
      } else if (edit.categoryId !== null && edit.categoryId !== undefined && edit.categoryId !== live.categoryId) {
        nextSubcat = null;
      } else {
        nextSubcat = live.subcategoryId;
      }
      const nextCond = edit.condition ?? live.condition;
      const nextSpot = edit.meetupSpot ?? live.meetupSpot;
      const nextHasNotes = edit.hasNotes !== null && edit.hasNotes !== undefined ? Boolean(edit.hasNotes) : Boolean(live.hasNotes);

      const validated = validateFullListingInput({
        title: nextTitle,
        description: nextDesc,
        categoryId: nextCat,
        subcategoryId: nextSubcat,
        condition: nextCond,
        price: live.price, // preserve live price explicitly
        originalPrice: live.originalPrice,
        meetupSpot: nextSpot,
        hasNotes: nextHasNotes
      });

      const nextStatus = live.status === 'sold' ? 'sold' : 'approved';
      let nextPhotos = Array.isArray(live.photos) ? live.photos : [];
      const obsoleteLiveUploads = [];
      let promotedBlobsCount = 0;

      if (edit.photosChanged && Array.isArray(edit.photos) && edit.photos.length > 0) {
        const orderedProposed = [...edit.photos].sort(
          (a, b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0)
        );
        const retainedKeys = new Set();
        const promotedPhotos = [];

        for (let i = 0; i < orderedProposed.length; i += 1) {
          const prop = orderedProposed[i];
          const photoId = prop.sourcePhotoId
            ? String(prop.sourcePhotoId)
            : `ph_${crypto.randomBytes(8).toString('hex')}`;

          promotedPhotos.push({
            id: photoId,
            uploadId: prop.uploadId || null,
            storageKey: prop.storageKey,
            thumbnailStorageKey: prop.thumbnailStorageKey || null,
            mimeType: prop.mimeType,
            fileSize: Number(prop.fileSize || 0),
            thumbFileSize: Number(prop.thumbFileSize || 0),
            totalBytes: Number(prop.totalBytes || prop.fileSize || 0),
            width: prop.width ?? null,
            height: prop.height ?? null,
            displayOrder: i,
            createdAt: prop.createdAt || nowIso
          });
          retainedKeys.add(prop.storageKey);

          if (prop.isNewUpload && prop.uploadId) {
            promotedBlobsCount += (prop.storageKey ? 1 : 0) + (prop.thumbnailStorageKey ? 1 : 0);
            tx.set(
              db.doc(`mediaUploads/${prop.uploadId}`),
              {
                status: 'attached',
                listingId,
                photoId,
                expiresAtMs: null,
                attachedAtMs: nowMs
              },
              { merge: true }
            );
          }
        }

        for (const oldLive of live.photos || []) {
          if (oldLive.storageKey && !retainedKeys.has(oldLive.storageKey)) {
            obsoleteLiveUploads.push({
              uploadId: oldLive.uploadId || null,
              storageKey: oldLive.storageKey,
              thumbnailStorageKey: oldLive.thumbnailStorageKey || null,
              totalBytes: Number(oldLive.totalBytes || oldLive.fileSize || 0),
              wasStaged: false
            });
          }
        }

        nextPhotos = promotedPhotos;
      }

      const nextVersion = Number(live.version) + 1;
      const nextDoc = {
        ...live,
        title: validated.title,
        description: validated.description,
        categoryId: validated.categoryId,
        subcategoryId: validated.subcategoryId,
        condition: validated.condition,
        meetupSpot: validated.meetupSpot,
        meetupSpotLower: validated.meetupSpotLower,
        hasNotes: validated.hasNotes,
        status: nextStatus,
        photos: nextPhotos,
        hasPendingEdit: false,
        proposalVersion: null,
        pendingEditCreatedAt: null,
        lastApprovedAt: live.lastApprovedAt || nowIso,
        lastModeratedBy: adminSession.uid,
        lastModeratedAt: nowIso,
        version: nextVersion,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      nextDoc.searchPrefixes = buildSearchPrefixes(nextDoc);

      tx.set(listingRef, nextDoc);
      tx.set(
        editRef,
        {
          reviewStatus: 'approved',
          reviewedBy: adminSession.uid,
          reviewedAt: nowIso,
          updatedAt: nowIso
        },
        { merge: true }
      );

      if (promotedBlobsCount > 0) {
        const curQuota = quotaSnap.exists ? quotaSnap.data() : {};
        tx.set(
          quotaRef,
          {
            activeBlobCount: Number(curQuota.activeBlobCount || 0) + promotedBlobsCount,
            stagedBlobCount: Math.max(0, Number(curQuota.stagedBlobCount || 0) - promotedBlobsCount),
            updatedAtMs: nowMs
          },
          { merge: true }
        );
      }

      const notifMeta = writeDeterministicNotification(tx, db, {
        recipientUid: live.sellerId,
        listingId,
        nextVersion,
        type: 'pending_edit_approved',
        title: 'Listing Updates Approved',
        message: `Your proposed changes for "${validated.title}" have been approved.`,
        nowIso,
        nowMs
      });

      return { listing: nextDoc, obsoleteLiveUploads, notifMeta };
    });

    // External Blob deletion ALWAYS post-commit!
    await cleanupUnreferencedUploadsPostCommit(db, config, txResult.obsoleteLiveUploads);
    await Promise.allSettled([
      bumpRecipientNotificationSignal(db, txResult.notifMeta),
      bumpAdminSummarySignals(db, { nowMs })
    ]);

    sendJson(res, 200, {
      listing: toListingResponse(txResult.listing, { includePrivateFields: true }),
      message: 'Proposed edits approved.'
    });
  });

  // ── 9. Reject Pending Edit Proposal (Live Listing Untouched) ───────────────
  router.register('POST', '/api/admin/listings/{id}/pending-edit/reject', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:moderate:${adminSession.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many administrative moderation requests. Please wait.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const expectedListingVersion = validatePositiveVersion(body.expectedListingVersion, 'expectedListingVersion');
    const expectedProposalVersion = validatePositiveVersion(
      body.expectedProposalVersion,
      'expectedProposalVersion',
      'INVALID_PROPOSAL_VERSION'
    );
    const reason = validateModerationReason(body.reason, 'Rejection reason');

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const editRef = db.doc(`listings/${listingId}/pendingEdits/active`);
      const [listingSnap, editSnap] = await Promise.all([tx.get(listingRef), tx.get(editRef)]);

      if (!listingSnap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const live = { id: listingSnap.id, ...listingSnap.data() };
      assertAdminCanModerate(live, adminSession);

      const edit = editSnap.exists ? editSnap.data() : null;
      if (!edit || edit.reviewStatus !== 'pending') {
        throw ApiError.notFound('PENDING_EDIT_NOT_FOUND', 'No active pending edit proposal exists for this listing.');
      }
      if (
        Number(live.version) !== expectedListingVersion ||
        Number(edit.proposalVersion) !== expectedProposalVersion
      ) {
        throw ApiError.conflict(
          'STALE_REVIEW_VERSION',
          'Listing or pending edit proposal changed since you opened it. Refresh and review the latest version.'
        );
      }

      const nextVersion = Number(live.version) + 1;
      const liveKeys = new Set((live.photos || []).map((p) => p.storageKey).filter(Boolean));
      const obsoletePendingUploads = [];

      for (const pePhoto of edit.photos || []) {
        if (pePhoto.isNewUpload && pePhoto.storageKey && !liveKeys.has(pePhoto.storageKey)) {
          obsoletePendingUploads.push({
            uploadId: pePhoto.uploadId || null,
            storageKey: pePhoto.storageKey,
            thumbnailStorageKey: pePhoto.thumbnailStorageKey || null,
            totalBytes: Number(pePhoto.totalBytes || pePhoto.fileSize || 0),
            wasStaged: true
          });
        }
      }

      const nextDoc = {
        ...live,
        hasPendingEdit: false,
        proposalVersion: null,
        pendingEditCreatedAt: null,
        lastModeratedBy: adminSession.uid,
        lastModeratedAt: nowIso,
        version: nextVersion,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(
        listingRef,
        {
          hasPendingEdit: false,
          proposalVersion: null,
          pendingEditCreatedAt: null,
          lastModeratedBy: adminSession.uid,
          lastModeratedAt: nowIso,
          version: nextVersion,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );
      tx.set(
        editRef,
        {
          reviewStatus: 'rejected',
          reviewReason: reason,
          reviewedBy: adminSession.uid,
          reviewedAt: nowIso,
          updatedAt: nowIso
        },
        { merge: true }
      );

      const notifMeta = writeDeterministicNotification(tx, db, {
        recipientUid: live.sellerId,
        listingId,
        nextVersion,
        type: 'pending_edit_rejected',
        title: 'Proposed Updates Rejected',
        message: `Your proposed edits for "${live.title}" were rejected (live listing unchanged): ${reason}`,
        nowIso,
        nowMs
      });

      return { listing: nextDoc, obsoletePendingUploads, notifMeta };
    });

    await cleanupUnreferencedUploadsPostCommit(db, config, txResult.obsoletePendingUploads);
    await Promise.allSettled([
      bumpRecipientNotificationSignal(db, txResult.notifMeta),
      bumpAdminSummarySignals(db, { nowMs })
    ]);

    sendJson(res, 200, {
      listing: toListingResponse(txResult.listing, { includePrivateFields: true }),
      message: 'Proposed edits rejected; live listing unchanged.'
    });
  });
}
