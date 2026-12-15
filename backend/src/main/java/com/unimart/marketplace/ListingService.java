package com.unimart.marketplace;

import com.unimart.dao.ListingDao;
import com.unimart.dao.ListingDao.DeleteOutcome;
import com.unimart.dao.ListingDao.MutationStatus;
import com.unimart.dao.ListingDao.PhotoLookupResult;
import com.unimart.dao.ListingDao.PublicListingsPage;
import com.unimart.dao.ListingDao.ResubmitOutcome;
import com.unimart.dao.ListingDao.TransactionHook;
import com.unimart.dao.ListingDao.UpdateOutcome;
import com.unimart.http.ApiException;
import com.unimart.marketplace.ListingValidator.ValidatedListingInput;
import com.unimart.marketplace.PhotoStorageService.PhotoUploadInput;
import com.unimart.marketplace.PhotoStorageService.StageFailureHook;
import com.unimart.marketplace.PhotoStorageService.StagedPhotoBatch;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingPhotoRecord;
import com.unimart.model.ListingQuery;
import com.unimart.model.ListingRecord;

import java.io.IOException;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Business logic orchestrator for UniMart M4.1 persistent listings and product photographs.
 * Enforces server-side ownership, visibility boundaries, transactional storage with rollback
 * compensation, and integer version-based concurrency control.
 */
public class ListingService {

  public record CreateListingCommand(
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      String condition,
      Object price,
      Object originalPrice,
      String meetupSpot,
      Boolean hasNotes,
      List<PhotoUploadInput> photos,
      String clientRequestId
  ) {
    public CreateListingCommand(
        String title,
        String description,
        String categoryId,
        String subcategoryId,
        String condition,
        Object price,
        Object originalPrice,
        String meetupSpot,
        Boolean hasNotes,
        List<PhotoUploadInput> photos
    ) {
      this(title, description, categoryId, subcategoryId, condition, price, originalPrice, meetupSpot, hasNotes, photos, null);
    }
  }

  public record PatchListingCommand(
      Integer version,
      String requestedStatus,
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      String condition,
      Object price,
      Object originalPrice,
      boolean clearOriginalPrice,
      String meetupSpot,
      Boolean hasNotes
  ) {}

  public record ResubmitListingCommand(
      Integer version,
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      boolean clearSubcategory,
      String condition,
      Object price,
      Object originalPrice,
      boolean clearOriginalPrice,
      String meetupSpot,
      Boolean hasNotes,
      List<PhotoUploadInput> replacementPhotos
  ) {}

  public record PhotoBinaryResponse(
      byte[] bytes,
      String mimeType,
      boolean publicCacheable
  ) {}

  private static final long CLIENT_REQUEST_TTL_MS = 5 * 60 * 1000L;
  private static final int MAX_IDEMPOTENCY_ENTRIES = 2048;

  private record CachedCreateEntry(long listingId, String fingerprint, long createdAtMs, ListingRecord snapshot) {}

  private final ListingDao listingDao;
  private final PhotoStorageService photoStorage;
  private final ConcurrentHashMap<String, CachedCreateEntry> recentClientCreates = new ConcurrentHashMap<>();
  private final ConcurrentHashMap<String, Object> createLocks = new ConcurrentHashMap<>();

  public ListingService(ListingDao listingDao, PhotoStorageService photoStorage) {
    this.listingDao = Objects.requireNonNull(listingDao, "ListingDao cannot be null");
    this.photoStorage = Objects.requireNonNull(photoStorage, "PhotoStorageService cannot be null");
  }

