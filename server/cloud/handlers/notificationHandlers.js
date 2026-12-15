/**
 * UniMart Cloud Mode — Persistent Seller Notification Handlers
 *
 * Firestore structure: `users/{uid}/notifications/{notificationId}`.
 * Strict recipient ownership, bounded pagination, aggregation `unreadCount`,
 * and bounded multi-batch `read-all` updates with safe retry semantics.
 */

import { getCloudAdmin } from '../firebaseAdmin.js';
import {
  enforceDistributedRateLimit,
  requireVerified,
  verifyCsrf
} from '../authGuard.js';
import {
  ApiError,
  applyNoStoreHeaders,
  readJsonBody,
  sendJson
} from '../httpUtils.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';
import {
  DEFAULT_PAGE,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  toNotificationResponse,
  validateCloudId
} from '../listingValidators.js';

const READ_ALL_BATCH_SIZE = 200;
const READ_ALL_MAX_BATCHES_PER_REQUEST = 5; // Up to 1,000 notifications safely per request

function parsePositiveIntOrDefault(raw, fallback, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  if (!/^\d+$/.test(String(raw).trim())) {
    throw ApiError.badRequest('INVALID_PAGINATION', `${fieldName} must be a positive integer.`);
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (n < 1) {
    throw ApiError.badRequest('INVALID_PAGINATION', `${fieldName} must be at least 1.`);
  }
  return n;
}

export function registerCloudNotificationRoutes(router) {
  router.register('GET', '/api/notifications', async ({ req, res, searchParams }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const page = parsePositiveIntOrDefault(searchParams.get('page'), DEFAULT_PAGE, 'page');
    const rawSize = searchParams.get('pageSize') || searchParams.get('limit');
    const pageSize = Math.min(
      parsePositiveIntOrDefault(rawSize, DEFAULT_PAGE_SIZE, 'pageSize'),
      MAX_PAGE_SIZE
    );
    const offset = (page - 1) * pageSize;

    const notifCol = db.collection(`users/${session.uid}/notifications`);
    const isCurrentAdmin = session.userDoc?.role === 'admin';

    let items = [];
    let total = 0;
    let unreadCount = 0;

    if (isCurrentAdmin) {
      const [totalAgg, unreadAgg, pageSnap] = await Promise.all([
        notifCol.count().get(),
        notifCol.where('read', '==', false).count().get(),
        notifCol.orderBy('createdAtMs', 'desc').offset(offset).limit(pageSize).get()
      ]);
      total = Number(totalAgg.data()?.count || 0);
      unreadCount = Number(unreadAgg.data()?.count || 0);
      items = pageSnap.docs.map((doc) => toNotificationResponse({ id: doc.id, ...doc.data() }));
    } else {
      // Non-admin (including demoted former admins) must never see private admin_* alerts
      const scanSnap = await notifCol.orderBy('createdAtMs', 'desc').limit(200).get();
      const filteredDocs = scanSnap.docs.filter((doc) => {
        const d = doc.data() || {};
        const cat = String(d.category || '');
        const typ = String(d.type || '');
        return !cat.startsWith('admin_') && !typ.startsWith('admin_') && d.workspaceModeRequired !== 'admin';
      });
      total = filteredDocs.length;
      unreadCount = filteredDocs.filter((d) => !d.data()?.read && !d.data()?.readAt).length;
      items = filteredDocs
        .slice(offset, offset + pageSize)
        .map((doc) => toNotificationResponse({ id: doc.id, ...doc.data() }));
    }

    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

    sendJson(res, 200, {
      items,
      unreadCount,
      pagination: {
        page,
        pageSize,
        total,
        totalPages
      }
    });
  });

  router.register('POST', '/api/notifications/{id}/read', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:notifications:write:${session.uid}`,
      maxAttempts: 60,
      windowSeconds: 60,
      message: 'Too many notification updates. Please wait briefly.'
    });

    const notificationId = validateCloudId(params.id, 'INVALID_NOTIFICATION_ID', 'Notification ID');
    const notifRef = db.doc(`users/${session.uid}/notifications/${notificationId}`);
    const nowIso = new Date().toISOString();

    const updated = await db.runTransaction(async (tx) => {
      const snap = await tx.get(notifRef);
      if (!snap.exists) {
        throw ApiError.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found.');
      }
      const data = snap.data();
      const isAdminAlert =
        String(data.category || '').startsWith('admin_') ||
        String(data.type || '').startsWith('admin_') ||
        data.workspaceModeRequired === 'admin';
      if (isAdminAlert && session.userDoc?.role !== 'admin') {
        throw ApiError.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found.');
      }
      if (data.read) {
        return { id: snap.id, ...data };
      }
      const next = {
        ...data,
        read: true,
        readAt: nowIso
      };
      tx.set(notifRef, { read: true, readAt: nowIso }, { merge: true });
      return { id: snap.id, ...next };
    });

    sendJson(res, 200, {
      notification: toNotificationResponse(updated)
    });
  });

  router.register('POST', '/api/notifications/read-all', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:notifications:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many notification updates. Please wait briefly.'
    });

    const notifCol = db.collection(`users/${session.uid}/notifications`);
    const nowIso = new Date().toISOString();
    let updatedCount = 0;
    let hasMore = false;

    for (let batchIdx = 0; batchIdx < READ_ALL_MAX_BATCHES_PER_REQUEST; batchIdx += 1) {
      const unreadSnap = await notifCol
        .where('read', '==', false)
        .limit(READ_ALL_BATCH_SIZE)
        .get();

      if (unreadSnap.empty) {
        hasMore = false;
        break;
      }

      const batch = db.batch();
      for (const doc of unreadSnap.docs) {
        batch.set(doc.ref, { read: true, readAt: nowIso }, { merge: true });
      }
      await batch.commit();
      updatedCount += unreadSnap.size;

      if (unreadSnap.size < READ_ALL_BATCH_SIZE) {
        hasMore = false;
        break;
      }
      hasMore = true;
    }

    sendJson(res, 200, {
      updatedCount,
      hasMore
    });
  });

  // ── Account-Scoped Notification Preferences (e.g. priceDrops) ───────────────
  router.register('GET', '/api/notifications/preferences', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const session = await requireVerified(req, res);
    const prefs = session.userDoc?.notificationPrefs || {};
    sendJson(res, 200, {
      preferences: {
        priceDrops: prefs.priceDrops !== false
      }
    });
  });

  router.register('PATCH', '/api/notifications/preferences', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:notifications:prefs:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 60,
      message: 'Too many preference updates. Please wait briefly.'
    });

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    if (typeof body.priceDrops !== 'boolean') {
      throw ApiError.badRequest('INVALID_PREFERENCE', "Field 'priceDrops' must be a boolean.");
    }

    const nextPrefs = {
      ...(session.userDoc?.notificationPrefs && typeof session.userDoc.notificationPrefs === 'object'
        ? session.userDoc.notificationPrefs
        : {}),
      priceDrops: body.priceDrops
    };

    await db.doc(`users/${session.uid}`).set(
      {
        notificationPrefs: nextPrefs,
        updatedAt: new Date().toISOString(),
        updatedAtMs: Date.now()
      },
      { merge: true }
    );

    sendJson(res, 200, {
      preferences: {
        priceDrops: nextPrefs.priceDrops !== false
      }
    });
  });
}
