/**
 * UniMart Cloud Mode — Post-Commit Media Cleanup & Storage Quota Accounting
 *
 * CRITICAL INVARIANTS (Sections 15 & 18):
 *   1. NEVER invoked inside retryable Firestore transaction callbacks.
 *   2. NEVER deletes any Blob key still referenced by an active listing or active pending edit.
 *   3. Runs bounded sweeps (max N docs per call) without paid TTL/cron dependencies.
 */

import { deletePrivateBlobs } from './blobStorage.js';

export async function adjustStorageQuota(db, { deltaBytes = 0, deltaActiveBlobs = 0, deltaStagedBlobs = 0 } = {}) {
  if (!deltaBytes && !deltaActiveBlobs && !deltaStagedBlobs) return;
  const quotaRef = db.doc('cloudMeta/storageQuota');
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quotaRef);
      const cur = snap.exists ? snap.data() : {};
      tx.set(
        quotaRef,
        {
          totalBytes: Math.max(0, Number(cur.totalBytes || 0) + deltaBytes),
          activeBlobCount: Math.max(0, Number(cur.activeBlobCount || 0) + deltaActiveBlobs),
          stagedBlobCount: Math.max(0, Number(cur.stagedBlobCount || 0) + deltaStagedBlobs),
          updatedAtMs: Date.now()
        },
        { merge: true }
      );
    });
  } catch {
    // Best-effort post-commit counter reconciliation
  }
}

/**
 * Deletes obsolete unreferenced upload blobs post-commit, marks their `mediaUploads` docs as
 * `orphan_deleted`, and decrements `cloudMeta/storageQuota` atomically at most ONCE per uploadId
 * (guarded by `quotaReclaimed !== true` inside the transaction).
 * Input: array of `{ uploadId, storageKey, thumbnailStorageKey, totalBytes, wasStaged }` records.
 */
export async function cleanupUnreferencedUploadsPostCommit(db, config, obsoleteItems = []) {
  if (!Array.isArray(obsoleteItems) || obsoleteItems.length === 0) {
    return { deletedBlobs: 0, reclaimedBytes: 0 };
  }

  const keysToDelete = [];
  const itemsByUploadId = new Map();
  const keylessItems = [];

  for (const item of obsoleteItems) {
    if (!item) continue;
    if (item.storageKey) keysToDelete.push(item.storageKey);
    if (item.thumbnailStorageKey) keysToDelete.push(item.thumbnailStorageKey);
    if (item.uploadId) {
      itemsByUploadId.set(String(item.uploadId), item);
    } else {
      keylessItems.push(item);
    }
  }

  const deletedBlobs = await deletePrivateBlobs([...new Set(keysToDelete)], config);

  let reclaimedBytes = 0;
  const nowIso = new Date().toISOString();
  const quotaRef = db.doc('cloudMeta/storageQuota');
  const uploadIds = [...itemsByUploadId.keys()];

  try {
    await db.runTransaction(async (tx) => {
      const uploadRefs = uploadIds.map((id) => db.doc(`mediaUploads/${id}`));
      const allSnaps = await tx.getAll(quotaRef, ...uploadRefs);
      const quotaSnap = allSnaps[0];
      const quotaCur = quotaSnap.exists ? quotaSnap.data() : {};

      let txBytesDelta = 0;
      let txActiveDelta = 0;
      let txStagedDelta = 0;
      const toMarkDeleted = [];

      for (let i = 0; i < uploadIds.length; i += 1) {
        const uploadId = uploadIds[i];
        const item = itemsByUploadId.get(uploadId);
        const docSnap = allSnaps[i + 1];

        if (docSnap?.exists) {
          const data = docSnap.data();
          if (data.quotaReclaimed === true || data.status === 'orphan_deleted') {
            continue;
          }
          // Safety guard: staged/uploading reclamation must NEVER touch an upload already attached to a listing
          if (item.wasStaged && (data.status === 'attached' || data.listingId)) {
            continue;
          }
          const bytes = Number(data.totalBytes || item.totalBytes || item.fileSize || 0);
          const blobCount = Number(
            data.blobCount || ((item.storageKey ? 1 : 0) + (item.thumbnailStorageKey ? 1 : 0))
          );
          txBytesDelta -= bytes;
          if (item.wasStaged || data.status === 'staging' || data.status === 'uploading' || data.status === 'reclaiming') {
            txStagedDelta -= blobCount;
          } else {
            txActiveDelta -= blobCount;
          }
          toMarkDeleted.push(docSnap.ref);
        } else {
          // Legacy upload without mediaUploads doc: reclaim once using item metadata
          const bytes = Number(item.totalBytes || item.fileSize || 0);
          const blobCount = (item.storageKey ? 1 : 0) + (item.thumbnailStorageKey ? 1 : 0);
          txBytesDelta -= bytes;
          if (item.wasStaged) txStagedDelta -= blobCount;
          else txActiveDelta -= blobCount;
          toMarkDeleted.push(db.doc(`mediaUploads/${uploadId}`));
        }
      }

      for (const item of keylessItems) {
        const bytes = Number(item.totalBytes || item.fileSize || 0);
        const blobCount = (item.storageKey ? 1 : 0) + (item.thumbnailStorageKey ? 1 : 0);
        txBytesDelta -= bytes;
        if (item.wasStaged) txStagedDelta -= blobCount;
        else txActiveDelta -= blobCount;
      }

      for (const ref of toMarkDeleted) {
        tx.set(
          ref,
          { status: 'orphan_deleted', quotaReclaimed: true, deletedAt: nowIso },
          { merge: true }
        );
      }

      if (txBytesDelta !== 0 || txActiveDelta !== 0 || txStagedDelta !== 0) {
        tx.set(
          quotaRef,
          {
            totalBytes: Math.max(0, Number(quotaCur.totalBytes || 0) + txBytesDelta),
            activeBlobCount: Math.max(0, Number(quotaCur.activeBlobCount || 0) + txActiveDelta),
            stagedBlobCount: Math.max(0, Number(quotaCur.stagedBlobCount || 0) + txStagedDelta),
            updatedAtMs: Date.now()
          },
          { merge: true }
        );
      }

      reclaimedBytes = Math.abs(txBytesDelta);
    });
  } catch {
    // Non-fatal post-commit quota reconciliation failure
  }

  return { deletedBlobs, reclaimedBytes };
}

