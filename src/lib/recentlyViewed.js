import { getAccountKey } from '../lib/accountStorage.js';

const RECENTLY_VIEWED_PREFIX = 'unimart_recently_viewed_v1';
const MAX_RECENTLY_VIEWED = 16;

function storageKeyForUser(user) {
  const acct = getAccountKey(user);
  return `${RECENTLY_VIEWED_PREFIX}_${acct || 'guest'}`;
}

export function getRecentlyViewedEntries(user) {
  try {
    const raw = localStorage.getItem(storageKeyForUser(user));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((e) => e && e.id != null && typeof e.viewedAtMs === 'number')
      .slice(0, MAX_RECENTLY_VIEWED);
  } catch {
    return [];
  }
}

export function recordRecentlyViewed(user, listingId) {
  if (listingId == null) return [];
  const sid = String(listingId);
  try {
    const current = getRecentlyViewedEntries(user);
    const next = [
      { id: sid, viewedAtMs: Date.now() },
      ...current.filter((e) => String(e.id) !== sid)
    ].slice(0, MAX_RECENTLY_VIEWED);
    localStorage.setItem(storageKeyForUser(user), JSON.stringify(next));
    return next;
  } catch {
    return [];
  }
}

export function clearRecentlyViewed(user) {
  try {
    localStorage.removeItem(storageKeyForUser(user));
  } catch {
    // ignore storage errors
  }
  return [];
}
