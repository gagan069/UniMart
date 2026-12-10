/**
 * UniMart Cloud Mode — Consolidated API Application Router
 *
 * Mounts all Phase C2 Health & Authentication routes on one CloudRouter instance
 * shared identically by Vercel Serverless (`api/index.js`) and local Cloud dev (`localDevServer.mjs`).
 *
 * Future C3 (marketplace/moderation/wishlist/notifications) and C4 (messaging) endpoints
 * return explicit structured JSON 501 responses during C2 rather than silent fallbacks or HTML.
 */

import { CloudRouter, applyNoStoreHeaders, sendJson } from './httpUtils.js';
import { registerCloudAuthAndHealthRoutes } from './handlers/authHandlers.js';

function registerDeferredPhaseNotices(router) {
  const pendingNotice = (phase, domain) => async ({ res }) => {
    applyNoStoreHeaders(res);
    sendJson(res, 501, {
      error: 'Not Implemented',
      code: `CLOUD_${phase}_PENDING`,
      message: `Cloud Mode ${domain} APIs are scheduled for Phase ${phase} and are not enabled in Phase C2.`
    });
  };

  // C3 deferred marketplace, moderation, wishlist & notifications endpoints
  router.register('GET', '/api/listings', pendingNotice('C3', 'marketplace catalog'));
  router.register('POST', '/api/listings', pendingNotice('C3', 'marketplace listings'));
  router.register('GET', '/api/listings/mine', pendingNotice('C3', 'seller listings'));
  router.register('GET', '/api/listings/{id}', pendingNotice('C3', 'listing details'));
  router.register('GET', '/api/wishlist', pendingNotice('C3', 'wishlist'));
  router.register('GET', '/api/notifications', pendingNotice('C3', 'notifications'));
  router.register('GET', '/api/admin/summary', pendingNotice('C3', 'admin moderation'));
  router.register('GET', '/api/admin/listings', pendingNotice('C3', 'admin moderation'));

  // C4 deferred messaging endpoints
  router.register('GET', '/api/conversations/unread-count', pendingNotice('C4', 'messaging'));
  router.register('GET', '/api/conversations', pendingNotice('C4', 'messaging'));
  router.register('POST', '/api/conversations', pendingNotice('C4', 'messaging'));
}

let sharedRouter = null;

export function createCloudRouter() {
  const router = new CloudRouter();
  registerCloudAuthAndHealthRoutes(router);
  registerDeferredPhaseNotices(router);
  return router;
}

export async function handleCloudApiRequest(req, res) {
  if (!sharedRouter) {
    sharedRouter = createCloudRouter();
  }
  await sharedRouter.handle(req, res);
}
