/**
 * UniMart Cloud Mode — Private Blob Media Upload, Authorized Delivery & Cleanup Handlers
 *
 * Mounted on dedicated `api/media.js` serverless function (2 of 12 Hobby functions), keeping
 * `sharp` and binary image processing completely isolated from the JSON API bundle (`api/index.js`).
 */

import crypto from 'node:crypto';
import { getCloudAdmin } from '../firebaseAdmin.js';
import { deletePrivateBlobs, getPrivateBlob, putPrivateBlob, resolveBlobDriver } from '../blobStorage.js';
import { decodeDataUrlPayload, HEIC_GUIDANCE_MESSAGE, validateAndProcessProductImage } from '../imageProcessor.js';
import {
  reclaimUnattachedUpload,
  sweepExpiredStagedUploads
} from '../mediaCleanup.js';
import {
  cleanupExpiredRateLimits,
  cleanupExpiredRevokedSessions,
  enforceDistributedRateLimit,
  requireAdmin,
  requireVerified,
  resolveAuthenticatedSession,
  verifyCsrf
} from '../authGuard.js';
import {
  ApiError,
  applyNoStoreHeaders,
  CloudRouter,
  readRawBody,
  sendBinary,
  sendJson
} from '../httpUtils.js';
import { validateCloudId } from '../listingValidators.js';
import { MAX_PHOTO_UPLOAD_BODY_BYTES } from '../config.js';

