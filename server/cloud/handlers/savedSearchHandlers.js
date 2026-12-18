/**
 * UniMart Cloud Mode — Persistent Account-Scoped Saved Searches (F2 Stage 5)
 *
 * Firestore structure: `users/{uid}/savedSearches/{searchId}`.
 * Guarantees:
 *   - Server-validated search/filter configuration (no executable or arbitrary unvalidated objects).
 *   - Bounded max 20 saved searches per account.
 *   - Canonical filterHash deduplication prevents saving duplicate identical configurations.
 *   - Strictly reusable search configurations (zero background alert monitoring or polling).
 */

import crypto from 'node:crypto';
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
import {
  validateCloudId,
  validateListingSearchQuery
} from '../listingValidators.js';
import { MAX_AUTH_BODY_BYTES } from '../config.js';

export const MAX_SAVED_SEARCHES_PER_USER = 20;
const MAX_SAVED_SEARCH_NAME_LENGTH = 80;

function normalizeSavedSearchFilters(body) {
  const pseudoParams = {
    q: typeof body.q === 'string' ? body.q : '',
    categoryId: typeof (body.categoryId ?? body.category) === 'string' ? (body.categoryId ?? body.category) : '',
    subcategoryId:
      typeof (body.subcategoryId ?? body.subcategory) === 'string' ? (body.subcategoryId ?? body.subcategory) : '',
    conditions: Array.isArray(body.conditions) ? body.conditions.join(',') : typeof body.condition === 'string' ? body.condition : '',
    minPrice: body.minPrice !== undefined && body.minPrice !== null ? String(body.minPrice) : '',
    maxPrice: body.maxPrice !== undefined && body.maxPrice !== null ? String(body.maxPrice) : '',
    meetupSpot: typeof (body.meetupSpot ?? body.meetup) === 'string' ? (body.meetupSpot ?? body.meetup) : '',
    sort: typeof body.sort === 'string' ? body.sort : 'default'
  };

  const validated = validateListingSearchQuery(pseudoParams);
  const canonical = {
    q: validated.q || '',
    categoryId: validated.categoryId || 'All',
    subcategoryId: validated.subcategoryId || null,
    conditions: [...validated.conditions].sort(),
    minPrice: validated.minPrice !== null ? validated.minPrice : null,
    maxPrice: validated.maxPrice !== null ? validated.maxPrice : null,
    meetupSpot: validated.meetupSpot || '',
    sort: validated.sort || 'newest'
  };

  const hasAnyCriteria =
    Boolean(canonical.q) ||
    canonical.categoryId !== 'All' ||
    Boolean(canonical.subcategoryId) ||
    canonical.conditions.length > 0 ||
    canonical.minPrice !== null ||
    canonical.maxPrice !== null ||
    Boolean(canonical.meetupSpot) ||
    (canonical.sort !== 'newest' && canonical.sort !== 'default');

  if (!hasAnyCriteria) {
    throw ApiError.badRequest(
      'EMPTY_SAVED_SEARCH',
      'Apply at least one search term, filter, or sort preference before saving.'
    );
  }

  const filterHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex')
    .slice(0, 24);

  return { canonical, filterHash };
}

function buildDefaultSearchName(filters) {
  const parts = [];
  if (filters.q) parts.push(`"${filters.q}"`);
  if (filters.categoryId && filters.categoryId !== 'All') parts.push(filters.categoryId);
  if (filters.minPrice !== null || filters.maxPrice !== null) {
    parts.push(`₹${filters.minPrice ?? 0}–₹${filters.maxPrice ?? '∞'}`);
  }
  if (filters.conditions.length > 0) parts.push(filters.conditions.join('/'));
  if (filters.meetupSpot) parts.push(filters.meetupSpot);
  if (parts.length === 0) parts.push(`Sorted (${filters.sort})`);
  return parts.join(' · ').slice(0, MAX_SAVED_SEARCH_NAME_LENGTH);
}

