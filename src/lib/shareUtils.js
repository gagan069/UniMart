import { formatListingPrice } from './constants.js';

export function getCanonicalListingUrl(item) {
  if (!item?.id || typeof window === 'undefined') return '';
  const origin = String(window.location?.origin || '').replace(/\/+$/, '');
  return `${origin}/listing/${encodeURIComponent(String(item.id))}`;
}

export function isShareablePublicListing(item) {
  return Boolean(item && item.id && item.status === 'approved');
}

export function buildListingShareText(item) {
  if (!item) return '';
  const priceLabel = formatListingPrice(item.price);
  const spot = item.meetupSpot || item.meetup_spot || item.notes;
  return spot
    ? `${item.title} (${priceLabel}) on UniMart Chitkara · Meetup: ${spot}`
    : `${item.title} (${priceLabel}) on UniMart Chitkara`;
}

export async function copyListingLink(item) {
  const url = getCanonicalListingUrl(item);
  if (!url) return { ok: false, url: '' };
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return { ok: true, url };
    }
    return { ok: false, url };
  } catch {
    return { ok: false, url };
  }
}

export function getWhatsAppListingShareUrl(item) {
  const url = getCanonicalListingUrl(item);
  if (!url) return '';
  const text = `${buildListingShareText(item)}\n${url}`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

export function canUseNativeShare() {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export async function shareListingNative(item) {
  if (!canUseNativeShare()) {
    return { ok: false, cancelled: false };
  }
  const url = getCanonicalListingUrl(item);
  try {
    await navigator.share({
      title: `${item.title} | UniMart`,
      text: buildListingShareText(item),
      url
    });
    return { ok: true, cancelled: false };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, cancelled: true };
    }
    return { ok: false, cancelled: false };
  }
}
