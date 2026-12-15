/**
 * UniMart Application Mode Resolver
 *
 * Three explicit, mutually exclusive modes:
 *   - 'backend'  (default): Ordinary local Java HttpServer + MySQL V007 (/api/*)
 *   - 'cloud'    (VITE_APP_MODE=cloud): Genuine online Firebase Auth + Firestore + Vercel Serverless (/api/*)
 *   - 'demo' / 'showcase' (VITE_DEMO_MODE=true [+ VITE_PUBLIC_SHOWCASE=true]): Isolated browser-local simulation
 *
 * Conflicting environment flags fail loudly rather than silently enabling the wrong mode.
 */

const rawAppMode = String(import.meta.env.VITE_APP_MODE || '').trim().toLowerCase();
const rawDemoFlag = import.meta.env.VITE_DEMO_MODE === 'true';
const rawShowcaseFlag = import.meta.env.VITE_PUBLIC_SHOWCASE === 'true';

const VALID_APP_MODES = new Set(['', 'backend', 'cloud', 'demo', 'showcase']);

if (!VALID_APP_MODES.has(rawAppMode)) {
  throw new Error(
    `[UniMart] Invalid VITE_APP_MODE="${rawAppMode}". Expected one of: backend, cloud, demo, showcase.`
  );
}

if (rawAppMode === 'cloud' && (rawDemoFlag || rawShowcaseFlag)) {
  throw new Error(
    '[UniMart] Conflicting mode configuration: VITE_APP_MODE=cloud cannot be combined with VITE_DEMO_MODE=true or VITE_PUBLIC_SHOWCASE=true.'
  );
}

if (rawAppMode === 'backend' && (rawDemoFlag || rawShowcaseFlag)) {
  throw new Error(
    '[UniMart] Conflicting mode configuration: VITE_APP_MODE=backend cannot be combined with VITE_DEMO_MODE=true or VITE_PUBLIC_SHOWCASE=true.'
  );
}

export const IS_CLOUD_MODE = rawAppMode === 'cloud';
export const IS_DEMO_MODE = !IS_CLOUD_MODE && (rawDemoFlag || rawAppMode === 'demo' || rawAppMode === 'showcase');
export const IS_PUBLIC_SHOWCASE = IS_DEMO_MODE && (rawShowcaseFlag || rawAppMode === 'showcase');
export const IS_CLOUD_GOOGLE_AUTH_ENABLED =
  IS_CLOUD_MODE && import.meta.env.VITE_CLOUD_GOOGLE_AUTH_ENABLED === 'true';

export const APP_MODE = IS_CLOUD_MODE
  ? 'cloud'
  : IS_PUBLIC_SHOWCASE
    ? 'showcase'
    : IS_DEMO_MODE
      ? 'demo'
      : 'backend';