function toSavedSearchResponse(doc) {
  return {
    id: String(doc.id),
    name: doc.name || 'Saved Search',
    filters: doc.filters || {},
    filterHash: doc.filterHash || null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

export function registerCloudSavedSearchRoutes(router) {
  router.register('GET', '/api/saved-searches', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db } = getCloudAdmin();
    const session = await requireVerified(req, res);

    const snap = await db
      .collection(`users/${session.uid}/savedSearches`)
      .orderBy('createdAtMs', 'desc')
      .limit(MAX_SAVED_SEARCHES_PER_USER)
      .get();

    const items = snap.docs.map((d) => toSavedSearchResponse({ id: d.id, ...d.data() }));
    sendJson(res, 200, { items });
  });

  router.register('POST', '/api/saved-searches', async ({ req, res }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    await enforceDistributedRateLimit({
      db,
      key: `cloud:saved-searches:write:${session.uid}`,
      maxAttempts: 30,
      windowSeconds: 300,
      message: 'Too many saved-search updates. Please wait briefly.'
    });

    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const { canonical, filterHash } = normalizeSavedSearchFilters(body);

    const rawName = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
    if (rawName.length > MAX_SAVED_SEARCH_NAME_LENGTH) {
      throw ApiError.badRequest(
        'INVALID_SEARCH_NAME',
        `Saved search name cannot exceed ${MAX_SAVED_SEARCH_NAME_LENGTH} characters.`
      );
    }
    const name = rawName || buildDefaultSearchName(canonical);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const colRef = db.collection(`users/${session.uid}/savedSearches`);

    const created = await db.runTransaction(async (tx) => {
      const existingSnap = await tx.get(colRef.limit(MAX_SAVED_SEARCHES_PER_USER + 1));
      for (const doc of existingSnap.docs) {
        if (doc.data()?.filterHash === filterHash) {
          throw ApiError.conflict(
            'DUPLICATE_SAVED_SEARCH',
            'You already have a saved search with these exact filters.'
          );
        }
      }
      if (existingSnap.size >= MAX_SAVED_SEARCHES_PER_USER) {
        throw ApiError.conflict(
          'SAVED_SEARCH_LIMIT_REACHED',
          `You can save up to ${MAX_SAVED_SEARCHES_PER_USER} searches. Remove an older one first.`
        );
      }

      const newId = `ss_${crypto.randomBytes(8).toString('hex')}`;
      const doc = {
        id: newId,
        name,
        filters: canonical,
        filterHash,
        createdAt: nowIso,
        createdAtMs: nowMs,
        updatedAt: nowIso,
        updatedAtMs: nowMs
      };
      tx.set(colRef.doc(newId), doc);
      return doc;
    });

    sendJson(res, 201, {
      savedSearch: toSavedSearchResponse(created),
      message: `Saved search "${created.name}".`
    });
  });

  router.register('PATCH', '/api/saved-searches/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: true });
    const session = await requireVerified(req, res);

    const searchId = validateCloudId(params.id, 'INVALID_SAVED_SEARCH_ID', 'Saved Search ID');
    const body = await readJsonBody(req, MAX_AUTH_BODY_BYTES);
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > MAX_SAVED_SEARCH_NAME_LENGTH) {
      throw ApiError.badRequest(
        'INVALID_SEARCH_NAME',
        `Saved search name must be 1–${MAX_SAVED_SEARCH_NAME_LENGTH} characters.`
      );
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const ref = db.doc(`users/${session.uid}/savedSearches/${searchId}`);

    const updated = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw ApiError.notFound('SAVED_SEARCH_NOT_FOUND', 'Saved search not found.');
      }
      const next = { ...snap.data(), id: snap.id, name, updatedAt: nowIso, updatedAtMs: nowMs };
      tx.set(ref, { name, updatedAt: nowIso, updatedAtMs: nowMs }, { merge: true });
      return next;
    });

    sendJson(res, 200, { savedSearch: toSavedSearchResponse(updated) });
  });

  router.register('DELETE', '/api/saved-searches/{id}', async ({ req, res, params }) => {
    applyNoStoreHeaders(res);
    const { db, config } = getCloudAdmin();
    verifyCsrf(req, config, { requireJsonContentType: false });
    const session = await requireVerified(req, res);

    const searchId = validateCloudId(params.id, 'INVALID_SAVED_SEARCH_ID', 'Saved Search ID');
    const ref = db.doc(`users/${session.uid}/savedSearches/${searchId}`);
    const snap = await ref.get();
    if (!snap.exists) {
      throw ApiError.notFound('SAVED_SEARCH_NOT_FOUND', 'Saved search not found.');
    }
    await ref.delete();
    sendJson(res, 200, { deleted: true, id: searchId });
  });
}
