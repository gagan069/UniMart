package com.unimart.http;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.CsrfGuard;
import com.unimart.auth.RateLimiter;
import java.time.Duration;
import com.unimart.config.AuthSettings;
import com.unimart.config.MarketplaceSettings;
import com.unimart.dao.ListingDao.DeleteOutcome;
import com.unimart.dao.ListingDao.PublicListingsPage;
import com.unimart.marketplace.ListingService;
import com.unimart.marketplace.ListingService.CreateListingCommand;
import com.unimart.marketplace.ListingService.PatchListingCommand;
import com.unimart.marketplace.ListingService.PhotoBinaryResponse;
import com.unimart.marketplace.ListingService.ResubmitListingCommand;
import com.unimart.marketplace.ListingValidator;
import com.unimart.marketplace.ModerationService;
import com.unimart.marketplace.ModerationService.ProposedPhotoSlotInput;
import com.unimart.marketplace.ModerationService.SubmitPendingEditCommand;
import com.unimart.marketplace.PhotoStorageService.PhotoUploadInput;
import com.unimart.model.AuthSession;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingRecord;

import java.io.IOException;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/**
 * HTTP handlers for UniMart M4.1 persistent marketplace listing and photo endpoints.
 */
public class ListingHandlers {
  private static final int WRITE_LIMIT = 30;
  private static final long WRITE_WINDOW_SECONDS = 60L;

  private final ListingService listingService;
  private final ModerationService moderationService;
  private final AuthGuard authGuard;
  private final AuthSettings authSettings;
  private final MarketplaceSettings marketplaceSettings;
  private final RateLimiter rateLimiter;

  public ListingHandlers(
      ListingService listingService,
      ModerationService moderationService,
      AuthGuard authGuard,
      AuthSettings authSettings,
      MarketplaceSettings marketplaceSettings,
      RateLimiter rateLimiter
  ) {
    this.listingService = Objects.requireNonNull(listingService);
    this.moderationService = Objects.requireNonNull(moderationService);
    this.authGuard = Objects.requireNonNull(authGuard);
    this.authSettings = Objects.requireNonNull(authSettings);
    this.marketplaceSettings = Objects.requireNonNull(marketplaceSettings);
    this.rateLimiter = Objects.requireNonNull(rateLimiter);
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/listings", this::handleListPublic);
    router.register("POST", "/api/listings", this::handleCreateListing);
    router.register("GET", "/api/listings/mine", this::handleListMine);
    router.register("GET", "/api/listings/{id}", this::handleGetOne);
    router.register("PATCH", "/api/listings/{id}", this::handlePatchListing);
    router.register("DELETE", "/api/listings/{id}", this::handleDeleteListing);
    router.register("POST", "/api/listings/{id}/sold", this::handleMarkSold);
    router.register("POST", "/api/listings/{id}/relist", this::handleRelist);
    router.register("POST", "/api/listings/{id}/resubmit", this::handleResubmit);
    router.register("POST", "/api/listings/{id}/pending-edit", this::handleSubmitPendingEdit);
    router.register("GET", "/api/listings/{id}/photos/{photoId}", this::handleGetPhoto);
    router.register("GET", "/api/listings/{id}/pending-edit/photos/{editPhotoId}", this::handleGetPendingEditPhoto);
    router.register("GET", "/api/admin/listings/{id}/pending-edit/photos/{editPhotoId}", this::handleGetPendingEditPhoto);
  }

  private static final class CreateRequestBody {
    String title;
    String description;
    String category_id;
    String categoryId;
    String subcategory_id;
    String subcategoryId;
    String condition;
    String item_condition;
    Object price;
    Object origPrice;
    Object original_price;
    Object originalPrice;
    String meetupSpot;
    String meetup_spot;
    String notes;
    Boolean hasNotes;
    Boolean has_notes;
    String clientRequestId;
    List<PhotoItemPayload> photos;
  }

