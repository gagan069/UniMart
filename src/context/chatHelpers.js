import {
  MAX_CHAT_MESSAGE_LENGTH,
  computeContiguousSeq,
  mergeBackendMessages
} from '../api/chatMapper.js';

export const DEMO_STORAGE_PREFIX = 'unimart_chat_conversations_v6_';
export const BACKEND_DRAFTS_PREFIX = 'unimart_chat_drafts_v1_';

export const POLL_ACTIVE_MS = 2000;
export const POLL_INBOX_MS = 5000;
export const POLL_MINIMIZED_MS = 12000;
export const POLL_MAX_BACKOFF_MS = 30000;
export const CLOUD_FALLBACK_ACTIVE_MS = 15000;
export const CLOUD_FALLBACK_INBOX_MS = 30000;
export const CLOUD_FALLBACK_MINIMIZED_MS = 60000;
export const CLOUD_FALLBACK_MAX_BACKOFF_MS = 120000;
export const INITIAL_HISTORY_LIMIT = 40;
export const MAX_CATCHUP_PAGES = 5;
export const MAX_REACTION_REFRESH_LIMIT = 100;

export function loadDemoConversations(acctKey) {
  if (!acctKey) return [];
  try {
    const saved = localStorage.getItem(`${DEMO_STORAGE_PREFIX}${acctKey}`);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {
    console.warn('Failed to load chat history', e);
  }
  return [];
}

export function loadStoredDrafts(acctKey) {
  if (!acctKey) return {};
  try {
    const raw = localStorage.getItem(`${BACKEND_DRAFTS_PREFIX}${acctKey}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const cleaned = {};
    Object.entries(parsed).forEach(([convId, text]) => {
      if (typeof text === 'string' && text.length > 0) {
        cleaned[String(convId)] = text.slice(0, MAX_CHAT_MESSAGE_LENGTH);
      }
    });
    return cleaned;
  } catch {
    return {};
  }
}

export function saveStoredDrafts(acctKey, drafts) {
  if (!acctKey) return;
  const key = `${BACKEND_DRAFTS_PREFIX}${acctKey}`;
  try {
    const entries = Object.entries(drafts || {})
      .filter(([, text]) => typeof text === 'string' && text.length > 0)
      .slice(-50);
    if (entries.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(Object.fromEntries(entries)));
    }
  } catch {
    // Non-authoritative UI drafts: ignore storage errors
  }
}

export function createClientMessageId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `cm_${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `cm_${Date.now().toString(36)}_${rand}`;
}

export function createInitialThreadState() {
  return {
    items: [],
    hasMore: false,
    nextBeforeSeq: null,
    contiguousSeq: 0,
    loadedInitial: false,
    loadingInitial: false,
    loadingOlder: false,
    error: null
  };
}

export function buildErrorNotice(err, fallback = 'Unable to complete chat request.') {
  if (!err) return fallback;
  if (err.status === 401) return 'Your session has expired. Please sign in again.';
  if (err.status === 403) return err.message || 'Action not permitted for your account.';
  if (err.status === 404) return err.message || 'Conversation or listing not found.';
  if (err.status === 409) return err.message || 'Action conflict detected.';
  if (err.status === 429) {
    return err.retryAfterSeconds
      ? `Too many requests. Please wait ${err.retryAfterSeconds}s and try again.`
      : 'Too many requests. Please slow down briefly.';
  }
  if (err.status === 0 || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
    return 'Network unavailable. Check your connection and retry.';
  }
  return err.message || fallback;
}

/**
 * Reconcile a confirmed outgoing send or retry into thread state without
 * falsely marking initial history complete before the initial history query
 * finishes (prevents skipping unincorporated historical messages).
 */
export function reconcileSendOutcomeInThread(currThread, mappedMsg, otherLastReadSeq = 0) {
  const curr = currThread || createInitialThreadState();
  const merged = mappedMsg
    ? mergeBackendMessages(curr.items, [mappedMsg], otherLastReadSeq)
    : curr.items;
  return {
    ...curr,
    items: merged,
    loadedInitial: Boolean(curr.loadedInitial),
    contiguousSeq: curr.loadedInitial
      ? computeContiguousSeq(merged, curr.contiguousSeq)
      : curr.contiguousSeq
  };
}
