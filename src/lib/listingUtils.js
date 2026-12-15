import { categories } from './categories.js';
import { CONDITION_OPTIONS, MEETUP_OPTIONS, resolveCategoryId, isUserListingOwner } from './constants.js';
import { isAdmin } from './permissions.js';

export const RECENT_SEARCHES_KEY = 'unimart_recent_searches_v1';
export const MAX_RECENT_SEARCHES = 5;

export const SORT_OPTIONS = [
  { value: 'default', label: 'Default Order' },
  { value: 'newest', label: 'Newest First' },
  { value: 'price-asc', label: 'Price: Low to High' },
  { value: 'price-desc', label: 'Price: High to Low' },
  { value: 'savings-desc', label: 'Biggest Savings' }
];

const VALID_SORT_VALUES = new Set(SORT_OPTIONS.map((o) => o.value));

/**
 * Normalize whitespace and lowercase a search string safely
 */
export function normalizeSearchText(str) {
  return String(str || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Split query into normalized unique search tokens
 */
export function parseSearchTerms(query) {
  const normalized = normalizeSearchText(query);
  if (!normalized) return [];
  return [...new Set(normalized.split(' ').filter(Boolean))];
}

/**
 * Resolve friendly condition list including seed-only condition labels without duplicates
 */
export function getAvailableConditions(listings = []) {
  const base = CONDITION_OPTIONS.map((c) => c.value);
  const extras = [];
  for (const item of listings) {
    const cond = (item?.condition || item?.item_condition || '').trim();
    if (cond && !base.includes(cond) && !extras.includes(cond)) {
      extras.push(cond);
    }
  }
  return [...base, ...extras];
}

/**
 * Collect distinct valid meetup spots across standard options and listings
 */
export function getAvailableMeetupSpots(listings = []) {
  const base = MEETUP_OPTIONS.filter((m) => m !== 'Other');
  const set = new Set(base);
  for (const item of listings) {
    const spot = (item?.notes || item?.meetup_spot || item?.meetupSpot || '').trim();
    if (spot) set.add(spot);
  }
  return Array.from(set);
}

/**
 * Safe savings calculation from valid origPrice > price
 */
export function getListingSavings(item) {
  const price = Number(item?.price);
  const orig = Number(item?.origPrice ?? item?.original_price);
  if (!Number.isFinite(price) || !Number.isFinite(orig) || orig <= price || orig <= 0) {
    return { amount: 0, percent: 0 };
  }
  const amount = orig - price;
  const percent = Math.round((amount / orig) * 100);
  return { amount, percent };
}

/**
 * Multi-term case-insensitive search across all genuine listing attributes
 */
export function matchesListingSearch(item, query) {
  const terms = parseSearchTerms(query);
  if (terms.length === 0) return true;

  const catId = resolveCategoryId(item);
  const catObj = categories.find((c) => c.id === catId);
  const subcatName =
    item?.subcategory ||
    catObj?.subcategories?.find((s) => s.id === item?.subcategory_id)?.name ||
    '';

  const haystack = [
    item?.title,
    item?.category,
    catObj?.name,
    subcatName,
    item?.seller,
    item?.seller_department,
    item?.notes,
    item?.meetup_spot,
    item?.meetupSpot,
    item?.badge,
    item?.condition,
    item?.item_condition,
    item?.description
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const haystackTokens = haystack.split(/[^a-z0-9]+/).filter(Boolean);

  return terms.every((term) => {
    if (/^[a-z0-9]+$/.test(term)) {
      return haystackTokens.some((token) => token.startsWith(term));
    }
    return haystack.includes(term);
  });
}

/**
 * Filter listings safely without mutating the source array
 */
export function filterListings(listings = [], filters = {}) {
  const {
    category = 'All',
    searchQuery = '',
    minPrice = '',
    maxPrice = '',
    conditions = [],
    meetupSpot = '',
    sellerId = ''
  } = filters;

  const parsedMin = minPrice !== '' && minPrice !== null ? Number(minPrice) : null;
  const parsedMax = maxPrice !== '' && maxPrice !== null ? Number(maxPrice) : null;
  const hasValidMin = parsedMin !== null && Number.isFinite(parsedMin) && parsedMin >= 0;
  const hasValidMax = parsedMax !== null && Number.isFinite(parsedMax) && parsedMax >= 0;

  // Guard inverted bounds cleanly without crashing
  const effectiveMin = hasValidMin ? parsedMin : null;
  const effectiveMax = hasValidMax ? parsedMax : null;

  const normalizedConditions = Array.isArray(conditions)
    ? conditions.map((c) => c.toLowerCase().trim()).filter(Boolean)
    : [];
  const normalizedSpot = (meetupSpot || '').trim().toLowerCase();

  return listings.filter((item) => {
    if (!item) return false;

    // 1. Category / Pending filter
    if (category && category !== 'All') {
      if (category === 'Pending') {
        if (item.status !== 'pending') return false;
      } else {
        const itemCatId = resolveCategoryId(item);
        const catObj = categories.find((c) => c.id === category);
        const matchesCat =
          itemCatId === category ||
          item.category === category ||
          (catObj && item.category === catObj.name);
        if (!matchesCat) return false;
      }
    }

    // 2. Price range
    const price = Number(item.price);
    if (effectiveMin !== null && (!Number.isFinite(price) || price < effectiveMin)) {
      return false;
    }
    if (effectiveMax !== null && (!Number.isFinite(price) || price > effectiveMax)) {
      return false;
    }

    // 3. Condition filter
    if (normalizedConditions.length > 0) {
      const cond = (item.condition || item.item_condition || '').trim().toLowerCase();
      if (!cond || !normalizedConditions.includes(cond)) {
        return false;
      }
    }

    // 4. Campus meetup spot filter
    if (normalizedSpot) {
      const spot = (item.notes || item.meetup_spot || item.meetupSpot || '').trim().toLowerCase();
      if (spot !== normalizedSpot) {
        return false;
      }
    }

    // 5. Search query
    if (searchQuery && searchQuery.trim()) {
      if (!matchesListingSearch(item, searchQuery)) return false;
    }

    // 6. Seller filter
    if (sellerId && String(item.seller_id || item.sellerId || '') !== String(sellerId)) {
      return false;
    }

    return true;
  });
}

/**
 * Deterministic sorting without mutating source array
 */
export function sortListings(listings = [], sortBy = 'default') {
  const safeSort = VALID_SORT_VALUES.has(sortBy) ? sortBy : 'default';
  if (safeSort === 'default') return [...listings];

  const sorted = [...listings];
  sorted.sort((a, b) => {
    let diff = 0;
    if (safeSort === 'newest') {
      const timeA = a?.created_at ? new Date(a.created_at).getTime() : 0;
      const timeB = b?.created_at ? new Date(b.created_at).getTime() : 0;
      const safeA = Number.isFinite(timeA) ? timeA : 0;
      const safeB = Number.isFinite(timeB) ? timeB : 0;
      diff = safeB - safeA;
    } else if (safeSort === 'price-asc') {
      diff = (Number(a?.price) || 0) - (Number(b?.price) || 0);
    } else if (safeSort === 'price-desc') {
      diff = (Number(b?.price) || 0) - (Number(a?.price) || 0);
    } else if (safeSort === 'savings-desc') {
      const savA = getListingSavings(a);
      const savB = getListingSavings(b);
      diff = savB.percent - savA.percent;
      if (diff === 0) diff = savB.amount - savA.amount;
    }

    if (diff !== 0) return diff;
    return String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
  });

  return sorted;
}

/**
 * Visibility guard aligned with selectors.js and listingsApi.js
 * Prevents exposing pending/rejected items to non-owners & guests via direct URL navigation.
 */
export function canViewListingDetails(item, user) {
  if (!item) return { allowed: false, reason: 'not_found' };
  if (item.status === 'pending' || item.status === 'rejected') {
    if (isAdmin(user) || isUserListingOwner(item, user)) {
      return { allowed: true, reason: item.status };
    }
    return { allowed: false, reason: 'restricted' };
  }
  return { allowed: true, reason: item.status || 'approved' };
}

/**
 * Deterministic related product discovery based on category, subcategory, attributes & price proximity
 */
export function getRelatedListings(currentItem, visibleListings = [], maxItems = 4) {
  if (!currentItem || !Array.isArray(visibleListings) || visibleListings.length === 0) return [];

  const targetCatId = resolveCategoryId(currentItem);
  const targetSubcat = currentItem.subcategory_id || currentItem.subcategory || null;
  const targetSpot = (currentItem.notes || currentItem.meetup_spot || '').toLowerCase().trim();
  const targetCond = (currentItem.condition || currentItem.item_condition || '').toLowerCase().trim();
  const targetPrice = Number(currentItem.price) || 0;

  const scored = visibleListings
    .filter((candidate) => {
      if (!candidate || String(candidate.id) === String(currentItem.id)) return false;
      // Exclude non-public items from related recommendations
      if (candidate.status && candidate.status !== 'approved') {
        return false;
      }
      return true;
    })
    .map((candidate) => {
      let score = 0;
      const candCatId = resolveCategoryId(candidate);
      if (candCatId === targetCatId) score += 50;

      const candSubcat = candidate.subcategory_id || candidate.subcategory || null;
      if (targetSubcat && candSubcat && candSubcat === targetSubcat) score += 20;

      const candCond = (candidate.condition || candidate.item_condition || '').toLowerCase().trim();
      if (targetCond && candCond && candCond === targetCond) score += 8;

      const candSpot = (candidate.notes || candidate.meetup_spot || '').toLowerCase().trim();
      if (targetSpot && candSpot && candSpot === targetSpot) score += 6;

      // Comparable price bonus (within +-50%)
      const candPrice = Number(candidate.price) || 0;
      if (targetPrice > 0 && candPrice > 0) {
        const ratio = Math.abs(candPrice - targetPrice) / Math.max(targetPrice, candPrice);
        if (ratio <= 0.5) score += Math.round((1 - ratio) * 10);
      }

      return { item: candidate, score };
    })
    .filter((entry) => entry.score >= 50) // Require meaningful relevance (at least matching category)
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(a.item.id).localeCompare(String(b.item.id));
    });

  return scored.slice(0, maxItems).map((entry) => entry.item);
}

/**
 * Parse and sanitize URL search params into structured marketplace browse state
 */
export function parseBrowseParams(searchString) {
  const params = new URLSearchParams(searchString || '');
  const rawCategory = params.get('category') || 'All';
  const validCategoryIds = new Set(['All', 'Pending', ...categories.map((c) => c.id)]);
  const category = validCategoryIds.has(rawCategory) ? rawCategory : 'All';

  const rawSort = params.get('sort') || 'default';
  const sort = VALID_SORT_VALUES.has(rawSort) ? rawSort : 'default';

  const rawMin = params.get('minPrice') || '';
  const rawMax = params.get('maxPrice') || '';
  const minPrice = rawMin !== '' && /^\d+$/.test(rawMin) ? rawMin : '';
  const maxPrice = rawMax !== '' && /^\d+$/.test(rawMax) ? rawMax : '';

  const rawCondition = params.get('condition') || '';
  const conditions = rawCondition
    ? [...new Set(rawCondition.split(',').map((s) => s.trim()).filter(Boolean))]
    : [];

  const meetupSpot = (params.get('meetup') || '').trim();
  const sellerId = (params.get('sellerId') || '').trim();
  const q = params.get('q') || '';
  const rawTab = params.get('tab');
  const tab = rawTab === 'my' ? 'my' : 'all';

  const rawPage = params.get('page');
  const parsedPage = rawPage ? parseInt(rawPage, 10) : 1;
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  return { category, q, minPrice, maxPrice, conditions, meetupSpot, sellerId, sort, tab, page };
}

/**
 * Build URLSearchParams cleanly, omitting default values
 */
export function serializeBrowseParams({
  category = 'All',
  q = '',
  minPrice = '',
  maxPrice = '',
  conditions = [],
  meetupSpot = '',
  sellerId = '',
  sort = 'default',
  tab = 'all',
  page = 1
}) {
  const params = new URLSearchParams();
  if (q && q.trim()) params.set('q', q.trim());
  if (category && category !== 'All') params.set('category', category);
  if (minPrice !== '' && /^\d+$/.test(String(minPrice))) params.set('minPrice', String(minPrice));
  if (maxPrice !== '' && /^\d+$/.test(String(maxPrice))) params.set('maxPrice', String(maxPrice));
  if (Array.isArray(conditions) && conditions.length > 0) {
    params.set('condition', conditions.join(','));
  }
  if (meetupSpot && meetupSpot.trim()) params.set('meetup', meetupSpot.trim());
  if (sellerId && sellerId.trim()) params.set('sellerId', sellerId.trim());
  if (sort && sort !== 'default' && VALID_SORT_VALUES.has(sort)) params.set('sort', sort);
  if (tab === 'my') params.set('tab', 'my');
  if (page && page > 1) params.set('page', String(page));
  return params;
}

/**
 * Safe recent searches storage helpers (non-sensitive search text only)
 */
export function getRecentSearches() {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((t) => typeof t === 'string' && t.trim().length > 0 && t.length <= 80)
      .slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

export function saveRecentSearch(term) {
  const cleaned = String(term || '').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 2 || cleaned.length > 80) return getRecentSearches();
  try {
    const current = getRecentSearches();
    const deduped = [
      cleaned,
      ...current.filter((item) => item.toLowerCase() !== cleaned.toLowerCase())
    ].slice(0, MAX_RECENT_SEARCHES);
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(deduped));
    return deduped;
  } catch {
    return [];
  }
}