function applyPrivateImageHeaders(res) {
  res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Vary', 'Cookie');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

export function registerCloudMediaRoutes(router) {
  // ── 1. Per-Photo Upload to Private Blob Store ──────────────────────────────
  router.register('POST', '/api/media/upload', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    if (resolveBlobDriver(config) === 'unconfigured') {
      throw ApiError.serviceUnavailable(
        'BLOB_STORAGE_UNCONFIGURED',
        'Private photo storage is not configured on this server.'
      );
    }

    await enforceDistributedRateLimit({
      db,
      key: `cloud:media:upload:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many photo uploads. Please wait a minute before uploading more.'
    });

    const rawContentType = String(req.headers?.['content-type'] || '').toLowerCase();
    const mediaType = rawContentType.split(';', 2)[0].trim();

    let rawImageBytes;
    let declaredMime = null;

    if (mediaType === 'application/json') {
      const rawBuf = await readRawBody(req, MAX_PHOTO_UPLOAD_BODY_BYTES);
      let parsed;
      try {
        parsed = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        throw ApiError.badRequest('INVALID_JSON', 'Malformed JSON upload payload.');
      }
      const dataStr = parsed?.data || parsed?.dataUrl;
      const decoded = decodeDataUrlPayload(dataStr);
      rawImageBytes = decoded.buffer;
      declaredMime = decoded.declaredMime;
    } else if (
      mediaType === 'image/jpeg' ||
      mediaType === 'image/jpg' ||
      mediaType === 'image/png' ||
      mediaType === 'image/webp' ||
      mediaType === 'application/octet-stream'
    ) {
      rawImageBytes = await readRawBody(req, MAX_PHOTO_UPLOAD_BODY_BYTES);
      declaredMime = mediaType === 'application/octet-stream' ? null : mediaType;
    } else if (
      mediaType === 'image/heic' ||
      mediaType === 'image/heif' ||
      mediaType === 'image/heic-sequence' ||
      mediaType === 'image/heif-sequence'
    ) {
      throw ApiError.badRequest('UNSUPPORTED_HEIC_FORMAT', HEIC_GUIDANCE_MESSAGE);
    } else if (mediaType === 'image/svg+xml' || mediaType === 'text/html') {
      throw ApiError.badRequest('UNSUPPORTED_IMAGE_FORMAT', 'SVG and HTML files are not permitted as product photos.');
    } else {
      throw ApiError.unsupportedMediaType(
        'Upload a single JPEG, PNG, or WebP image (binary image/* or JSON { data }).'
      );
    }

    const validated = await validateAndProcessProductImage(rawImageBytes, declaredMime);
    const totalBytes = validated.bytes.length + validated.thumbnailBytes.length;
    const blobDeltaCount = 2;

    // Pre-assign uploadId and deterministic keys, then atomically write BOTH
    // `cloudMeta/storageQuota` and the durable `uploading`-lease reservation doc
    // BEFORE calling external Blob storage (recoverable on abrupt crash/partial upload).
    const uploadId = `upl_${crypto.randomBytes(12).toString('hex')}`;
    const storageKey = `staged/${session.uid}/${uploadId}.${validated.extension}`;
    const thumbnailStorageKey = `staged/${session.uid}/${uploadId}-thumb.jpg`;
    const reserveNowMs = Date.now();
    const reserveNowIso = new Date(reserveNowMs).toISOString();
    const uploadLeaseExpiresAtMs = reserveNowMs + 5 * 60 * 1000; // 5-min upload lease

    const quotaRef = db.doc('cloudMeta/storageQuota');
    const uploadRef = db.doc(`mediaUploads/${uploadId}`);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quotaRef);
      const cur = snap.exists ? snap.data() : {};
      const currentBytes = Number(cur.totalBytes || 0);
      const currentBlobs = Number(cur.activeBlobCount || 0) + Number(cur.stagedBlobCount || 0);
      const maxBytes = config.maxStorageBytes;
      const maxBlobs = config.maxBlobCount;

      if (currentBytes + totalBytes > maxBytes || currentBlobs + blobDeltaCount > maxBlobs) {
        throw ApiError.insufficientStorage(
          'STORAGE_QUOTA_EXCEEDED',
          'Campus cloud photo storage quota is temporarily full. Please try again later or contact an administrator.'
        );
      }

      tx.set(
        quotaRef,
        {
          totalBytes: currentBytes + totalBytes,
          activeBlobCount: Number(cur.activeBlobCount || 0),
          stagedBlobCount: Number(cur.stagedBlobCount || 0) + blobDeltaCount,
          maxTotalBytes: maxBytes,
          maxBlobCount: maxBlobs,
          updatedAtMs: reserveNowMs
        },
        { merge: true }
      );

      tx.set(uploadRef, {
        id: uploadId,
        ownerUid: session.uid,
        status: 'uploading',
        listingId: null,
        photoId: null,
        storageKey,
        thumbnailStorageKey,
        mimeType: validated.mimeType,
        fileSize: validated.bytes.length,
        thumbFileSize: validated.thumbnailBytes.length,
        totalBytes,
        blobCount: blobDeltaCount,
        quotaReserved: true,
        quotaReclaimed: false,
        width: validated.width,
        height: validated.height,
        createdAt: reserveNowIso,
        createdAtMs: reserveNowMs,
        expiresAtMs: uploadLeaseExpiresAtMs
      });
    });

    try {
      await putPrivateBlob(storageKey, validated.bytes, validated.mimeType, config);
      await putPrivateBlob(thumbnailStorageKey, validated.thumbnailBytes, 'image/jpeg', config);

      const stagedNowMs = Date.now();
      const stagedExpiresAtMs = stagedNowMs + config.stagedUploadTtlMs;

      // Conditional promotion: only transition to `staging` if reservation is still `uploading`
      const promoted = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(uploadRef);
        if (!fresh.exists || fresh.data()?.status !== 'uploading') {
          return false;
        }
        tx.set(
          uploadRef,
          {
            status: 'staging',
            uploadedAtMs: stagedNowMs,
            expiresAtMs: stagedExpiresAtMs
          },
          { merge: true }
        );
        return true;
      });

      if (!promoted) {
        await deletePrivateBlobs([storageKey, thumbnailStorageKey], config);
        throw ApiError.conflict('UPLOAD_RESERVATION_EXPIRED', 'Photo upload timed out before completion. Please retry.');
      }

      // Bounded opportunistic sweep of up to 3 expired staging/uploading reservations
      await sweepExpiredStagedUploads(db, config, { nowMs: stagedNowMs, limit: 3 });

      sendJson(res, 201, {
        uploadId,
        photo: {
          uploadId,
          mimeType: validated.mimeType,
          fileSize: validated.bytes.length,
          thumbFileSize: validated.thumbnailBytes.length,
          width: validated.width,
          height: validated.height,
          expiresAt: new Date(stagedExpiresAtMs).toISOString()
        }
      });
    } catch (err) {
      // Idempotent single-decrement reclamation across partial original/thumbnail failures
      await reclaimUnattachedUpload(db, config, uploadId);
      if (err instanceof ApiError) throw err;
      throw ApiError.serviceUnavailable('STORAGE_UNAVAILABLE', 'Failed to store product photo cleanly.');
    }
  });

  // ── 1b. Delete Unattached Staged Photo (Cancel / Remove / Abandon) ─────────
  router.register('DELETE', '/api/media/upload/{uploadId}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    const uploadId = validateCloudId(params.uploadId, 'INVALID_UPLOAD_ID', 'Upload ID');
    const snap = await db.doc(`mediaUploads/${uploadId}`).get();
    if (!snap.exists) {
      sendJson(res, 200, { success: true, deleted: false, uploadId });
      return;
    }

    const doc = snap.data();
    if (String(doc.ownerUid || '') !== String(session.uid)) {
      throw ApiError.forbidden('MEDIA_OWNERSHIP_FORBIDDEN', 'You cannot delete another student\'s uploaded photo.');
    }
    if (doc.status === 'orphan_deleted') {
      sendJson(res, 200, { success: true, deleted: false, uploadId });
      return;
    }
    if ((doc.status !== 'staging' && doc.status !== 'uploading') || doc.listingId) {
      throw ApiError.conflict(
        'MEDIA_ALREADY_ATTACHED',
        'Attached listing photos cannot be deleted through staged upload cleanup.'
      );
    }

    const deleted = await reclaimUnattachedUpload(db, config, uploadId);
    sendJson(res, 200, { success: true, deleted: Boolean(deleted), uploadId });
  });

  // ── 2. Authorized Listing Photo Delivery ───────────────────────────────────
  router.register('GET', '/api/listings/{id}/photos/{photoId}', async ({ req, res, params, searchParams }) => {
    const { db, config } = getCloudAdmin();
    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const photoId = validateCloudId(params.photoId, 'INVALID_PHOTO_ID', 'Photo ID');
    const thumbRequested = String(searchParams.get('variant') || '').toLowerCase() === 'thumb';

    const listingSnap = await db.doc(`listings/${listingId}`).get();
    if (!listingSnap.exists) {
      applyPrivateImageHeaders(res);
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Listing photo not found.');
    }

    const listing = listingSnap.data();
    if (listing.isDeleted) {
      applyPrivateImageHeaders(res);
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Listing photo not found.');
    }

    const isPublicApproved = listing.status === 'approved';
    if (!isPublicApproved) {
      applyPrivateImageHeaders(res);
      const actor = await resolveAuthenticatedSession(req, res, { optional: true });
      const authorized = Boolean(
        actor && (actor.userDoc?.role === 'admin' || String(actor.uid) === String(listing.sellerId))
      );
      if (!authorized) {
        throw ApiError.notFound('PHOTO_NOT_FOUND', 'Listing photo not found.');
      }
    }

    const photos = Array.isArray(listing.photos) ? listing.photos : [];
    const photo = photos.find((p) => String(p?.id) === String(photoId));
    if (!photo || !photo.storageKey) {
      if (!isPublicApproved) applyPrivateImageHeaders(res);
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Listing photo not found.');
    }

    const useThumb = thumbRequested && Boolean(photo.thumbnailStorageKey);
    let blobData = await getPrivateBlob(useThumb ? photo.thumbnailStorageKey : photo.storageKey, config);
    let responseMime = useThumb ? 'image/jpeg' : (photo.mimeType || 'image/jpeg');

    if (!blobData && useThumb) {
      blobData = await getPrivateBlob(photo.storageKey, config);
      responseMime = photo.mimeType || 'image/jpeg';
    }
    if (!blobData) {
      applyPrivateImageHeaders(res);
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Listing photo file not found.');
    }

    if (isPublicApproved) {
      // Approved catalog photos only (immutable content per photoId).
      // Documented limitation: removal/rejection returns 404 at origin immediately, while browser/edge CDN
      // caches may continue serving an approved photo for up to 300s (max-age) / 600s (s-maxage).
      sendBinary(res, 200, blobData.buffer, {
        'Content-Type': responseMime,
        'Cache-Control': 'public, max-age=300, s-maxage=600'
      });
    } else {
      sendBinary(res, 200, blobData.buffer, {
        'Content-Type': responseMime,
        'Cache-Control': 'private, no-store, max-age=0',
        Pragma: 'no-cache',
        Vary: 'Cookie'
      });
    }
  });

  // ── 3. Strictly Private Pending-Edit Photo Delivery (Owner / Admin Only) ───
  const handlePendingEditPhoto = async ({ req, res, params, searchParams }) => {
    applyPrivateImageHeaders(res);
    const { db, config } = getCloudAdmin();
    const listingId = validateCloudId(params.id, 'INVALID_LISTING_ID', 'Listing ID');
    const editPhotoId = validateCloudId(params.editPhotoId, 'INVALID_PHOTO_ID', 'Photo ID');
    const thumbRequested = String(searchParams.get('variant') || '').toLowerCase() === 'thumb';

    const actor = await resolveAuthenticatedSession(req, res, { optional: true });
    if (!actor) {
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Pending photo not found.');
    }

    const [listingSnap, editSnap] = await db.getAll(
      db.doc(`listings/${listingId}`),
      db.doc(`listings/${listingId}/pendingEdits/active`)
    );

    if (!listingSnap.exists || listingSnap.data()?.isDeleted || !editSnap.exists) {
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Pending photo not found.');
    }

    const listing = listingSnap.data();
    const edit = editSnap.data();
    if (edit.reviewStatus !== 'pending') {
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Pending photo not found.');
    }

    const authorized = actor.userDoc?.role === 'admin' || String(actor.uid) === String(listing.sellerId);
    if (!authorized) {
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Pending photo not found.');
    }

    const editPhotos = Array.isArray(edit.photos) ? edit.photos : [];
    const photo = editPhotos.find((p) => String(p?.id) === String(editPhotoId));
    if (!photo || !photo.storageKey) {
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Pending photo not found.');
    }

    const useThumb = thumbRequested && Boolean(photo.thumbnailStorageKey);
    let blobData = await getPrivateBlob(useThumb ? photo.thumbnailStorageKey : photo.storageKey, config);
    let responseMime = useThumb ? 'image/jpeg' : (photo.mimeType || 'image/jpeg');

    if (!blobData && useThumb) {
      blobData = await getPrivateBlob(photo.storageKey, config);
      responseMime = photo.mimeType || 'image/jpeg';
    }
    if (!blobData) {
      throw ApiError.notFound('PHOTO_NOT_FOUND', 'Pending photo file not found.');
    }

    sendBinary(res, 200, blobData.buffer, {
      'Content-Type': responseMime,
      'Cache-Control': 'private, no-store, max-age=0',
      Pragma: 'no-cache',
      Vary: 'Cookie'
    });
  };

  router.register('GET', '/api/listings/{id}/pending-edit/photos/{editPhotoId}', handlePendingEditPhoto);
  router.register('GET', '/api/admin/listings/{id}/pending-edit/photos/{editPhotoId}', handlePendingEditPhoto);

  // ── 4. Protected Admin Maintenance Sweep (Zero Paid Cron Required) ─────────
  router.register('POST', '/api/admin/media/cleanup', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const adminSession = await requireAdmin(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:admin:cleanup:${adminSession.uid}`,
      maxAttempts: 20,
      windowSeconds: 60,
      message: 'Too many maintenance cleanup calls.'
    });

    const nowMs = Date.now();
    const [mediaSweep, revokedSwept, rateLimitsSwept] = await Promise.all([
      sweepExpiredStagedUploads(db, config, { nowMs, limit: 25 }),
      cleanupExpiredRevokedSessions(db, { nowMs, limit: 25 }),
      cleanupExpiredRateLimits(db, { nowMs, limit: 25 })
    ]);

    sendJson(res, 200, {
      success: true,
      sweptStagedUploads: mediaSweep.sweptCount,
      deletedBlobs: mediaSweep.deletedBlobs,
      reclaimedBytes: mediaSweep.reclaimedBytes,
      sweptRevokedSessions: revokedSwept,
      sweptRateLimitBuckets: rateLimitsSwept
    });
  });
}

let sharedMediaRouter = null;

export function createCloudMediaRouter() {
  const router = new CloudRouter();
  registerCloudMediaRoutes(router);
  return router;
}

export async function handleCloudMediaRequest(req, res) {
  if (!sharedMediaRouter) {
    sharedMediaRouter = createCloudMediaRouter();
  }
  await sharedMediaRouter.handle(req, res);
}
