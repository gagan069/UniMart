/**
 * UniMart Cloud Mode — Marketplace Validators, Lifecycle Policy & Response Projectors
 *
 * Strict parity with ListingValidator.java, ListingLifecyclePolicy.java, ListingRecord.java,
 * PendingEditRecord.java, and NotificationRecord.java — while keeping all Firestore document IDs
 * and Firebase UIDs strictly string-safe (never coerced via Number()).
 */

import { ApiError } from './httpUtils.js';
import {
  categoryNameOrDefault,
  findCategory,
  normalizeCondition,
  normalizeSort,
  subcategoryNameOrNull
} from './listingCatalog.js';

export const TITLE_MIN_LENGTH = 2;
export const TITLE_MAX_LENGTH = 80;
export const DESCRIPTION_MIN_LENGTH = 20;
export const DESCRIPTION_MAX_LENGTH = 1000;
export const MEETUP_MIN_LENGTH = 2;
export const MEETUP_MAX_LENGTH = 100;
export const MAX_SEARCH_QUERY_LENGTH = 120;
export const MAX_SEARCH_TERMS = 8;
export const MIN_PRICE = 1;
export const MAX_SELL_PRICE = 100_000;
export const MAX_ORIGINAL_PRICE = 200_000;
export const MAX_PHOTOS_PER_LISTING = 4;
export const DEFAULT_PAGE = 1;
export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 50;

const CONTAINS_LETTER = /\p{L}/u;
const ALPHANUMERIC_GLOBAL = /[\p{L}\p{Nd}]/gu;
const SAFE_FIRESTORE_ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

export function validateCloudId(rawId, code = 'INVALID_ID', label = 'Identifier') {
  if (rawId === undefined || rawId === null) {
    throw ApiError.badRequest(code, `${label} is required.`);
  }
  const trimmed = String(rawId).trim();
  if (!SAFE_FIRESTORE_ID_REGEX.test(trimmed)) {
    throw ApiError.badRequest(code, `${label} format is invalid.`);
  }
  return trimmed;
}

export function validatePositiveVersion(rawVersion, fieldName = 'version', code = 'INVALID_VERSION') {
  if (rawVersion === undefined || rawVersion === null || String(rawVersion).trim() === '') {
    throw ApiError.badRequest(code, `${fieldName} must be a positive integer.`);
  }
  const num = Number(rawVersion);
  if (!Number.isInteger(num) || num < 1) {
    throw ApiError.badRequest(code, `${fieldName} must be a positive integer.`);
  }
  return num;
}

export function validateTitle(rawTitle) {
  if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
    throw ApiError.badRequest('INVALID_TITLE', 'Listing title is required.');
  }
  const title = rawTitle.trim().replace(/\s+/g, ' ');
  if (title.length < TITLE_MIN_LENGTH || title.length > TITLE_MAX_LENGTH) {
    throw ApiError.badRequest(
      'INVALID_TITLE',
      `Listing title must be between ${TITLE_MIN_LENGTH} and ${TITLE_MAX_LENGTH} characters.`
    );
  }
  const alnumMatches = title.match(ALPHANUMERIC_GLOBAL) || [];
  if (alnumMatches.length < 2 || !CONTAINS_LETTER.test(title)) {
    throw ApiError.badRequest(
      'INVALID_TITLE',
      'Listing title must contain meaningful product text (at least one letter and two alphanumeric characters).'
    );
  }
  return title;
}

export function validateDescription(rawDescription) {
  if (typeof rawDescription !== 'string' || !rawDescription.trim()) {
    throw ApiError.badRequest('INVALID_DESCRIPTION', 'Listing description is required.');
  }
  const description = rawDescription.trim();
  if (description.length < DESCRIPTION_MIN_LENGTH || description.length > DESCRIPTION_MAX_LENGTH) {
    throw ApiError.badRequest(
      'INVALID_DESCRIPTION',
      `Description must be between ${DESCRIPTION_MIN_LENGTH} and ${DESCRIPTION_MAX_LENGTH} characters.`
    );
  }
  if (!CONTAINS_LETTER.test(description)) {
    throw ApiError.badRequest('INVALID_DESCRIPTION', 'Description must contain readable text.');
  }
  return description;
}

