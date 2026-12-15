import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { getAccountKey } from '../lib/accountStorage.js';
import { apiRequest } from './httpClient.js';

const DEMO_SAVED_SEARCHES_PREFIX = 'unimart_demo_saved_searches_v1';
const MAX_SAVED_SEARCHES = 20;

function demoKey(user) {
  const acct = getAccountKey(user) || 'guest';
  return `${DEMO_SAVED_SEARCHES_PREFIX}_${acct}`;
}

function readDemoSearches(user) {
  try {
    const raw = localStorage.getItem(demoKey(user));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeDemoSearches(user, list) {
  try {
    localStorage.setItem(demoKey(user), JSON.stringify(list));
  } catch {
    // ignore storage errors
  }
}

function canonicalHash(filters) {
  return JSON.stringify({
    q: String(filters.q || '').trim(),
    categoryId: filters.categoryId || 'All',
    conditions: [...(filters.conditions || [])].sort(),
    minPrice: filters.minPrice !== '' && filters.minPrice != null ? Number(filters.minPrice) : null,
    maxPrice: filters.maxPrice !== '' && filters.maxPrice != null ? Number(filters.maxPrice) : null,
    meetupSpot: String(filters.meetupSpot || '').trim(),
    sort: filters.sort || 'default'
  });
}

export const savedSearchesApi = {
  async listSavedSearches(user, { signal } = {}) {
    if (!user?.id) return { items: [] };
    if (IS_DEMO_MODE) {
      return { items: readDemoSearches(user) };
    }
    return apiRequest('/api/saved-searches', { signal });
  },

  async createSavedSearch(user, payload) {
    if (IS_DEMO_MODE) {
      const existing = readDemoSearches(user);
      const hash = canonicalHash(payload);
      if (existing.some((s) => s.filterHash === hash)) {
        const err = new Error('You already have a saved search with these exact filters.');
        err.code = 'DUPLICATE_SAVED_SEARCH';
        throw err;
      }
      if (existing.length >= MAX_SAVED_SEARCHES) {
        const err = new Error(`You can save up to ${MAX_SAVED_SEARCHES} searches. Remove an older one first.`);
        err.code = 'SAVED_SEARCH_LIMIT_REACHED';
        throw err;
      }
      const nowIso = new Date().toISOString();
      const filters = {
        q: String(payload.q || '').trim(),
        categoryId: payload.categoryId || 'All',
        conditions: [...(payload.conditions || [])].sort(),
        minPrice: payload.minPrice !== '' && payload.minPrice != null ? Number(payload.minPrice) : null,
        maxPrice: payload.maxPrice !== '' && payload.maxPrice != null ? Number(payload.maxPrice) : null,
        meetupSpot: String(payload.meetupSpot || '').trim(),
        sort: payload.sort || 'default'
      };
      const defaultName =
        [
          filters.q ? `"${filters.q}"` : null,
          filters.categoryId !== 'All' ? filters.categoryId : null,
          filters.minPrice != null || filters.maxPrice != null
            ? `₹${filters.minPrice ?? 0}–₹${filters.maxPrice ?? '∞'}`
            : null
        ]
          .filter(Boolean)
          .join(' · ') || `Sorted (${filters.sort})`;
      const item = {
        id: `ss_demo_${Date.now()}`,
        name: String(payload.name || '').trim() || defaultName,
        filters,
        filterHash: hash,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      writeDemoSearches(user, [item, ...existing]);
      return { savedSearch: item, message: `Saved search "${item.name}".` };
    }

    return apiRequest('/api/saved-searches', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  },

  async renameSavedSearch(user, searchId, name) {
    if (IS_DEMO_MODE) {
      const list = readDemoSearches(user);
      const next = list.map((s) =>
        String(s.id) === String(searchId) ? { ...s, name: String(name || '').trim(), updatedAt: new Date().toISOString() } : s
      );
      writeDemoSearches(user, next);
      return { savedSearch: next.find((s) => String(s.id) === String(searchId)) };
    }
    return apiRequest(`/api/saved-searches/${encodeURIComponent(searchId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name })
    });
  },

  async deleteSavedSearch(user, searchId) {
    if (IS_DEMO_MODE) {
      const list = readDemoSearches(user);
      writeDemoSearches(user, list.filter((s) => String(s.id) !== String(searchId)));
      return { deleted: true };
    }
    return apiRequest(`/api/saved-searches/${encodeURIComponent(searchId)}`, {
      method: 'DELETE'
    });
  }
};

export default savedSearchesApi;
