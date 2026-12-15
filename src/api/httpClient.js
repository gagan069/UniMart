/**
 * Shared HTTP client utilities for UniMart backend API communication.
 * Enforces same-origin cookie credentials, CSRF custom header, structured error normalization,
 * AbortController propagation, and bounded GET-only transient retry.
 */

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR', retryAfterSeconds = null, details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
  }

  get isConflict() {
    return this.status === 409;
  }

  get isAuthError() {
    return this.status === 401;
  }

  get isForbidden() {
    return this.status === 403;
  }
}

export function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

function waitMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export async function apiRequest(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const isGet = method === 'GET';
  const maxAttempts = isGet ? (options.maxGetAttempts || 2) : 1;
  const headers = {
    'X-Requested-With': 'UniMart',
    ...(options.headers || {})
  };

  if (options.body !== undefined && options.body !== null && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        method,
        headers,
        credentials: 'same-origin'
      });

      const contentType = response.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');
      const payload = isJson ? await response.json().catch(() => null) : null;

      if (response.ok) {
        return payload ?? {};
      }

      if (isGet && response.status === 503 && attempt < maxAttempts) {
        await waitMs(250 * attempt, options.signal);
        continue;
      }

      const retryHeader = response.headers.get('Retry-After');
      const retryAfterSeconds = payload?.retryAfterSeconds ?? (retryHeader ? Number(retryHeader) : null);

      throw new ApiError(
        payload?.message || payload?.error || `Request failed (${response.status})`,
        {
          status: response.status,
          code: payload?.code || 'REQUEST_FAILED',
          retryAfterSeconds: Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : null,
          details: payload
        }
      );
    } catch (err) {
      if (isAbortError(err) || err instanceof ApiError) {
        throw err;
      }
      if (isGet && attempt < maxAttempts) {
        await waitMs(250 * attempt, options.signal);
        continue;
      }
      throw new ApiError('Unable to reach UniMart server. Check your connection and try again.', {
        status: 0,
        code: 'NETWORK_ERROR'
      });
    }
  }
}
