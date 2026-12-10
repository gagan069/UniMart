/**
 * UniMart Cloud Mode — Firestore Schema & Quota Metadata Bootstrap CLI
 *
 * Usage:
 *   FIREBASE_SERVICE_ACCOUNT_JSON=<base64-json> FIREBASE_PROJECT_ID=<project-id> node scripts/cloud-bootstrap-schema.mjs
 *
 * Initializes `cloudMeta/schema` (C4-v1) and `cloudMeta/storageQuota` in Cloud Firestore.
 * Safe to run multiple times (idempotent; preserves existing quota counters).
 */

import { getCloudAdmin } from '../server/cloud/firebaseAdmin.js';
import { ensureCloudSchemaMetadata } from '../server/cloud/schemaBootstrap.js';

async function main() {
  const { db, config } = getCloudAdmin();
  await ensureCloudSchemaMetadata(db, config);
  const schemaSnap = await db.doc('cloudMeta/schema').get();
  const quotaSnap = await db.doc('cloudMeta/storageQuota').get();
  console.log('UniMart Cloud Schema Metadata initialized successfully:');
  console.log('  schema:', JSON.stringify(schemaSnap.data()));
  console.log('  storageQuota:', JSON.stringify(quotaSnap.data()));
}

main().catch((err) => {
  console.error('[FAIL] Cloud schema bootstrap failed:', err?.message || err);
  process.exit(1);
});