export function validateCategoryId(rawCategoryId) {
  if (typeof rawCategoryId !== 'string' || !rawCategoryId.trim()) {
    throw ApiError.badRequest('INVALID_CATEGORY', 'Category is required.');
  }
  const cat = findCategory(rawCategoryId);
  if (!cat) {
    throw ApiError.badRequest('INVALID_CATEGORY', 'Unknown marketplace category.');
  }
  return cat.id;
}

export function validateSubcategoryId(categoryId, rawSubcategoryId) {
  if (rawSubcategoryId === undefined || rawSubcategoryId === null || String(rawSubcategoryId).trim() === '') {
    return null;
  }
  const normalized = String(rawSubcategoryId).trim().toLowerCase();
  const cat = findCategory(categoryId);
  if (!cat) {
    throw ApiError.badRequest('INVALID_CATEGORY', 'Unknown marketplace category.');
  }
  if (!Object.prototype.hasOwnProperty.call(cat.subcategories, normalized)) {
    throw ApiError.badRequest('INVALID_SUBCATEGORY', 'Subcategory does not belong to selected category.');
  }
  return normalized;
}

export function validateCondition(rawCondition) {
  if (typeof rawCondition !== 'string' || !rawCondition.trim()) {
    throw ApiError.badRequest('INVALID_CONDITION', 'Item condition is required.');
  }
  const normalized = normalizeCondition(rawCondition);
  if (!normalized) {
    throw ApiError.badRequest('INVALID_CONDITION', 'Unsupported item condition.');
  }
  return normalized;
}

export function parseWholeRupeeMoney(rawValue, fieldName, errorCode) {
  if (rawValue === undefined || rawValue === null) {
    return null;
  }
  let str;
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue)) {
      throw ApiError.badRequest(errorCode, `${fieldName} must be a finite number.`);
    }
    str = String(rawValue);
  } else if (typeof rawValue === 'string') {
    str = rawValue.trim();
    if (!str) return null;
    if (/^(nan|infinity|-infinity)$/i.test(str)) {
      throw ApiError.badRequest(errorCode, `${fieldName} must be a finite number.`);
    }
  } else {
    throw ApiError.badRequest(errorCode, `${fieldName} must be a valid numeric amount.`);
  }

  if (!/^-?\d+(\.\d+)?$/.test(str)) {
    throw ApiError.badRequest(errorCode, `${fieldName} must be a valid numeric amount.`);
  }
  const num = Number(str);
  if (!Number.isFinite(num)) {
    throw ApiError.badRequest(errorCode, `${fieldName} must be a finite number.`);
  }
  if (!Number.isInteger(num)) {
    throw ApiError.badRequest(
      errorCode,
      `${fieldName} must be a whole rupee amount (fractional paise are not supported).`
    );
  }
  return num;
}

export function validateSellPrice(rawPrice) {
  const price = parseWholeRupeeMoney(rawPrice, 'Selling price', 'INVALID_PRICE');
  if (price === null) {
    throw ApiError.badRequest('INVALID_PRICE', 'Selling price is required.');
  }
  if (price < MIN_PRICE || price > MAX_SELL_PRICE) {
    throw ApiError.badRequest('INVALID_PRICE', 'Selling price must be between ₹1 and ₹1,00,000.');
  }
  return price;
}

export function validateOriginalPrice(rawOriginalPrice, sellPrice) {
  const original = parseWholeRupeeMoney(rawOriginalPrice, 'Original price', 'INVALID_ORIGINAL_PRICE');
  if (original === null) {
    return null;
  }
  if (original <= 0 || original > MAX_ORIGINAL_PRICE) {
    throw ApiError.badRequest(
      'INVALID_ORIGINAL_PRICE',
      'Original MRP must be greater than ₹0 and cannot exceed ₹2,00,000.'
    );
  }
  if (original <= sellPrice) {
    throw ApiError.badRequest(
      'INVALID_ORIGINAL_PRICE',
      'Original MRP must be greater than your selling price.'
    );
  }
  return original;
}

