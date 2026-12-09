import { IS_DEMO_MODE } from '../lib/demoMode.js';
import { getTable, setTable, delay } from './db.js';
import { apiRequest } from './httpClient.js';
import { normalizeBackendListing } from './listingMapper.js';

function scopeWishlistUserId(userId) {
  if (userId === undefined || userId === null || userId === '') return null;
  const base = String(userId);
  return IS_DEMO_MODE ? base : `backend_${base}`;
}

function loadDemoWishlist(userId) {
  const scopedId = scopeWishlistUserId(userId);
  if (!scopedId) return [];
  const table = getTable('wishlist') || [];
  return table
    .filter((w) => String(w.user_id) === scopedId)
    .map((w) => String(w.listing_id));
}

function saveDemoWishlist(userId, ids) {
  const scopedId = scopeWishlistUserId(userId);
  if (!scopedId) return;
  const existing = (getTable('wishlist') || []).filter((w) => String(w.user_id) !== scopedId);
  const now = new Date().toISOString();
  const nextEntries = [...new Set(ids.map(String))].map((id) => ({
    user_id: scopedId,
    listing_id: Number.isFinite(Number(id)) ? Number(id) : id,
    created_at: now
  }));
  setTable('wishlist', [...existing, ...nextEntries]);
}

export const wishlistApi = {
  async getWishlist(userId, { signal } = {}) {
    if (!userId) return { items: [], listingIds: [] };
    if (IS_DEMO_MODE) {
      await delay(100);
      const ids = loadDemoWishlist(userId);
      return { items: [], listingIds: ids };
    }

    const res = await apiRequest('/api/wishlist', { signal });
    const items = Array.isArray(res.items)
      ? res.items.map(normalizeBackendListing).filter(Boolean)
      : [];
    const listingIds = Array.isArray(res.listingIds)
      ? res.listingIds.map(String)
      : items.map((item) => String(item.id));
    return { items, listingIds };
  },

  async saveToWishlist(userId, listingId) {
    if (!userId) throw new Error('Authentication required.');
    const strId = String(listingId);
    if (IS_DEMO_MODE) {
      await delay(100);
      const current = loadDemoWishlist(userId);
      if (!current.includes(strId)) {
        saveDemoWishlist(userId, [...current, strId]);
      }
      return { saved: true, listingId: strId, message: 'Added to saved items.' };
    }

    const res = await apiRequest(`/api/wishlist/${encodeURIComponent(strId)}`, {
      method: 'PUT'
    });
    return {
      saved: true,
      listingId: strId,
      listing: res.listing ? normalizeBackendListing(res.listing) : null,
      message: 'Added to saved items.'
    };
  },

  async removeFromWishlist(userId, listingId) {
    if (!userId) throw new Error('Authentication required.');
    const strId = String(listingId);
    if (IS_DEMO_MODE) {
      await delay(100);
      const updated = loadDemoWishlist(userId).filter((id) => String(id) !== strId);
      saveDemoWishlist(userId, updated);
      return { saved: false, listingId: strId, message: 'Removed from saved items.' };
    }

    await apiRequest(`/api/wishlist/${encodeURIComponent(strId)}`, {
      method: 'DELETE'
    });
    return { saved: false, listingId: strId, message: 'Removed from saved items.' };
  },

  async toggleWishlist(userId, listingId, currentlySaved = null) {
    if (!userId) throw new Error('Authentication required.');
    const strId = String(listingId);
    if (IS_DEMO_MODE) {
      const current = loadDemoWishlist(userId);
      const exists = currentlySaved !== null ? currentlySaved : current.includes(strId);
      return exists ? wishlistApi.removeFromWishlist(userId, strId) : wishlistApi.saveToWishlist(userId, strId);
    }

    if (currentlySaved === true) {
      return wishlistApi.removeFromWishlist(userId, strId);
    }
    return wishlistApi.saveToWishlist(userId, strId);
  }
};

export default wishlistApi;
