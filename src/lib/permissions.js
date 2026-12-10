/**
 * Permissions helper library for UNIMART
 * Centralizes role-based access control (RBAC) across the platform.
 */

import { IS_DEMO_MODE } from './demoMode.js';

export function isAdmin(user) {
  return Boolean(user && user.role === 'admin');
}

export function isStudent(user) {
  return Boolean(user && user.role === 'student');
}

export function isGuest(user) {
  return !user;
}

/**
 * Checks if the current user can manage (edit, mark sold, or delete) a listing.
 * - Admin: can manage ANY listing.
 * - Student: can manage ONLY their own listings.
 * - Guest: cannot manage any listing.
 */
export function canManageListing(user, listing) {
  if (!user || !listing) return false;
  if (isAdmin(user)) return true;
  if (!IS_DEMO_MODE) {
    return Boolean(
      listing.seller_id !== undefined &&
      listing.seller_id !== null &&
      user.id !== undefined &&
      user.id !== null &&
      String(listing.seller_id) === String(user.id)
    );
  }
  return Boolean(listing.seller_id && user.id && String(listing.seller_id) === String(user.id));
}
