/**
 * UniMart Cloud Mode — Canonical Marketplace Taxonomy, Sort Allowlists & Deterministic Word-Prefix Search
 *
 * Mirrors backend/src/main/java/com/unimart/marketplace/ListingCatalog.java and ListingDao.java search semantics:
 *   - Searchable fields: ONLY public listing/seller text (title, description, category, subcategory,
 *     meetupSpot, condition, sellerName, sellerDepartment). NEVER status, rejectionReason, email, or studentId.
 *   - Deterministic word-prefix matching: searching `art` matches words beginning with `art` (e.g. "Art", "Article"),
 *     and NEVER matches mid-word substrings like "Arduino" or "Smartwatch".
 */

export const ALLOWED_LISTING_STATUSES = new Set(['pending', 'approved', 'rejected', 'sold']);

export const VALID_ADMIN_STATUS_FILTERS = new Set([
  'all',
  'pending',
  'pending_queue',
  'needs_review',
  'approved',
  'rejected',
  'sold',
  'pending_edits',
  'edit_pending'
]);

const CATEGORY_LIST = [
  {
    id: 'books-notes',
    name: 'Books & Notes',
    subcategories: {
      'engineering-textbooks': 'Engineering textbooks',
      'other-course-textbooks': 'Other course textbooks',
      'handwritten-notes': 'Handwritten notes',
      'previous-year-papers': 'Previous-year papers',
      'competitive-exam-prep': 'Competitive exam prep',
      'novels-general-reading': 'Novels & general reading'
    }
  },
  {
    id: 'electronics-gadgets',
    name: 'Electronics & Gadgets',
    subcategories: {
      laptops: 'Laptops',
      'phones-tablets': 'Phones & tablets',
      'audio-earphones-speakers': 'Audio (earphones, speakers)',
      'chargers-cables': 'Chargers & cables',
      'keyboards-mice': 'Keyboards & mice',
      'storage-pendrives-hdds': 'Storage (pendrives, HDDs)'
    }
  },
  {
    id: 'lab-engineering-gear',
    name: 'Lab & Engineering Gear',
    subcategories: {
      'scientific-calculators': 'Scientific calculators',
      'drafters-drawing-kits': 'Drafters & drawing kits',
      'lab-coats-safety-gear': 'Lab coats & safety gear',
      'arduino-robotics-kits': 'Arduino / robotics kits',
      'tools-instruments': 'Tools & instruments',
      'machine-lab-parts': 'Machine & lab parts'
    }
  },
  {
    id: 'stationery-supplies',
    name: 'Stationery & Supplies',
    subcategories: {
      'notebooks-registers': 'Notebooks & registers',
      'art-supplies': 'Art supplies',
      'project-model-material': 'Project & model material',
      'files-folders': 'Files & folders',
      'pens-writing': 'Pens & writing'
    }
  },
  {
    id: 'hostel-room-essentials',
    name: 'Hostel & Room Essentials',
    subcategories: {
      'kitchen-kettle-induction': 'Kitchen (kettle, induction)',
      'cooling-heating': 'Cooling & heating',
      'bedding-mattress': 'Bedding & mattress',
      'study-lamp-electricals': 'Study lamp & electricals',
      'storage-organisers': 'Storage & organisers',
      'bathroom-laundry': 'Bathroom & laundry'
    }
  },
  {
    id: 'fashion-accessories',
    name: 'Fashion & Accessories',
    subcategories: {
      'mens-clothing': 'Men’s clothing',
      'womens-clothing': 'Women’s clothing',
      shoes: 'Shoes',
      'bags-backpacks': 'Bags & backpacks',
      'watches-jewellery': 'Watches & jewellery',
      'college-merch-hoodies': 'College merch & hoodies'
    }
  },
  {
    id: 'perfumes-grooming',
    name: 'Perfumes & Grooming',
    subcategories: {
      'perfumes-deos': 'Perfumes & deos',
      attars: 'Attars',
      'grooming-kits': 'Grooming kits',
      skincare: 'Skincare'
    }
  },
  {
    id: 'handmade-art',
    name: 'Handmade & Art',
    subcategories: {
      'crochet-knitting': 'Crochet & knitting',
      'paintings-sketches': 'Paintings & sketches',
      'custom-gifts': 'Custom gifts',
      'handmade-jewellery': 'Handmade jewellery',
      decor: 'Decor'
    }
  },
  {
    id: 'sports-fitness-cycles',
    name: 'Sports, Fitness & Cycles',
    subcategories: {
      cricket: 'Cricket',
      'racket-sports': 'Racket sports',
      'football-basketball': 'Football & basketball',
      'gym-fitness': 'Gym & fitness',
      yoga: 'Yoga',
      'bicycles-accessories': 'Bicycles & accessories'
    }
  },
  {
    id: 'other',
    name: 'Other',
    subcategories: {}
  }
];

export const CATEGORIES_BY_ID = new Map(CATEGORY_LIST.map((c) => [c.id, c]));

