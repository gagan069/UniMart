package com.unimart.marketplace;

import com.unimart.dao.ListingDao;
import com.unimart.dao.ListingDao.PublicListingsPage;
import com.unimart.dao.ListingDao.TransactionHook;
import com.unimart.dao.ModerationDao;
import com.unimart.dao.ModerationDao.ModerationDecisionOutcome;
import com.unimart.dao.ModerationDao.PendingEditMutationOutcome;
import com.unimart.dao.ModerationDao.PendingEditPhotoLookup;
import com.unimart.dao.ModerationDao.ProposedFieldsPatch;
import com.unimart.dao.ModerationDao.ProposedPhotoSlot;
import com.unimart.http.ApiException;
import com.unimart.marketplace.ListingService.PhotoBinaryResponse;
import com.unimart.marketplace.PhotoStorageService.PhotoUploadInput;
import com.unimart.marketplace.PhotoStorageService.StageFailureHook;
import com.unimart.marketplace.PhotoStorageService.StagedPhotoBatch;
import com.unimart.model.AdminSummaryRecord;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingQuery;
import com.unimart.model.ListingRecord;
import com.unimart.model.PendingEditPhotoRecord;
import com.unimart.model.PendingEditRecord;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Coordinates M4.2 administrative moderation, pending edit proposals, staged proposal photos,
 * concurrency version enforcement, and compensating file cleanup.
 */
public class ModerationService {
  private static final Set<String> VALID_ADMIN_STATUS_FILTERS = Set.of(
      "all", "pending", "pending_queue", "needs_review", "approved", "rejected", "sold", "pending_edits", "edit_pending"
  );

  public record ProposedPhotoSlotInput(Long existingPhotoId, String data) {}

  public record SubmitPendingEditCommand(
      Integer expectedListingVersion,
      Integer expectedProposalVersion,
      Object price,
      Object originalPrice,
      Boolean clearOriginalPrice,
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      boolean clearSubcategory,
      String condition,
      String meetupSpot,
      Boolean hasNotes,
      List<ProposedPhotoSlotInput> photos
  ) {}

  private final ListingDao listingDao;
  private final ModerationDao moderationDao;
  private final PhotoStorageService photoStorage;

  public ModerationService(
      ListingDao listingDao,
      ModerationDao moderationDao,
      PhotoStorageService photoStorage
  ) {
    this.listingDao = Objects.requireNonNull(listingDao);
    this.moderationDao = Objects.requireNonNull(moderationDao);
    this.photoStorage = Objects.requireNonNull(photoStorage);
  }

