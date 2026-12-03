const PENDING_INTENT_KEY = 'unimart_pending_auth_intent_v1';
const INTENT_MAX_AGE_MS = 15 * 60 * 1000;
const ALLOWED_ACTION_TYPES = new Set(['save', 'add_to_cart', 'open_chat', 'open_sell']);

/**
 * Validates that a return path is strictly an internal app path (prevents open redirects).
 */
export function sanitizeInternalPath(rawPath, fallback = '/') {
  if (typeof rawPath !== 'string') return fallback;
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return fallback;
  }
  if (/^\/https?:/i.test(trimmed) || /javascript:/i.test(trimmed)) {
    return fallback;
  }
  if (trimmed === '/login' || trimmed.startsWith('/login?') || trimmed === '/register' || trimmed.startsWith('/register?')) {
    return fallback;
  }
  return trimmed;
}

export function savePendingAuthIntent({ returnTo = '/', returnFrom = null, action = null } = {}) {
  try {
    const safeReturnTo = sanitizeInternalPath(returnTo, '/');
    const safeReturnFrom =
      typeof returnFrom === 'string' && returnFrom.trim()
        ? sanitizeInternalPath(returnFrom, null)
        : null;
    let safeAction = null;
    if (action && ALLOWED_ACTION_TYPES.has(action.type)) {
      safeAction = {
        type: action.type,
        listingId: action.listingId != null ? String(action.listingId) : null
      };
    }
    sessionStorage.setItem(
      PENDING_INTENT_KEY,
      JSON.stringify({
        returnTo: safeReturnTo,
        returnFrom: safeReturnFrom,
        action: safeAction,
        createdAt: Date.now()
      })
    );
  } catch {
    // Ignore storage failures cleanly
  }
}

export function peekPendingAuthIntent() {
  try {
    const raw = sessionStorage.getItem(PENDING_INTENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.createdAt === 'number' && Date.now() - parsed.createdAt > INTENT_MAX_AGE_MS) {
      sessionStorage.removeItem(PENDING_INTENT_KEY);
      return null;
    }
    return {
      returnTo: sanitizeInternalPath(parsed.returnTo, '/'),
      returnFrom:
        typeof parsed.returnFrom === 'string' && parsed.returnFrom.trim()
          ? sanitizeInternalPath(parsed.returnFrom, null)
          : null,
      action:
        parsed.action && ALLOWED_ACTION_TYPES.has(parsed.action.type)
          ? parsed.action
          : null
    };
  } catch {
    return null;
  }
}

export function consumePendingAuthIntent(expectedType = null) {
  const intent = peekPendingAuthIntent();
  if (!intent) return null;
  if (expectedType && intent.action?.type !== expectedType) {
    return null;
  }
  try {
    sessionStorage.removeItem(PENDING_INTENT_KEY);
  } catch {
    // ignore
  }
  return intent;
}

export function clearPendingAuthIntent() {
  try {
    sessionStorage.removeItem(PENDING_INTENT_KEY);
  } catch {
    // ignore
  }
}
