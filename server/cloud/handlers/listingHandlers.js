/**
 * UniMart Cloud Mode — Persistent Firestore Marketplace Listing Handlers (Phase C3)
 *
 * Implements complete parity with ListingHandlers.java + ListingService.java:
 *   - GET    /api/listings                     (Fast-path indexed browse + word-prefix search)
 *   - GET    /api/listings/mine                (Owner private view with pending edits)
 *   - GET    /api/listings/{id}                (Public approved or owner/admin private detail)
 *   - POST   /api/listings                     (Atomic listing + staged photo claim + optional idempotency)
 *   - PATCH  /api/listings/{id}                (Pending edit in-place OR live price-only on approved/sold)
 *   - DELETE /api/listings/{id}                (Owner soft-delete preserving historical C4 identity)
 *   - POST   /api/listings/{id}/sold           (Approved -> Sold with optimistic version)
 *   - POST   /api/listings/{id}/relist         (Sold -> Approved with prior approval check)
 *   - POST   /api/listings/{id}/resubmit       (Rejected -> Pending with optional replacement photos)
 *   - POST   /api/listings/{id}/pending-edit   (Moderated non-price content & photo proposal)
 */

import crypto from 'node:crypto';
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
import {
  buildSearchPrefixes,
  matchesPublicSearchTerms,
  selectSearchAnchorPrefix
} from '../listingCatalog.js';
import {
  assertNoListingCreationPrivilegedFields,
  assertVerifiedOwner,
  canViewListing,
  MAX_PHOTOS_PER_LISTING,
  toListingResponse,
  validateCategoryId,
  validateCloudId,
  validateCondition,
  validateDescription,
  validateFullListingInput,
  validateListingSearchQuery,
  validateMeetupSpot,
  validateOriginalPrice,
  validatePositiveVersion,
  validateSellPrice,
  validateTitle
} from '../listingValidators.js';
import { cleanupUnreferencedUploadsPostCommit } from '../mediaCleanup.js';
import { dispatchNotificationsToRecipients, notifyActiveAdmins } from '../notificationsHelper.js';
import { buildSellerProfileSummary } from './sellerReviewHandlers.js';
import { MAX_LISTING_JSON_BODY_BYTES } from '../config.js';

export const MAX_SEARCH_CANDIDATE_SCAN = 500;

function firstNonBlank(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null) return v;
  }
  return null;
}

export function sortListingDocs(docs, sortMode) {
  const list = [...docs];
  list.sort((a, b) => {
    if (sortMode === 'price_asc') {
      const diff = Number(a.price || 0) - Number(b.price || 0);
      if (diff !== 0) return diff;
    } else if (sortMode === 'price_desc') {
      const diff = Number(b.price || 0) - Number(a.price || 0);
      if (diff !== 0) return diff;
    } else if (sortMode === 'savings_desc') {
      const savA = Number(a.savings || 0);
      const savB = Number(b.savings || 0);
      if (savB !== savA) return savB - savA;
    }
    const timeDiff = Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0);
    if (timeDiff !== 0) return timeDiff;
    return String(b.id || '').localeCompare(String(a.id || ''));
  });
  return list;
}

export function filterListingDocs(docs, query) {
  return docs.filter((doc) => {
    if (query.sellerId && String(doc.sellerId) !== String(query.sellerId)) return false;
    if (query.categoryId && doc.categoryId !== query.categoryId) return false;
    if (query.subcategoryId && String(doc.subcategoryId || '').toLowerCase() !== query.subcategoryId) return false;
    if (query.conditions.length > 0 && !query.conditions.includes(doc.condition)) return false;
    if (query.minPrice !== null && Number(doc.price) < query.minPrice) return false;
    if (query.maxPrice !== null && Number(doc.price) > query.maxPrice) return false;
    if (query.meetupSpotLower && String(doc.meetupSpotLower || doc.meetupSpot || '').toLowerCase() !== query.meetupSpotLower) {
      return false;
    }
    if (query.terms.length > 0 && !matchesPublicSearchTerms(doc, query.terms)) {
      return false;
    }
    return true;
  });
}

export async function hydrateActivePendingEdits(db, listingDocs) {
  const map = new Map();
  const flagged = listingDocs.filter((d) => d && d.hasPendingEdit);
  if (flagged.length === 0) return map;

  const refs = flagged.map((d) => db.doc(`listings/${d.id}/pendingEdits/active`));
  const snaps = await db.getAll(...refs);
  for (let i = 0; i < flagged.length; i += 1) {
    const snap = snaps[i];
    if (snap?.exists && snap.data()?.reviewStatus === 'pending') {
      map.set(String(flagged[i].id), { id: snap.id, ...snap.data() });
    }
  }
  return map;
}

function parseStagedPhotoInputs(rawPhotos, { allowExistingPhotoId = false } = {}) {
  if (!Array.isArray(rawPhotos) || rawPhotos.length === 0) {
    throw ApiError.badRequest('MISSING_PHOTOS', 'At least 1 product photo is required.');
  }
  if (rawPhotos.length > MAX_PHOTOS_PER_LISTING) {
    throw ApiError.badRequest(
      'TOO_MANY_PHOTOS',
      `Maximum ${MAX_PHOTOS_PER_LISTING} photos allowed per listing.`
    );
  }

  const seenUploadIds = new Set();
  const parsed = [];
  for (let i = 0; i < rawPhotos.length; i += 1) {
    const item = rawPhotos[i];
    if (!item || typeof item !== 'object') {
      throw ApiError.badRequest('INVALID_PHOTOS', `Photo slot #${i + 1} is invalid.`);
    }
    if (item.data || item.dataUrl) {
      throw ApiError.badRequest(
        'USE_MEDIA_UPLOAD_ENDPOINT',
        'Upload each photo individually via POST /api/media/upload first, then submit its uploadId.'
      );
    }
    const hasUploadId = item.uploadId !== undefined && item.uploadId !== null && String(item.uploadId).trim() !== '';
    const hasExistingId =
      item.existingPhotoId !== undefined &&
      item.existingPhotoId !== null &&
      String(item.existingPhotoId).trim() !== '';

    if (allowExistingPhotoId) {
      if (hasUploadId === hasExistingId) {
        throw ApiError.badRequest(
          'INVALID_PHOTOS',
          'Each photo slot must supply either uploadId or existingPhotoId.'
        );
      }
      if (hasExistingId) {
        parsed.push({
          kind: 'existing',
          existingPhotoId: validateCloudId(item.existingPhotoId, 'INVALID_PHOTO_ID', 'Existing photo ID')
        });
        continue;
      }
    } else if (!hasUploadId) {
      throw ApiError.badRequest('INVALID_PHOTOS', `Photo #${i + 1} requires a valid staged uploadId.`);
    }

    const uploadId = validateCloudId(item.uploadId, 'INVALID_UPLOAD_ID', 'Upload ID');
    if (seenUploadIds.has(uploadId)) {
      throw ApiError.badRequest('DUPLICATE_UPLOAD_ID', 'The same uploaded photo cannot be attached twice.');
    }
    seenUploadIds.add(uploadId);
    parsed.push({ kind: 'upload', uploadId });
  }
  return parsed;
}

