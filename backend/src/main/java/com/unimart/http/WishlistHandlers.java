package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.CsrfGuard;
import com.unimart.auth.RateLimiter;
import com.unimart.config.AuthSettings;
import com.unimart.marketplace.ListingValidator;
import com.unimart.marketplace.WishlistService;
import com.unimart.marketplace.WishlistService.WishlistSnapshot;
import com.unimart.model.AuthSession;

import java.io.IOException;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Authenticated HTTP handlers for persistent wishlist endpoints (/api/wishlist).
 */
public class WishlistHandlers {
  private static final int WRITE_LIMIT = 60;
  private static final long WRITE_WINDOW_SECONDS = 60L;

  private final WishlistService wishlistService;
  private final AuthGuard authGuard;
  private final AuthSettings authSettings;
  private final RateLimiter rateLimiter;

  public WishlistHandlers(
      WishlistService wishlistService,
      AuthGuard authGuard,
      AuthSettings authSettings,
      RateLimiter rateLimiter
  ) {
    this.wishlistService = Objects.requireNonNull(wishlistService);
    this.authGuard = Objects.requireNonNull(authGuard);
    this.authSettings = Objects.requireNonNull(authSettings);
    this.rateLimiter = Objects.requireNonNull(rateLimiter);
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/wishlist", this::handleGetWishlist);
    router.register("PUT", "/api/wishlist/{id}", this::handleSaveWishlistItem);
    router.register("DELETE", "/api/wishlist/{id}", this::handleRemoveWishlistItem);
  }

  private void handleGetWishlist(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    WishlistSnapshot snapshot = wishlistService.getWishlist(session.user());
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("items", snapshot.items());
    body.put("listingIds", snapshot.listingIds());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleSaveWishlistItem(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit(exchange, session.user().id());
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    JsonUtil.sendJson(exchange, 200, wishlistService.saveListing(listingId, session.user()));
  }

  private void handleRemoveWishlistItem(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit(exchange, session.user().id());
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    JsonUtil.sendJson(exchange, 200, wishlistService.removeListing(listingId, session.user()));
  }

  private void enforceRateLimit(HttpExchange exchange, long userId) {
    String clientIp = JsonUtil.extractClientIp(exchange);
    rateLimiter.checkAndConsume(
        "wishlist:write:" + userId + ":" + clientIp,
        WRITE_LIMIT,
        Duration.ofSeconds(WRITE_WINDOW_SECONDS),
        "Too many saved item updates. Please wait before trying again."
    );
  }
}
