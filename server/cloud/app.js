/**
 * UniMart Cloud Mode — Consolidated JSON API Application Router (Phase C2 + C3)
 *
 * Mounts all Health, Authentication, Marketplace Listing, Admin Moderation, Wishlist,
 * and Seller Notification routes on one CloudRouter (`api/index.js`).
 *
 * Media upload & photo streaming routes run on the isolated `api/media.js` function.
 * Phase C4 Messaging endpoints explicitly return structured JSON 501 responses until C4.
 */

import { CloudRouter, applyNoStoreHeaders, sendJson } from './httpUtils.js';
import { registerCloudAuthAndHealthRoutes } from './handlers/authHandlers.js';
import { registerCloudListingRoutes } from './handlers/listingHandlers.js';
import { registerCloudAdminModerationRoutes } from './handlers/adminModerationHandlers.js';
import { registerCloudWishlistRoutes } from './handlers/wishlistHandlers.js';
import { registerCloudNotificationRoutes } from './handlers/notificationHandlers.js';

function registerDeferredC4MessagingNotices(router) {
  const pendingC4 = async ({ res }) => {
    applyNoStoreHeaders(res);
    sendJson(res, 501, {
      error: 'Not Implemented',
      code: 'CLOUD_C4_PENDING',
      message: 'Cloud Mode cross-device messaging is scheduled for Phase C4 and is not yet enabled.'
    });
  };

  router.register('GET', '/api/conversations/unread-count', pendingC4);
  router.register('GET', '/api/conversations', pendingC4);
  router.register('POST', '/api/conversations', pendingC4);
  router.register('GET', '/api/conversations/{id}', pendingC4);
  router.register('GET', '/api/conversations/{id}/messages', pendingC4);
  router.register('POST', '/api/conversations/{id}/messages', pendingC4);
  router.register('POST', '/api/conversations/{id}/read', pendingC4);
  router.register('PUT', '/api/conversations/{id}/messages/{messageId}/reaction', pendingC4);
  router.register('DELETE', '/api/conversations/{id}/messages/{messageId}/reaction', pendingC4);
}

let sharedRouter = null;

export function createCloudRouter() {
  const router = new CloudRouter();
  registerCloudAuthAndHealthRoutes(router);
  registerCloudListingRoutes(router);
  registerCloudAdminModerationRoutes(router);
  registerCloudWishlistRoutes(router);
  registerCloudNotificationRoutes(router);
  registerDeferredC4MessagingNotices(router);
  return router;
}

export async function handleCloudApiRequest(req, res) {
  if (!sharedRouter) {
    sharedRouter = createCloudRouter();
  }
  await sharedRouter.handle(req, res);
}
