/**
 * UniMart Cloud Mode — Consolidated JSON API Application Router (Phase C2 + C3 + C4)
 *
 * Mounts all Health, Authentication, Marketplace Listing, Admin Moderation, Wishlist,
 * Seller Notification, and Buyer-Seller Messaging routes on one CloudRouter (`api/index.js`).
 *
 * Media upload & photo streaming routes run on the isolated `api/media.js` function.
 */

import { CloudRouter } from './httpUtils.js';
import { registerCloudAuthAndHealthRoutes } from './handlers/authHandlers.js';
import { registerCloudListingRoutes } from './handlers/listingHandlers.js';
import { registerCloudAdminModerationRoutes } from './handlers/adminModerationHandlers.js';
import { registerCloudWishlistRoutes } from './handlers/wishlistHandlers.js';
import { registerCloudNotificationRoutes } from './handlers/notificationHandlers.js';
import { registerCloudMessagingRoutes } from './handlers/messagingHandlers.js';
import { registerCloudReportAndFeedbackRoutes } from './handlers/reportFeedbackHandlers.js';
import { registerCloudSellerReviewRoutes } from './handlers/sellerReviewHandlers.js';
import { registerCloudSavedSearchRoutes } from './handlers/savedSearchHandlers.js';
import { registerCloudAnalyticsRoutes } from './handlers/analyticsHandlers.js';

let sharedRouter = null;

export function createCloudRouter() {
  const router = new CloudRouter();
  registerCloudAuthAndHealthRoutes(router);
  registerCloudListingRoutes(router);
  registerCloudAdminModerationRoutes(router);
  registerCloudWishlistRoutes(router);
  registerCloudNotificationRoutes(router);
  registerCloudMessagingRoutes(router);
  registerCloudReportAndFeedbackRoutes(router);
  registerCloudSellerReviewRoutes(router);
  registerCloudSavedSearchRoutes(router);
  registerCloudAnalyticsRoutes(router);
  return router;
}

export async function handleCloudApiRequest(req, res) {
  if (!sharedRouter) {
    sharedRouter = createCloudRouter();
  }
  await sharedRouter.handle(req, res);
}