export function clearRecentSearches() {
  try {
    localStorage.removeItem(RECENT_SEARCHES_KEY);
  } catch {
    // ignore
  }
  return [];
}

/**
 * Lightweight search suggestions from visible listings, categories, and recent searches
 */
export function buildSearchSuggestions({ query = '', visibleListings = [], recentSearches = [] }) {
  const q = normalizeSearchText(query);
  if (!q) {
    return {
      recent: recentSearches.slice(0, MAX_RECENT_SEARCHES),
      categories: [],
      products: []
    };
  }

  const matchedCategories = categories
    .filter((c) => c.name.toLowerCase().includes(q) || c.id.toLowerCase().includes(q))
    .slice(0, 3);

  const terms = parseSearchTerms(q);
  const matchedProducts = visibleListings
    .filter((item) => item && matchesListingSearch(item, q))
    .sort((a, b) => {
      // Prioritize direct title prefix / substring hits over description-only hits
      const aTitle = (a.title || '').toLowerCase();
      const bTitle = (b.title || '').toLowerCase();
      const aStarts = aTitle.startsWith(q) ? 2 : terms.every((t) => aTitle.includes(t)) ? 1 : 0;
      const bStarts = bTitle.startsWith(q) ? 2 : terms.every((t) => bTitle.includes(t)) ? 1 : 0;
      return bStarts - aStarts;
    })
    .slice(0, 5);

  return {
    recent: [],
    categories: matchedCategories,
    products: matchedProducts
  };
}