export function validateMeetupSpot(rawMeetupSpot) {
  if (typeof rawMeetupSpot !== 'string' || !rawMeetupSpot.trim()) {
    throw ApiError.badRequest('INVALID_MEETUP_SPOT', 'Meetup spot is required.');
  }
  const spot = rawMeetupSpot.trim().replace(/\s+/g, ' ');
  if (spot.length < MEETUP_MIN_LENGTH || spot.length > MEETUP_MAX_LENGTH) {
    throw ApiError.badRequest(
      'INVALID_MEETUP_SPOT',
      `Meetup spot must be between ${MEETUP_MIN_LENGTH} and ${MEETUP_MAX_LENGTH} characters.`
    );
  }
  if (!CONTAINS_LETTER.test(spot)) {
    throw ApiError.badRequest('INVALID_MEETUP_SPOT', 'Meetup spot must contain valid location text.');
  }
  return spot;
}

export function validateModerationReason(rawReason, fieldLabel = 'Reason') {
  if (typeof rawReason !== 'string' || !rawReason.trim()) {
    throw ApiError.badRequest('INVALID_REASON', `${fieldLabel} is required.`);
  }
  const cleaned = rawReason.trim().replace(/\s+/g, ' ');
  if (cleaned.length < 5 || cleaned.length > 500) {
    throw ApiError.badRequest('INVALID_REASON', `${fieldLabel} must be between 5 and 500 characters.`);
  }
  if (!CONTAINS_LETTER.test(cleaned)) {
    throw ApiError.badRequest('INVALID_REASON', `${fieldLabel} must contain readable text.`);
  }
  return cleaned;
}

export function validateFullListingInput({
  title,
  description,
  categoryId,
  subcategoryId,
  condition,
  price,
  originalPrice,
  meetupSpot,
  hasNotes
}) {
  const validTitle = validateTitle(title);
  const validDescription = validateDescription(description);
  const validCategoryId = validateCategoryId(categoryId);
  const validSubcategoryId = validateSubcategoryId(validCategoryId, subcategoryId);
  const validCondition = validateCondition(condition);
  const validPrice = validateSellPrice(price);
  const validOriginalPrice = validateOriginalPrice(originalPrice, validPrice);
  const validMeetupSpot = validateMeetupSpot(meetupSpot);
  const effectiveHasNotes = validCategoryId === 'books-notes' && Boolean(hasNotes);
  const savings = validOriginalPrice !== null && validOriginalPrice > validPrice
    ? validOriginalPrice - validPrice
    : 0;

  return {
    title: validTitle,
    description: validDescription,
    categoryId: validCategoryId,
    subcategoryId: validSubcategoryId,
    condition: validCondition,
    price: validPrice,
    originalPrice: validOriginalPrice,
    savings,
    meetupSpot: validMeetupSpot,
    meetupSpotLower: validMeetupSpot.toLowerCase(),
    hasNotes: effectiveHasNotes
  };
}

function parsePositiveIntParam(raw, fallback, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return fallback;
  }
  if (!/^\d+$/.test(String(raw).trim())) {
    throw ApiError.badRequest('INVALID_PAGINATION', `${fieldName} must be a valid positive integer.`);
  }
  const value = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(value) || value < 1) {
    throw ApiError.badRequest('INVALID_PAGINATION', `${fieldName} must be at least 1.`);
  }
  return value;
}

function parseFilterPriceParam(raw, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const value = parseWholeRupeeMoney(raw, fieldName, 'INVALID_PRICE_FILTER');
  if (value < 0 || value > MAX_ORIGINAL_PRICE) {
    throw ApiError.badRequest('INVALID_PRICE_FILTER', `${fieldName} is out of valid range.`);
  }
  return value;
}

