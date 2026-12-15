import { createSelector } from '@reduxjs/toolkit';

/**
 * UNIMART Redux Selectors
 * Centralized memoized selectors implementing platform visibility and filtering rules.
 */

export const selectAllListings = (state) => state.listings.items;
export const selectListingsStatus = (state) => state.listings.status;
export const selectListingsError = (state) => state.listings.error;

/**
 * All pending listings waiting for admin review
 */
export const selectPendingListings = createSelector(
  [selectAllListings],
  (items) => items.filter((item) => item.status === 'pending')
);

/**
 * Single listing by ID
 */
export const selectListingById = (id) => (state) =>
  state.listings.items.find((item) => String(item.id) === String(id));

const myListingsSelectorCache = new Map();

/**
 * Listings owned by a specific student (memoized per userId)
 */
export const selectMyListings = (userId) => {
  const key = userId ? String(userId) : '__guest__';
  if (!myListingsSelectorCache.has(key)) {
    if (myListingsSelectorCache.size >= 16) myListingsSelectorCache.clear();
    myListingsSelectorCache.set(
      key,
      createSelector([selectAllListings], (items) => {
        if (!userId) return [];
        const targetId = String(userId);
        return items.filter((item) => item.seller_id !== undefined && item.seller_id !== null && String(item.seller_id) === targetId);
      })
    );
  }
  return myListingsSelectorCache.get(key);
};

const visibleListingsSelectorCache = new Map();

/**
 * Public catalog visibility rule (memoized per user identity + role):
 * - Admin sees all listings (including pending, rejected, sold).
 * - Guests see only approved & reserved listings.
 * - Logged-in students see:
 *     1. All their own listings (with pending/rejected/sold status).
 *     2. Approved & reserved listings from other students.
 */
export const selectVisibleListings = (user, { studentMode = false } = {}) => {
  const userId = user?.id || null;
  const userRole = user?.role || null;
  const effectiveRole = userRole === 'admin' && studentMode ? 'student' : userRole;
  const cacheKey = `${userId || 'guest'}:${effectiveRole || 'none'}`;

  if (!visibleListingsSelectorCache.has(cacheKey)) {
    if (visibleListingsSelectorCache.size >= 16) visibleListingsSelectorCache.clear();
    visibleListingsSelectorCache.set(
      cacheKey,
      createSelector([selectAllListings], (items) => {
        if (effectiveRole === 'admin') {
          return [...items];
        }
        if (!userId) {
          return items.filter(
            (item) => item.status === 'approved' || item.status === 'reserved'
          );
        }
        return items.filter((item) => {
          // Sold items leave the public catalog but stay in My Listings
          if (item.status === 'sold') return false;
          // Owner sees all their own pending/approved/rejected listings
          if (item.seller_id !== undefined && item.seller_id !== null && String(item.seller_id) === String(userId)) {
            return true;
          }
          // For other sellers, only show approved or reserved
          return item.status === 'approved' || item.status === 'reserved';
        });
      })
    );
  }

  return visibleListingsSelectorCache.get(cacheKey);
};

/**
 * Wishlist selectors
 */
export const selectWishlistItems = (state) => state.wishlist.items;
export const selectWishlistEntries = (state) => state.wishlist.entries || [];
export const selectWishlistStatus = (state) => state.wishlist.status;
const EMPTY_PENDING_IDS = [];
export const selectWishlistPendingIds = (state) => state.wishlist.pendingToggleIds || EMPTY_PENDING_IDS;
export const selectWishlistCount = (state) => state.wishlist.items.length;
export const selectIsWishlisted = (id) => (state) =>
  id !== undefined &&
  id !== null &&
  state.wishlist.items.some((item) =>
    String(typeof item === 'object' ? item.id : item) === String(id)
  );