  public AdminSummaryRecord getAdminSummary(AuthUser admin) {
    requireVerifiedAdmin(admin);
    try {
      return listingDao.getAdminSummary();
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Admin summary query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public PublicListingsPage listAdminListings(AuthUser admin, Map<String, String> queryParams) {
    requireVerifiedAdmin(admin);
    Map<String, String> safeParams = queryParams == null ? Map.of() : queryParams;
    String rawStatus = safeParams.getOrDefault("status", "all");
    String normalizedFilter = (rawStatus == null || rawStatus.isBlank())
        ? "all"
        : rawStatus.trim().toLowerCase(Locale.ROOT);
    if (!VALID_ADMIN_STATUS_FILTERS.contains(normalizedFilter)) {
      throw ApiException.badRequest("INVALID_STATUS_FILTER", "Unsupported admin status filter.");
    }
    ListingQuery query = ListingValidator.validateSearchQuery(safeParams);
    try {
      return listingDao.findAdminListings(query, normalizedFilter);
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Admin listing query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public ListingRecord getAdminListingDetail(AuthUser admin, long listingId) {
    requireVerifiedAdmin(admin);
    try {
      return listingDao.findById(listingId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Admin listing lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public PendingEditRecord getAdminPendingEdit(AuthUser admin, long listingId) {
    requireVerifiedAdmin(admin);
    try {
      return moderationDao.findActivePendingEditByListingId(listingId)
          .orElseThrow(() -> new ApiException(
              404, "Not Found", "PENDING_EDIT_NOT_FOUND", "No active pending edit proposal for this listing."
          ));
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Pending edit lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }
  }

  public ListingRecord submitPendingEdit(long listingId, AuthUser actor, SubmitPendingEditCommand command) {
    return submitPendingEdit(listingId, actor, command, null);
  }

  public ListingRecord submitPendingEdit(
      long listingId,
      AuthUser actor,
      SubmitPendingEditCommand command,
      StageFailureHook photoStageFailureHook
  ) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (command == null || command.expectedListingVersion() == null || command.expectedListingVersion() < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedListingVersion must be a positive integer.");
    }
    if (command.expectedProposalVersion() != null && command.expectedProposalVersion() < 0) {
      throw ApiException.badRequest("INVALID_PROPOSAL_VERSION", "expectedProposalVersion cannot be negative.");
    }
    if (command.price() != null || command.originalPrice() != null || Boolean.TRUE.equals(command.clearOriginalPrice())) {
      throw ApiException.badRequest(
          "PRICE_EDIT_USES_PATCH",
          "Price changes apply immediately via PATCH /api/listings/{id} and cannot be submitted as pending content edits."
      );
    }

    boolean hasAnyChange = command.title() != null || command.description() != null
        || command.categoryId() != null || command.subcategoryId() != null || command.clearSubcategory()
        || command.condition() != null || command.meetupSpot() != null || command.hasNotes() != null
        || command.photos() != null;
    if (!hasAnyChange) {
      throw ApiException.badRequest("NO_CHANGES_SUPPLIED", "Provide at least one editable field or photo update.");
    }

    String normalizedTitle = command.title() != null ? ListingValidator.validateTitle(command.title()) : null;
    String normalizedDesc = command.description() != null ? ListingValidator.validateDescription(command.description()) : null;
    String normalizedCat = command.categoryId() != null ? ListingValidator.validateCategoryId(command.categoryId()) : null;
    String normalizedCond = command.condition() != null ? ListingValidator.validateCondition(command.condition()) : null;
    String normalizedSpot = command.meetupSpot() != null ? ListingValidator.validateMeetupSpot(command.meetupSpot()) : null;

    ProposedFieldsPatch patch = new ProposedFieldsPatch(
        normalizedTitle,
        normalizedDesc,
        normalizedCat,
        command.subcategoryId() == null ? null : command.subcategoryId().trim().toLowerCase(Locale.ROOT),
        command.clearSubcategory(),
        normalizedCond,
        normalizedSpot,
        command.hasNotes()
    );

    StagedPhotoBatch stagedNewBatch = null;
    List<ProposedPhotoSlot> slots = null;

    if (command.photos() != null) {
      if (command.photos().isEmpty() || command.photos().size() > 4) {
        throw ApiException.badRequest("INVALID_PHOTOS", "Listings require between 1 and 4 photos.");
      }

      List<PhotoUploadInput> newUploads = new ArrayList<>();
      for (ProposedPhotoSlotInput rawSlot : command.photos()) {
        if (rawSlot == null) {
          throw ApiException.badRequest("INVALID_PHOTOS", "Photo slot cannot be null.");
        }
        boolean hasExisting = rawSlot.existingPhotoId() != null;
        boolean hasNewData = rawSlot.data() != null && !rawSlot.data().isBlank();
        if (hasExisting == hasNewData) {
          throw ApiException.badRequest("INVALID_PHOTOS", "Each photo slot must supply either existingPhotoId or data.");
        }
        if (hasNewData) {
          newUploads.add(new PhotoUploadInput(rawSlot.data()));
        }
      }

      if (!newUploads.isEmpty()) {
        try {
          stagedNewBatch = photoStorage.stagePendingEditPhotos(newUploads, photoStageFailureHook);
        } catch (ApiException ex) {
          throw ex;
        } catch (IOException ex) {
          System.err.println("[UPLOAD] Failed staging pending edit photos: " + ex.getClass().getSimpleName());
          throw ApiException.serviceUnavailable("STORAGE_UNAVAILABLE", "Failed to stage proposed photos cleanly.");
        }
      }

      slots = new ArrayList<>(command.photos().size());
      int stagedIdx = 0;
      for (ProposedPhotoSlotInput rawSlot : command.photos()) {
        if (rawSlot.existingPhotoId() != null) {
          slots.add(new ProposedPhotoSlot(rawSlot.existingPhotoId(), null));
        } else {
          slots.add(new ProposedPhotoSlot(null, stagedNewBatch.photos().get(stagedIdx++)));
        }
      }
    }

    try {
      PendingEditMutationOutcome outcome = moderationDao.upsertPendingEditProposal(
          listingId,
          actor,
          command.expectedListingVersion(),
          command.expectedProposalVersion(),
          patch,
          slots
      );
      photoStorage.deleteUnreferencedKeysQuietly(outcome.obsoletePendingKeys());
      return outcome.listing();
    } catch (RuntimeException ex) {
      if (stagedNewBatch != null) stagedNewBatch.cleanupAll();
      throw ex;
    } catch (SQLException ex) {
      if (stagedNewBatch != null) stagedNewBatch.cleanupAll();
      System.err.println("[MODERATION] Pending edit save failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to save pending edit proposal.");
    }
  }

  public ListingRecord approveInitialListing(AuthUser admin, long listingId, Integer expectedListingVersion) {
    requireVerifiedAdmin(admin);
    if (expectedListingVersion == null || expectedListingVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedListingVersion must be a positive integer.");
    }
    try {
      return moderationDao.approveInitialListing(listingId, admin, expectedListingVersion);
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Approve listing failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to approve listing.");
    }
  }

  public ListingRecord rejectInitialListing(
      AuthUser admin,
      long listingId,
      Integer expectedListingVersion,
      String rawReason
  ) {
    requireVerifiedAdmin(admin);
    if (expectedListingVersion == null || expectedListingVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedListingVersion must be a positive integer.");
    }
    String reason = ListingValidator.validateModerationReason(rawReason, "Rejection reason");
    try {
      return moderationDao.rejectInitialListing(listingId, admin, expectedListingVersion, reason);
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Reject listing failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to reject listing.");
    }
  }

  public void removeListingByAdmin(
      AuthUser admin,
      long listingId,
      Integer expectedListingVersion,
      String rawReason
  ) {
    requireVerifiedAdmin(admin);
    if (expectedListingVersion == null || expectedListingVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedListingVersion must be a positive integer.");
    }
    String reason = ListingValidator.validateModerationReason(rawReason, "Removal reason");
    try {
      List<String> keysToClean = moderationDao.removeListingByAdmin(listingId, admin, expectedListingVersion, reason);
      photoStorage.deleteUnreferencedKeysQuietly(keysToClean);
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Admin removal failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to remove listing.");
    }
  }

  public ListingRecord approvePendingEdit(
      AuthUser admin,
      long listingId,
      Integer expectedListingVersion,
      Integer expectedProposalVersion
  ) {
    return approvePendingEdit(admin, listingId, expectedListingVersion, expectedProposalVersion, null);
  }

  public ListingRecord approvePendingEdit(
      AuthUser admin,
      long listingId,
      Integer expectedListingVersion,
      Integer expectedProposalVersion,
      TransactionHook failureHook
  ) {
    requireVerifiedAdmin(admin);
    if (expectedListingVersion == null || expectedListingVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedListingVersion must be a positive integer.");
    }
    if (expectedProposalVersion == null || expectedProposalVersion < 1) {
      throw ApiException.badRequest("INVALID_PROPOSAL_VERSION", "expectedProposalVersion must be a positive integer.");
    }
    try {
      ModerationDecisionOutcome outcome = moderationDao.approvePendingEdit(
          listingId, admin, expectedListingVersion, expectedProposalVersion, photoStorage, failureHook
      );
      photoStorage.deleteUnreferencedKeysQuietly(outcome.keysToDeleteAfterCommit());
      return outcome.listing();
    } catch (IOException ex) {
      System.err.println("[UPLOAD] Photo promotion failed during edit approval: " + ex.getClass().getSimpleName());
      throw ApiException.serviceUnavailable("STORAGE_UNAVAILABLE", "Failed to promote proposed photos cleanly.");
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Pending edit approve failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to approve pending edit.");
    }
  }

  public ListingRecord rejectPendingEdit(
      AuthUser admin,
      long listingId,
      Integer expectedListingVersion,
      Integer expectedProposalVersion,
      String rawReason
  ) {
    requireVerifiedAdmin(admin);
    if (expectedListingVersion == null || expectedListingVersion < 1) {
      throw ApiException.badRequest("INVALID_VERSION", "expectedListingVersion must be a positive integer.");
    }
    if (expectedProposalVersion == null || expectedProposalVersion < 1) {
      throw ApiException.badRequest("INVALID_PROPOSAL_VERSION", "expectedProposalVersion must be a positive integer.");
    }
    String reason = ListingValidator.validateModerationReason(rawReason, "Rejection reason");
    try {
      ModerationDecisionOutcome outcome = moderationDao.rejectPendingEdit(
          listingId, admin, expectedListingVersion, expectedProposalVersion, reason
      );
      photoStorage.deleteUnreferencedKeysQuietly(outcome.keysToDeleteAfterCommit());
      return outcome.listing();
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Pending edit reject failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to reject pending edit.");
    }
  }

  public PhotoBinaryResponse loadAuthorizedPendingEditPhoto(
      long listingId,
      long editPhotoId,
      boolean thumbnailRequested,
      AuthUser actor
  ) {
    if (actor == null || !actor.isActive() || !actor.isEmailVerified()) {
      throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Pending photo not found.");
    }

    PendingEditPhotoLookup lookup;
    try {
      lookup = moderationDao.findPendingEditPhoto(listingId, editPhotoId)
          .orElseThrow(() -> new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Pending photo not found."));
    } catch (SQLException ex) {
      System.err.println("[MODERATION] Pending photo lookup failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Marketplace database is temporarily unavailable.");
    }

    if (!actor.isAdmin() && actor.id() != lookup.listingSellerId()) {
      throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Pending photo not found.");
    }

    PendingEditPhotoRecord photo = lookup.photo();
    boolean useThumb = thumbnailRequested
        && photo.thumbnailStorageKey() != null
        && !photo.thumbnailStorageKey().isBlank();
    String selectedKey = useThumb ? photo.thumbnailStorageKey() : photo.storageKey();
    String responseMime = useThumb ? "image/jpeg" : photo.mimeType();

    Path resolvedPath = photoStorage.resolveSafeStoredPath(selectedKey);
    if (!Files.isRegularFile(resolvedPath)) {
      if (useThumb) {
        Path fallbackPath = photoStorage.resolveSafeStoredPath(photo.storageKey());
        if (Files.isRegularFile(fallbackPath)) {
          resolvedPath = fallbackPath;
          responseMime = photo.mimeType();
        } else {
          throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Pending photo file not found.");
        }
      } else {
        throw new ApiException(404, "Not Found", "PHOTO_NOT_FOUND", "Pending photo file not found.");
      }
    }

    try {
      return new PhotoBinaryResponse(Files.readAllBytes(resolvedPath), responseMime, false);
    } catch (IOException ex) {
      System.err.println("[UPLOAD] Failed reading pending image " + editPhotoId);
      throw ApiException.serviceUnavailable("STORAGE_UNAVAILABLE", "Pending photo is temporarily unavailable.");
    }
  }

  private static void requireVerifiedAdmin(AuthUser admin) {
    if (admin == null || !admin.isActive() || !admin.isEmailVerified() || !admin.isAdmin()) {
      throw ApiException.forbidden("ADMIN_REQUIRED", "Administrator privileges are required.");
    }
  }
}