export function validateListingSearchQuery(searchParams) {
  const getParam = (k) => {
    const v = searchParams?.get ? searchParams.get(k) : searchParams?.[k];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };

  const rawQ = getParam('q') || getParam('search');
  let terms = [];
  if (rawQ) {
    let normalized = rawQ.replace(/\s+/g, ' ').trim();
    if (normalized.length > MAX_SEARCH_QUERY_LENGTH) {
      normalized = normalized.slice(0, MAX_SEARCH_QUERY_LENGTH);
    }
    if (normalized) {
      terms = [...new Set(normalized.toLowerCase().split(' ').filter(Boolean))].slice(0, MAX_SEARCH_TERMS);
    }
  }

  const rawCategory = getParam('category') || getParam('categoryId') || getParam('category_id');
  let categoryId = null;
  if (rawCategory && rawCategory.toLowerCase() !== 'all') {
    categoryId = validateCategoryId(rawCategory);
  }

  const rawSubcategory = getParam('subcategory') || getParam('subcategoryId') || getParam('subcategory_id');
  let subcategoryId = null;
  if (rawSubcategory && rawSubcategory.toLowerCase() !== 'all') {
    if (categoryId) {
      subcategoryId = validateSubcategoryId(categoryId, rawSubcategory);
    } else {
      subcategoryId = rawSubcategory.trim().toLowerCase();
    }
  }

  // Support repeated `?condition=Good&condition=Fair` AND comma-separated `?condition=Good,Fair`
  const conditionValues = [];
  if (searchParams?.getAll) {
    for (const alias of ['condition', 'conditions']) {
      for (const entry of searchParams.getAll(alias)) {
        if (entry && entry.trim()) conditionValues.push(entry);
      }
    }
  } else {
    for (const alias of ['condition', 'conditions']) {
      if (searchParams?.[alias]) conditionValues.push(String(searchParams[alias]));
    }
  }
  const conditionSet = new Set();
  for (const rawPart of conditionValues) {
    for (const piece of rawPart.split(',')) {
      if (!piece.trim()) continue;
      conditionSet.add(validateCondition(piece));
    }
  }
  const conditions = Array.from(conditionSet);

  const minPrice = parseFilterPriceParam(getParam('minPrice'), 'minPrice');
  const maxPrice = parseFilterPriceParam(getParam('maxPrice'), 'maxPrice');
  if (minPrice !== null && maxPrice !== null && minPrice > maxPrice) {
    throw ApiError.badRequest('INVALID_PRICE_RANGE', 'minPrice cannot exceed maxPrice.');
  }

  const meetupSpot = getParam('meetupSpot') || getParam('meetup_spot');
  if (meetupSpot && meetupSpot.length > MEETUP_MAX_LENGTH) {
    throw ApiError.badRequest('INVALID_MEETUP_SPOT', 'meetupSpot filter is too long.');
  }

  const sort = normalizeSort(getParam('sort'));
  if (!sort) {
    throw ApiError.badRequest('INVALID_SORT', 'Unsupported sort option.');
  }

  const rawSellerId = getParam('sellerId') || getParam('seller_id');
  const sellerId = rawSellerId ? validateCloudId(rawSellerId, 'INVALID_SELLER_ID', 'Seller ID') : null;

  const page = parsePositiveIntParam(getParam('page'), DEFAULT_PAGE, 'page');
  const requestedPageSize = parsePositiveIntParam(
    getParam('pageSize') || getParam('limit'),
    DEFAULT_PAGE_SIZE,
    'pageSize'
  );
  const pageSize = Math.min(requestedPageSize, MAX_PAGE_SIZE);

  return {
    q: rawQ || '',
    terms,
    categoryId,
    subcategoryId,
    conditions,
    minPrice,
    maxPrice,
    meetupSpot,
    meetupSpotLower: meetupSpot ? meetupSpot.toLowerCase() : null,
    sellerId,
    sort,
    page,
    pageSize
  };
}