const CONDITION_BY_LOWER = new Map(
  ['Brand New', 'Like New', 'Good', 'Fair', 'For Parts / Not Working'].map((c) => [c.toLowerCase(), c])
);

const SORT_CANONICAL = new Map([
  ['default', 'default'],
  ['newest', 'newest'],
  ['price-asc', 'price_asc'],
  ['price_asc', 'price_asc'],
  ['price-desc', 'price_desc'],
  ['price_desc', 'price_desc'],
  ['savings-desc', 'savings_desc'],
  ['savings_desc', 'savings_desc']
]);

export function findCategory(categoryId) {
  if (!categoryId || typeof categoryId !== 'string') return null;
  return CATEGORIES_BY_ID.get(categoryId.trim().toLowerCase()) || null;
}

export function categoryNameOrDefault(categoryId) {
  return findCategory(categoryId)?.name || 'Other';
}

export function subcategoryNameOrNull(categoryId, subcategoryId) {
  if (!subcategoryId || typeof subcategoryId !== 'string' || !subcategoryId.trim()) return null;
  const cat = findCategory(categoryId);
  if (!cat) return null;
  return cat.subcategories[subcategoryId.trim().toLowerCase()] || null;
}

export function normalizeCondition(rawCondition) {
  if (!rawCondition || typeof rawCondition !== 'string') return null;
  const key = rawCondition.trim().replace(/\s+/g, ' ').toLowerCase();
  return CONDITION_BY_LOWER.get(key) || null;
}

export function normalizeSort(rawSort) {
  if (rawSort === undefined || rawSort === null || String(rawSort).trim() === '') {
    return 'default';
  }
  return SORT_CANONICAL.get(String(rawSort).trim().toLowerCase()) || null;
}

/**
 * Builds the public-only searchable text haystack (NEVER includes status, email, studentId, or moderation reasons).
 */
export function buildPublicSearchHaystack(doc) {
  const catName = categoryNameOrDefault(doc.categoryId);
  const subName = subcategoryNameOrNull(doc.categoryId, doc.subcategoryId) || '';
  return [
    doc.title || '',
    doc.description || '',
    doc.categoryId || '',
    catName,
    doc.subcategoryId || '',
    subName,
    doc.meetupSpot || '',
    doc.condition || '',
    doc.sellerName || '',
    doc.sellerDepartment || ''
  ]
    .join(' ')
    .toLowerCase();
}

export const SEARCH_PREFIX_MIN_LEN = 2;
export const SEARCH_PREFIX_MAX_LEN = 12;
export const MAX_SEARCH_PREFIXES_PER_LISTING = 240;

/**
 * Extracts bounded lowercase word-prefix tokens from public listing fields for Firestore `array-contains` prefiltering.
 */
export function buildSearchPrefixes(doc) {
  const haystack = buildPublicSearchHaystack(doc);
  const words = haystack.match(/[a-z0-9]+/g) || [];
  const prefixes = new Set();

  for (const word of words) {
    if (!word) continue;
    const maxLen = Math.min(word.length, SEARCH_PREFIX_MAX_LEN);
    if (word.length === 1) {
      prefixes.add(word);
      continue;
    }
    for (let len = SEARCH_PREFIX_MIN_LEN; len <= maxLen; len += 1) {
      prefixes.add(word.slice(0, len));
      if (prefixes.size >= MAX_SEARCH_PREFIXES_PER_LISTING) {
        return Array.from(prefixes);
      }
    }
  }
  return Array.from(prefixes);
}

/**
 * Exact deterministic word-prefix search parity with ListingDao.java:
 *   - Alphanumeric terms match ONLY at word boundaries (`(^|[^a-z0-9])term`).
 *   - Non-alphanumeric terms match as lowercase substrings inside the public haystack.
 */
export function matchesPublicSearchTerms(doc, terms) {
  if (!Array.isArray(terms) || terms.length === 0) return true;
  const haystack = buildPublicSearchHaystack(doc);
  const words = haystack.match(/[a-z0-9]+/g) || [];

  for (const rawTerm of terms) {
    const term = String(rawTerm || '').toLowerCase();
    if (!term) continue;
    if (/^[a-z0-9]+$/.test(term)) {
      const matched = words.some((w) => w.startsWith(term));
      if (!matched) return false;
    } else if (!haystack.includes(term)) {
      return false;
    }
  }
  return true;
}

/**
 * Picks the best anchor prefix term for Firestore `where('searchPrefixes', 'array-contains', anchor)` prefiltering.
 * Returns null if no term is suitable for index prefiltering (e.g. punctuation-only query).
 */
export function selectSearchAnchorPrefix(terms) {
  if (!Array.isArray(terms) || terms.length === 0) return null;
  let best = null;
  for (const rawTerm of terms) {
    const term = String(rawTerm || '').toLowerCase();
    if (!/^[a-z0-9]+$/.test(term) || term.length < SEARCH_PREFIX_MIN_LEN) continue;
    const clipped = term.slice(0, SEARCH_PREFIX_MAX_LEN);
    if (!best || clipped.length > best.length) {
      best = clipped;
    }
  }
  return best;
}