  public PublicListingsPage listPublicListings(Map<String, String> queryParams) {
    Map<String, String> safeParams = queryParams == null ? Map.of() : queryParams;
    String rawIds = safeParams.get("ids");
    if (rawIds != null && !rawIds.isBlank()) {
      List<Long> parsedIds = new ArrayList<>();
      for (String token : rawIds.split(",")) {
        if (token == null || token.isBlank()) {
          continue;
        }
        String trimmed = token.trim();
        if (trimmed.matches("^[1-9][0-9]{0,18}$")) {
          try {
            parsedIds.add(Long.parseLong(trimmed));
          } catch (NumberFormatException ignored) {
            // ignore overflow
          }
        }
        if (parsedIds.size() >= 20) {
          break;
        }
      }
      try {
        List<ListingRecord> items = listingDao.findPublicByIds(parsedIds);
        return new PublicListingsPage(items, items.size(), 1, Math.max(1, items.size()), items.isEmpty() ? 0 : 1);
      } catch (SQLException ex) {
        System.err.println("[LISTINGS] Public batch lookup failed: SQLState=" + ex.getSQLState());
        throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
      }
    }
    ListingQuery query = ListingValidator.validateSearchQuery(safeParams);
    try {
      return listingDao.findPublicListings(query);
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Public query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public List<ListingRecord> listOwnListings(AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return listingDao.findBySeller(actor.id());
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Owner query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public ListingRecord getVisibleListing(long listingId, AuthUser optionalActor) {
    ListingRecord listing;
    try {
      listing = listingDao.findById(listingId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }

    if (canViewListing(listing.status(), listing.sellerId(), optionalActor)) {
      return listing;
    }
    // Consistent non-disclosure for private pending/rejected/sold items viewed by unauthorized users
    throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
  }

  public ListingRecord createListing(AuthUser actor, CreateListingCommand command) {
    return createListing(actor, command, null, null);
  }

  public ListingRecord createListing(
      AuthUser actor,
      CreateListingCommand command,
      StageFailureHook stageFailureHook,
      TransactionHook dbFailureHook
  ) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (command == null) {
      throw ApiException.badRequest("INVALID_REQUEST", "Listing payload is required.");
    }

    ValidatedListingInput validated = ListingValidator.validateFullListingInput(
        command.title(),
        command.description(),
        command.categoryId(),
        command.subcategoryId(),
        command.condition(),
        command.price(),
        command.originalPrice(),
        command.meetupSpot(),
        command.hasNotes()
    );

    String clientReqId = normalizeClientRequestId(command.clientRequestId());
    if (clientReqId == null) {
      return executeCreateListing(actor, validated, command, stageFailureHook, dbFailureHook);
    }

    String idempKey = actor.id() + ":" + clientReqId;
    String fingerprint = validated.title() + "|" + validated.categoryId() + "|" + validated.condition() + "|"
        + validated.price() + "|" + validated.meetupSpot() + "|" + validated.description();
    Object lock = createLocks.computeIfAbsent(idempKey, ignored -> new Object());
    try {
      synchronized (lock) {
        pruneExpiredIdempotencyEntries();
        CachedCreateEntry cached = recentClientCreates.get(idempKey);
        if (cached != null) {
          if (!cached.fingerprint().equals(fingerprint)) {
            throw ApiException.conflict(
                "IDEMPOTENCY_CONFLICT",
                "clientRequestId has already been used for a different listing."
            );
          }
          try {
            return listingDao.findById(cached.listingId()).orElse(cached.snapshot());
          } catch (SQLException ex) {
            return cached.snapshot();
          }
        }
        ListingRecord created = executeCreateListing(actor, validated, command, stageFailureHook, dbFailureHook);
        recentClientCreates.put(
            idempKey,
            new CachedCreateEntry(created.id(), fingerprint, System.currentTimeMillis(), created)
        );
        return created;
      }
    } finally {
      createLocks.remove(idempKey, lock);
    }
  }

  private static String normalizeClientRequestId(String raw) {
    if (raw == null || raw.isBlank()) {
      return null;
    }
    String trimmed = raw.trim();
    if (trimmed.length() > 80 || !trimmed.matches("^[A-Za-z0-9_.-]+$")) {
      throw ApiException.badRequest("INVALID_CLIENT_REQUEST_ID", "clientRequestId contains invalid characters.");
    }
    return trimmed;
  }

  private void pruneExpiredIdempotencyEntries() {
    long cutoff = System.currentTimeMillis() - CLIENT_REQUEST_TTL_MS;
    recentClientCreates.entrySet().removeIf(entry -> entry.getValue().createdAtMs() < cutoff);
    if (recentClientCreates.size() > MAX_IDEMPOTENCY_ENTRIES) {
      recentClientCreates.clear();
    }
  }

  private ListingRecord executeCreateListing(
      AuthUser actor,
      ValidatedListingInput validated,
      CreateListingCommand command,
      StageFailureHook stageFailureHook,
      TransactionHook dbFailureHook
  ) {
    StagedPhotoBatch staged;
    try {
      staged = photoStorage.stagePhotos(command.photos(), stageFailureHook);
    } catch (ApiException ex) {
      throw ex;
    } catch (IOException ex) {
      System.err.println("[UPLOAD] Filesystem staging failed: " + ex.getClass().getSimpleName());
      throw ApiException.serviceUnavailable("STORAGE_UNAVAILABLE", "Failed to store product photos cleanly.");
    }

    try {
      long listingId = listingDao.createListingWithPhotos(actor.id(), validated, staged.photos(), dbFailureHook);
      return listingDao.findById(listingId)
          .orElseThrow(() -> ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Listing could not be loaded after save."));
    } catch (ApiException ex) {
      staged.cleanupAll();
      throw ex;
    } catch (SQLException ex) {
      staged.cleanupAll();
      System.err.println("[LISTINGS] Create failed cleanly with compensating photo cleanup: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to persist listing in database.");
    } catch (RuntimeException ex) {
      staged.cleanupAll();
      throw ex;
    }
  }

  public ListingRecord updateOwnEditableListing(long listingId, AuthUser actor, PatchListingCommand command) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (command == null) {
      throw ApiException.badRequest("INVALID_REQUEST", "Update payload is required.");
    }
    if (command.requestedStatus() != null && !command.requestedStatus().isBlank()) {
      throw ApiException.forbidden(
          "STATUS_TRANSITION_FORBIDDEN",
          "Direct status changes are not permitted through listing editing."
      );
    }
    if (command.version() == null || command.version() < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "A valid positive integer listing version is required.");
    }

    ListingRecord existing;
    try {
      existing = listingDao.findById(listingId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Update lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }

    if (existing.sellerId() != actor.id()) {
      throw ApiException.forbidden("LISTING_OWNERSHIP_REQUIRED", "Only the listing owner can edit this listing.");
    }
    if (existing.version() != command.version()) {
      throw ApiException.conflict(
          "STALE_LISTING_VERSION",
          "Listing was modified elsewhere (expected version " + existing.version() + "). Refresh and try again."
      );
    }

    if ("approved".equals(existing.status()) || "sold".equals(existing.status())) {
      boolean hasContentFields = command.title() != null || command.description() != null
          || command.categoryId() != null || command.subcategoryId() != null
          || command.condition() != null || command.meetupSpot() != null || command.hasNotes() != null;
      boolean hasPriceFields = command.price() != null || command.originalPrice() != null || command.clearOriginalPrice();
      if (hasContentFields || !hasPriceFields) {
        throw ApiException.conflict(
            "MODERATION_REQUIRED_FOR_EDIT",
            "Non-price edits to approved or sold listings must be submitted via /pending-edit."
        );
      }

      BigDecimal nextPrice = command.price() != null
          ? ListingValidator.validateSellPrice(command.price())
          : existing.price();
      Object rawOrig = command.clearOriginalPrice()
          ? null
          : (command.originalPrice() != null ? command.originalPrice() : existing.originalPrice());
      BigDecimal nextOrig = ListingValidator.validateOriginalPrice(rawOrig, nextPrice);

      try {
        UpdateOutcome outcome = listingDao.updateApprovedPriceOnlyConditional(
            listingId, actor.id(), command.version(), nextPrice, nextOrig
        );
        return switch (outcome.status()) {
          case SUCCESS -> outcome.listing();
          case NOT_FOUND -> throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
          case FORBIDDEN -> throw ApiException.forbidden("LISTING_OWNERSHIP_REQUIRED", "Only the listing owner can edit this listing.");
          case MODERATION_REQUIRED -> throw ApiException.conflict(
              "MODERATION_REQUIRED_FOR_EDIT",
              "Editing this listing requires moderation review."
          );
          case STALE_VERSION -> throw ApiException.conflict(
              "STALE_LISTING_VERSION",
              "Listing was modified concurrently. Refresh before saving changes."
          );
        };
      } catch (SQLException ex) {
        System.err.println("[LISTINGS] Price update failed: SQLState=" + ex.getSQLState());
        throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
      }
    }

    String nextCategory = command.categoryId() != null ? command.categoryId() : existing.categoryId();
    String nextSubcategory;
    if (command.subcategoryId() != null) {
      nextSubcategory = command.subcategoryId().isBlank() ? null : command.subcategoryId();
    } else if (command.categoryId() != null && !command.categoryId().equalsIgnoreCase(existing.categoryId())) {
      nextSubcategory = null;
    } else {
      nextSubcategory = existing.subcategoryId();
    }

    Object nextOriginalPrice = command.clearOriginalPrice
        ? null
        : (command.originalPrice() != null ? command.originalPrice() : existing.originalPrice());

    ValidatedListingInput validated = ListingValidator.validateFullListingInput(
        command.title() != null ? command.title() : existing.title(),
        command.description() != null ? command.description() : existing.description(),
        nextCategory,
        nextSubcategory,
        command.condition() != null ? command.condition() : existing.condition(),
        command.price() != null ? command.price() : existing.price(),
        nextOriginalPrice,
        command.meetupSpot() != null ? command.meetupSpot() : existing.meetupSpot(),
        command.hasNotes() != null ? command.hasNotes() : existing.hasNotes()
    );

    try {
      UpdateOutcome outcome = listingDao.updateOwnEditableListing(listingId, actor.id(), command.version(), validated);
      return switch (outcome.status()) {
        case SUCCESS -> outcome.listing();
        case NOT_FOUND -> throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
        case FORBIDDEN -> throw ApiException.forbidden("LISTING_OWNERSHIP_REQUIRED", "Only the listing owner can edit this listing.");
        case MODERATION_REQUIRED -> throw ApiException.conflict(
            "MODERATION_REQUIRED_FOR_EDIT",
            "Editing approved or sold listings requires M4.2 moderation approval."
        );
        case STALE_VERSION -> throw ApiException.conflict(
            "STALE_LISTING_VERSION",
            "Listing was modified concurrently. Refresh before saving changes."
        );
      };
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Update failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public ListingRecord markAsSold(long listingId, AuthUser actor, Integer expectedVersion) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (expectedVersion == null || expectedVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "A valid positive integer listing version is required.");
    }
    try {
      ListingRecord existing = listingDao.findById(listingId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
      ListingLifecyclePolicy.requireVerifiedOwner(existing, actor);
      ListingLifecyclePolicy.requireEligibleForSold(existing, expectedVersion);

      UpdateOutcome outcome = listingDao.transitionOwnerAvailabilityConditional(
          listingId, actor.id(), expectedVersion, "approved", "sold", false
      );
      return unwrapAvailabilityOutcome(outcome);
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Mark sold failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public ListingRecord relistSoldListing(long listingId, AuthUser actor, Integer expectedVersion) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (expectedVersion == null || expectedVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "A valid positive integer listing version is required.");
    }
    try {
      ListingRecord existing = listingDao.findById(listingId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
      ListingLifecyclePolicy.requireVerifiedOwner(existing, actor);
      ListingLifecyclePolicy.requireEligibleForRelist(existing, expectedVersion);

      UpdateOutcome outcome = listingDao.transitionOwnerAvailabilityConditional(
          listingId, actor.id(), expectedVersion, "sold", "approved", true
      );
      return unwrapAvailabilityOutcome(outcome);
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Relist failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public ListingRecord resubmitRejectedListing(long listingId, AuthUser actor, ResubmitListingCommand command) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (command == null || command.version() == null || command.version() < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "A valid positive integer listing version is required.");
    }

    ListingRecord existing;
    try {
      existing = listingDao.findById(listingId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Resubmit lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }

    ListingLifecyclePolicy.requireVerifiedOwner(existing, actor);
    ListingLifecyclePolicy.requireEligibleForResubmit(existing, command.version());

    String nextCategory = command.categoryId() != null ? command.categoryId() : existing.categoryId();
    String nextSubcategory;
    if (command.clearSubcategory()) {
      nextSubcategory = null;
    } else if (command.subcategoryId() != null) {
      nextSubcategory = command.subcategoryId().isBlank() ? null : command.subcategoryId();
    } else if (command.categoryId() != null && !command.categoryId().equalsIgnoreCase(existing.categoryId())) {
      nextSubcategory = null;
    } else {
      nextSubcategory = existing.subcategoryId();
    }

    Object nextOriginalPrice = command.clearOriginalPrice()
        ? null
        : (command.originalPrice() != null ? command.originalPrice() : existing.originalPrice());

    ValidatedListingInput validated = ListingValidator.validateFullListingInput(
        command.title() != null ? command.title() : existing.title(),
        command.description() != null ? command.description() : existing.description(),
        nextCategory,
        nextSubcategory,
        command.condition() != null ? command.condition() : existing.condition(),
        command.price() != null ? command.price() : existing.price(),
        nextOriginalPrice,
        command.meetupSpot() != null ? command.meetupSpot() : existing.meetupSpot(),
        command.hasNotes() != null ? command.hasNotes() : existing.hasNotes()
    );

    StagedPhotoBatch stagedReplacement = null;
    if (command.replacementPhotos() != null && !command.replacementPhotos().isEmpty()) {
      try {
        stagedReplacement = photoStorage.stagePhotos(command.replacementPhotos());
      } catch (ApiException ex) {
        throw ex;
      } catch (IOException ex) {
        System.err.println("[UPLOAD] Resubmit photo staging failed: " + ex.getClass().getSimpleName());
        throw ApiException.serviceUnavailable("STORAGE_UNAVAILABLE", "Failed to store replacement photos.");
      }
    }

    try {
      ResubmitOutcome outcome = listingDao.resubmitRejectedListing(
          listingId,
          actor.id(),
          command.version(),
          validated,
          stagedReplacement == null ? null : stagedReplacement.photos()
      );
      return switch (outcome.status()) {
        case SUCCESS -> {
          photoStorage.deleteUnreferencedKeysQuietly(outcome.replacedLivePhotoKeys());
          yield outcome.listing();
        }
        case NOT_FOUND -> {
          if (stagedReplacement != null) stagedReplacement.cleanupAll();
          throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
        }
        case FORBIDDEN -> {
          if (stagedReplacement != null) stagedReplacement.cleanupAll();
          throw ApiException.forbidden("LISTING_OWNERSHIP_REQUIRED", "Only the listing owner can resubmit this listing.");
        }
        case MODERATION_REQUIRED -> {
          if (stagedReplacement != null) stagedReplacement.cleanupAll();
          throw ApiException.conflict("INVALID_STATUS_TRANSITION", "Only rejected listings can be resubmitted.");
        }
        case STALE_VERSION -> {
          if (stagedReplacement != null) stagedReplacement.cleanupAll();
          throw ApiException.conflict("STALE_LISTING_VERSION", "Listing version changed before resubmit completed.");
        }
      };
    } catch (SQLException | RuntimeException ex) {
      if (stagedReplacement != null) stagedReplacement.cleanupAll();
      if (ex instanceof ApiException apiEx) throw apiEx;
      System.err.println("[LISTINGS] Resubmit failed cleanly: " + ex.getClass().getSimpleName());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to resubmit listing.");
    }
  }

  public DeleteOutcome softDeleteListing(long listingId, AuthUser actor, Integer expectedVersion) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (expectedVersion != null && expectedVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "version must be a positive integer.");
    }
    try {
      DeleteOutcome outcome = listingDao.softDeleteListing(listingId, actor.id(), false, expectedVersion);
      return switch (outcome.status()) {
        case SUCCESS -> {
          photoStorage.deleteUnreferencedKeysQuietly(outcome.unreferencedPendingKeys());
          yield outcome;
        }
        case NOT_FOUND -> throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
        case FORBIDDEN -> throw ApiException.forbidden(
            "LISTING_OWNERSHIP_REQUIRED",
            "You do not have permission to delete this listing."
        );
        case STALE_VERSION, MODERATION_REQUIRED -> throw ApiException.conflict(
            "STALE_LISTING_VERSION",
            "Listing version changed before delete completed. Refresh and retry."
        );
      };
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Soft delete failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  private static ListingRecord unwrapAvailabilityOutcome(UpdateOutcome outcome) {
    return switch (outcome.status()) {
      case SUCCESS -> outcome.listing();
      case NOT_FOUND -> throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
      case FORBIDDEN -> throw ApiException.forbidden("LISTING_OWNERSHIP_REQUIRED", "Only the listing owner can change availability.");
      case MODERATION_REQUIRED -> throw ApiException.conflict("INVALID_STATUS_TRANSITION", "Listing status does not permit this transition.");
      case STALE_VERSION -> throw ApiException.conflict("STALE_LISTING_VERSION", "Listing changed since last read. Refresh and retry.");
    };
  }

  public PhotoBinaryResponse loadAuthorizedPhoto(
      long listingId,
      long photoId,
      boolean thumbnailRequested,
      AuthUser optionalActor
  ) {
    PhotoLookupResult lookup;
    try {
      lookup = listingDao.findPhotoWithListing(listingId, photoId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Listing photo not found."));
    } catch (SQLException ex) {
      System.err.println("[LISTINGS] Photo lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }

    if (!canViewListing(lookup.listingStatus(), lookup.listingSellerId(), optionalActor)) {
      throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Listing photo not found.");
    }

    ListingPhotoRecord photo = lookup.photo();
    boolean useThumb = thumbnailRequested
        && photo.thumbnailStorageKey() != null
        && !photo.thumbnailStorageKey().isBlank();
    String selectedKey = useThumb ? photo.thumbnailStorageKey() : photo.storageKey();
    String responseMime = useThumb ? "image/jpeg" : photo.mimeType();

    Path resolvedPath = photoStorage.resolveSafeStoredPath(selectedKey);
    if (!Files.isRegularFile(resolvedPath)) {
      if (useThumb) {
        // Safe fallback to validated primary file if thumb was removed externally
        Path fallbackPath = photoStorage.resolveSafeStoredPath(photo.storageKey());
        if (Files.isRegularFile(fallbackPath)) {
          resolvedPath = fallbackPath;
          responseMime = photo.mimeType();
        } else {
          throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Listing photo file not found.");
        }
      } else {
        throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Listing photo file not found.");
      }
    }

    try {
      byte[] bytes = Files.readAllBytes(resolvedPath);
      boolean publicCacheable = "approved".equals(lookup.listingStatus());
      return new PhotoBinaryResponse(bytes, responseMime, publicCacheable);
    } catch (IOException ex) {
      System.err.println("[UPLOAD] Failed reading stored image " + photo.id());
      throw ApiException.serviceUnavailable("STORAGE_UNAVAILABLE", "Product photo file is temporarily unavailable.");
    }
  }

  static boolean canViewListing(String status, long sellerId, AuthUser optionalActor) {
    if ("approved".equals(status)) {
      return true;
    }
    if (optionalActor == null) {
      return false;
    }
    return optionalActor.isAdmin() || optionalActor.id() == sellerId;
  }
}
