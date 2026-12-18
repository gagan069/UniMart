/**
 * UniMart Cloud Mode — Lightweight Distributed Firestore + Per-Instance Rate Limiter
 *
 * Design:
 *   1. Fast per-instance memory pre-guard stops local floods before touching Firestore.
 *   2. Fixed-window Firestore transaction counter (`rateLimits/{sha256(key:bucket)}`)
 *      enforces consistent limits across independent Vercel serverless instances.
 *   3. Zero Firestore writes on ordinary public catalog GET requests (applied only to
 *      abuse-sensitive mutations and authentication endpoints).
 *   4. Bounded opportunistic cleanup deletes up to N expired bucket docs without paid TTL/cron.
 */

import crypto from 'node:crypto';
import { ApiError } from './httpUtils.js';

const memoryBuckets = new Map();
let distributedCallCounter = 0;

export function resetMemoryRateLimiter() {
  memoryBuckets.clear();
}

export function enforceMemoryRateLimit(key, maxAttempts, windowSeconds, message) {
  const now = Date.now();
  const cutoff = now - windowSeconds * 1000;
  let timestamps = memoryBuckets.get(key) || [];
  timestamps = timestamps.filter((t) => t > cutoff);
  if (timestamps.length >= maxAttempts) {
    const oldest = timestamps[0];
    const retryAfter = Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - now) / 1000));
    memoryBuckets.set(key, timestamps);
    throw ApiError.tooManyRequests(message || 'Too many requests. Please wait briefly.', retryAfter);
  }
  timestamps.push(now);
  memoryBuckets.set(key, timestamps);
  if (memoryBuckets.size > 5000) {
    const firstKey = memoryBuckets.keys().next().value;
    if (firstKey) memoryBuckets.delete(firstKey);
  }
}

export async function cleanupExpiredRateLimits(db, { nowMs = Date.now(), limit = 10 } = {}) {
  try {
    const snap = await db
      .collection('rateLimits')
      .where('expiresAtMs', '<=', nowMs)
      .limit(limit)
      .get();
    if (snap.empty) return 0;
    const batch = db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
    return snap.size;
  } catch {
    // Best-effort bounded cleanup must never fail the caller's request
    return 0;
  }
}

export async function checkDistributedRateLimit({
  db,
  key,
  maxAttempts,
  windowSeconds,
  message = 'Too many requests. Please wait briefly.'
}) {
  const now = Date.now();
  const windowMs = Math.max(1, Number(windowSeconds || 60)) * 1000;
  const cutoff = now - windowMs;
  const timestamps = (memoryBuckets.get(key) || []).filter((t) => t > cutoff);
  if (timestamps.length >= maxAttempts) {
    const oldest = timestamps[0];
    const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    throw ApiError.tooManyRequests(message, retryAfter);
  }
  if (!db) return;

  const bucketIndex = Math.floor(now / windowMs);
  const windowStartMs = bucketIndex * windowMs;
  const docId = crypto
    .createHash('sha256')
    .update(`${String(key)}:${bucketIndex}`, 'utf8')
    .digest('hex')
    .slice(0, 40);
  const snap = await db.doc(`rateLimits/${docId}`).get();
  const currentCount = snap.exists ? Number(snap.data()?.count || 0) : 0;
  if (currentCount >= maxAttempts) {
    const retryAfter = Math.max(1, Math.ceil((windowStartMs + windowMs - now) / 1000));
    throw ApiError.tooManyRequests(message, retryAfter);
  }
}

export async function enforceDistributedRateLimit({
  db,
  key,
  maxAttempts,
  windowSeconds,
  message = 'Too many requests. Please wait briefly.'
}) {
  // Fast local burst pre-guard (cheap per-instance protection)
  enforceMemoryRateLimit(key, maxAttempts, windowSeconds, message);

  if (!db) {
    return;
  }

  const nowMs = Date.now();
  const windowMs = Math.max(1, Number(windowSeconds || 60)) * 1000;
  const bucketIndex = Math.floor(nowMs / windowMs);
  const windowStartMs = bucketIndex * windowMs;
  const expiresAtMs = windowStartMs + windowMs + 10_000; // small safety buffer past window close
  const docId = crypto
    .createHash('sha256')
    .update(`${String(key)}:${bucketIndex}`, 'utf8')
    .digest('hex')
    .slice(0, 40);

  const bucketRef = db.doc(`rateLimits/${docId}`);
  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(bucketRef);
    const currentCount = snap.exists ? Number(snap.data()?.count || 0) : 0;
    if (currentCount >= maxAttempts) {
      const retryAfter = Math.max(1, Math.ceil((windowStartMs + windowMs - nowMs) / 1000));
      return { allowed: false, retryAfter };
    }
    tx.set(
      bucketRef,
      {
        count: currentCount + 1,
        windowStartMs,
        expiresAtMs,
        updatedAtMs: nowMs
      },
      { merge: true }
    );
    return { allowed: true, retryAfter: 0 };
  }, { maxAttempts: 12 });

  // Opportunistic bounded cleanup every 25 distributed checks (zero paid TTL/cron required)
  distributedCallCounter += 1;
  if (distributedCallCounter % 25 === 0) {
    await cleanupExpiredRateLimits(db, { nowMs, limit: 10 });
  }

  if (!outcome.allowed) {
    throw ApiError.tooManyRequests(message, outcome.retryAfter);
  }
}
