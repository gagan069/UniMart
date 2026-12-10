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
 * Deletes obsolete unreferenced upload blobs post-commit and marks their mediaUploads docs as `orphan_deleted`.
 * Input: array of `{ uploadId, storageKey, thumbnailStorageKey, totalBytes, wasStaged }` records.
 */
export async function cleanupUnreferencedUploadsPostCommit(db, config, obsoleteItems = []) {
  if (!Array.isArray(obsoleteItems) || obsoleteItems.length === 0) {
    return { deletedBlobs: 0, reclaimedBytes: 0 };
  }

  const keysToDelete = [];
  let reclaimedBytes = 0;
  let deltaActiveBlobs = 0;
  let deltaStagedBlobs = 0;
  const uploadIdsToMark = [];

  for (const item of obsoleteItems) {
    if (!item) continue;
    if (item.storageKey) keysToDelete.push(item.storageKey);
    if (item.thumbnailStorageKey) keysToDelete.push(item.thumbnailStorageKey);
    const bytes = Number(item.totalBytes || item.fileSize || 0);
    reclaimedBytes += bytes;
    const blobCount = (item.storageKey ? 1 : 0) + (item.thumbnailStorageKey ? 1 : 0);
    if (item.wasStaged) {
      deltaStagedBlobs -= blobCount;
    } else {
      deltaActiveBlobs -= blobCount;
    }
    if (item.uploadId) {
      uploadIdsToMark.push(String(item.uploadId));
    }
  }

  const deletedBlobs = await deletePrivateBlobs([...new Set(keysToDelete)], config);

  if (uploadIdsToMark.length > 0) {
    try {
      const nowIso = new Date().toISOString();
      const batch = db.batch();
      for (const uploadId of [...new Set(uploadIdsToMark)]) {
        batch.set(
          db.doc(`mediaUploads/${uploadId}`),
          { status: 'orphan_deleted', deletedAt: nowIso },
          { merge: true }
        );
      }
      await batch.commit();
    } catch {
      // Non-fatal post-commit metadata update
    }
  }

  await adjustStorageQuota(db, {
    deltaBytes: -reclaimedBytes,
    deltaActiveBlobs,
    deltaStagedBlobs
  });

  return { deletedBlobs, reclaimedBytes };
}

/**
 * Bounded sweep of expired unattached `mediaUploads` where `status == 'staging'` and `expiresAtMs <= nowMs`.
 * Safe to invoke opportunistically or via `POST /api/admin/media/cleanup`.
 */
export async function sweepExpiredStagedUploads(db, config, { nowMs = Date.now(), limit = 10 } = {}) {
  try {
    const snap = await db
      .collection('mediaUploads')
      .where('status', '==', 'staging')
      .where('expiresAtMs', '<=', nowMs)
      .limit(limit)
      .get();

    if (snap.empty) {
      return { sweptCount: 0, deletedBlobs: 0, reclaimedBytes: 0 };
    }

    // Atomically mark each still-staging expired doc as `reclaiming` inside a transaction
    // so a concurrent listing submission cannot attach an upload mid-sweep!
    const claimedForDeletion = [];
    for (const docSnap of snap.docs) {
      const claimed = await db.runTransaction(async (tx) => {
        const fresh = await tx.get(docSnap.ref);
        if (!fresh.exists) return null;
        const data = fresh.data();
        if (data.status !== 'staging' || Number(data.expiresAtMs || 0) > nowMs) {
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
