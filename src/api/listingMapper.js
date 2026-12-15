import { categories } from '../lib/categories.js';

/**
 * Normalizes backend ListingRecord / PendingEditRecord JSON responses into consistent
 * UI listing objects while keeping BIGINT IDs stringified cleanly and integer versions intact.
 */
export function normalizeBackendListing(raw) {
  if (!raw || typeof raw !== 'object') return null;

  if (raw.unavailable) {
    const rawId = raw.id ?? raw.listingId;
    return {
      id: rawId != null ? String(rawId) : null,
      listingId: rawId != null ? String(rawId) : null,
      unavailable: true,
      status: raw.status || 'unavailable',
      savedAt: raw.savedAt || null
    };
  }

  const catObj = categories.find((c) => c.id === raw.category_id);
  const subcatObj = catObj?.subcategories?.find((s) => s.id === raw.subcategory_id);

  const photoMeta = Array.isArray(raw.photoMeta)
    ? raw.photoMeta.map((p) => (p && typeof p === 'object' ? { ...p, id: p.id != null ? String(p.id) : null } : p))
    : [];
  const photos = Array.isArray(raw.photos)
    ? raw.photos.filter(Boolean)
    : photoMeta.map((p) => p?.url).filter(Boolean);

  const firstThumb = photoMeta[0]?.thumbUrl || photoMeta[0]?.thumbnailUrl || raw.thumb || photos[0] || null;
  const priceNum = raw.price != null ? Number(raw.price) : 0;
  const origPriceNum = raw.origPrice != null
    ? Number(raw.origPrice)
    : (raw.original_price != null ? Number(raw.original_price) : null);

  let normalizedPendingEdit = null;
  if (raw.pendingEdit && typeof raw.pendingEdit === 'object') {
    const pe = raw.pendingEdit;
    const pePhotoMeta = Array.isArray(pe.photoMeta)
      ? pe.photoMeta.map((p) => (p && typeof p === 'object' ? { ...p, id: p.id != null ? String(p.id) : null } : p))
      : [];
    const pePhotos = Array.isArray(pe.photos)
      ? pe.photos.filter(Boolean)
      : pePhotoMeta.map((p) => p?.url).filter(Boolean);
    normalizedPendingEdit = {
      ...pe,
      id: pe.id != null ? String(pe.id) : null,
      listingId: pe.listingId != null ? String(pe.listingId) : (raw.id != null ? String(raw.id) : null),
      proposalVersion: pe.proposalVersion != null ? Number(pe.proposalVersion) : null,
      baseListingVersion: pe.baseListingVersion != null ? Number(pe.baseListingVersion) : null,
      photos: pePhotos,
      photoMeta: pePhotoMeta
    };
  }

  const status = raw.status || 'approved';
  const badge = status === 'pending'
    ? 'Waiting for Approval'
    : status === 'sold'
    ? 'Sold'
    : status === 'rejected'
    ? 'Rejected'
    : 'Verified';

  return {
    ...raw,
    id: raw.id != null ? String(raw.id) : null,
    seller_id: raw.seller_id != null ? String(raw.seller_id) : null,
    seller: raw.seller || raw.seller_name || 'Campus Member',
    seller_name: raw.seller_name || raw.seller || 'Campus Member',
    seller_department: raw.seller_department || null,
    category: raw.category || catObj?.name || 'General',
    subcategory: raw.subcategory || subcatObj?.name || null,
    condition: raw.condition || raw.item_condition || 'Good',
    item_condition: raw.item_condition || raw.condition || 'Good',
    price: Number.isFinite(priceNum) ? priceNum : 0,
    origPrice: origPriceNum !== null && Number.isFinite(origPriceNum) ? origPriceNum : null,
    original_price: origPriceNum !== null && Number.isFinite(origPriceNum) ? origPriceNum : null,
    meetupSpot: raw.meetupSpot || raw.meetup_spot || raw.notes || 'Library Entrance',
    meetup_spot: raw.meetup_spot || raw.meetupSpot || raw.notes || 'Library Entrance',
    notes: raw.notes || raw.meetupSpot || raw.meetup_spot || 'Library Entrance',
    hasNotes: Boolean(raw.hasNotes ?? raw.has_notes),
    has_notes: Boolean(raw.has_notes ?? raw.hasNotes),
    status,
    version: raw.version != null ? Number(raw.version) : 1,
    proposalVersion: raw.proposalVersion != null
      ? Number(raw.proposalVersion)
      : (normalizedPendingEdit?.proposalVersion ?? null),
    badge,
    image: raw.image || photos[0] || null,
    thumb: firstThumb,
    photos,
    photoMeta,
    hasPendingEdit: Boolean(raw.hasPendingEdit ?? normalizedPendingEdit),
    pendingEdit: normalizedPendingEdit,
    unavailable: false
  };
}

export function normalizeBackendNotification(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = raw.type || 'notification';
  const category = raw.category || (String(type).startsWith('admin_') ? 'admin_moderation' : 'moderation');
  let icon = 'notifications';
  if (type === 'listing_approved' || type === 'pending_edit_approved') icon = 'verified';
  else if (type === 'listing_rejected' || type === 'pending_edit_rejected') icon = 'cancel';
  else if (type === 'listing_removed') icon = 'delete';
  else if (type === 'admin_new_listing' || type === 'admin_pending_edit' || type === 'admin_listing_resubmitted') icon = 'pending_actions';
  else if (type === 'admin_listing_report' || type === 'admin_seller_report' || category === 'admin_report') icon = 'flag';
  else if (type === 'admin_feedback' || category === 'admin_feedback') icon = 'rate_review';
  else if (type === 'price_drop' || category === 'price_drop') icon = 'trending_down';

  const listingId = raw.listingId != null ? String(raw.listingId) : null;
  const reportId = raw.reportId != null ? String(raw.reportId) : null;
  const feedbackId = raw.feedbackId != null ? String(raw.feedbackId) : null;
  const linkTo = raw.linkTo !== undefined
    ? raw.linkTo
    : (listingId && type !== 'listing_removed' ? `/listing/${encodeURIComponent(listingId)}` : null);

  return {
    id: raw.id != null ? String(raw.id) : null,
    category,
    type,
    title: raw.title || 'Moderation Update',
    desc: raw.desc || raw.message || '',
    message: raw.message || raw.desc || '',
    icon,
    listingId,
    reportId,
    feedbackId,
    linkTo,
    workspaceModeRequired: raw.workspaceModeRequired || (String(category).startsWith('admin_') ? 'admin' : null),
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : null,
    read: Boolean(raw.read || raw.read_at),
    createdAt: raw.createdAt || raw.created_at || new Date().toISOString()
  };
}
