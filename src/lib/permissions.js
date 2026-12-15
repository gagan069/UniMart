/**
 * Permissions helper library for UNIMART
 * Centralizes role-based access control (RBAC) across the platform.
 */

export function isAdmin(user) {
  return Boolean(user && user.role === 'admin');
}

export function canUseDualMode(user) {
  return Boolean(
    isAdmin(user) &&
      (user.canUseStudentMode === true || user.can_use_student_mode === true)
  );
}

export function isStudent(user) {
  return Boolean(user && user.role === 'student');
}

export function isGuest(user) {
  return !user;
}

export function isListingOwner(user, listing) {
  if (!user || !listing) return false;
  const sellerId = listing.seller_id ?? listing.sellerId;
  if (
    sellerId === undefined ||
    sellerId === null ||
    user.id === undefined ||
    user.id === null
  ) {
    return false;
  }
  return String(sellerId) === String(user.id);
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
  return isListingOwner(user, listing);
}
