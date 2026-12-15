import { sanitizeInternalPath } from './pendingAuthIntent.js';
import { IS_DEMO_MODE, IS_CLOUD_MODE } from './demoMode.js';

const CART_PREFIX = 'unimart_cart_v1_';
const NOTIF_PREFIX = 'unimart_notifs_v1_';
const WORKSPACE_MODE_PREFIX = 'unimart_workspace_mode_v1_';
export const MAX_NOTIFICATIONS = 30;

/**
 * Stable non-empty account identifier string for storage scoping.
 * Scopes separately across Demo Mode, Cloud Mode (Firebase UIDs), and Java/MySQL Backend Mode.
 */
export function getAccountKey(user) {
  if (!user || user.id === undefined || user.id === null || user.id === '') return null;
  const prefix = IS_DEMO_MODE ? 'demo_' : IS_CLOUD_MODE ? 'cloud_' : 'backend_';
  const raw = String(user.id).replace(/[^a-zA-Z0-9_-]/g, '_');
  return raw ? `${prefix}${raw}` : null;
}

function safeReadJson(key, fallback) {
  if (!key) return fallback;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key, value) {
  if (!key) return false;
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/**
 * Persisted Cart Entries: store normalized unique listing IDs + lightweight snapshot metadata
 * ({ listingId, addedPrice, addedAt }) so listing validation reconciles live prices cleanly.
 */
export function readPersistedCart(user) {
  const acct = getAccountKey(user);
  if (!acct) return [];
  const raw = safeReadJson(`${CART_PREFIX}${acct}`, []);
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const normalized = [];
  for (const entry of raw) {
    const listingId = entry && (entry.listingId ?? entry.id);
    if (listingId === undefined || listingId === null || listingId === '') continue;
    const strId = String(listingId);
    if (seen.has(strId)) continue;
    seen.add(strId);
    normalized.push({
      listingId: strId,
      addedPrice: typeof entry.addedPrice === 'number' && Number.isFinite(entry.addedPrice) ? entry.addedPrice : null,
      addedTitle: typeof entry.addedTitle === 'string' && entry.addedTitle.trim() ? entry.addedTitle.trim() : null,
      addedAt: entry.addedAt || null
    });
  }
  return normalized;
}

export function writePersistedCart(user, entries) {
  const acct = getAccountKey(user);
  if (!acct) return false;
  const safeList = Array.isArray(entries) ? entries.slice(0, 50) : [];
  return safeWriteJson(`${CART_PREFIX}${acct}`, safeList);
}

/**
 * Bounded Account-Scoped Notifications
 */
export function readPersistedNotifications(user) {
  const acct = getAccountKey(user);
  if (!acct) return [];
  const raw = safeReadJson(`${NOTIF_PREFIX}${acct}`, []);
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const cleaned = [];
  for (const n of raw) {
    if (!n || typeof n !== 'object' || !n.id || !n.title) continue;
    const key = String(n.id);
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push({
      id: key,
      eventKey: n.eventKey || null,
      title: String(n.title),
      desc: String(n.desc || ''),
      icon: n.icon || 'notifications',
      read: Boolean(n.read),
      createdAt: n.createdAt || new Date().toISOString(),
      listingId: n.listingId != null ? String(n.listingId) : null,
      linkTo: typeof n.linkTo === 'string' ? sanitizeInternalPath(n.linkTo, null) : null
    });
  }
  return cleaned.slice(0, MAX_NOTIFICATIONS);
}

export function writePersistedNotifications(user, list) {
  const acct = getAccountKey(user);
  if (!acct) return false;
  const bounded = Array.isArray(list) ? list.slice(0, MAX_NOTIFICATIONS) : [];
  return safeWriteJson(`${NOTIF_PREFIX}${acct}`, bounded);
}

/**
 * Append a genuine account notification for another user (e.g. admin approval/rejection -> seller),
 * deduplicating recent identical eventKeys so repeated dispatches don't spam storage.
 */
export function appendNotificationForUserId(targetUserId, notification) {
  if (!targetUserId || !notification?.title) return;
  const acct = String(targetUserId).replace(/[^a-zA-Z0-9_-]/g, '_');
  const storageKey = `${NOTIF_PREFIX}${acct}`;
  const existing = safeReadJson(storageKey, []);
  const list = Array.isArray(existing) ? existing : [];

  if (notification.eventKey && list.some((n) => n?.eventKey === notification.eventKey)) {
    return;
  }

  const nextEntry = {
    id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    eventKey: notification.eventKey || null,
    title: String(notification.title),
    desc: String(notification.desc || ''),
    icon: notification.icon || 'notifications',
    read: false,
    createdAt: new Date().toISOString(),
    listingId: notification.listingId != null ? String(notification.listingId) : null,
    linkTo: typeof notification.linkTo === 'string' ? sanitizeInternalPath(notification.linkTo, null) : null
  };

  safeWriteJson(storageKey, [nextEntry, ...list].slice(0, MAX_NOTIFICATIONS));
}

export function formatNotificationTime(isoString) {
  if (!isoString) return 'Just now';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return 'Recently';
  const diffSec = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' }).format(date);
}

/**
 * Account-scoped UI workspace mode preference ('student' | 'admin') for dual-mode admins.
 * Strictly a client presentation preference — never an authorization credential.
 */
export function readWorkspaceMode(user) {
  const acct = getAccountKey(user);
  if (!acct) return null;
  try {
    const val = localStorage.getItem(`${WORKSPACE_MODE_PREFIX}${acct}`);
    return val === 'student' || val === 'admin' ? val : null;
  } catch {
    return null;
  }
}

export function writeWorkspaceMode(user, mode) {
  const acct = getAccountKey(user);
  if (!acct) return false;
  if (mode !== 'student' && mode !== 'admin') return false;
  try {
    localStorage.setItem(`${WORKSPACE_MODE_PREFIX}${acct}`, mode);
    return true;
  } catch {
    return false;
  }
}