// ── Visibility & Lifecycle Guards ────────────────────────────────────────────

export function canViewListing(listing, optionalSession) {
  if (!listing || listing.isDeleted) return false;
  if (listing.status === 'approved') return true;
  if (!optionalSession) return false;
  return optionalSession.userDoc?.role === 'admin' || optionalSession.uid === listing.sellerId;
}

export function canViewWishlistListing(listing, session) {
  if (!listing || listing.isDeleted) return false;
  if (listing.status === 'approved' || listing.status === 'sold') return true;
  if (!session) return false;
  return session.userDoc?.role === 'admin' || session.uid === listing.sellerId;
}

export function assertVerifiedOwner(listing, session) {
  if (!session || session.userDoc?.accountStatus !== 'active') {
    throw ApiError.unauthorized('UNAUTHENTICATED', 'Verified active account is required.');
  }
  if (String(listing.sellerId) !== String(session.uid)) {
    throw ApiError.forbidden('LISTING_OWNERSHIP_REQUIRED', 'Only the listing owner can perform this action.');
  }
}

export function assertAdminCanModerate(listing, adminSession) {
  if (!adminSession || adminSession.userDoc?.role !== 'admin' || adminSession.userDoc?.accountStatus !== 'active') {
    throw ApiError.forbidden('ADMIN_REQUIRED', 'Administrator privileges are required.');
  }
  if (listing.isDeleted) {
    throw ApiError.conflict('LISTING_ALREADY_REMOVED', 'Listing has already been removed.');
  }
  if (String(listing.sellerId) === String(adminSession.uid)) {
    throw ApiError.forbidden(
      'SELF_MODERATION_FORBIDDEN',
      'Administrators cannot moderate or self-approve their own listings.'
    );
  }
}

export function assertNoListingCreationPrivilegedFields(body) {
  if (!body || typeof body !== 'object') return;
  const forbidden = [
    'status',
    'seller_id',
    'sellerId',
    'role',
    'approved',
    'isAdmin',
    'canUseStudentMode',
    'can_use_student_mode',
    'lastApprovedAt',
    'deletedAt'
  ];
  for (const key of forbidden) {
    if (body[key] !== undefined && body[key] !== null && String(body[key]).trim() !== '') {
      // Allow UI form sending status: 'pending' or seller_id matching caller? No — let's check what frontend sends!
      // Wait: listingsApi.js does NOT send status or seller_id in POST /api/listings payload (lines 172-185).
      // Rejecting client status/seller_id overrides ensures strict server authority!
      throw ApiError.forbidden(
        'PRIVILEGED_FIELD_FORBIDDEN',
        `Client cannot set server-controlled field "${key}".`
      );
    }
  }
}

// ── Response Projectors (Never Leak Storage Keys, Emails, Student IDs, or Private Reasons) ──

function buildPublicPhotoUrl(listingId, photoId) {
  return `/api/listings/${encodeURIComponent(listingId)}/photos/${encodeURIComponent(photoId)}`;
}

function buildPendingEditPhotoUrl(listingId, editPhotoId) {
  return `/api/listings/${encodeURIComponent(listingId)}/pending-edit/photos/${encodeURIComponent(editPhotoId)}`;
}

export function toPublicPhotoMap(listingId, photo) {
  const url = buildPublicPhotoUrl(listingId, photo.id);
  const thumbnailUrl = photo.thumbnailStorageKey ? `${url}?variant=thumb` : url;
  return {
    id: String(photo.id),
    url,
    thumbnailUrl,
    thumbUrl: thumbnailUrl,
    mimeType: photo.mimeType,
    fileSize: Number(photo.fileSize || 0),
    width: photo.width ?? null,
    height: photo.height ?? null,
    displayOrder: Number(photo.displayOrder || 0)
  };
}

