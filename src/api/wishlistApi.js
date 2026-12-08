// src/api/wishlistApi.js
/**
 * UNIMART Wishlist API (Fake REST API layer)
 * 
 * Interacts with wishlist table: wishlist(user_id, listing_id, created_at)
 * Enforces rule: Guests cannot wishlist items (requires authenticated Chitkara account).
 */

import { getTable, setTable, delay } from './db.js';
import { listingsApi } from './listingsApi.js';
import { IS_DEMO_MODE } from '../lib/demoMode.js';

function scopeWishlistUserId(userId) {
  if (userId === undefined || userId === null || userId === '') return null;
  return IS_DEMO_MODE ? String(userId) : `backend_${String(userId)}`;
}

export const wishlistApi = {
  /**
   * Retrieve all wishlist items for a given user
   */
  async getWishlist(userId) {
    await delay(250);
    if (!IS_DEMO_MODE) {
      return { data: [], listingIds: [] };
    }
    const scopedId = scopeWishlistUserId(userId);
    if (!scopedId) {
      throw new Error('Please log in with your Chitkara account to view your wishlist.');
    }

    const wishlistTable = getTable('wishlist') || [];
    const userWishlist = wishlistTable.filter((w) => String(w.user_id) === scopedId);

    // Fetch listing details for each wishlisted item
    const listingsRes = await listingsApi.getListings();
    const allListings = listingsRes.data || [];

    const items = userWishlist
      .map((w) => allListings.find((l) => Number(l.id) === Number(w.listing_id)))
      .filter(Boolean);

    return {
      data: items,
      listingIds: userWishlist.map((w) => Number(w.listing_id))
    };
  },

  /**
   * Add a listing to user's wishlist
   */
  async addToWishlist(userId, listingId) {
    await delay(200);
    if (!IS_DEMO_MODE) {
      throw new Error(
        'Saved items persistence requires M4 backend integration. Switch to Demo Mode (--mode demo) to preview local wishlists.'
      );
    }
    const scopedId = scopeWishlistUserId(userId);
    if (!scopedId) {
      throw new Error('Please log in with your Chitkara account to save items.');
    }

    const wishlistTable = getTable('wishlist') || [];
    const exists = wishlistTable.some(
      (w) => String(w.user_id) === scopedId && Number(w.listing_id) === Number(listingId)
    );

    if (!exists) {
      wishlistTable.push({
        user_id: scopedId,
        listing_id: Number(listingId),
        created_at: new Date().toISOString()
      });
      setTable('wishlist', wishlistTable);
    }

    return { success: true, message: 'Added to wishlist!' };
  },

  /**
   * Remove a listing from user's wishlist
   */
  async removeFromWishlist(userId, listingId) {
    await delay(200);
    if (!IS_DEMO_MODE) {
      throw new Error(
        'Saved items persistence requires M4 backend integration. Switch to Demo Mode (--mode demo) to preview local wishlists.'
      );
    }
    const scopedId = scopeWishlistUserId(userId);
    if (!scopedId) {
      throw new Error('Authentication required.');
    }

    let wishlistTable = getTable('wishlist') || [];
    wishlistTable = wishlistTable.filter(
      (w) => !(String(w.user_id) === scopedId && Number(w.listing_id) === Number(listingId))
    );
    setTable('wishlist', wishlistTable);

    return { success: true, message: 'Removed from wishlist.' };
  },

  async toggleWishlist(userId, listingId) {
    const scopedId = scopeWishlistUserId(userId);
    if (!scopedId) {
      throw new Error('Please log in with your Chitkara account to save items.');
    }
    const wishlistTable = getTable('wishlist') || [];
    const exists = wishlistTable.some(
      (w) => String(w.user_id) === scopedId && Number(w.listing_id) === Number(listingId)
    );
    if (exists) {
      return wishlistApi.removeFromWishlist(userId, listingId);
    }
    return wishlistApi.addToWishlist(userId, listingId);
  }
};

export default wishlistApi;
