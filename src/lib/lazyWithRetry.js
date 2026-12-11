import { lazy } from 'react';

const CHUNK_RETRY_PREFIX = 'unimart_chunk_retry_';
const RETRY_WINDOW_MS = 60_000;

function isChunkLoadError(err) {
  const msg = String(err?.message || err || '');
  return (
    err?.name === 'ChunkLoadError' ||
    /Loading chunk [\w-]+ failed/i.test(msg) ||
    /Failed to fetch dynamically imported module/i.test(msg) ||
    /Importing a module script failed/i.test(msg) ||
    /error loading dynamically imported module/i.test(msg)
  );
}

/**
 * Wraps React.lazy with a bounded single-reload guard for stale deployment chunks
 * so users never get stuck on a broken dynamic import or infinite reload loop.
 */
export function lazyWithRetry(importer, chunkKey = 'route') {
  return lazy(async () => {
    const storageKey = `${CHUNK_RETRY_PREFIX}${chunkKey}`;
    try {
      const mod = await importer();
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        // ignore storage restrictions
      }
      return mod;
    } catch (err) {
      if (typeof window !== 'undefined' && isChunkLoadError(err)) {
        try {
          const prevAttemptMs = Number(sessionStorage.getItem(storageKey) || 0);
          if (!prevAttemptMs || Date.now() - prevAttemptMs > RETRY_WINDOW_MS) {
            sessionStorage.setItem(storageKey, String(Date.now()));
            window.location.reload();
            return new Promise(() => {});
          }
        } catch {
          // fall through to ErrorBoundary if sessionStorage is unavailable
        }
      }
      throw err;
    }
  });
}