export function toPendingEditPhotoMap(listingId, photo) {
  const url = buildPendingEditPhotoUrl(listingId, photo.id);
  const thumbnailUrl = photo.thumbnailStorageKey ? `${url}?variant=thumb` : url;
  return {
    id: String(photo.id),
    sourcePhotoId: photo.sourcePhotoId != null ? String(photo.sourcePhotoId) : null,
    url,
    thumbnailUrl,
    thumbUrl: thumbnailUrl,
    mimeType: photo.mimeType,
    fileSize: Number(photo.fileSize || 0),
    width: photo.width ?? null,
    height: photo.height ?? null,
    displayOrder: Number(photo.displayOrder || 0)
  };
}

export function toPendingEditResponse(editDoc, liveListingDoc) {
  if (!editDoc) return null;
  const listingId = String(editDoc.listingId || liveListingDoc?.id || '');
  const effCategoryId = editDoc.categoryId !== null && editDoc.categoryId !== undefined
    ? editDoc.categoryId
    : (liveListingDoc?.categoryId || null);
  const effSubcategoryId = editDoc.subcategoryId !== null && editDoc.subcategoryId !== undefined
    ? (editDoc.subcategoryId === '' ? null : editDoc.subcategoryId)
    : (editDoc.categoryId != null ? null : (liveListingDoc?.subcategoryId || null));
  const effCondition = editDoc.condition ?? liveListingDoc?.condition ?? null;
  const effSpot = editDoc.meetupSpot ?? liveListingDoc?.meetupSpot ?? null;
  const effHasNotes = editDoc.hasNotes !== null && editDoc.hasNotes !== undefined
    ? Boolean(editDoc.hasNotes)
    : Boolean(liveListingDoc?.hasNotes);

  let photos = [];
  let photoMeta = [];
  if (editDoc.photosChanged && Array.isArray(editDoc.photos) && editDoc.photos.length > 0) {
    const ordered = [...editDoc.photos].sort((a, b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0));
    photoMeta = ordered.map((p) => toPendingEditPhotoMap(listingId, p));
    photos = photoMeta.map((p) => p.url);
  } else if (Array.isArray(liveListingDoc?.photos)) {
    const ordered = [...liveListingDoc.photos].sort((a, b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0));
    photoMeta = ordered.map((p) => toPublicPhotoMap(listingId, p));
    photos = photoMeta.map((p) => p.url);
  }

  return {
    id: String(editDoc.proposalId || editDoc.id || 'active'),
    listingId,
    proposalVersion: Number(editDoc.proposalVersion || 1),
    baseListingVersion: Number(editDoc.baseListingVersion || 1),
    reviewStatus: editDoc.reviewStatus || 'pending',
    title: editDoc.title ?? liveListingDoc?.title ?? null,
    description: editDoc.description ?? liveListingDoc?.description ?? null,
    category_id: effCategoryId,
    category: categoryNameOrDefault(effCategoryId),
    subcategory_id: effSubcategoryId,
    subcategory: subcategoryNameOrNull(effCategoryId, effSubcategoryId),
    condition: effCondition,
    item_condition: effCondition,
    meetupSpot: effSpot,
    meetup_spot: effSpot,
    notes: effSpot,
    hasNotes: effHasNotes,
    has_notes: effHasNotes,
    photosChanged: Boolean(editDoc.photosChanged),
    photos,
    photoMeta,
    reviewReason: editDoc.reviewReason || null,
    reviewedAt: editDoc.reviewedAt || null,
    created_at: editDoc.createdAt || null,
    updated_at: editDoc.updatedAt || null
  };
}

