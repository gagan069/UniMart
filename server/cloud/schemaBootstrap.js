/**
 * UniMart Cloud Mode — Cloud Schema & Quota Metadata Bootstrap Helper
 *
 * Initializes required `cloudMeta/schema` (`C4-v1`) and `cloudMeta/storageQuota` documents
 * in Cloud Firestore without overwriting existing counters or schema timestamps.
 */

import { CLOUD_SCHEMA_VERSION } from './config.js';

export async function ensureCloudSchemaMetadata(db, config) {
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const schemaRef = db.doc('cloudMeta/schema');
  const quotaRef = db.doc('cloudMeta/storageQuota');

  await db.runTransaction(async (tx) => {
    const [schemaSnap, quotaSnap] = await Promise.all([tx.get(schemaRef), tx.get(quotaRef)]);

    if (!schemaSnap.exists) {
      tx.set(schemaRef, {
        schemaVersion: CLOUD_SCHEMA_VERSION,
        database: 'firestore',
        phases: ['C1.1', 'C2', 'C3', 'C4'],
        initializedAt: nowIso,
        updatedAt: nowIso
      });
    } else if (schemaSnap.data()?.schemaVersion !== CLOUD_SCHEMA_VERSION) {
      tx.set(
        schemaRef,
        {
          schemaVersion: CLOUD_SCHEMA_VERSION,
          phases: ['C1.1', 'C2', 'C3', 'C4'],
          updatedAt: nowIso
        },
        { merge: true }
      );
    }

    if (!quotaSnap.exists) {
      tx.set(quotaRef, {
        totalBytes: 0,
        activeBlobCount: 0,
        stagedBlobCount: 0,
        maxTotalBytes: config?.maxStorageBytes || 800 * 1024 * 1024,
        maxBlobCount: config?.maxBlobCount || 1500,
        updatedAtMs: nowMs
      });
    }
  });
}