/**
 * Idempotently reclaims a single unattached upload (e.g. failed/aborted mid-upload after quota
 * reservation). NEVER touches uploads that are already attached to a listing or already reclaimed.
 */
export async function reclaimUnattachedUpload(db, config, uploadId, { forceIgnoreLease = false } = {}) {
  if (!uploadId) return { sweptCount: 0, deletedBlobs: 0, reclaimedBytes: 0 };
  const ref = db.doc(`mediaUploads/${String(uploadId)}`);
  const nowMs = Date.now();

  const claimed = await db.runTransaction(async (tx) => {
    const fresh = await tx.get(ref);
    if (!fresh.exists) return null;
    const data = fresh.data();
    if (
      data.quotaReclaimed === true ||
      data.status === 'attached' ||
      data.status === 'orphan_deleted' ||
      data.listingId != null
    ) {
      return null;
    }
    if (!forceIgnoreLease && data.status !== 'uploading' && data.status !== 'staging' && data.status !== 'reclaiming') {
      return null;
    }
    tx.set(ref, { status: 'reclaiming', reclaimingAtMs: nowMs }, { merge: true });
    return {
      uploadId: fresh.id,
      storageKey: data.storageKey || null,
      thumbnailStorageKey: data.thumbnailStorageKey || null,
      totalBytes: Number(data.totalBytes || data.fileSize || 0),
      wasStaged: true
    };
  });

  if (!claimed) {
    return { sweptCount: 0, deletedBlobs: 0, reclaimedBytes: 0 };
  }

  const res = await cleanupUnreferencedUploadsPostCommit(db, config, [claimed]);
  return { sweptCount: 1, ...res };
}

/**
 * Bounded sweep of expired unattached `mediaUploads`:
 *   - `status == 'staging'` where `expiresAtMs <= nowMs`
 *   - `status == 'uploading'` where short upload lease `expiresAtMs <= nowMs` (abrupt crash recovery)
 * Uses existing `(status, expiresAtMs)` composite index — zero additional indexes required.
 */
export async function sweepExpiredStagedUploads(db, config, { nowMs = Date.now(), limit = 10 } = {}) {
  try {
    const perBucketLimit = Math.max(1, Math.ceil(limit / 2));
    const [stagingSnap, uploadingSnap] = await Promise.all([
      db
        .collection('mediaUploads')
        .where('status', '==', 'staging')
        .where('expiresAtMs', '<=', nowMs)
        .limit(limit)
        .get(),
      db
        .collection('mediaUploads')
        .where('status', '==', 'uploading')
        .where('expiresAtMs', '<=', nowMs)
        .limit(perBucketLimit)
        .get()
    ]);

    const candidateDocs = [...uploadingSnap.docs, ...stagingSnap.docs].slice(0, limit);
    if (candidateDocs.length === 0) {
      return { sweptCount: 0, deletedBlobs: 0, reclaimedBytes: 0 };
    }

    // Atomically mark each still-unattached expired doc as `reclaiming` inside a transaction
    // so a concurrent listing submission cannot attach an upload mid-sweep!
    const claimedForDeletion = [];
    for (const docSnap of candidateDocs) {
      const claimed = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(docSnap.ref);
        if (!fresh.exists) return null;
        const data = fresh.data();
        if (
          data.quotaReclaimed === true ||
          data.status === 'attached' ||
          data.status === 'orphan_deleted' ||
          data.listingId != null
        ) {
          return null;
        }
        if (
          (data.status !== 'staging' && data.status !== 'uploading') ||
          Number(data.expiresAtMs || 0) > nowMs
        ) {
          return null;
        }
        tx.set(docSnap.ref, { status: 'reclaiming', reclaimingAtMs: nowMs }, { merge: true });
        return {
          uploadId: docSnap.id,
          storageKey: data.storageKey,
          thumbnailStorageKey: data.thumbnailStorageKey || null,
          totalBytes: Number(data.totalBytes || data.fileSize || 0),
          wasStaged: true
        };
      });
      if (claimed) claimedForDeletion.push(claimed);
    }

    if (claimedForDeletion.length === 0) {
      return { sweptCount: 0, deletedBlobs: 0, reclaimedBytes: 0 };
    }

    const result = await cleanupUnreferencedUploadsPostCommit(db, config, claimedForDeletion);
    return {
      sweptCount: claimedForDeletion.length,
      ...result
    };
  } catch {
    return { sweptCount: 0, deletedBlobs: 0, reclaimedBytes: 0 };
  }
}
