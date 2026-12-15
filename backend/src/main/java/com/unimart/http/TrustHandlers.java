package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.CsrfGuard;
import com.unimart.auth.RateLimiter;
import com.unimart.config.AuthSettings;
import com.unimart.dao.TrustDao;
import com.unimart.dao.TrustDao.FeedbackCreateOutcome;
import com.unimart.marketplace.ListingCatalog;
import com.unimart.marketplace.ListingValidator;
import com.unimart.model.AuthSession;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingRecord;

import java.io.IOException;
import java.math.BigDecimal;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;

/**
 * HTTP handlers for UniMart F2 Trust, Reports, Website Feedback, Seller Ratings/Reviews,
 * Account-Scoped Saved Searches, Seller Storefront Listings, and 6h-Deduplicated Analytics.
 */
public class TrustHandlers {

  private final TrustDao trustDao;
  private final AuthGuard authGuard;
  private final AuthSettings authSettings;
  private final RateLimiter rateLimiter;

  public TrustHandlers(
      TrustDao trustDao,
      AuthGuard authGuard,
      AuthSettings authSettings,
      RateLimiter rateLimiter
  ) {
    this.trustDao = Objects.requireNonNull(trustDao);
    this.authGuard = Objects.requireNonNull(authGuard);
    this.authSettings = Objects.requireNonNull(authSettings);
    this.rateLimiter = Objects.requireNonNull(rateLimiter);
  }

  public void registerRoutes(ApiRouter router) {
    // Reports
    router.register("POST", "/api/reports", this::handleCreateReport);
    router.register("GET", "/api/reports/mine", this::handleGetMyReports);
    router.register("GET", "/api/admin/reports", this::handleAdminListReports);
    router.register("PATCH", "/api/admin/reports/{id}", this::handleAdminPatchReport);

    // Website Feedback
    router.register("POST", "/api/feedback", this::handleCreateFeedback);
    router.register("GET", "/api/feedback/mine", this::handleGetMyFeedback);
    router.register("GET", "/api/admin/feedback", this::handleAdminListFeedback);
    router.register("PATCH", "/api/admin/feedback/{id}", this::handleAdminPatchFeedback);

    // Seller Reviews & Public Seller Storefront
    router.register("GET", "/api/sellers/{id}/reviews", this::handleGetSellerReviews);
    router.register("POST", "/api/sellers/{id}/reviews", this::handleCreateSellerReview);
    router.register("PUT", "/api/sellers/{id}/reviews/mine", this::handleUpdateMyReview);
    router.register("DELETE", "/api/sellers/{id}/reviews/mine", this::handleDeleteMyReview);
    router.register("POST", "/api/admin/reviews/{id}/moderate", this::handleModerateSellerReview);
    router.register("GET", "/api/sellers/{id}/listings", this::handleGetSellerListings);

    // Saved Searches
    router.register("GET", "/api/saved-searches", this::handleListSavedSearches);
    router.register("POST", "/api/saved-searches", this::handleCreateSavedSearch);
    router.register("PATCH", "/api/saved-searches/{id}", this::handleRenameSavedSearch);
    router.register("DELETE", "/api/saved-searches/{id}", this::handleDeleteSavedSearch);

    // Analytics & View Tracking
    router.register("GET", "/api/listings/mine/analytics", this::handleGetSellerAnalytics);
    router.register("POST", "/api/listings/{id}/view", this::handleRecordListingView);
  }

  // ── DTO Payloads ───────────────────────────────────────────────────────────

  private static final class ReportCreateBody {
    String type;
    String targetListingId;
    String targetSellerId;
    String conversationId;
    String reasonCategory;
    String reason_category;
    String explanation;
  }

  private static final class AdminReportPatchBody {
    String status;
    Integer expectedVersion;
    Integer version;
    String resolutionNote;
  }