export function toListingResponse(doc, { includePrivateFields = false, activePendingEdit = null } = {}) {
  const listingId = String(doc.id);
  const orderedPhotos = Array.isArray(doc.photos)
    ? [...doc.photos].sort((a, b) => Number(a.displayOrder || 0) - Number(b.displayOrder || 0))
    : [];
  const photoMeta = orderedPhotos.map((p) => toPublicPhotoMap(listingId, p));
  const photoUrls = photoMeta.map((p) => p.url);

  const safeSellerName = doc.sellerName && String(doc.sellerName).trim() ? String(doc.sellerName).trim() : 'Campus Member';
  const safeSellerDept = doc.sellerDepartment && String(doc.sellerDepartment).trim()
    ? String(doc.sellerDepartment).trim()
    : null;
  const sellerDisplay = safeSellerDept ? `${safeSellerName} (${safeSellerDept})` : safeSellerName;

  const map = {
    id: listingId,
    seller_id: String(doc.sellerId),
    seller: sellerDisplay,
    seller_name: safeSellerName,
    seller_department: safeSellerDept,
    title: doc.title,
    description: doc.description,
    category_id: doc.categoryId,
    category: categoryNameOrDefault(doc.categoryId),
    subcategory_id: doc.subcategoryId || null,
    subcategory: subcategoryNameOrNull(doc.categoryId, doc.subcategoryId),
    condition: doc.condition,
    item_condition: doc.condition,
    price: Number(doc.price),
    origPrice: doc.originalPrice !== null && doc.originalPrice !== undefined ? Number(doc.originalPrice) : null,
    original_price: doc.originalPrice !== null && doc.originalPrice !== undefined ? Number(doc.originalPrice) : null,
    meetupSpot: doc.meetupSpot,
    meetup_spot: doc.meetupSpot,
    notes: doc.meetupSpot,
    hasNotes: Boolean(doc.hasNotes),
    has_notes: Boolean(doc.hasNotes),
    status: doc.status,
    version: Number(doc.version || 1),
    image: photoUrls[0] || null,
    thumb: photoMeta[0]?.thumbnailUrl || photoUrls[0] || null,
    photos: photoUrls,
    photoMeta,
    created_at: doc.createdAt || null,
    updated_at: doc.updatedAt || null
  };

  if (includePrivateFields) {
    const resolvedEdit = activePendingEdit && activePendingEdit.reviewStatus === 'pending'
      ? activePendingEdit
      : null;
    const hasPending = Boolean(resolvedEdit || doc.hasPendingEdit);
    map.deleted_at = doc.deletedAt || null;
    map.last_approved_at = doc.lastApprovedAt || null;
    map.rejection_reason = doc.rejectionReason || null;
    map.removal_reason = doc.removalReason || null;
    map.hasPendingEdit = hasPending;
    map.pendingEdit = resolvedEdit ? toPendingEditResponse(resolvedEdit, doc) : null;
    map.pendingEditCreatedAt = resolvedEdit?.createdAt || doc.pendingEditCreatedAt || null;
    map.proposalVersion = resolvedEdit ? Number(resolvedEdit.proposalVersion) : (doc.proposalVersion ?? null);
  }

  return map;
}

export function toNotificationResponse(doc) {
  const listingId = doc.listingId != null ? String(doc.listingId) : null;
  const reportId = doc.reportId != null ? String(doc.reportId) : null;
  const feedbackId = doc.feedbackId != null ? String(doc.feedbackId) : null;
  const type = doc.type || 'notification';
  const category = doc.category || (String(type).startsWith('admin_') ? 'admin_moderation' : 'moderation');
  const computedLink =
    doc.linkTo !== undefined
      ? doc.linkTo
      : (listingId && type !== 'listing_removed' ? `/listing/${encodeURIComponent(listingId)}` : null);
  return {
    id: String(doc.id),
    category,
    type,
    title: doc.title || 'Moderation Update',
    message: doc.message || '',
    desc: doc.message || '',
    listingId,
    reportId,
    feedbackId,
    linkTo: computedLink,
    workspaceModeRequired: doc.workspaceModeRequired || (String(category).startsWith('admin_') ? 'admin' : null),
    meta: doc.meta && typeof doc.meta === 'object' ? doc.meta : null,
    read: Boolean(doc.read || doc.readAt),
    read_at: doc.readAt || null,
    createdAt: doc.createdAt || null,
    created_at: doc.createdAt || null
  };
}