export function registerCloudListingRoutes(router) {
  // ── 1. Public Approved Catalog (Zero Firestore writes; indexed fast path + bounded search + batch ids) ──
  router.register('GET', '/api/listings', async ({ res, searchParams }) => {
    const { db } = getCloudAdmin();

    // Batch lookup by IDs (up to 20) for Recently Viewed hydration in 1 request
    const rawIdsParam = searchParams.get('ids');
    if (rawIdsParam && String(rawIdsParam).trim()) {
      const requestedIds = [
        ...new Set(
          String(rawIdsParam)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        )
      ].slice(0, 20);

      if (requestedIds.length === 0) {
        sendJson(res, 200, { items: [], pagination: { page: 1, pageSize: 0, total: 0, totalPages: 0 } });
        return;
      }

      const validIds = requestedIds.map((id) => validateCloudId(id, 'INVALID_LISTING_ID', 'Listing ID'));
      const snaps = await db.getAll(...validIds.map((id) => db.doc(`listings/${id}`)));
      const items = [];
      for (const s of snaps) {
        if (!s.exists) continue;
        const d = { id: s.id, ...s.data() };
        if (!d.isDeleted && d.status === 'approved') {
          items.push(toListingResponse(d, { includePrivateFields: false }));
        }
      }
      sendJson(res, 200, {
        items,
        pagination: { page: 1, pageSize: items.length, total: items.length, totalPages: items.length > 0 ? 1 : 0 }
      });
      return;
    }

    const query = validateListingSearchQuery(searchParams);

    const canUseIndexedFastPath =
      query.terms.length === 0 &&
      !query.subcategoryId &&
      !query.sellerId &&
      query.conditions.length === 0 &&
      query.minPrice === null &&
      query.maxPrice === null &&
      !query.meetupSpotLower;

    const offset = (query.page - 1) * query.pageSize;

    if (canUseIndexedFastPath) {
      let baseRef = db
        .collection('listings')
        .where('isDeleted', '==', false)
        .where('status', '==', 'approved');

      if (query.categoryId) {
        baseRef = baseRef.where('categoryId', '==', query.categoryId);
      }

      let orderedRef;
      if (query.sort === 'price_asc') {
        orderedRef = baseRef.orderBy('price', 'asc').orderBy('createdAtMs', 'desc');
      } else if (query.sort === 'price_desc') {
        orderedRef = baseRef.orderBy('price', 'desc').orderBy('createdAtMs', 'desc');
      } else if (query.sort === 'savings_desc') {
        orderedRef = baseRef.orderBy('savings', 'desc').orderBy('createdAtMs', 'desc');
      } else {
        orderedRef = baseRef.orderBy('createdAtMs', 'desc');
      }

      const [countSnap, pageSnap] = await Promise.all([
        baseRef.count().get(),
        orderedRef.offset(offset).limit(query.pageSize).get()
      ]);

      const total = Number(countSnap.data()?.count || 0);
      const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
      const items = pageSnap.docs.map((doc) =>
        toListingResponse({ id: doc.id, ...doc.data() }, { includePrivateFields: false })
      );

      sendJson(res, 200, {
        items,
        pagination: {
          page: query.page,
          pageSize: query.pageSize,
          total,
          totalPages,
          truncated: false
        }
      });
      return;
    }

    // Filtered / Search path: pre-filter in Firestore via status + optional category + optional word-prefix anchor
    let candidateRef = db
      .collection('listings')
      .where('isDeleted', '==', false)
      .where('status', '==', 'approved');

    if (query.sellerId) {
      candidateRef = candidateRef.where('sellerId', '==', query.sellerId);
    }
    if (query.categoryId) {
      candidateRef = candidateRef.where('categoryId', '==', query.categoryId);
    }

    const anchorPrefix = selectSearchAnchorPrefix(query.terms);
    if (anchorPrefix) {
      candidateRef = candidateRef.where('searchPrefixes', 'array-contains', anchorPrefix);
    }

    const candidateSnap = await candidateRef.limit(MAX_SEARCH_CANDIDATE_SCAN + 1).get();
    const truncated = candidateSnap.size > MAX_SEARCH_CANDIDATE_SCAN;
    const rawDocs = candidateSnap.docs
      .slice(0, MAX_SEARCH_CANDIDATE_SCAN)
      .map((doc) => ({ id: doc.id, ...doc.data() }));

    const filtered = sortListingDocs(filterListingDocs(rawDocs, query), query.sort);
    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
    const pageItems = filtered
      .slice(offset, offset + query.pageSize)
      .map((doc) => toListingResponse(doc, { includePrivateFields: false }));

    sendJson(res, 200, {
      items: pageItems,
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages,
        truncated,
        ...(truncated ? { candidateCap: MAX_SEARCH_CANDIDATE_SCAN } : {})
      }
    });
  });

  // ── 1b. More Public Listings From Same Seller ─────────────────────────────
  router.register('GET', '/api/sellers/{id}/listings', async ({ res, params, searchParams }) => {
    const { db } = getCloudAdmin();
    const sellerUid = validateCloudId(params.id, 'INVALID_SELLER_ID', 'Seller ID');
    const rawExclude = searchParams.get('excludeListingId');
    const excludeId = rawExclude ? validateCloudId(rawExclude, 'INVALID_LISTING_ID', 'Listing ID') : null;
    const rawLimit = Number.parseInt(String(searchParams.get('limit') || '6'), 10);
    const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 12) : 6;

    const snap = await db
      .collection('listings')
      .where('sellerId', '==', sellerUid)
      .where('isDeleted', '==', false)
      .where('status', '==', 'approved')
      .orderBy('createdAtMs', 'desc')
      .limit(limit + (excludeId ? 1 : 0))
      .get();

    const items = [];
    for (const doc of snap.docs) {
      if (excludeId && String(doc.id) === String(excludeId)) continue;
      items.push(toListingResponse({ id: doc.id, ...doc.data() }, { includePrivateFields: false }));
      if (items.length >= limit) break;
    }

    sendJson(res, 200, { items });
  });

  // ── 2. Authenticated Owner's Own Listings ──────────────────────────────────
  router.register('GET', '/api/listings/mine', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const snap = await db
      .collection('listings')
      .where('sellerId', '==', session.uid)
      .where('isDeleted', '==', false)
      .orderBy('createdAtMs', 'desc')
      .limit(200)
      .get();

    const docs = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    const pendingMap = await hydrateActivePendingEdits(db, docs);
    const items = docs.map((doc) =>
      toListingResponse(doc, {
        includePrivateFields: true,
        activePendingEdit: pendingMap.get(String(doc.id)) || null
      })
    );

    sendJson(res, 200, { items });
  });

  // ── 3. Single Listing Details (Visibility & Private Field Enforced) ────────
  router.register('GET', '/api/listings/{id}', async ({ req, res, params }) => {
    const { db } = getCloudAdmin();
    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const optionalSession = await resolveAuthenticatedSession(req, res, { optional: true });

    const snap = await db.doc(`listings/${listingId}`).get();
    if (!snap.exists) {
      applyNoStoreHeaders(res);
      throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
    }

    const doc = { id: snap.id, ...snap.data() };
    if (!canViewListing(doc, optionalSession)) {
      applyNoStoreHeaders(res);
      throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
    }

    const isOwnerOrAdmin = Boolean(
      optionalSession &&
        (optionalSession.userDoc?.role === 'admin' || String(optionalSession.uid) === String(doc.sellerId))
    );

    if (doc.status !== 'approved' || isOwnerOrAdmin) {
      applyNoStoreHeaders(res);
    }

    const [peSnap, sellerSnap] = await Promise.all([
      isOwnerOrAdmin && doc.hasPendingEdit
        ? db.doc(`listings/${listingId}/pendingEdits/active`).get()
        : Promise.resolve(null),
      doc.sellerId ? db.doc(`users/${doc.sellerId}`).get() : Promise.resolve(null)
    ]);

    const activePendingEdit =
      peSnap?.exists && peSnap.data()?.reviewStatus === 'pending'
        ? { id: peSnap.id, ...peSnap.data() }
        : null;
    const sellerSummary =
      doc.sellerId && sellerSnap?.exists
        ? buildSellerProfileSummary(doc.sellerId, sellerSnap.data())
        : null;

    sendJson(res, 200, {
      listing: {
        ...toListingResponse(doc, {
          includePrivateFields: isOwnerOrAdmin,
          activePendingEdit
        }),
        ...(sellerSummary ? { sellerSummary } : {})
      }
    });
  });

  // ── 4. Create Persistent Listing (Atomic Photo Claim + Optional Idempotency) ─
  router.register('POST', '/api/listings', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES);
    assertNoListingCreationPrivilegedFields(body);

    const validated = validateFullListingInput({
      title: body.title,
      description: body.description,
      categoryId: firstNonBlank(body.category_id, body.categoryId),
      subcategoryId: firstNonBlank(body.subcategory_id, body.subcategoryId),
      condition: firstNonBlank(body.condition, body.item_condition),
      price: body.price,
      originalPrice: firstDefined(body.origPrice, body.original_price, body.originalPrice),
      meetupSpot: firstNonBlank(body.meetupSpot, body.meetup_spot, body.notes),
      hasNotes: body.hasNotes !== undefined ? body.hasNotes : body.has_notes
    });

    const photoSlots = parseStagedPhotoInputs(body.photos, { allowExistingPhotoId: false });

    const rawClientReqId = typeof body.clientRequestId === 'string' && body.clientRequestId.trim()
      ? body.clientRequestId.trim().slice(0, 80)
      : null;
    const idempotencyDocId = rawClientReqId
      ? crypto.createHash('sha256').update(`${session.uid}:${rawClientReqId}`, 'utf8').digest('hex').slice(0, 40)
      : null;
    const idempotencyPayloadHash = rawClientReqId
      ? crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              title: validated.title,
              description: validated.description,
              categoryId: validated.categoryId,
              subcategoryId: validated.subcategoryId,
              condition: validated.condition,
              price: validated.price,
              originalPrice: validated.originalPrice,
              meetupSpot: validated.meetupSpot,
              hasNotes: validated.hasNotes,
              photoUploadIds: photoSlots.map((slot) => slot.uploadId)
            }),
            'utf8'
          )
          .digest('hex')
      : null;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const newListingId = `lst_${crypto.randomBytes(10).toString('hex')}`;

    const txOutcome = await db.runTransaction(async (tx) => {
      // All reads BEFORE writes
      const idempRef = idempotencyDocId ? db.doc(`listingIdempotency/${idempotencyDocId}`) : null;
      const quotaRef = db.doc('cloudMeta/storageQuota');
      const uploadRefs = photoSlots.map((slot) => db.doc(`mediaUploads/${slot.uploadId}`));

      const [idempSnap, quotaSnap, ...uploadSnaps] = await Promise.all([
        idempRef ? tx.get(idempRef) : Promise.resolve(null),
        tx.get(quotaRef),
        ...uploadRefs.map((ref) => tx.get(ref))
      ]);

      if (idempSnap?.exists && idempSnap.data()?.listingId) {
        const storedHash = idempSnap.data()?.payloadHash || null;
        if (storedHash && idempotencyPayloadHash && storedHash !== idempotencyPayloadHash) {
          throw ApiError.conflict(
            'IDEMPOTENCY_CONFLICT',
            'This clientRequestId was already used for a different listing draft.'
          );
        }
        const existingListingSnap = await tx.get(db.doc(`listings/${idempSnap.data().listingId}`));
        if (existingListingSnap.exists) {
          return {
            created: false,
            listing: { id: existingListingSnap.id, ...existingListingSnap.data() }
          };
        }
      }

      const attachedPhotos = [];
      let totalMovedBlobs = 0;

      for (let i = 0; i < photoSlots.length; i += 1) {
        const uploadSnap = uploadSnaps[i];
        const uploadId = photoSlots[i].uploadId;
        if (!uploadSnap.exists) {
          throw ApiError.badRequest('UPLOAD_NOT_FOUND', `Staged photo "${uploadId}" was not found or expired.`);
        }
        const up = uploadSnap.data();
        if (String(up.ownerUid) !== String(session.uid)) {
          throw ApiError.forbidden('UPLOAD_OWNERSHIP_REQUIRED', 'You can only attach photos that you uploaded.');
        }
        if (up.status !== 'staging') {
          throw ApiError.conflict(
            'UPLOAD_ALREADY_USED',
            `Photo "${uploadId}" has already been attached to another listing.`
          );
        }
        if (up.expiresAtMs && Number(up.expiresAtMs) <= nowMs) {
          throw ApiError.badRequest('UPLOAD_EXPIRED', `Staged photo "${uploadId}" has expired. Please re-upload.`);
        }

        const photoId = `ph_${crypto.randomBytes(8).toString('hex')}`;
        attachedPhotos.push({
          id: photoId,
          uploadId,
          storageKey: up.storageKey,
          thumbnailStorageKey: up.thumbnailStorageKey || null,
          mimeType: up.mimeType,
          fileSize: Number(up.fileSize || 0),
          thumbFileSize: Number(up.thumbFileSize || 0),
          totalBytes: Number(up.totalBytes || up.fileSize || 0),
          width: up.width ?? null,
          height: up.height ?? null,
          displayOrder: i,
          createdAt: nowIso
        });
        totalMovedBlobs += (up.storageKey ? 1 : 0) + (up.thumbnailStorageKey ? 1 : 0);
      }

      const listingDoc = {
        id: newListingId,
        sellerId: session.uid,
        sellerName: session.userDoc.name || 'Campus Member',
        sellerDepartment: session.userDoc.department || null,
        title: validated.title,
        description: validated.description,
        categoryId: validated.categoryId,
        subcategoryId: validated.subcategoryId,
        condition: validated.condition,
        price: validated.price,
        originalPrice: validated.originalPrice,
        savings: validated.savings,
        meetupSpot: validated.meetupSpot,
        meetupSpotLower: validated.meetupSpotLower,
        hasNotes: validated.hasNotes,
        status: 'pending',
        version: 1,
        isDeleted: false,
        deletedAt: null,
        deletedAtMs: null,
        lastApprovedAt: null,
        lastModeratedBy: null,
        lastModeratedAt: null,
        rejectionReason: null,
        removalReason: null,
        hasPendingEdit: false,
        proposalVersion: null,
        pendingEditCreatedAt: null,
        photos: attachedPhotos,
        createdAt: nowIso,
        createdAtMs: nowMs,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      listingDoc.searchPrefixes = buildSearchPrefixes(listingDoc);

      tx.set(db.doc(`listings/${newListingId}`), listingDoc);

      for (let i = 0; i < attachedPhotos.length; i += 1) {
        const photo = attachedPhotos[i];
        tx.set(
          uploadRefs[i],
          {
            status: 'attached',
            listingId: newListingId,
            photoId: photo.id,
            expiresAtMs: null,
            attachedAtMs: nowMs
          },
          { merge: true }
        );
      }

      if (idempRef) {
        tx.set(idempRef, {
          uid: session.uid,
          listingId: newListingId,
          payloadHash: idempotencyPayloadHash,
          createdAtMs: nowMs
        });
      }

      const curQuota = quotaSnap.exists ? quotaSnap.data() : {};
      tx.set(
        quotaRef,
        {
          activeBlobCount: Number(curQuota.activeBlobCount || 0) + totalMovedBlobs,
          stagedBlobCount: Math.max(0, Number(curQuota.stagedBlobCount || 0) - totalMovedBlobs),
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      return { created: true, listing: listingDoc };
    });

    if (txOutcome.created && txOutcome.listing?.status === 'pending') {
      await notifyActiveAdmins(db, {
        eventId: `admin_new_listing_${txOutcome.listing.id}_v${txOutcome.listing.version || 1}`,
        category: 'admin_moderation',
        type: 'admin_new_listing',
        title: 'New Listing Awaiting Review',
        message: `"${txOutcome.listing.title}" by ${txOutcome.listing.sellerName || 'Student'} needs approval.`,
        listingId: txOutcome.listing.id,
        linkTo: `/admin?view=pending&listingId=${encodeURIComponent(txOutcome.listing.id)}`,
        nowIso,
        nowMs
      }).catch(() => {});
    }

    sendJson(res, txOutcome.created ? 201 : 200, {
      listing: toListingResponse(txOutcome.listing, { includePrivateFields: true }),
      message: 'Listing submitted for campus admin review.'
    });
  });

  // ── 5. Patch Listing (Pending In-Place OR Live Price-Only on Approved/Sold) ─
  router.register('PATCH', '/api/listings/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES);

    if (body.status !== undefined && body.status !== null && String(body.status).trim() !== '') {
      throw ApiError.forbidden(
        'STATUS_TRANSITION_FORBIDDEN',
        'Direct status changes are not permitted through listing editing.'
      );
    }

    const expectedVersion = validatePositiveVersion(body.version, 'version', 'INVALID_VERSION');
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const snap = await tx.get(listingRef);
      if (!snap.exists || snap.data()?.isDeleted) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }

      const existing = { id: snap.id, ...snap.data() };
      assertVerifiedOwner(existing, session);

      if (Number(existing.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_LISTING_VERSION',
          `Listing was modified elsewhere (expected version ${existing.version}). Refresh and try again.`
        );
      }

      const reqCategory = firstNonBlank(body.category_id, body.categoryId);
      const reqSubcat = body.subcategory_id !== undefined ? body.subcategory_id : body.subcategoryId;
      const reqCondition = firstNonBlank(body.condition, body.item_condition);
      const reqOrig = firstDefined(body.origPrice, body.original_price, body.originalPrice);
      const clearOriginalPrice = body.clearOriginalPrice === true;
      const reqMeetup = firstNonBlank(body.meetupSpot, body.meetup_spot, body.notes);
      const reqHasNotes = body.hasNotes !== undefined ? body.hasNotes : body.has_notes;

      if (existing.status === 'approved' || existing.status === 'sold') {
        const hasContentFields =
          body.title !== undefined ||
          body.description !== undefined ||
          reqCategory !== null ||
          reqSubcat !== undefined ||
          reqCondition !== null ||
          reqMeetup !== null ||
          reqHasNotes !== undefined;
        const hasPriceFields = body.price !== undefined || reqOrig !== null || clearOriginalPrice;

        if (hasContentFields || !hasPriceFields) {
          throw ApiError.conflict(
            'MODERATION_REQUIRED_FOR_EDIT',
            'Non-price edits to approved or sold listings must be submitted via /pending-edit.'
          );
        }

        const nextPrice = body.price !== undefined ? validateSellPrice(body.price) : Number(existing.price);
        const prevPrice = Number(existing.price);
        const rawOrig = clearOriginalPrice ? null : (reqOrig !== null ? reqOrig : existing.originalPrice);
        const nextOrig = validateOriginalPrice(rawOrig, nextPrice);
        const nextSavings = nextOrig !== null && nextOrig > nextPrice ? nextOrig - nextPrice : 0;

        const isPublicPriceDrop = existing.status === 'approved' && !existing.isDeleted && nextPrice < prevPrice;
        const isPriceIncrease = nextPrice > prevPrice;
        const nextPriceRevision =
          nextPrice !== prevPrice ? Number(existing.priceRevision || 0) + 1 : Number(existing.priceRevision || 0);

        const priceDropFields = isPublicPriceDrop
          ? {
              priceRevision: nextPriceRevision,
              previousPublicPrice: prevPrice,
              priceDroppedAtMs: nowMs
            }
          : isPriceIncrease
          ? {
              priceRevision: nextPriceRevision,
              previousPublicPrice: null,
              priceDroppedAtMs: null
            }
          : {};

        const nextDoc = {
          ...existing,
          ...priceDropFields,
          price: nextPrice,
          originalPrice: nextOrig,
          savings: nextSavings,
          version: Number(existing.version) + 1,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        };

        tx.set(
          listingRef,
          {
            ...priceDropFields,
            price: nextPrice,
            originalPrice: nextOrig,
            savings: nextSavings,
            version: nextDoc.version,
            updatedAt: nowIso,
            updatedAtMs: nowMs
          },
          { merge: true }
        );
        return {
          listing: nextDoc,
          priceDropEvent: isPublicPriceDrop
            ? {
                listingId,
                title: existing.title,
                sellerId: existing.sellerId,
                prevPrice,
                nextPrice,
                priceRevision: nextPriceRevision,
                nowIso,
                nowMs
              }
            : null
        };
      }

      // Pending (or rejected) listing editable in place
      const nextCategory = reqCategory !== null ? reqCategory : existing.categoryId;
      let nextSubcategory;
      if (reqSubcat !== undefined) {
        nextSubcategory = String(reqSubcat || '').trim() || null;
      } else if (reqCategory !== null && reqCategory.toLowerCase() !== String(existing.categoryId).toLowerCase()) {
        nextSubcategory = null;
      } else {
        nextSubcategory = existing.subcategoryId;
      }
      const rawOrig = clearOriginalPrice ? null : (reqOrig !== null ? reqOrig : existing.originalPrice);

      const validated = validateFullListingInput({
        title: body.title !== undefined ? body.title : existing.title,
        description: body.description !== undefined ? body.description : existing.description,
        categoryId: nextCategory,
        subcategoryId: nextSubcategory,
        condition: reqCondition !== null ? reqCondition : existing.condition,
        price: body.price !== undefined ? body.price : existing.price,
        originalPrice: rawOrig,
        meetupSpot: reqMeetup !== null ? reqMeetup : existing.meetupSpot,
        hasNotes: reqHasNotes !== undefined ? reqHasNotes : existing.hasNotes
      });

      const nextDoc = {
        ...existing,
        ...validated,
        version: Number(existing.version) + 1,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      nextDoc.searchPrefixes = buildSearchPrefixes(nextDoc);

      tx.set(
        listingRef,
        {
          title: nextDoc.title,
          description: nextDoc.description,
          categoryId: nextDoc.categoryId,
          subcategoryId: nextDoc.subcategoryId,
          condition: nextDoc.condition,
          price: nextDoc.price,
          originalPrice: nextDoc.originalPrice,
          savings: nextDoc.savings,
          meetupSpot: nextDoc.meetupSpot,
          meetupSpotLower: nextDoc.meetupSpotLower,
          hasNotes: nextDoc.hasNotes,
          searchPrefixes: nextDoc.searchPrefixes,
          version: nextDoc.version,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );
      return { listing: nextDoc, priceDropEvent: null };
    });

    const updatedListing = updated.listing;

    if (updated.priceDropEvent) {
      const ev = updated.priceDropEvent;
      try {
        const amountSaved = ev.prevPrice - ev.nextPrice;
        const pctSaved = Math.round((amountSaved * 100) / ev.prevPrice);
        const subsCol = db.collection(`listingWishlistSubscribers/${ev.listingId}/users`);
        let cursor = null;
        const PAGE = 100;
        for (let pageIdx = 0; pageIdx < 20; pageIdx += 1) {
          let q = subsCol.where('savedAtMs', '<=', ev.nowMs).orderBy('savedAtMs', 'asc').limit(PAGE);
          if (cursor) q = q.startAfter(cursor);
          const subSnap = await q.get();
          if (subSnap.empty) break;

          const candidateUids = subSnap.docs
            .map((d) => String(d.id))
            .filter((uid) => uid && uid !== String(ev.sellerId));

          if (candidateUids.length > 0) {
            const userSnaps = await db.getAll(...candidateUids.map((uid) => db.doc(`users/${uid}`)));
            const eligibleUids = [];
            for (const uSnap of userSnaps) {
              if (!uSnap.exists) continue;
              const ud = uSnap.data() || {};
              if (ud.accountStatus !== 'active' || ud.emailVerified !== true) continue;
              if (ud.notificationPrefs?.priceDrops === false) continue;
              eligibleUids.push(String(uSnap.id));
            }
            if (eligibleUids.length > 0) {
              await dispatchNotificationsToRecipients(db, {
                recipientUids: eligibleUids,
                eventId: `price_drop_${ev.listingId}_rev${ev.priceRevision}`,
                category: 'price_drop',
                type: 'price_drop',
                title: 'Wishlist Price Drop!',
                message: `"${ev.title}" dropped from ₹${ev.prevPrice.toLocaleString('en-IN')} to ₹${ev.nextPrice.toLocaleString('en-IN')} (save ₹${amountSaved.toLocaleString('en-IN')} / ${pctSaved}%).`,
                listingId: ev.listingId,
                linkTo: `/listing/${encodeURIComponent(ev.listingId)}`,
                meta: {
                  previousPrice: ev.prevPrice,
                  newPrice: ev.nextPrice,
                  amountSaved,
                  pctSaved,
                  priceRevision: ev.priceRevision
                },
                nowIso: ev.nowIso,
                nowMs: ev.nowMs
              });
            }
          }
          if (subSnap.size < PAGE) break;
          cursor = subSnap.docs[subSnap.docs.length - 1];
        }
      } catch (err) {
        console.error('[price-drop] fan-out warning:', err?.message || err);
      }
    }

    let activePendingEdit = null;
    if (updatedListing.hasPendingEdit) {
      const peSnap = await db.doc(`listings/${listingId}/pendingEdits/active`).get();
      if (peSnap.exists && peSnap.data()?.reviewStatus === 'pending') {
        activePendingEdit = { id: peSnap.id, ...peSnap.data() };
      }
    }

    sendJson(res, 200, {
      listing: toListingResponse(updatedListing, { includePrivateFields: true, activePendingEdit }),
      message: 'Listing updated.'
    });
  });

  // ── 6. Mark Approved Listing Sold ──────────────────────────────────────────
  router.register('POST', '/api/listings/{id}/sold', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES);
    const expectedVersion = validatePositiveVersion(
      body.expectedListingVersion ?? body.version,
      'expectedListingVersion'
    );
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const ref = db.doc(`listings/${listingId}`);
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data()?.isDeleted) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const existing = { id: snap.id, ...snap.data() };
      assertVerifiedOwner(existing, session);
      if (existing.status !== 'approved') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          `Only approved listings can be marked as sold (current status: ${existing.status}).`
        );
      }
      if (Number(existing.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_LISTING_VERSION',
          `Listing changed since last read (expected version ${existing.version}).`
        );
      }

      const nextDoc = {
        ...existing,
        status: 'sold',
        version: Number(existing.version) + 1,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      tx.set(
        ref,
        { status: 'sold', version: nextDoc.version, updatedAt: nowIso, updatedAtMs: nowMs },
        { merge: true }
      );
      return nextDoc;
    });

    sendJson(res, 200, {
      listing: toListingResponse(updated, { includePrivateFields: true }),
      message: 'Listing marked as sold.'
    });
  });

  // ── 7. Relist Previously Approved Sold Listing ─────────────────────────────
  router.register('POST', '/api/listings/{id}/relist', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES);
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
      const existing = { id: snap.id, ...snap.data() };
      assertVerifiedOwner(existing, session);
      if (existing.isDeleted || existing.removalReason) {
        throw ApiError.conflict('LISTING_REMOVED', 'Removed listings cannot be relisted.');
      }
      if (existing.status !== 'sold') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          `Only sold listings can be relisted (current status: ${existing.status}).`
        );
      }
      if (!existing.lastApprovedAt) {
        throw ApiError.conflict(
          'MODERATION_APPROVAL_REQUIRED',
          'Listing lacks prior administrative approval and cannot be relisted directly.'
        );
      }
      if (Number(existing.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_LISTING_VERSION',
          `Listing changed since last read (expected version ${existing.version}).`
        );
      }

      const nextDoc = {
        ...existing,
        status: 'approved',
        version: Number(existing.version) + 1,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      tx.set(
        ref,
        { status: 'approved', version: nextDoc.version, updatedAt: nowIso, updatedAtMs: nowMs },
        { merge: true }
      );
      return nextDoc;
    });

    sendJson(res, 200, {
      listing: toListingResponse(updated, { includePrivateFields: true }),
      message: 'Listing relisted cleanly.'
    });
  });

  // ── 8. Resubmit Rejected Listing ───────────────────────────────────────────
  router.register('POST', '/api/listings/{id}/resubmit', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES);
    const expectedVersion = validatePositiveVersion(
      body.expectedListingVersion ?? body.version,
      'expectedListingVersion'
    );

    const parsedPhotoSlots = Array.isArray(body.photos)
      ? parseStagedPhotoInputs(body.photos, { allowExistingPhotoId: true })
      : null;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const quotaRef = db.doc('cloudMeta/storageQuota');
      const uploadSlots = (parsedPhotoSlots || []).filter((s) => s.kind === 'upload');
      const uploadRefs = uploadSlots.map((s) => db.doc(`mediaUploads/${s.uploadId}`));

      const [listingSnap, quotaSnap, ...uploadSnaps] = await Promise.all([
        tx.get(listingRef),
        tx.get(quotaRef),
        ...uploadRefs.map((r) => tx.get(r))
      ]);

      if (!listingSnap.exists) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const existing = { id: listingSnap.id, ...listingSnap.data() };
      assertVerifiedOwner(existing, session);
      if (existing.isDeleted || existing.removalReason) {
        throw ApiError.conflict('LISTING_REMOVED', 'Removed listings cannot be resubmitted.');
      }
      if (existing.status !== 'rejected') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          `Only rejected listings can use resubmit (current status: ${existing.status}).`
        );
      }
      if (Number(existing.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_LISTING_VERSION',
          `Listing changed since last read (expected version ${existing.version}).`
        );
      }

      const reqCategory = firstNonBlank(body.category_id, body.categoryId);
      const reqSubcat = body.subcategory_id !== undefined ? body.subcategory_id : body.subcategoryId;
      const reqCondition = firstNonBlank(body.condition, body.item_condition);
      const reqOrig = firstDefined(body.origPrice, body.original_price, body.originalPrice);
      const reqMeetup = firstNonBlank(body.meetupSpot, body.meetup_spot, body.notes);
      const reqHasNotes = body.hasNotes !== undefined ? body.hasNotes : body.has_notes;

      const nextCategory = reqCategory !== null ? reqCategory : existing.categoryId;
      let nextSubcategory;
      if (body.clearSubcategory === true) {
        nextSubcategory = null;
      } else if (reqSubcat !== undefined) {
        nextSubcategory = String(reqSubcat || '').trim() || null;
      } else if (reqCategory !== null && reqCategory.toLowerCase() !== String(existing.categoryId).toLowerCase()) {
        nextSubcategory = null;
      } else {
        nextSubcategory = existing.subcategoryId;
      }

      const rawOrig = body.clearOriginalPrice === true ? null : (reqOrig !== null ? reqOrig : existing.originalPrice);
      const validated = validateFullListingInput({
        title: body.title !== undefined ? body.title : existing.title,
        description: body.description !== undefined ? body.description : existing.description,
        categoryId: nextCategory,
        subcategoryId: nextSubcategory,
        condition: reqCondition !== null ? reqCondition : existing.condition,
        price: body.price !== undefined ? body.price : existing.price,
        originalPrice: rawOrig,
        meetupSpot: reqMeetup !== null ? reqMeetup : existing.meetupSpot,
        hasNotes: reqHasNotes !== undefined ? reqHasNotes : existing.hasNotes
      });

      const uploadById = new Map();
      for (let i = 0; i < uploadSlots.length; i += 1) {
        const snap = uploadSnaps[i];
        const uploadId = uploadSlots[i].uploadId;
        if (!snap.exists) {
          throw ApiError.badRequest('UPLOAD_NOT_FOUND', `Staged photo "${uploadId}" was not found or expired.`);
        }
        const up = snap.data();
        if (String(up.ownerUid) !== String(session.uid)) {
          throw ApiError.forbidden('UPLOAD_OWNERSHIP_REQUIRED', 'You can only attach photos that you uploaded.');
        }
        if (up.status !== 'staging') {
          throw ApiError.conflict('UPLOAD_ALREADY_USED', `Photo "${uploadId}" has already been used.`);
        }
        uploadById.set(uploadId, { ref: uploadRefs[i], data: up });
      }

      let nextPhotos = Array.isArray(existing.photos) ? existing.photos : [];
      const obsoleteUploads = [];
      let movedStagedBlobs = 0;

      if (parsedPhotoSlots) {
        const existingPhotoById = new Map((existing.photos || []).map((p) => [String(p.id), p]));
        const retainedKeys = new Set();
        const rebuilt = [];

        for (let i = 0; i < parsedPhotoSlots.length; i += 1) {
          const slot = parsedPhotoSlots[i];
          if (slot.kind === 'existing') {
            const matched = existingPhotoById.get(slot.existingPhotoId);
            if (!matched) {
              throw ApiError.badRequest(
                'INVALID_SOURCE_PHOTO',
                `Referenced existing photo "${slot.existingPhotoId}" does not belong to this listing.`
              );
            }
            rebuilt.push({ ...matched, displayOrder: i });
            retainedKeys.add(matched.storageKey);
          } else {
            const { ref: upRef, data: up } = uploadById.get(slot.uploadId);
            const photoId = `ph_${crypto.randomBytes(8).toString('hex')}`;
            rebuilt.push({
              id: photoId,
              uploadId: slot.uploadId,
              storageKey: up.storageKey,
              thumbnailStorageKey: up.thumbnailStorageKey || null,
              mimeType: up.mimeType,
              fileSize: Number(up.fileSize || 0),
              thumbFileSize: Number(up.thumbFileSize || 0),
              totalBytes: Number(up.totalBytes || up.fileSize || 0),
              width: up.width ?? null,
              height: up.height ?? null,
              displayOrder: i,
              createdAt: nowIso
            });
            retainedKeys.add(up.storageKey);
            movedStagedBlobs += (up.storageKey ? 1 : 0) + (up.thumbnailStorageKey ? 1 : 0);
            tx.set(
              upRef,
              { status: 'attached', listingId, photoId, expiresAtMs: null, attachedAtMs: nowMs },
              { merge: true }
            );
          }
        }

        for (const oldPhoto of existing.photos || []) {
          if (oldPhoto.storageKey && !retainedKeys.has(oldPhoto.storageKey)) {
            obsoleteUploads.push({
              uploadId: oldPhoto.uploadId || null,
              storageKey: oldPhoto.storageKey,
              thumbnailStorageKey: oldPhoto.thumbnailStorageKey || null,
              totalBytes: Number(oldPhoto.totalBytes || oldPhoto.fileSize || 0),
              wasStaged: false
            });
          }
        }

        nextPhotos = rebuilt;
      }

      const nextDoc = {
        ...existing,
        ...validated,
        status: 'pending',
        rejectionReason: null,
        photos: nextPhotos,
        version: Number(existing.version) + 1,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      nextDoc.searchPrefixes = buildSearchPrefixes(nextDoc);

      tx.set(listingRef, nextDoc);

      if (movedStagedBlobs > 0) {
        const curQuota = quotaSnap.exists ? quotaSnap.data() : {};
        tx.set(
          quotaRef,
          {
            activeBlobCount: Number(curQuota.activeBlobCount || 0) + movedStagedBlobs,
            stagedBlobCount: Math.max(0, Number(curQuota.stagedBlobCount || 0) - movedStagedBlobs),
            updatedAtMs: nowMs
          },
          { merge: true }
        );
      }

      return { listing: nextDoc, obsoleteUploads };
    });

    // External Blob cleanup ALWAYS occurs post-commit (never inside transaction callbacks)
    await cleanupUnreferencedUploadsPostCommit(db, config, txResult.obsoleteUploads);

    if (txResult.listing?.status === 'pending') {
      await notifyActiveAdmins(db, {
        eventId: `admin_resubmit_${listingId}_v${txResult.listing.version}`,
        category: 'admin_moderation',
        type: 'admin_listing_resubmitted',
        title: 'Listing Resubmitted for Review',
        message: `"${txResult.listing.title}" was revised and resubmitted for approval.`,
        listingId,
        linkTo: `/admin?view=pending&listingId=${encodeURIComponent(listingId)}`,
        nowIso,
        nowMs
      }).catch(() => {});
    }

    sendJson(res, 200, {
      listing: toListingResponse(txResult.listing, { includePrivateFields: true }),
      message: 'Listing resubmitted for campus admin review.'
    });
  });

  // ── 9. Submit Moderated Pending Edit Proposal (Approved / Sold Listing) ────
  router.register('POST', '/api/listings/{id}/pending-edit', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES);

    const expectedListingVersion = validatePositiveVersion(
      body.expectedListingVersion ?? body.version,
      'expectedListingVersion'
    );
    const rawExpectedProp = body.expectedProposalVersion ?? body.proposalVersion;
    let expectedProposalVersion = null;
    if (rawExpectedProp !== undefined && rawExpectedProp !== null && String(rawExpectedProp).trim() !== '') {
      const n = Number(rawExpectedProp);
      if (!Number.isInteger(n) || n < 0) {
        throw ApiError.badRequest('INVALID_PROPOSAL_VERSION', 'expectedProposalVersion cannot be negative.');
      }
      expectedProposalVersion = n;
    }

    if (
      body.price !== undefined ||
      body.origPrice !== undefined ||
      body.original_price !== undefined ||
      body.originalPrice !== undefined ||
      body.clearOriginalPrice === true
    ) {
      throw ApiError.badRequest(
        'PRICE_EDIT_USES_PATCH',
        'Price changes apply immediately via PATCH /api/listings/{id} and cannot be submitted as pending content edits.'
      );
    }

    const reqCategory = firstNonBlank(body.category_id, body.categoryId);
    const reqSubcat = body.subcategory_id !== undefined ? body.subcategory_id : body.subcategoryId;
    const clearSubcategory = body.clearSubcategory === true;
    const reqCondition = firstNonBlank(body.condition, body.item_condition);
    const reqMeetup = firstNonBlank(body.meetupSpot, body.meetup_spot, body.notes);
    const reqHasNotes = body.hasNotes !== undefined ? body.hasNotes : body.has_notes;

    const hasAnyChange =
      body.title !== undefined ||
      body.description !== undefined ||
      reqCategory !== null ||
      reqSubcat !== undefined ||
      clearSubcategory ||
      reqCondition !== null ||
      reqMeetup !== null ||
      reqHasNotes !== undefined ||
      Array.isArray(body.photos);

    if (!hasAnyChange) {
      throw ApiError.badRequest('NO_CHANGES_SUPPLIED', 'Provide at least one editable field or photo update.');
    }

    const normalizedTitle = body.title !== undefined ? validateTitle(body.title) : null;
    const normalizedDesc = body.description !== undefined ? validateDescription(body.description) : null;
    const normalizedCat = reqCategory !== null ? validateCategoryId(reqCategory) : null;
    const normalizedCond = reqCondition !== null ? validateCondition(reqCondition) : null;
    const normalizedSpot = reqMeetup !== null ? validateMeetupSpot(reqMeetup) : null;

    const parsedPhotoSlots = Array.isArray(body.photos)
      ? parseStagedPhotoInputs(body.photos, { allowExistingPhotoId: true })
      : null;

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const editRef = db.doc(`listings/${listingId}/pendingEdits/active`);
      const uploadSlots = (parsedPhotoSlots || []).filter((s) => s.kind === 'upload');
      const uploadRefs = uploadSlots.map((s) => db.doc(`mediaUploads/${s.uploadId}`));

      const [listingSnap, editSnap, ...uploadSnaps] = await Promise.all([
        tx.get(listingRef),
        tx.get(editRef),
        ...uploadRefs.map((r) => tx.get(r))
      ]);

      if (!listingSnap.exists || listingSnap.data()?.isDeleted) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const live = { id: listingSnap.id, ...listingSnap.data() };
      assertVerifiedOwner(live, session);

      if (live.status !== 'approved' && live.status !== 'sold') {
        throw ApiError.conflict(
          'INVALID_STATUS_TRANSITION',
          'Pending edits can only be proposed for approved or sold listings.'
        );
      }
      if (Number(live.version) !== expectedListingVersion) {
        throw ApiError.conflict(
          'STALE_LISTING_VERSION',
          `Listing changed since last read (expected version ${live.version}).`
        );
      }

      const existingEdit = editSnap.exists && editSnap.data()?.reviewStatus === 'pending'
        ? editSnap.data()
        : null;

      if (existingEdit) {
        if (expectedProposalVersion === null || Number(existingEdit.proposalVersion) !== expectedProposalVersion) {
          throw ApiError.conflict(
            'STALE_REVIEW_VERSION',
            `Pending edit proposal changed (expected proposal version ${existingEdit.proposalVersion}).`
          );
        }
      } else if (expectedProposalVersion !== null && expectedProposalVersion !== 0) {
        throw ApiError.conflict('STALE_REVIEW_VERSION', 'No active pending edit proposal exists for that version.');
      }

      const nextTitle = normalizedTitle !== null ? normalizedTitle : (existingEdit?.title ?? null);
      const nextDesc = normalizedDesc !== null ? normalizedDesc : (existingEdit?.description ?? null);
      const nextCategory = normalizedCat !== null ? normalizedCat : (existingEdit?.categoryId ?? null);

      let nextSubcategory;
      if (clearSubcategory) {
        nextSubcategory = '';
      } else if (reqSubcat !== undefined) {
        nextSubcategory = String(reqSubcat || '').trim().toLowerCase();
      } else if (normalizedCat !== null && (!existingEdit || normalizedCat !== existingEdit.categoryId)) {
        nextSubcategory = '';
      } else {
        nextSubcategory = existingEdit?.subcategoryId ?? null;
      }

      const nextCondition = normalizedCond !== null ? normalizedCond : (existingEdit?.condition ?? null);
      const nextSpot = normalizedSpot !== null ? normalizedSpot : (existingEdit?.meetupSpot ?? null);
      const nextHasNotes = reqHasNotes !== undefined ? Boolean(reqHasNotes) : (existingEdit?.hasNotes ?? null);

      const effCategory = nextCategory !== null ? nextCategory : live.categoryId;
      const effSubcat = nextSubcategory === '' ? null : (nextSubcategory !== null ? nextSubcategory : live.subcategoryId);

      // Validate effective merged content alongside live price coherence
      validateFullListingInput({
        title: nextTitle ?? live.title,
        description: nextDesc ?? live.description,
        categoryId: effCategory,
        subcategoryId: effSubcat,
        condition: nextCondition ?? live.condition,
        price: live.price,
        originalPrice: live.originalPrice,
        meetupSpot: nextSpot ?? live.meetupSpot,
        hasNotes: nextHasNotes !== null ? nextHasNotes : live.hasNotes
      });

      const uploadById = new Map();
      for (let i = 0; i < uploadSlots.length; i += 1) {
        const snap = uploadSnaps[i];
        const uploadId = uploadSlots[i].uploadId;
        if (!snap.exists) {
          throw ApiError.badRequest('UPLOAD_NOT_FOUND', `Staged photo "${uploadId}" was not found or expired.`);
        }
        const up = snap.data();
        if (String(up.ownerUid) !== String(session.uid)) {
          throw ApiError.forbidden('UPLOAD_OWNERSHIP_REQUIRED', 'You can only attach photos that you uploaded.');
        }
        if (up.status !== 'staging') {
          throw ApiError.conflict('UPLOAD_ALREADY_USED', `Photo "${uploadId}" has already been used.`);
        }
        uploadById.set(uploadId, { ref: uploadRefs[i], data: up });
      }

      const liveKeys = new Set((live.photos || []).map((p) => p.storageKey).filter(Boolean));
      const obsoletePendingUploads = [];
      let nextEditPhotos = existingEdit?.photos || [];
      const nextPhotosChanged = Boolean(existingEdit?.photosChanged) || parsedPhotoSlots !== null;

      if (parsedPhotoSlots) {
        const livePhotoById = new Map((live.photos || []).map((p) => [String(p.id), p]));
        const prevEditPhotoById = new Map((existingEdit?.photos || []).map((p) => [String(p.id), p]));
        const retainedPendingKeys = new Set();
        const rebuilt = [];

        for (let i = 0; i < parsedPhotoSlots.length; i += 1) {
          const slot = parsedPhotoSlots[i];
          if (slot.kind === 'existing') {
            const matchedLive = livePhotoById.get(slot.existingPhotoId);
            const matchedPrevEdit = prevEditPhotoById.get(slot.existingPhotoId);
            const matched = matchedLive || matchedPrevEdit;
            if (!matched) {
              throw ApiError.badRequest(
                'INVALID_SOURCE_PHOTO',
                `Referenced existing photo "${slot.existingPhotoId}" does not belong to listing ${listingId}.`
              );
            }
            const editPhotoId = `eph_${crypto.randomBytes(8).toString('hex')}`;
            rebuilt.push({
              id: editPhotoId,
              sourcePhotoId: matchedLive ? String(matchedLive.id) : (matchedPrevEdit.sourcePhotoId || null),
              uploadId: matched.uploadId || null,
              isNewUpload: matchedLive ? false : Boolean(matchedPrevEdit?.isNewUpload),
              storageKey: matched.storageKey,
              thumbnailStorageKey: matched.thumbnailStorageKey || null,
              mimeType: matched.mimeType,
              fileSize: Number(matched.fileSize || 0),
              thumbFileSize: Number(matched.thumbFileSize || 0),
              totalBytes: Number(matched.totalBytes || matched.fileSize || 0),
              width: matched.width ?? null,
              height: matched.height ?? null,
              displayOrder: i,
              createdAt: nowIso
            });
            retainedPendingKeys.add(matched.storageKey);
          } else {
            const { ref: upRef, data: up } = uploadById.get(slot.uploadId);
            const editPhotoId = `eph_${crypto.randomBytes(8).toString('hex')}`;
            rebuilt.push({
              id: editPhotoId,
              sourcePhotoId: null,
              uploadId: slot.uploadId,
              isNewUpload: true,
              storageKey: up.storageKey,
              thumbnailStorageKey: up.thumbnailStorageKey || null,
              mimeType: up.mimeType,
              fileSize: Number(up.fileSize || 0),
              thumbFileSize: Number(up.thumbFileSize || 0),
              totalBytes: Number(up.totalBytes || up.fileSize || 0),
              width: up.width ?? null,
              height: up.height ?? null,
              displayOrder: i,
              createdAt: nowIso
            });
            retainedPendingKeys.add(up.storageKey);
            tx.set(
              upRef,
              { status: 'pending_edit', listingId, photoId: editPhotoId, expiresAtMs: null, attachedAtMs: nowMs },
              { merge: true }
            );
          }
        }

        // Only reclaim superseded pending-edit uploads that are NOT part of live listing photos!
        for (const oldPePhoto of existingEdit?.photos || []) {
          if (
            oldPePhoto.isNewUpload &&
            oldPePhoto.storageKey &&
            !liveKeys.has(oldPePhoto.storageKey) &&
            !retainedPendingKeys.has(oldPePhoto.storageKey)
          ) {
            obsoletePendingUploads.push({
              uploadId: oldPePhoto.uploadId || null,
              storageKey: oldPePhoto.storageKey,
              thumbnailStorageKey: oldPePhoto.thumbnailStorageKey || null,
              totalBytes: Number(oldPePhoto.totalBytes || oldPePhoto.fileSize || 0),
              wasStaged: true
            });
          }
        }

        nextEditPhotos = rebuilt;
      }

      const nextProposalVersion = existingEdit ? Number(existingEdit.proposalVersion) + 1 : 1;
      const proposalId = existingEdit?.proposalId || `pe_${crypto.randomBytes(8).toString('hex')}`;
      const editCreatedAt = existingEdit?.createdAt || nowIso;

      const nextEditDoc = {
        id: 'active',
        proposalId,
        listingId,
        proposalVersion: nextProposalVersion,
        baseListingVersion: Number(live.version),
        title: nextTitle,
        description: nextDesc,
        categoryId: nextCategory,
        subcategoryId: nextSubcategory,
        condition: nextCondition,
        meetupSpot: nextSpot,
        hasNotes: nextHasNotes,
        photosChanged: nextPhotosChanged,
        photos: nextEditPhotos,
        reviewStatus: 'pending',
        reviewReason: null,
        reviewedBy: null,
        reviewedAt: null,
        createdAt: editCreatedAt,
        updatedAt: nowIso
      };

      const nextLiveSummary = {
        ...live,
        hasPendingEdit: true,
        proposalVersion: nextProposalVersion,
        pendingEditCreatedAt: editCreatedAt,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };

      tx.set(editRef, nextEditDoc);
      tx.set(
        listingRef,
        {
          hasPendingEdit: true,
          proposalVersion: nextProposalVersion,
          pendingEditCreatedAt: editCreatedAt,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      return { listing: nextLiveSummary, activePendingEdit: nextEditDoc, obsoletePendingUploads };
    });

    await cleanupUnreferencedUploadsPostCommit(db, config, txResult.obsoletePendingUploads);

    if (txResult.activePendingEdit?.proposalId) {
      await notifyActiveAdmins(db, {
        eventId: `admin_pending_edit_${listingId}_${txResult.activePendingEdit.proposalId}`,
        category: 'admin_moderation',
        type: 'admin_pending_edit',
        title: 'Listing Edit Awaiting Review',
        message: `"${txResult.listing.title}" has proposed edits awaiting review.`,
        listingId,
        linkTo: `/admin?view=pending&listingId=${encodeURIComponent(listingId)}`,
        nowIso,
        nowMs
      }).catch(() => {});
    }

    sendJson(res, 200, {
      listing: toListingResponse(txResult.listing, {
        includePrivateFields: true,
        activePendingEdit: txResult.activePendingEdit
      }),
      message: 'Pending edit proposal saved for admin review.'
    });
  });

  // ── 10. Owner Soft-Delete Listing (Preserves Historical Identity for C4) ───
  router.register('DELETE', '/api/listings/{id}', async ({ req, res, params, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:listings:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many marketplace listing actions. Please wait before trying again.'
    });

    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');

    let expectedVersion = null;
    const rawQueryVer = searchParams.get('version');
    if (rawQueryVer && rawQueryVer.trim()) {
      expectedVersion = validatePositiveVersion(rawQueryVer, 'version');
    } else {
      const body = await readJsonBody(req, MAX_LISTING_JSON_BODY_BYTES, { allowEmpty: true });
      if (body && body.version !== undefined && body.version !== null) {
        expectedVersion = validatePositiveVersion(body.version, 'version');
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = await db.runTransaction(async (tx) => {
      const listingRef = db.doc(`listings/${listingId}`);
      const editRef = db.doc(`listings/${listingId}/pendingEdits/active`);
      const [listingSnap, editSnap] = await Promise.all([tx.get(listingRef), tx.get(editRef)]);

      if (!listingSnap.exists || listingSnap.data()?.isDeleted) {
        throw ApiError.notFound('LISTING_NOT_FOUND', 'Listing not found.');
      }
      const existing = { id: listingSnap.id, ...listingSnap.data() };
      assertVerifiedOwner(existing, session);

      if (expectedVersion !== null && Number(existing.version) !== expectedVersion) {
        throw ApiError.conflict(
          'STALE_LISTING_VERSION',
          'Listing version changed before delete completed. Refresh and retry.'
        );
      }

      const nextVersion = Number(existing.version) + 1;
      const liveKeys = new Set((existing.photos || []).map((p) => p.storageKey).filter(Boolean));
      const obsoletePendingUploads = [];

      if (editSnap.exists && editSnap.data()?.reviewStatus === 'pending') {
        for (const pePhoto of editSnap.data()?.photos || []) {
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
        tx.set(
          editRef,
          {
            reviewStatus: 'invalidated',
            reviewReason: 'Listing was deleted by owner.',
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
          hasPendingEdit: false,
          proposalVersion: null,
          version: nextVersion,
          updatedAt: nowIso,
          updatedAtMs: nowMs
        },
        { merge: true }
      );

      return { deletedId: listingId, newVersion: nextVersion, obsoletePendingUploads };
    });

    await cleanupUnreferencedUploadsPostCommit(db, config, txResult.obsoletePendingUploads);

    if (txResult.activePendingEdit?.proposalId) {
      await notifyActiveAdmins(db, {
        eventId: `admin_pending_edit_${listingId}_${txResult.activePendingEdit.proposalId}`,
        category: 'admin_moderation',
        type: 'admin_pending_edit',
        title: 'Listing Edit Awaiting Review',
        message: `"${txResult.listing.title}" has proposed edits awaiting review.`,
        listingId,
        linkTo: `/admin?view=pending&listingId=${encodeURIComponent(listingId)}`,
        nowIso,
        nowMs
      }).catch(() => {});
    }

    sendJson(res, 200, {
      deleted: true,
      id: txResult.deletedId,
      version: txResult.newVersion
    });
  });
}