  private static final class PhotoItemPayload {
    String data;
    String dataUrl;
  }

  private static final class PatchRequestBody {
    Integer version;
    String status;
    String title;
    String description;
    String category_id;
    String categoryId;
    String subcategory_id;
    String subcategoryId;
    String condition;
    String item_condition;
    Object price;
    Object origPrice;
    Object original_price;
    Object originalPrice;
    Boolean clearOriginalPrice;
    String meetupSpot;
    String meetup_spot;
    String notes;
    Boolean hasNotes;
    Boolean has_notes;
  }

  private static final class DeleteRequestBody {
    Integer version;
  }

  private static final class VersionOnlyBody {
    Integer expectedListingVersion;
    Integer version;
  }

  private static final class ResubmitRequestBody {
    Integer expectedListingVersion;
    Integer version;
    String title;
    String description;
    String category_id;
    String categoryId;
    String subcategory_id;
    String subcategoryId;
    Boolean clearSubcategory;
    String condition;
    String item_condition;
    Object price;
    Object origPrice;
    Object original_price;
    Object originalPrice;
    Boolean clearOriginalPrice;
    String meetupSpot;
    String meetup_spot;
    String notes;
    Boolean hasNotes;
    Boolean has_notes;
    List<PhotoItemPayload> photos;
  }

  private static final class PendingEditRequestBody {
    Integer expectedListingVersion;
    Integer version;
    Integer expectedProposalVersion;
    Integer proposalVersion;
    Object price;
    Object origPrice;
    Object original_price;
    Object originalPrice;
    Boolean clearOriginalPrice;
    String title;
    String description;
    String category_id;
    String categoryId;
    String subcategory_id;
    String subcategoryId;
    Boolean clearSubcategory;
    String condition;
    String item_condition;
    String meetupSpot;
    String meetup_spot;
    String notes;
    Boolean hasNotes;
    Boolean has_notes;
    List<ProposedPhotoSlotBody> photos;
  }

  private static final class ProposedPhotoSlotBody {
    Long existingPhotoId;
    String data;
    String dataUrl;
  }

  private void handleListPublic(HttpExchange exchange) throws IOException {
    Map<String, String> query = parseQueryParams(exchange.getRequestURI().getRawQuery());
    PublicListingsPage page = listingService.listPublicListings(query);
    List<Map<String, Object>> items = page.items().stream()
        .map(item -> item.toResponseMap(false))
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

  private void handleListMine(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    List<Map<String, Object>> items = listingService.listOwnListings(session.user()).stream()
        .map(item -> item.toResponseMap(true))
        .toList();

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("items", items);
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleGetOne(HttpExchange exchange) throws IOException {
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    AuthUser optionalActor = authGuard.resolveOptionalSession(exchange).map(AuthSession::user).orElse(null);
    ListingRecord listing = listingService.getVisibleListing(listingId, optionalActor);

    boolean isOwnerOrAdmin = optionalActor != null
        && (optionalActor.isAdmin() || optionalActor.id() == listing.sellerId());
    if (!"approved".equals(listing.status())) {
      JsonUtil.applyNoStoreHeaders(exchange);
    }

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", listing.toResponseMap(isOwnerOrAdmin));
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleCreateListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());

    CreateRequestBody req = JsonUtil.readJsonObject(
        exchange,
        CreateRequestBody.class,
        marketplaceSettings.maxListingBodyBytes()
    );

    List<PhotoUploadInput> photoInputs = new ArrayList<>();
    if (req.photos != null) {
      for (PhotoItemPayload p : req.photos) {
        if (p == null) {
          photoInputs.add(null);
        } else {
          String payload = firstNonBlank(p.data, p.dataUrl);
          photoInputs.add(new PhotoUploadInput(payload));
        }
      }
    }

    CreateListingCommand command = new CreateListingCommand(
        req.title,
        req.description,
        firstNonBlank(req.category_id, req.categoryId),
        firstNonBlank(req.subcategory_id, req.subcategoryId),
        firstNonBlank(req.condition, req.item_condition),
        req.price,
        firstNonNull(req.origPrice, req.original_price, req.originalPrice),
        firstNonBlank(req.meetupSpot, req.meetup_spot, req.notes),
        req.hasNotes != null ? req.hasNotes : req.has_notes,
        photoInputs,
        req.clientRequestId
    );

    ListingRecord created = listingService.createListing(session.user(), command);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", created.toResponseMap(true));
    body.put("message", "Listing submitted for campus admin review.");
    JsonUtil.sendJson(exchange, 201, body);
  }

  private void handlePatchListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );

    PatchRequestBody req = JsonUtil.readJsonObject(exchange, PatchRequestBody.class, JsonUtil.DEFAULT_MAX_BODY_BYTES);
    PatchListingCommand command = new PatchListingCommand(
        req.version,
        req.status,
        req.title,
        req.description,
        firstNonBlank(req.category_id, req.categoryId),
        firstNonNullString(req.subcategory_id, req.subcategoryId),
        firstNonBlank(req.condition, req.item_condition),
        req.price,
        firstNonNull(req.origPrice, req.original_price, req.originalPrice),
        Boolean.TRUE.equals(req.clearOriginalPrice),
        firstNonBlank(req.meetupSpot, req.meetup_spot, req.notes),
        req.hasNotes != null ? req.hasNotes : req.has_notes
    );

    ListingRecord updated = listingService.updateOwnEditableListing(listingId, session.user(), command);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("listing", updated.toResponseMap(true));
    body.put("message", "Listing updated.");
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleDeleteListing(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());

    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );

    Integer expectedVersion = null;
    Map<String, String> query = parseQueryParams(exchange.getRequestURI().getRawQuery());
    if (query.containsKey("version") && !query.get("version").isBlank()) {
      expectedVersion = parsePositiveVersionParam(query.get("version"));
    } else {
      String rawBody = JsonUtil.readBoundedBody(exchange, JsonUtil.AUTH_MAX_BODY_BYTES);
      if (!rawBody.isBlank()) {
        JsonUtil.requireJsonContentType(exchange);
        DeleteRequestBody req = JsonUtil.fromJson(rawBody, DeleteRequestBody.class);
        if (req != null && req.version != null) {
          expectedVersion = req.version;
        }
      }
    }

    DeleteOutcome outcome = listingService.softDeleteListing(listingId, session.user(), expectedVersion);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("deleted", true);
    body.put("id", outcome.deletedId());
    body.put("version", outcome.newVersion());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleGetPhoto(HttpExchange exchange) throws IOException {
    Map<String, String> params = ApiRouter.pathParams(exchange);
    long listingId = ListingValidator.parsePositiveId(
        params.get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    long photoId = ListingValidator.parsePositiveId(
        params.get("photoId"),
        "INVALID_PHOTO_ID",
        "Photo ID must be a positive integer."
    );

    Map<String, String> query = parseQueryParams(exchange.getRequestURI().getRawQuery());
    boolean thumbRequested = "thumb".equalsIgnoreCase(query.get("variant"));
    AuthUser optionalActor = authGuard.resolveOptionalSession(exchange).map(AuthSession::user).orElse(null);

    PhotoBinaryResponse photo = listingService.loadAuthorizedPhoto(listingId, photoId, thumbRequested, optionalActor);

    Headers headers = exchange.getResponseHeaders();
    headers.set("Content-Type", photo.mimeType());
    headers.set("X-Content-Type-Options", "nosniff");
    if (photo.publicCacheable()) {
      headers.set("Cache-Control", "public, max-age=60");
    } else {
      headers.set("Cache-Control", "private, no-store");
      headers.set("Pragma", "no-cache");
      headers.set("Vary", "Cookie");
    }

    exchange.sendResponseHeaders(200, photo.bytes().length);
    try (OutputStream os = exchange.getResponseBody()) {
      os.write(photo.bytes());
    }
  }

  private void handleGetPendingEditPhoto(HttpExchange exchange) throws IOException {
    Map<String, String> params = ApiRouter.pathParams(exchange);
    long listingId = ListingValidator.parsePositiveId(
        params.get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    long editPhotoId = ListingValidator.parsePositiveId(
        params.get("editPhotoId"),
        "INVALID_PHOTO_ID",
        "Photo ID must be a positive integer."
    );
    Map<String, String> query = parseQueryParams(exchange.getRequestURI().getRawQuery());
    boolean thumbRequested = "thumb".equalsIgnoreCase(query.get("variant"));
    AuthUser optionalActor = authGuard.resolveOptionalSession(exchange).map(AuthSession::user).orElse(null);

    PhotoBinaryResponse photo = moderationService.loadAuthorizedPendingEditPhoto(
        listingId, editPhotoId, thumbRequested, optionalActor
    );
    Headers headers = exchange.getResponseHeaders();
    headers.set("Content-Type", photo.mimeType());
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Cache-Control", "private, no-store");
    headers.set("Pragma", "no-cache");
    headers.set("Vary", "Cookie");
    exchange.sendResponseHeaders(200, photo.bytes().length);
    try (OutputStream os = exchange.getResponseBody()) {
      os.write(photo.bytes());
    }
  }

  private void handleMarkSold(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    VersionOnlyBody req = JsonUtil.readJsonObject(exchange, VersionOnlyBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    Integer version = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;

    ListingRecord updated = listingService.markAsSold(listingId, session.user(), version);
    JsonUtil.sendJson(exchange, 200, Map.of("listing", updated.toResponseMap(true), "message", "Listing marked as sold."));
  }

  private void handleRelist(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    VersionOnlyBody req = JsonUtil.readJsonObject(exchange, VersionOnlyBody.class, JsonUtil.AUTH_MAX_BODY_BYTES);
    Integer version = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;

    ListingRecord updated = listingService.relistSoldListing(listingId, session.user(), version);
    JsonUtil.sendJson(exchange, 200, Map.of("listing", updated.toResponseMap(true), "message", "Listing relisted cleanly."));
  }

  private void handleResubmit(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    ResubmitRequestBody req = JsonUtil.readJsonObject(
        exchange, ResubmitRequestBody.class, marketplaceSettings.maxListingBodyBytes()
    );
    Integer version = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;
    List<PhotoUploadInput> photoInputs = null;
    if (req.photos != null) {
      photoInputs = new ArrayList<>();
      for (PhotoItemPayload p : req.photos) {
        photoInputs.add(p == null ? null : new PhotoUploadInput(firstNonBlank(p.data, p.dataUrl)));
      }
    }

    ResubmitListingCommand cmd = new ResubmitListingCommand(
        version,
        req.title,
        req.description,
        firstNonBlank(req.category_id, req.categoryId),
        firstNonNullString(req.subcategory_id, req.subcategoryId),
        Boolean.TRUE.equals(req.clearSubcategory),
        firstNonBlank(req.condition, req.item_condition),
        req.price,
        firstNonNull(req.origPrice, req.original_price, req.originalPrice),
        Boolean.TRUE.equals(req.clearOriginalPrice),
        firstNonBlank(req.meetupSpot, req.meetup_spot, req.notes),
        req.hasNotes != null ? req.hasNotes : req.has_notes,
        photoInputs
    );
    ListingRecord updated = listingService.resubmitRejectedListing(listingId, session.user(), cmd);
    JsonUtil.sendJson(exchange, 200, Map.of(
        "listing", updated.toResponseMap(true),
        "message", "Listing resubmitted for campus admin review."
    ));
  }

  private void handleSubmitPendingEdit(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceWriteRateLimit(exchange, session.user().id());
    long listingId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_LISTING_ID",
        "Listing ID must be a positive integer."
    );
    PendingEditRequestBody req = JsonUtil.readJsonObject(
        exchange, PendingEditRequestBody.class, marketplaceSettings.maxListingBodyBytes()
    );
    Integer expectedListingVer = req.expectedListingVersion != null ? req.expectedListingVersion : req.version;
    Integer expectedPropVer = req.expectedProposalVersion != null ? req.expectedProposalVersion : req.proposalVersion;

    List<ProposedPhotoSlotInput> photoSlots = null;
    if (req.photos != null) {
      photoSlots = new ArrayList<>(req.photos.size());
      for (ProposedPhotoSlotBody slot : req.photos) {
        if (slot == null) {
          photoSlots.add(null);
        } else {
          photoSlots.add(new ProposedPhotoSlotInput(slot.existingPhotoId, firstNonBlank(slot.data, slot.dataUrl)));
        }
      }
    }

    SubmitPendingEditCommand cmd = new SubmitPendingEditCommand(
        expectedListingVer,
        expectedPropVer,
        req.price,
        firstNonNull(req.origPrice, req.original_price, req.originalPrice),
        req.clearOriginalPrice,
        req.title,
        req.description,
        firstNonBlank(req.category_id, req.categoryId),
        firstNonNullString(req.subcategory_id, req.subcategoryId),
        Boolean.TRUE.equals(req.clearSubcategory),
        firstNonBlank(req.condition, req.item_condition),
        firstNonBlank(req.meetupSpot, req.meetup_spot, req.notes),
        req.hasNotes != null ? req.hasNotes : req.has_notes,
        photoSlots
    );
    ListingRecord updated = moderationService.submitPendingEdit(listingId, session.user(), cmd);
    JsonUtil.sendJson(exchange, 200, Map.of(
        "listing", updated.toResponseMap(true),
        "message", "Pending edit proposal saved for admin review."
    ));
  }

  private void enforceWriteRateLimit(HttpExchange exchange, long userId) {
    String clientIp = JsonUtil.extractClientIp(exchange);
    rateLimiter.checkAndConsume(
        "listings:write:" + userId + ":" + clientIp,
        WRITE_LIMIT,
        Duration.ofSeconds(WRITE_WINDOW_SECONDS),
        "Too many marketplace listing actions. Please wait before trying again."
    );
  }

  private static Integer parsePositiveVersionParam(String raw) {
    try {
      int value = Integer.parseInt(raw.trim());
      if (value < 1) {
        throw ApiException.badRequest("INVALID_VERSION", "version must be a positive integer.");
      }
      return value;
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest("INVALID_VERSION", "version must be a valid integer.");
    }
  }

  public static Map<String, String> parseQueryParams(String rawQuery) {
    Map<String, String> map = new LinkedHashMap<>();
    if (rawQuery == null || rawQuery.isBlank()) {
      return map;
    }
    for (String pair : rawQuery.split("&")) {
      if (pair.isBlank()) continue;
      int eq = pair.indexOf('=');
      String key = URLDecoder.decode(eq >= 0 ? pair.substring(0, eq) : pair, StandardCharsets.UTF_8);
      String value = eq >= 0 ? URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8) : "";
      if ("condition".equals(key) || "conditions".equals(key)) {
        if (!value.isBlank()) {
          String existing = map.get("condition");
          map.put("condition", (existing == null || existing.isBlank()) ? value : existing + "," + value);
        }
      } else {
        map.put(key, value);
      }
    }
    return map;
  }

  private static String firstNonBlank(String... values) {
    for (String v : values) {
      if (v != null && !v.isBlank()) {
        return v;
      }
    }
    return null;
  }

  private static String firstNonNullString(String a, String b) {
    return a != null ? a : b;
  }

  private static Object firstNonNull(Object... values) {
    for (Object v : values) {
      if (v != null) {
        return v;
      }
    }
    return null;
  }
}