  private static final class FeedbackCreateBody {
    String category;
    String subject;
    String body;
    String clientRequestId;
    Map<String, Object> context;
  }

  private static final class AdminFeedbackPatchBody {
    String status;
    Integer expectedVersion;
    Integer version;
    String adminNote;
  }

  private static final class ReviewPayloadBody {
    Integer rating;
    String comment;
  }

  private static final class ModerateReviewBody {
    Boolean hidden;
    String reason;
  }

  private static final class SavedSearchCreateBody {
    String name;
    String q;
    String search;
    String categoryId;
    String category;
    Object minPrice;
    Object maxPrice;
    Object conditions;
    String meetupSpot;
    String sort;
    Map<String, Object> filters;
  }

  private static final class SavedSearchRenameBody {
    String name;
  }

  private static final class ViewPingBody {
    String viewerKey;
  }

  // ── 1. Reports ─────────────────────────────────────────────────────────────

  private void handleCreateReport(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    rateLimiter.checkAndConsume(
        "reports:create:" + session.user().id(),
        10,
        Duration.ofSeconds(900),
        "Too many reports submitted recently. Please wait before submitting another."
    );

    ReportCreateBody req = JsonUtil.readJsonObject(exchange, ReportCreateBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    String type = req.type == null ? "" : req.type.trim().toLowerCase(Locale.ROOT);
    if (!"listing".equals(type) && !"seller".equals(type)) {
      throw ApiException.badRequest("INVALID_REPORT_TYPE", "Report type must be 'listing' or 'seller'.");
    }

    String reason = req.reasonCategory != null ? req.reasonCategory : req.reason_category;
    String normReason = reason == null ? "" : reason.trim().toLowerCase(Locale.ROOT);
    var validSet = "listing".equals(type) ? TrustDao.LISTING_REPORT_REASONS : TrustDao.SELLER_REPORT_REASONS;
    if (!validSet.contains(normReason)) {
      throw ApiException.badRequest("INVALID_REPORT_REASON", "Please select a valid report reason category.");
    }

    String explanation = req.explanation == null ? "" : req.explanation.trim();
    if (explanation.length() < 10 || explanation.length() > 1000) {
      throw ApiException.badRequest("INVALID_REPORT_EXPLANATION", "Explanation must be between 10 and 1000 characters.");
    }

    Long targetListingId = "listing".equals(type)
        ? ListingValidator.parsePositiveId(req.targetListingId, "INVALID_LISTING_ID", "Target listing ID is invalid.")
        : null;
    Long targetSellerId = "seller".equals(type)
        ? ListingValidator.parsePositiveId(req.targetSellerId, "INVALID_SELLER_ID", "Target seller ID is invalid.")
        : null;
    Long conversationId = req.conversationId != null && !req.conversationId.isBlank()
        ? ListingValidator.parsePositiveId(req.conversationId, "INVALID_CONVERSATION_ID", "Invalid conversation ID.")
        : null;

    try {
      Map<String, Object> report = trustDao.createReport(
          session.user(),
          type,
          targetListingId,
          targetSellerId,
          conversationId,
          normReason,
          explanation
      );
      JsonUtil.sendJson(exchange, 201, Map.of(
          "report", report,
          "message", "Report submitted for campus administration review."
      ));
    } catch (SQLException ex) {
      System.err.println("[REPORTS] Create failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to submit report right now.");
    }
  }

  private void handleGetMyReports(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    try {
      JsonUtil.sendJson(exchange, 200, Map.of("items", trustDao.findMyReports(session.user().id())));
    } catch (SQLException ex) {
      System.err.println("[REPORTS] My list failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load reports.");
    }
  }

  private void handleAdminListReports(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    authGuard.requireAdmin(exchange);
    Map<String, String> q = parseQueryParams(exchange.getRequestURI().getRawQuery());

    String typeFilter = normalizeFilter(q.get("type"), "all");
    String statusFilter = normalizeFilter(q.get("status"), "all");
    String reasonFilter = normalizeFilter(q.get("reasonCategory"), "all");
    int page = parsePositiveInt(q.get("page"), 1, "page");
    int pageSize = Math.min(parsePositiveInt(q.get("pageSize"), 20, "pageSize"), 50);

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.findAdminReports(typeFilter, statusFilter, reasonFilter, page, pageSize));
    } catch (SQLException ex) {
      System.err.println("[REPORTS] Admin query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load admin report queue.");
    }
  }

  private void handleAdminPatchReport(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    rateLimiter.checkAndConsume(
        "admin:reports:" + adminSession.user().id(),
        60,
        Duration.ofSeconds(60),
        "Too many report moderation updates. Please wait."
    );

    long reportId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_REPORT_ID",
        "Report ID must be a positive integer."
    );
    AdminReportPatchBody req = JsonUtil.readJsonObject(exchange, AdminReportPatchBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    String nextStatus = req.status == null ? "" : req.status.trim().toLowerCase(Locale.ROOT);
    if (!List.of("under_review", "resolved", "dismissed").contains(nextStatus)) {
      throw ApiException.badRequest("INVALID_REPORT_STATUS", "Status must be 'under_review', 'resolved', or 'dismissed'.");
    }
    Integer expectedVersion = req.expectedVersion != null ? req.expectedVersion : req.version;
    if (expectedVersion == null || expectedVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedVersion must be a positive integer.");
    }
    String note = req.resolutionNote == null ? null : req.resolutionNote.trim();
    if (note != null && note.length() > 1000) note = note.substring(0, 1000);
    if (("resolved".equals(nextStatus) || "dismissed".equals(nextStatus)) && (note == null || note.length() < 3)) {
      throw ApiException.badRequest("RESOLUTION_NOTE_REQUIRED", "Please provide a brief resolution note (at least 3 characters).");
    }

    try {
      Map<String, Object> updated = trustDao.updateAdminReport(reportId, adminSession.user(), nextStatus, expectedVersion, note);
      JsonUtil.sendJson(exchange, 200, Map.of(
          "report", updated,
          "message", "Report updated to " + nextStatus.replace('_', ' ') + "."
      ));
    } catch (SQLException ex) {
      System.err.println("[REPORTS] Admin update failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to update report right now.");
    }
  }

  // ── 2. Website Feedback ────────────────────────────────────────────────────

  private void handleCreateFeedback(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    rateLimiter.checkAndConsume(
        "feedback:create:" + session.user().id(),
        8,
        Duration.ofSeconds(900),
        "Too many feedback submissions recently. Please wait before submitting again."
    );

    FeedbackCreateBody req = JsonUtil.readJsonObject(exchange, FeedbackCreateBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    String category = req.category == null ? "" : req.category.trim().toLowerCase(Locale.ROOT);
    if (!TrustDao.FEEDBACK_CATEGORIES.contains(category)) {
      throw ApiException.badRequest("INVALID_FEEDBACK_CATEGORY", "Please select a valid feedback category.");
    }
    String subject = req.subject == null ? "" : req.subject.trim();
    if (subject.length() > 120) {
      throw ApiException.badRequest("INVALID_FEEDBACK_SUBJECT", "Subject cannot exceed 120 characters.");
    }
    String body = req.body == null ? "" : req.body.trim();
    if (body.length() < 10 || body.length() > 2000) {
      throw ApiException.badRequest("INVALID_FEEDBACK_BODY", "Feedback must be between 10 and 2000 characters.");
    }
    String clientReqId = null;
    if (req.clientRequestId != null && !req.clientRequestId.isBlank()) {
      String t = req.clientRequestId.trim();
      if (t.matches("^[A-Za-z0-9._:-]{1,64}$")) {
        clientReqId = t;
      }
    }
    String safeContextJson = sanitizeSafeFeedbackContext(req.context);

    try {
      FeedbackCreateOutcome outcome = trustDao.createFeedback(
          session.user(),
          category,
          subject.isEmpty() ? null : subject,
          body,
          safeContextJson,
          clientReqId
      );
      JsonUtil.sendJson(exchange, outcome.created() ? 201 : 200, Map.of(
          "feedback", outcome.feedback(),
          "message", "Thank you — your feedback has been sent to the UniMart administration team."
      ));
    } catch (SQLException ex) {
      System.err.println("[FEEDBACK] Create failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to submit feedback right now.");
    }
  }

  private void handleGetMyFeedback(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    try {
      JsonUtil.sendJson(exchange, 200, Map.of("items", trustDao.findMyFeedback(session.user().id())));
    } catch (SQLException ex) {
      System.err.println("[FEEDBACK] My list failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load feedback history.");
    }
  }

  private void handleAdminListFeedback(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    authGuard.requireAdmin(exchange);
    Map<String, String> q = parseQueryParams(exchange.getRequestURI().getRawQuery());

    String categoryFilter = normalizeFilter(q.get("category"), "all");
    String statusFilter = normalizeFilter(q.get("status"), "all");
    int page = parsePositiveInt(q.get("page"), 1, "page");
    int pageSize = Math.min(parsePositiveInt(q.get("pageSize"), 20, "pageSize"), 50);

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.findAdminFeedback(categoryFilter, statusFilter, page, pageSize));
    } catch (SQLException ex) {
      System.err.println("[FEEDBACK] Admin list failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load feedback queue.");
    }
  }

  private void handleAdminPatchFeedback(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);

    long feedbackId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_FEEDBACK_ID",
        "Feedback ID must be a positive integer."
    );
    AdminFeedbackPatchBody req = JsonUtil.readJsonObject(exchange, AdminFeedbackPatchBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    String nextStatus = req.status == null ? "" : req.status.trim().toLowerCase(Locale.ROOT);
    if (!TrustDao.FEEDBACK_STATUSES.contains(nextStatus)) {
      throw ApiException.badRequest("INVALID_FEEDBACK_STATUS", "Status must be 'new', 'reviewed', 'resolved', or 'archived'.");
    }
    Integer expectedVersion = req.expectedVersion != null ? req.expectedVersion : req.version;
    if (expectedVersion == null || expectedVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedVersion must be a positive integer.");
    }
    String adminNote = req.adminNote == null ? null : req.adminNote.trim();
    if (adminNote != null && adminNote.length() > 1000) adminNote = adminNote.substring(0, 1000);

    try {
      Map<String, Object> updated = trustDao.updateAdminFeedback(feedbackId, adminSession.user(), nextStatus, expectedVersion, adminNote);
      JsonUtil.sendJson(exchange, 200, Map.of(
          "feedback", updated,
          "message", "Feedback marked as " + nextStatus + "."
      ));
    } catch (SQLException ex) {
      System.err.println("[FEEDBACK] Admin update failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to update feedback.");
    }
  }

  // ── 3. Seller Reviews & Storefront ─────────────────────────────────────────

  private void handleGetSellerReviews(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    long sellerId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SELLER_ID",
        "Seller ID must be a positive integer."
    );
    AuthUser viewer = authGuard.resolveOptionalSession(exchange).map(AuthSession::user).orElse(null);
    Map<String, String> q = parseQueryParams(exchange.getRequestURI().getRawQuery());
    int page = parsePositiveInt(q.get("page"), 1, "page");
    int pageSize = Math.min(parsePositiveInt(q.get("pageSize"), 10, "pageSize"), 25);

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.getSellerReviews(sellerId, viewer, page, pageSize));
    } catch (SQLException ex) {
      System.err.println("[REVIEWS] Load failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load seller reviews.");
    }
  }

  private void handleCreateSellerReview(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    rateLimiter.checkAndConsume(
        "reviews:write:" + session.user().id(),
        20,
        Duration.ofSeconds(900),
        "Too many review updates. Please wait before trying again."
    );

    long sellerId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SELLER_ID",
        "Seller ID must be a positive integer."
    );
    ReviewPayloadBody req = JsonUtil.readJsonObject(exchange, ReviewPayloadBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    int rating = validateStarRating(req.rating);
    String comment = validateReviewComment(req.comment);

    try {
      JsonUtil.sendJson(exchange, 201, trustDao.createSellerReview(sellerId, session.user(), rating, comment));
    } catch (SQLException ex) {
      System.err.println("[REVIEWS] Create failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to save review.");
    }
  }

  private void handleUpdateMyReview(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long sellerId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SELLER_ID",
        "Seller ID must be a positive integer."
    );
    ReviewPayloadBody req = JsonUtil.readJsonObject(exchange, ReviewPayloadBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    int rating = validateStarRating(req.rating);
    String comment = validateReviewComment(req.comment);

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.updateOwnSellerReview(sellerId, session.user(), rating, comment));
    } catch (SQLException ex) {
      System.err.println("[REVIEWS] Update failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to update review.");
    }
  }

  private void handleDeleteMyReview(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long sellerId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SELLER_ID",
        "Seller ID must be a positive integer."
    );

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.deleteOwnSellerReview(sellerId, session.user()));
    } catch (SQLException ex) {
      System.err.println("[REVIEWS] Delete failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to remove review.");
    }
  }

  private void handleModerateSellerReview(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession adminSession = authGuard.requireAdmin(exchange);
    long reviewId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_REVIEW_ID",
        "Review ID must be a positive integer."
    );
    ModerateReviewBody req = JsonUtil.readJsonObject(exchange, ModerateReviewBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    if (req.hidden == null) {
      throw ApiException.badRequest("INVALID_MODERATION_ACTION", "Field 'hidden' must be a boolean.");
    }
    String reason = ListingValidator.validateModerationReason(req.reason, "Moderation reason");

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.moderateSellerReview(reviewId, adminSession.user(), req.hidden, reason));
    } catch (SQLException ex) {
      System.err.println("[REVIEWS] Moderate failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to moderate review.");
    }
  }

  private void handleGetSellerListings(HttpExchange exchange) throws IOException {
    long sellerId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SELLER_ID",
        "Seller ID must be a positive integer."
    );
    Map<String, String> q = parseQueryParams(exchange.getRequestURI().getRawQuery());
    String rawExclude = q.get("excludeListingId");
    Long excludeId = (rawExclude != null && !rawExclude.isBlank())
        ? ListingValidator.parsePositiveId(rawExclude, "INVALID_LISTING_ID", "Listing ID must be a positive integer.")
        : null;
    int limit = Math.min(parsePositiveInt(q.get("limit"), 6, "limit"), 12);

    try {
      List<ListingRecord> records = trustDao.findSellerPublicListings(sellerId, excludeId, limit);
      List<Map<String, Object>> items = records.stream().map(r -> r.toResponseMap(false)).toList();
      JsonUtil.sendJson(exchange, 200, Map.of("items", items));
    } catch (SQLException ex) {
      System.err.println("[SELLERS] Listings query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load seller listings.");
    }
  }

  // ── 4. Saved Searches ──────────────────────────────────────────────────────

  private void handleListSavedSearches(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    try {
      JsonUtil.sendJson(exchange, 200, Map.of("items", trustDao.listSavedSearches(session.user().id())));
    } catch (SQLException ex) {
      System.err.println("[SAVED_SEARCHES] List failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load saved searches.");
    }
  }

  private void handleCreateSavedSearch(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    rateLimiter.checkAndConsume(
        "saved-searches:write:" + session.user().id(),
        30,
        Duration.ofSeconds(300),
        "Too many saved-search updates. Please wait briefly."
    );

    SavedSearchCreateBody req = JsonUtil.readJsonObject(exchange, SavedSearchCreateBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    Map<String, Object> canonicalFilters = normalizeSavedSearchFilters(req);
    String canonicalJson = JsonUtil.toJson(canonicalFilters);
    String filterHash = TrustDao.computeFilterHash(canonicalJson);

    String rawName = req.name == null ? "" : req.name.replaceAll("\\s+", " ").trim();
    if (rawName.length() > 80) {
      throw ApiException.badRequest("INVALID_SEARCH_NAME", "Saved search name cannot exceed 80 characters.");
    }
    String name = rawName.isEmpty() ? buildDefaultSearchName(canonicalFilters) : rawName;

    try {
      Map<String, Object> savedSearch = trustDao.createSavedSearch(session.user().id(), name, canonicalJson, filterHash);
      JsonUtil.sendJson(exchange, 201, Map.of(
          "savedSearch", savedSearch,
          "message", "Saved search \"" + name + "\"."
      ));
    } catch (SQLException ex) {
      System.err.println("[SAVED_SEARCHES] Create failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to save search.");
    }
  }

  private void handleRenameSavedSearch(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long searchId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SAVED_SEARCH_ID",
        "Saved Search ID must be a positive integer."
    );
    SavedSearchRenameBody req = JsonUtil.readJsonObject(exchange, SavedSearchRenameBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    String name = req.name == null ? "" : req.name.replaceAll("\\s+", " ").trim();
    if (name.isEmpty() || name.length() > 80) {
      throw ApiException.badRequest("INVALID_SEARCH_NAME", "Saved search name must be 1–80 characters.");
    }

    try {
      JsonUtil.sendJson(exchange, 200, Map.of("savedSearch", trustDao.renameSavedSearch(session.user().id(), searchId, name)));
    } catch (SQLException ex) {
      System.err.println("[SAVED_SEARCHES] Rename failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to rename saved search.");
    }
  }

  private void handleDeleteSavedSearch(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long searchId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_SAVED_SEARCH_ID",
        "Saved Search ID must be a positive integer."
    );
    try {
      trustDao.deleteSavedSearch(session.user().id(), searchId);
      JsonUtil.sendJson(exchange, 200, Map.of("deleted", true));
    } catch (SQLException ex) {
      System.err.println("[SAVED_SEARCHES] Delete failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to delete saved search.");
    }
  }

  // ── 5. Analytics & View Tracking ───────────────────────────────────────────

  private void handleGetSellerAnalytics(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    try {
      JsonUtil.sendJson(exchange, 200, trustDao.getSellerAnalytics(session.user().id()));
    } catch (SQLException ex) {
      System.err.println("[ANALYTICS] Query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to load seller analytics.");
    }
  }

  private void handleRecordListingView(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    AuthUser optionalActor = authGuard.resolveOptionalSession(exchange).map(AuthSession::user).orElse(null);

    String viewerKey = null;
    String rawBody = JsonUtil.readBoundedBody(exchange, JsonUtil.AUTH_MAX_BODY_BYTES);
    if (rawBody != null && !rawBody.isBlank()) {
      try {
        ViewPingBody body = JsonUtil.fromJson(rawBody, ViewPingBody.class);
        if (body != null && body.viewerKey != null && body.viewerKey.trim().matches("^[A-Za-z0-9_-]{8,48}$")) {
          viewerKey = body.viewerKey.trim();
        }
      } catch (RuntimeException ignored) {
        // ignore optional malformed body for anonymous view ping
      }
    }

    String rlKey = optionalActor != null
        ? "views:u:" + optionalActor.id()
        : "views:ip:" + JsonUtil.extractClientIp(exchange);
    rateLimiter.checkAndConsume(rlKey, 60, Duration.ofSeconds(60), "Too many view requests.");

    try {
      JsonUtil.sendJson(exchange, 200, trustDao.recordListingView(listingId, optionalActor, viewerKey));
    } catch (SQLException ex) {
      System.err.println("[ANALYTICS] View ping failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Unable to record view.");
    }
  }

  // ── Validation Helpers ─────────────────────────────────────────────────────

  private static int validateStarRating(Integer raw) {
    if (raw == null || raw < 1 || raw > 5) {
      throw ApiException.badRequest("INVALID_RATING", "Star rating must be an integer between 1 and 5.");
    }
    return raw;
  }

  private static String validateReviewComment(String raw) {
    if (raw == null) return "";
    String trimmed = raw.trim();
    if (trimmed.length() > 1000) {
      throw ApiException.badRequest("REVIEW_COMMENT_TOO_LONG", "Review text cannot exceed 1000 characters.");
    }
    return trimmed;
  }

  private static String sanitizeSafeFeedbackContext(Map<String, Object> raw) {
    if (raw == null || raw.isEmpty()) return null;
    Map<String, String> out = new LinkedHashMap<>();
    if (raw.get("route") instanceof String s && !s.isBlank()) {
      String clean = s.trim();
      out.put("route", clean.substring(0, Math.min(140, clean.length())));
    }
    if (raw.get("mode") instanceof String s) {
      String clean = s.trim();
      if (List.of("cloud", "demo", "backend").contains(clean)) out.put("mode", clean);
    }
    if (raw.get("viewport") instanceof String s) {
      String clean = s.trim();
      if (List.of("mobile", "tablet", "desktop").contains(clean)) out.put("viewport", clean);
    }
    if (raw.get("version") instanceof String s && !s.isBlank()) {
      String clean = s.trim();
      out.put("version", clean.substring(0, Math.min(40, clean.length())));
    }
    return out.isEmpty() ? null : JsonUtil.toJson(out);
  }

  private static Map<String, Object> normalizeSavedSearchFilters(SavedSearchCreateBody req) {
    Map<String, Object> src = req.filters != null ? req.filters : Map.of();
    String qVal = req.q != null ? req.q : (req.search != null ? req.search : strVal(src.get("q")));
    String q = qVal == null ? "" : qVal.trim().replaceAll("\\s+", " ");
    if (q.length() > 80) q = q.substring(0, 80);

    String catRaw = req.categoryId != null ? req.categoryId
        : (req.category != null ? req.category : strVal(src.get("categoryId")));
    String categoryId = "All";
    if (catRaw != null && !catRaw.isBlank() && !"All".equalsIgnoreCase(catRaw.trim())) {
      categoryId = ListingValidator.validateCategoryId(catRaw);
    }

    Object rawMin = req.minPrice != null ? req.minPrice : src.get("minPrice");
    Object rawMax = req.maxPrice != null ? req.maxPrice : src.get("maxPrice");
    Double minPrice = parseFilterNumber(rawMin);
    Double maxPrice = parseFilterNumber(rawMax);
    if (minPrice != null && maxPrice != null && minPrice > maxPrice) {
      throw ApiException.badRequest("INVALID_PRICE_RANGE", "minPrice cannot exceed maxPrice.");
    }

    Object rawCond = req.conditions != null ? req.conditions : src.get("conditions");
    List<String> conditions = new ArrayList<>();
    if (rawCond instanceof List<?> list) {
      for (Object item : list) {
        if (item != null && !String.valueOf(item).isBlank()) {
          String norm = ListingValidator.validateCondition(String.valueOf(item));
          if (!conditions.contains(norm)) conditions.add(norm);
        }
      }
      conditions.sort(String::compareTo);
    }

    String meetupRaw = req.meetupSpot != null ? req.meetupSpot : strVal(src.get("meetupSpot"));
    String meetupSpot = (meetupRaw == null || meetupRaw.isBlank()) ? "" : meetupRaw.trim();
    if (meetupSpot.length() > 80) meetupSpot = meetupSpot.substring(0, 80);

    String sortRaw = req.sort != null ? req.sort : strVal(src.get("sort"));
    String sort = ListingCatalog.normalizeSort(sortRaw)
        .orElseThrow(() -> ApiException.badRequest("INVALID_SORT", "Unsupported sort option."));

    if (q.isEmpty() && "All".equals(categoryId) && minPrice == null && maxPrice == null
        && conditions.isEmpty() && meetupSpot.isEmpty() && "default".equals(sort)) {
      throw ApiException.badRequest("EMPTY_SEARCH_FILTERS", "Apply a search query or at least one filter before saving.");
    }

    Map<String, Object> canonical = new LinkedHashMap<>();
    canonical.put("q", q);
    canonical.put("categoryId", categoryId);
    canonical.put("minPrice", minPrice);
    canonical.put("maxPrice", maxPrice);
    canonical.put("conditions", conditions);
    canonical.put("meetupSpot", meetupSpot);
    canonical.put("sort", sort);
    return canonical;
  }

  @SuppressWarnings("unchecked")
  private static String buildDefaultSearchName(Map<String, Object> filters) {
    List<String> parts = new ArrayList<>();
    String q = String.valueOf(filters.get("q"));
    if (!q.isEmpty()) parts.add("\"" + q + "\"");
    String cat = String.valueOf(filters.get("categoryId"));
    if (!"All".equals(cat)) parts.add(cat);
    Object min = filters.get("minPrice");
    Object max = filters.get("maxPrice");
    if (min != null || max != null) {
      parts.add("Rs." + (min != null ? min : 0) + "-" + (max != null ? max : "any"));
    }
    List<String> conds = (List<String>) filters.get("conditions");
    if (conds != null && !conds.isEmpty()) {
      parts.add(String.join("/", conds));
    }
    String spot = String.valueOf(filters.get("meetupSpot"));
    if (!spot.isEmpty()) parts.add(spot);
    if (parts.isEmpty()) parts.add("Sorted (" + filters.get("sort") + ")");
    String joined = String.join(" · ", parts);
    return joined.length() > 80 ? joined.substring(0, 80) : joined;
  }

  private static String strVal(Object o) {
    return o instanceof String s ? s : null;
  }

  private static Double parseFilterNumber(Object raw) {
    if (raw == null || String.valueOf(raw).isBlank()) return null;
    try {
      BigDecimal bd = new BigDecimal(String.valueOf(raw).trim());
      if (bd.compareTo(BigDecimal.ZERO) < 0) {
        throw ApiException.badRequest("INVALID_PRICE_FILTER", "Price filter must be non-negative.");
      }
      return bd.doubleValue();
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest("INVALID_PRICE_FILTER", "Price filter must be a valid number.");
    }
  }

  private static String normalizeFilter(String raw, String fallback) {
    if (raw == null || raw.isBlank()) return fallback;
    return raw.trim().toLowerCase(Locale.ROOT);
  }

  private static int parsePositiveInt(String raw, int fallback, String label) {
    if (raw == null || raw.isBlank()) return fallback;
    try {
      int n = Integer.parseInt(raw.trim());
      if (n < 1) throw ApiException.badRequest("INVALID_PAGINATION", label + " must be at least 1.");
      return n;
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest("INVALID_PAGINATION", label + " must be a positive integer.");
    }
  }

  private static Map<String, String> parseQueryParams(String rawQuery) {
    if (rawQuery == null || rawQuery.isBlank()) return Map.of();
    Map<String, String> map = new LinkedHashMap<>();
    for (String pair : rawQuery.split("&")) {
      if (pair.isEmpty()) continue;
      int eq = pair.indexOf('=');
      String key = URLDecoder.decode(eq >= 0 ? pair.substring(0, eq) : pair, StandardCharsets.UTF_8);
      String val = eq >= 0 ? URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8) : "";
      map.put(key, val);
    }
    return map;
  }
}
