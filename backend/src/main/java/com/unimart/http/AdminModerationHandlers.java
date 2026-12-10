package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.CsrfGuard;
import com.unimart.auth.RateLimiter;
import com.unimart.config.AuthSettings;
import com.unimart.dao.ListingDao.PublicListingsPage;
import com.unimart.marketplace.ListingValidator;
import com.unimart.marketplace.ModerationService;
import com.unimart.model.AdminSummaryRecord;
import com.unimart.model.AuthSession;
import com.unimart.model.ListingRecord;
import com.unimart.model.PendingEditRecord;

import java.io.IOException;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * HTTP handlers for UniMart M4.2 server-authoritative administrative listing moderation endpoints.
 */
public class AdminModerationHandlers {
  private static final int ADMIN_WRITE_LIMIT = 60;
  private static final long WRITE_WINDOW_SECONDS = 60L;

  private final ModerationService moderationService;
  private final AuthGuard authGuard;
  private final AuthSettings authSettings;
  private final RateLimiter rateLimiter;

  public AdminModerationHandlers(
      ModerationService moderationService,
      AuthGuard authGuard,
      AuthSettings authSettings,
      RateLimiter rateLimiter
  ) {
    this.moderationService = Objects.requireNonNull(moderationService);
    this.authGuard = Objects.requireNonNull(authGuard);
    this.authSettings = Objects.requireNonNull(authSettings);
    this.rateLimiter = Objects.requireNonNull(rateLimiter);
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/admin/summary", this::handleSummary);
    router.register("GET", "/api/admin/listings", this::handleListAdminCatalog);
    router.register("GET", "/api/admin/listings/{id}", this::handleGetAdminListing);
    router.register("GET", "/api/admin/listings/{id}/pending-edit", this::handleGetPendingEdit);
    router.register("POST", "/api/admin/listings/{id}/approve", this::handleApproveListing);
    router.register("POST", "/api/admin/listings/{id}/reject", this::handleRejectListing);
    router.register("POST", "/api/admin/listings/{id}/remove", this::handleRemoveListing);
    router.register("POST", "/api/admin/listings/{id}/pending-edit/approve", this::handleApprovePendingEdit);
    router.register("POST", "/api/admin/listings/{id}/pending-edit/reject", this::handleRejectPendingEdit);
  }

  private static final class ListingDecisionBody {
    Integer expectedListingVersion;
    Integer version;
    String reason;
  }

  private static final class PendingEditDecisionBody {
    Integer expectedListingVersion;
    Integer expectedProposalVersion;
    String reason;
  }

  private void handleSummary(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    AdminSummaryRecord summary = moderationService.getAdminSummary(adminSession.user());
    JsonUtil.sendJson(exchange, 200, Map.of("summary", summary.toMap()));
  }

  private void handleListAdminCatalog(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    Map<String, String> query = ListingHandlers.parseQueryParams(exchange.getRequestURI().getRawQuery());
    PublicListingsPage page = moderationService.listAdminListings(adminSession.user(), query);

    List<Map<String, Object>> items = page.items().stream()
        .map(item -> item.toResponseMap(true))
        .toList();
    Map<String, Object> pagination = new LinkedHashMap<>();
    pagination.put("page", page.page());
    pagination.put("pageSize", page.pageSize());
    pagination.put("total", page.total());
    pagination.put("totalPages", page.totalPages());

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("items", items);
    body.put("pagination", pagination);
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleGetAdminListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    ListingRecord listing = moderationService.getAdminListingDetail(adminSession.user(), listingId);
    JsonUtil.sendJson(exchange, 200, Map.of("listing", listing.toResponseMap(true)));
  }

  private void handleGetPendingEdit(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    ListingRecord live = moderationService.getAdminListingDetail(adminSession.user(), listingId);
    PendingEditRecord edit = moderationService.getAdminPendingEdit(adminSession.user(), listingId);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", live.toResponseMap(true));
    body.put("pendingEdit", edit.toResponseMap(live));
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleApproveListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    enforceAdminRateLimit(exchange, adminSession.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    ListingDecisionBody req = JsonUtil.readJsonObject(exchange, ListingDecisionBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    Integer expectedVersion = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;

    ListingRecord updated = moderationService.approveInitialListing(adminSession.user(), listingId, expectedVersion);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", updated.toResponseMap(true));
    body.put("message", "Listing approved and published.");
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleRejectListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    enforceAdminRateLimit(exchange, adminSession.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    ListingDecisionBody req = JsonUtil.readJsonObject(exchange, ListingDecisionBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    Integer expectedVersion = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;

    ListingRecord updated = moderationService.rejectInitialListing(
        adminSession.user(), listingId, expectedVersion, req.reason
    );
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", updated.toResponseMap(true));
    body.put("message", "Listing rejected with feedback.");
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleRemoveListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    enforceAdminRateLimit(exchange, adminSession.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    ListingDecisionBody req = JsonUtil.readJsonObject(exchange, ListingDecisionBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    Integer expectedVersion = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;

    moderationService.removeListingByAdmin(adminSession.user(), listingId, expectedVersion, req.reason);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("removed", true);
    body.put("id", listingId);
    body.put("message", "Listing removed by administration.");
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleApprovePendingEdit(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    enforceAdminRateLimit(exchange, adminSession.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    PendingEditDecisionBody req = JsonUtil.readJsonObject(
        exchange, PendingEditDecisionBody.class, JsonUtil.AUTH_MAX_BODY_BYTES
    );

    ListingRecord updated = moderationService.approvePendingEdit(
        adminSession.user(), listingId, req.expectedListingVersion, req.expectedProposalVersion
    );
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", updated.toResponseMap(true));
    body.put("message", "Proposed edits approved.");
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleRejectPendingEdit(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    enforceAdminRateLimit(exchange, adminSession.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    PendingEditDecisionBody req = JsonUtil.readJsonObject(
        exchange, PendingEditDecisionBody.class, JsonUtil.AUTH_MAX_BODY_BYTES
    );

    ListingRecord updated = moderationService.rejectPendingEdit(
        adminSession.user(), listingId, req.expectedListingVersion, req.expectedProposalVersion, req.reason
    );
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", updated.toResponseMap(true));
    body.put("message", "Proposed edits rejected; live listing unchanged.");
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void enforceAdminRateLimit(HttpExchange exchange, long userId) {
    String clientIp = JsonUtil.extractClientIp(exchange);
    rateLimiter.checkAndConsume(
        "admin:moderate:" + userId + ":" + clientIp,
        ADMIN_WRITE_LIMIT,
        Duration.ofSeconds(WRITE_WINDOW_SECONDS),
        "Too many administrative moderation requests. Please wait."
    );
  }
}
