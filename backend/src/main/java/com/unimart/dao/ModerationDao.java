package com.unimart.dao;

import com.unimart.dao.ListingDao.TransactionHook;
import com.unimart.db.DatabaseManager;
import com.unimart.http.ApiException;
import com.unimart.marketplace.ListingLifecyclePolicy;
import com.unimart.marketplace.ListingValidator;
import com.unimart.marketplace.ListingValidator.ValidatedListingInput;
import com.unimart.marketplace.PhotoStorageService;
import com.unimart.marketplace.PhotoStorageService.PromotedKeys;
import com.unimart.marketplace.PhotoStorageService.StagedPhoto;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingPhotoRecord;
import com.unimart.model.ListingRecord;
import com.unimart.model.PendingEditPhotoRecord;
import com.unimart.model.PendingEditRecord;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Types;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * Transaction-coordinated JDBC DAO for administrative moderation, pending edit proposals,
 * staged photo promotions, administrative removals, and atomic seller notifications.
 * Lock acquisition order across tables is always {@code listings FOR UPDATE} followed by
 * {@code listing_pending_edits FOR UPDATE} to prevent deadlocks.
 */
public class ModerationDao {

  public record ProposedFieldsPatch(
      String title,
      String description,
      String categoryId,
      String subcategoryId,
      boolean clearSubcategory,
      String condition,
      String meetupSpot,
      Boolean hasNotes
  ) {}

  public record ProposedPhotoSlot(Long existingPhotoId, StagedPhoto stagedNewPhoto) {}

  public record PendingEditMutationOutcome(
      ListingRecord listing,
      List<String> obsoletePendingKeys
  ) {}

  public record ModerationDecisionOutcome(
      ListingRecord listing,
      List<String> keysToDeleteAfterCommit
  ) {}

  public record PendingEditPhotoLookup(
      PendingEditPhotoRecord photo,
      long listingSellerId,
      String reviewStatus
  ) {}

  private final DatabaseManager dbManager;

  public ModerationDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public PendingEditMutationOutcome upsertPendingEditProposal(
      long listingId,
      AuthUser actor,
      int expectedListingVersion,
      Integer expectedProposalVersion,
      ProposedFieldsPatch patch,
      List<ProposedPhotoSlot> resolvedPhotoSlots
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord live = ListingDao.findByIdForUpdate(conn, listingId)
            .filter(r -> r.deletedAt() == null)
            .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
        ListingLifecyclePolicy.requireVerifiedOwner(live, actor);

        if (!"approved".equals(live.status()) && !"sold".equals(live.status())) {
          throw ApiException.conflict(
              "INVALID_STATUS_TRANSITION",
              "Pending edits can only be proposed for approved or sold listings."
          );
        }
        if (live.version() != expectedListingVersion) {
          throw ApiException.conflict(
              "STALE_LISTING_VERSION",
              "Listing changed since last read (expected version " + live.version() + ")."
          );
        }

        PendingEditRecord existingEdit = findActivePendingEditForUpdate(conn, listingId).orElse(null);
        if (existingEdit != null) {
          if (expectedProposalVersion == null || existingEdit.proposalVersion() != expectedProposalVersion) {
            throw ApiException.conflict(
                "STALE_REVIEW_VERSION",
                "Pending edit proposal changed (expected proposal version " + existingEdit.proposalVersion() + ")."
            );
          }
        } else if (expectedProposalVersion != null && expectedProposalVersion != 0) {
          throw ApiException.conflict("STALE_REVIEW_VERSION", "No active pending edit proposal exists for that version.");
        }

        String nextTitle = patch.title() != null ? patch.title() : (existingEdit != null ? existingEdit.title() : null);
        String nextDesc = patch.description() != null ? patch.description() : (existingEdit != null ? existingEdit.description() : null);
        String nextCategory = patch.categoryId() != null ? patch.categoryId() : (existingEdit != null ? existingEdit.categoryId() : null);

        String nextSubcategory;
        if (patch.clearSubcategory()) {
          nextSubcategory = "";
        } else if (patch.subcategoryId() != null) {
          nextSubcategory = patch.subcategoryId();
        } else if (patch.categoryId() != null && (existingEdit == null || !patch.categoryId().equals(existingEdit.categoryId()))) {
          nextSubcategory = "";
        } else {
          nextSubcategory = existingEdit != null ? existingEdit.subcategoryId() : null;
        }

        String nextCondition = patch.condition() != null ? patch.condition() : (existingEdit != null ? existingEdit.condition() : null);
        String nextSpot = patch.meetupSpot() != null ? patch.meetupSpot() : (existingEdit != null ? existingEdit.meetupSpot() : null);
        Boolean nextHasNotes = patch.hasNotes() != null ? patch.hasNotes() : (existingEdit != null ? existingEdit.hasNotes() : null);

        // Validate resulting effective content + live price coherence before writing
        String effCategory = nextCategory != null ? nextCategory : live.categoryId();
        String effSubcat = "".equals(nextSubcategory) ? null : (nextSubcategory != null ? nextSubcategory : live.subcategoryId());
        ListingValidator.validateFullListingInput(
            nextTitle != null ? nextTitle : live.title(),
            nextDesc != null ? nextDesc : live.description(),
            effCategory,
            effSubcat,
            nextCondition != null ? nextCondition : live.condition(),
            live.price(),
            live.originalPrice(),
            nextSpot != null ? nextSpot : live.meetupSpot(),
            nextHasNotes != null ? nextHasNotes : live.hasNotes()
        );

        boolean nextPhotosChanged = (existingEdit != null && existingEdit.photosChanged()) || resolvedPhotoSlots != null;
        long pendingEditId;
        if (existingEdit == null) {
          String insertSql = """
              INSERT INTO listing_pending_edits (
                listing_id, proposal_version, base_listing_version,
                title, description, category_id, subcategory_id,
                item_condition, meetup_spot, has_notes, photos_changed, review_status
              )
              VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
              """;
          try (PreparedStatement stmt = conn.prepareStatement(insertSql, Statement.RETURN_GENERATED_KEYS)) {
            stmt.setLong(1, listingId);
            stmt.setInt(2, live.version());
            setNullableString(stmt, 3, nextTitle);
            setNullableString(stmt, 4, nextDesc);
            setNullableString(stmt, 5, nextCategory);
            setNullableString(stmt, 6, nextSubcategory);
            setNullableString(stmt, 7, nextCondition);
            setNullableString(stmt, 8, nextSpot);
            setNullableBoolean(stmt, 9, nextHasNotes);
            stmt.setBoolean(10, nextPhotosChanged);
            stmt.executeUpdate();
            try (ResultSet keys = stmt.getGeneratedKeys()) {
              if (!keys.next()) {
                throw new SQLException("Failed to obtain pending edit ID.");
              }
              pendingEditId = keys.getLong(1);
            }
          }
        } else {
          pendingEditId = existingEdit.id();
          String updateSql = """
              UPDATE listing_pending_edits
              SET proposal_version = proposal_version + 1,
                  base_listing_version = ?,
                  title = ?, description = ?, category_id = ?, subcategory_id = ?,
                  item_condition = ?, meetup_spot = ?, has_notes = ?, photos_changed = ?
              WHERE id = ? AND proposal_version = ? AND review_status = 'pending'
              """;
          try (PreparedStatement stmt = conn.prepareStatement(updateSql)) {
            stmt.setInt(1, live.version());
            setNullableString(stmt, 2, nextTitle);
            setNullableString(stmt, 3, nextDesc);
            setNullableString(stmt, 4, nextCategory);
            setNullableString(stmt, 5, nextSubcategory);
            setNullableString(stmt, 6, nextCondition);
            setNullableString(stmt, 7, nextSpot);
            setNullableBoolean(stmt, 8, nextHasNotes);
            stmt.setBoolean(9, nextPhotosChanged);
            stmt.setLong(10, pendingEditId);
            stmt.setInt(11, existingEdit.proposalVersion());
            if (stmt.executeUpdate() != 1) {
              throw ApiException.conflict("STALE_REVIEW_VERSION", "Concurrent edit updated this proposal. Refresh and retry.");
            }
          }
        }

        List<String> obsoletePendingKeys = new ArrayList<>();
        if (resolvedPhotoSlots != null) {
          obsoletePendingKeys.addAll(loadPendingOnlyKeys(conn, pendingEditId));
          try (PreparedStatement delStmt = conn.prepareStatement(
              "DELETE FROM listing_pending_edit_photos WHERE pending_edit_id = ?")) {
            delStmt.setLong(1, pendingEditId);
            delStmt.executeUpdate();
          }
          insertPendingPhotoSlots(conn, listingId, pendingEditId, live.photos(), resolvedPhotoSlots);
        }

        int nextProposalVersion = existingEdit == null ? 1 : existingEdit.proposalVersion() + 1;
        String effectiveTitle = nextTitle != null ? nextTitle : live.title();
        NotificationDao.notifyActiveAdminsWithinTransaction(
            conn,
            "pending_edit:" + listingId + ":p" + nextProposalVersion,
            "admin_moderation",
            "admin_pending_edit",
            "Pending edit awaiting review",
            "Seller submitted an edit proposal for \"" + effectiveTitle + "\".",
            listingId,
            null,
            null,
            "/admin?view=pending_edits&listingId=" + listingId
        );

        ListingRecord updatedListing = ListingDao.findByIdWithConnection(conn, listingId, true).orElseThrow();
        conn.commit();
        return new PendingEditMutationOutcome(updatedListing, obsoletePendingKeys);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public ListingRecord approveInitialListing(long listingId, AuthUser admin, int expectedListingVersion)
      throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord live = ListingDao.findByIdForUpdate(conn, listingId)
            .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
        ListingLifecyclePolicy.requireAdminCanModerateListing(live, admin);
        ListingLifecyclePolicy.requireEligibleForInitialApproval(live, expectedListingVersion);

        if (live.photos().isEmpty()) {
          throw ApiException.conflict("MISSING_PHOTOS", "Cannot approve a listing that has no valid photos.");
        }
        ListingValidator.validateFullListingInput(
            live.title(), live.description(), live.categoryId(), live.subcategoryId(),
            live.condition(), live.price(), live.originalPrice(), live.meetupSpot(), live.hasNotes()
        );

        String sql = """
            UPDATE listings
            SET status = 'approved',
                rejection_reason = NULL,
                last_approved_at = CURRENT_TIMESTAMP,
                last_moderated_by = ?,
                last_moderated_at = CURRENT_TIMESTAMP,
                version = version + 1
            WHERE id = ? AND version = ? AND status = 'pending' AND deleted_at IS NULL
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, admin.id());
          stmt.setLong(2, listingId);
          stmt.setInt(3, expectedListingVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Listing changed before approval could complete.");
          }
        }

        NotificationDao.insertWithinTransaction(
            conn,
            live.sellerId(),
            listingId,
            "listing_approved",
            "Listing Approved",
            "\"" + live.title() + "\" is now live on the campus marketplace.",
            null
        );

        ListingRecord updated = ListingDao.findByIdWithConnection(conn, listingId, true).orElseThrow();
        conn.commit();
        return updated;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public ListingRecord rejectInitialListing(
      long listingId,
      AuthUser admin,
      int expectedListingVersion,
      String reason
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord live = ListingDao.findByIdForUpdate(conn, listingId)
            .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
        ListingLifecyclePolicy.requireAdminCanModerateListing(live, admin);
        ListingLifecyclePolicy.requireEligibleForInitialRejection(live, expectedListingVersion);

        String sql = """
            UPDATE listings
            SET status = 'rejected',
                rejection_reason = ?,
                last_moderated_by = ?,
                last_moderated_at = CURRENT_TIMESTAMP,
                version = version + 1
            WHERE id = ? AND version = ? AND status = 'pending' AND deleted_at IS NULL
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setString(1, reason);
          stmt.setLong(2, admin.id());
          stmt.setLong(3, listingId);
          stmt.setInt(4, expectedListingVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Listing changed before rejection could complete.");
          }
        }

        NotificationDao.insertWithinTransaction(
            conn,
            live.sellerId(),
            listingId,
            "listing_rejected",
            "Listing Needs Revision",
            "\"" + live.title() + "\" was rejected: " + reason,
            null
        );

        ListingRecord updated = ListingDao.findByIdWithConnection(conn, listingId, true).orElseThrow();
        conn.commit();
        return updated;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public List<String> removeListingByAdmin(
      long listingId,
      AuthUser admin,
      int expectedListingVersion,
      String reason
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord live = ListingDao.findByIdForUpdate(conn, listingId)
            .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
        ListingLifecyclePolicy.requireAdminCanModerateListing(live, admin);
        if (live.version() != expectedListingVersion) {
          throw ApiException.conflict(
              "STALE_REVIEW_VERSION",
              "Listing changed since review opened (expected version " + live.version() + ")."
          );
        }

        String sql = """
            UPDATE listings
            SET deleted_at = CURRENT_TIMESTAMP,
                removal_reason = ?,
                last_moderated_by = ?,
                last_moderated_at = CURRENT_TIMESTAMP,
                version = version + 1
            WHERE id = ? AND version = ? AND deleted_at IS NULL
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setString(1, reason);
          stmt.setLong(2, admin.id());
          stmt.setLong(3, listingId);
          stmt.setInt(4, expectedListingVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Listing changed before removal completed.");
          }
        }

        List<String> keysToClean = ListingDao.invalidateActivePendingEdits(
            conn,
            listingId,
            "Listing was removed by campus administration."
        );

        NotificationDao.insertWithinTransaction(
            conn,
            live.sellerId(),
            listingId,
            "listing_removed",
            "Listing Removed by Admin",
            "\"" + live.title() + "\" was removed: " + reason,
            null
        );

        conn.commit();
        return keysToClean;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public ModerationDecisionOutcome approvePendingEdit(
      long listingId,
      AuthUser admin,
      int expectedListingVersion,
      int expectedProposalVersion,
      PhotoStorageService photoStorage,
      TransactionHook hook
  ) throws SQLException, IOException {
    List<Path> promotedLiveFiles = new ArrayList<>();
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord live = ListingDao.findByIdForUpdate(conn, listingId)
            .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
        ListingLifecyclePolicy.requireAdminCanModerateListing(live, admin);

        PendingEditRecord edit = findActivePendingEditForUpdate(conn, listingId).orElse(null);
        ListingLifecyclePolicy.requireEligibleForPendingEditReview(
            live, edit, expectedListingVersion, expectedProposalVersion
        );

        String nextTitle = edit.title() != null ? edit.title() : live.title();
        String nextDesc = edit.description() != null ? edit.description() : live.description();
        String nextCat = edit.categoryId() != null ? edit.categoryId() : live.categoryId();
        String nextSubcat;
        if (edit.subcategoryId() != null) {
          nextSubcat = edit.subcategoryId().isEmpty() ? null : edit.subcategoryId();
        } else if (edit.categoryId() != null && !edit.categoryId().equals(live.categoryId())) {
          nextSubcat = null;
        } else {
          nextSubcat = live.subcategoryId();
        }
        String nextCond = edit.condition() != null ? edit.condition() : live.condition();
        String nextSpot = edit.meetupSpot() != null ? edit.meetupSpot() : live.meetupSpot();
        boolean nextHasNotes = edit.hasNotes() != null ? edit.hasNotes() : live.hasNotes();

        // Validate merged content alongside live price/original_price
        ValidatedListingInput validated = ListingValidator.validateFullListingInput(
            nextTitle, nextDesc, nextCat, nextSubcat, nextCond,
            live.price(), live.originalPrice(), nextSpot, nextHasNotes
        );
        String nextStatus = ListingLifecyclePolicy.statusAfterPendingEditApproval(live.status());

        List<String> keysToDeleteAfterCommit = new ArrayList<>();
        if (edit.photosChanged() && !edit.photos().isEmpty()) {
          List<StagedPhoto> nextLivePhotos = new ArrayList<>(edit.photos().size());
          Set<String> retainedLiveKeys = new HashSet<>();

          for (int i = 0; i < edit.photos().size(); i++) {
            PendingEditPhotoRecord proposed = edit.photos().get(i);
            if (proposed.storageKey().startsWith("pending/")) {
              PromotedKeys promoted = photoStorage.promotePendingToLive(
                  proposed.storageKey(), proposed.thumbnailStorageKey(), proposed.mimeType()
              );
              promotedLiveFiles.addAll(promoted.createdFiles());
              retainedLiveKeys.add(promoted.storageKey());
              if (promoted.thumbnailStorageKey() != null) retainedLiveKeys.add(promoted.thumbnailStorageKey());
              nextLivePhotos.add(new StagedPhoto(
                  promoted.storageKey(),
                  promoted.thumbnailStorageKey(),
                  proposed.mimeType(),
                  proposed.fileSize(),
                  proposed.width(),
                  proposed.height(),
                  i
              ));
              keysToDeleteAfterCommit.add(proposed.storageKey());
              if (proposed.thumbnailStorageKey() != null) keysToDeleteAfterCommit.add(proposed.thumbnailStorageKey());
            } else {
              retainedLiveKeys.add(proposed.storageKey());
              if (proposed.thumbnailStorageKey() != null) retainedLiveKeys.add(proposed.thumbnailStorageKey());
              nextLivePhotos.add(new StagedPhoto(
                  proposed.storageKey(),
                  proposed.thumbnailStorageKey(),
                  proposed.mimeType(),
                  proposed.fileSize(),
                  proposed.width(),
                  proposed.height(),
                  i
              ));
            }
          }

          for (ListingPhotoRecord oldLive : live.photos()) {
            if (!retainedLiveKeys.contains(oldLive.storageKey())) {
              keysToDeleteAfterCommit.add(oldLive.storageKey());
            }
            if (oldLive.thumbnailStorageKey() != null && !retainedLiveKeys.contains(oldLive.thumbnailStorageKey())) {
              keysToDeleteAfterCommit.add(oldLive.thumbnailStorageKey());
            }
          }

          if (hook != null) {
            hook.beforePhotoInsert(conn, listingId);
          }

          try (PreparedStatement delPhotos = conn.prepareStatement("DELETE FROM listing_photos WHERE listing_id = ?")) {
            delPhotos.setLong(1, listingId);
            delPhotos.executeUpdate();
          }
          ListingDao.insertPhotosBatch(conn, listingId, nextLivePhotos);
        } else if (hook != null) {
          hook.beforePhotoInsert(conn, listingId);
        }

        // Preserve live price & original_price explicitly; preserve sold status explicitly
        String updateListingSql = """
            UPDATE listings
            SET title = ?, description = ?, category_id = ?, subcategory_id = ?,
                item_condition = ?, meetup_spot = ?, has_notes = ?, status = ?,
                last_approved_at = COALESCE(last_approved_at, CURRENT_TIMESTAMP),
                last_moderated_by = ?, last_moderated_at = CURRENT_TIMESTAMP,
                version = version + 1
            WHERE id = ? AND version = ? AND deleted_at IS NULL
            """;
        try (PreparedStatement stmt = conn.prepareStatement(updateListingSql)) {
          stmt.setString(1, validated.title());
          stmt.setString(2, validated.description());
          stmt.setString(3, validated.categoryId());
          setNullableString(stmt, 4, validated.subcategoryId());
          stmt.setString(5, validated.condition());
          stmt.setString(6, validated.meetupSpot());
          stmt.setBoolean(7, validated.hasNotes());
          stmt.setString(8, nextStatus);
          stmt.setLong(9, admin.id());
          stmt.setLong(10, listingId);
          stmt.setInt(11, expectedListingVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Listing changed before pending edit approval completed.");
          }
        }

        String closeEditSql = """
            UPDATE listing_pending_edits
            SET review_status = 'approved',
                reviewed_by = ?,
                reviewed_at = CURRENT_TIMESTAMP
            WHERE id = ? AND proposal_version = ? AND review_status = 'pending'
            """;
        try (PreparedStatement stmt = conn.prepareStatement(closeEditSql)) {
          stmt.setLong(1, admin.id());
          stmt.setLong(2, edit.id());
          stmt.setInt(3, expectedProposalVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Proposal version changed before approval completed.");
          }
        }

        NotificationDao.insertWithinTransaction(
            conn,
            live.sellerId(),
            listingId,
            "pending_edit_approved",
            "Listing Updates Approved",
            "Your proposed changes for \"" + validated.title() + "\" have been approved.",
            null
        );

        ListingRecord refreshed = ListingDao.findByIdWithConnection(conn, listingId, true).orElseThrow();
        conn.commit();
        return new ModerationDecisionOutcome(refreshed, keysToDeleteAfterCommit);
      } catch (SQLException | IOException | RuntimeException ex) {
        safeRollback(conn, ex);
        deletePathsQuietly(promotedLiveFiles);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public ModerationDecisionOutcome rejectPendingEdit(
      long listingId,
      AuthUser admin,
      int expectedListingVersion,
      int expectedProposalVersion,
      String reason
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord live = ListingDao.findByIdForUpdate(conn, listingId)
            .orElseThrow(() -> new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found."));
        ListingLifecyclePolicy.requireAdminCanModerateListing(live, admin);

        PendingEditRecord edit = findActivePendingEditForUpdate(conn, listingId).orElse(null);
        ListingLifecyclePolicy.requireEligibleForPendingEditReview(
            live, edit, expectedListingVersion, expectedProposalVersion
        );

        // Preserve live content & availability status untouched; bump version to invalidate stale reviews
        String bumpListingSql = """
            UPDATE listings
            SET last_moderated_by = ?, last_moderated_at = CURRENT_TIMESTAMP, version = version + 1
            WHERE id = ? AND version = ? AND deleted_at IS NULL
            """;
        try (PreparedStatement stmt = conn.prepareStatement(bumpListingSql)) {
          stmt.setLong(1, admin.id());
          stmt.setLong(2, listingId);
          stmt.setInt(3, expectedListingVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Listing changed before edit rejection completed.");
          }
        }

        String rejectEditSql = """
            UPDATE listing_pending_edits
            SET review_status = 'rejected',
                review_reason = ?,
                reviewed_by = ?,
                reviewed_at = CURRENT_TIMESTAMP
            WHERE id = ? AND proposal_version = ? AND review_status = 'pending'
            """;
        try (PreparedStatement stmt = conn.prepareStatement(rejectEditSql)) {
          stmt.setString(1, reason);
          stmt.setLong(2, admin.id());
          stmt.setLong(3, edit.id());
          stmt.setInt(4, expectedProposalVersion);
          if (stmt.executeUpdate() != 1) {
            throw ApiException.conflict("STALE_REVIEW_VERSION", "Proposal version changed before edit rejection completed.");
          }
        }

        NotificationDao.insertWithinTransaction(
            conn,
            live.sellerId(),
            listingId,
            "pending_edit_rejected",
            "Proposed Updates Rejected",
            "Your proposed edits for \"" + live.title() + "\" were rejected (live listing unchanged): " + reason,
            null
        );

        List<String> keysToClean = loadPendingOnlyKeys(conn, edit.id());
        ListingRecord refreshed = ListingDao.findByIdWithConnection(conn, listingId, true).orElseThrow();
        conn.commit();
        return new ModerationDecisionOutcome(refreshed, keysToClean);
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreAutoCommit(conn, prevAuto);
      }
    }
  }

  public Optional<PendingEditRecord> findActivePendingEditByListingId(long listingId) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      Map<Long, PendingEditRecord> map = ListingDao.loadActivePendingEditsByListingIds(conn, List.of(listingId));
      return Optional.ofNullable(map.get(listingId));
    }
  }

  public Optional<PendingEditPhotoLookup> findPendingEditPhoto(long listingId, long editPhotoId) throws SQLException {
    String sql = """
        SELECT pep.id, pep.pending_edit_id, pe.listing_id, pep.source_photo_id,
               pep.storage_key, pep.thumbnail_storage_key, pep.mime_type, pep.file_size,
               pep.width, pep.height, pep.display_order, pep.created_at,
               l.seller_id, pe.review_status
        FROM listing_pending_edit_photos pep
        INNER JOIN listing_pending_edits pe ON pep.pending_edit_id = pe.id
        INNER JOIN listings l ON pe.listing_id = l.id
        WHERE pe.listing_id = ? AND pep.id = ? AND pe.review_status = 'pending' AND l.deleted_at IS NULL
        LIMIT 1
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      stmt.setLong(2, editPhotoId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        return Optional.of(new PendingEditPhotoLookup(
            ListingDao.mapPendingEditPhotoRow(rs),
            rs.getLong("seller_id"),
            rs.getString("review_status")
        ));
      }
    }
  }

  private Optional<PendingEditRecord> findActivePendingEditForUpdate(Connection conn, long listingId) throws SQLException {
    String sql = """
        SELECT id, listing_id, proposal_version, base_listing_version,
               title, description, category_id, subcategory_id, item_condition,
               meetup_spot, has_notes, photos_changed, review_status, review_reason,
               reviewed_by, reviewed_at, created_at, updated_at
        FROM listing_pending_edits
        WHERE listing_id = ? AND review_status = 'pending'
        LIMIT 1 FOR UPDATE
        """;
    PendingEditRecord edit = null;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (rs.next()) {
          edit = ListingDao.mapPendingEditRow(rs);
        }
      }
    }
    if (edit == null) {
      return Optional.empty();
    }
    String photoSql = """
        SELECT pep.id, pep.pending_edit_id, pe.listing_id, pep.source_photo_id,
               pep.storage_key, pep.thumbnail_storage_key, pep.mime_type, pep.file_size,
               pep.width, pep.height, pep.display_order, pep.created_at
        FROM listing_pending_edit_photos pep
        INNER JOIN listing_pending_edits pe ON pep.pending_edit_id = pe.id
        WHERE pep.pending_edit_id = ?
        ORDER BY pep.display_order ASC, pep.id ASC
        """;
    List<PendingEditPhotoRecord> photos = new ArrayList<>();
    try (PreparedStatement stmt = conn.prepareStatement(photoSql)) {
      stmt.setLong(1, edit.id());
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          photos.add(ListingDao.mapPendingEditPhotoRow(rs));
        }
      }
    }
    return Optional.of(edit.withPhotos(photos));
  }

  private static void insertPendingPhotoSlots(
      Connection conn,
      long listingId,
      long pendingEditId,
      List<ListingPhotoRecord> livePhotos,
      List<ProposedPhotoSlot> slots
  ) throws SQLException {
    if (slots.isEmpty() || slots.size() > 4) {
      throw ApiException.badRequest("INVALID_PHOTOS", "Pending edit must specify 1 to 4 photos when replacing photos.");
    }
    String insertSql = """
        INSERT INTO listing_pending_edit_photos (
          pending_edit_id, source_photo_id, storage_key, thumbnail_storage_key,
          mime_type, file_size, width, height, display_order
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """;
    try (PreparedStatement stmt = conn.prepareStatement(insertSql)) {
      for (int i = 0; i < slots.size(); i++) {
        ProposedPhotoSlot slot = slots.get(i);
        stmt.setLong(1, pendingEditId);
        if (slot.existingPhotoId() != null) {
          ListingPhotoRecord matched = livePhotos.stream()
              .filter(p -> p.id() == slot.existingPhotoId())
              .findFirst()
              .orElseThrow(() -> ApiException.badRequest(
                  "INVALID_SOURCE_PHOTO",
                  "Referenced existing photo ID " + slot.existingPhotoId() + " does not belong to listing " + listingId + "."
              ));
          stmt.setLong(2, matched.id());
          stmt.setString(3, matched.storageKey());
          setNullableString(stmt, 4, matched.thumbnailStorageKey());
          stmt.setString(5, matched.mimeType());
          stmt.setInt(6, matched.fileSize());
          setNullableInt(stmt, 7, matched.width());
          setNullableInt(stmt, 8, matched.height());
        } else {
          StagedPhoto staged = Objects.requireNonNull(slot.stagedNewPhoto());
          stmt.setNull(2, Types.BIGINT);
          stmt.setString(3, staged.storageKey());
          setNullableString(stmt, 4, staged.thumbnailStorageKey());
          stmt.setString(5, staged.mimeType());
          stmt.setInt(6, staged.fileSize());
          setNullableInt(stmt, 7, staged.width());
          setNullableInt(stmt, 8, staged.height());
        }
        stmt.setInt(9, i);
        stmt.addBatch();
      }
      stmt.executeBatch();
    }
  }

  private static List<String> loadPendingOnlyKeys(Connection conn, long pendingEditId) throws SQLException {
    List<String> keys = new ArrayList<>();
    String sql = "SELECT storage_key, thumbnail_storage_key FROM listing_pending_edit_photos WHERE pending_edit_id = ?";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, pendingEditId);
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          String sk = rs.getString("storage_key");
          String tk = rs.getString("thumbnail_storage_key");
          if (sk != null && sk.startsWith("pending/")) keys.add(sk);
          if (tk != null && tk.startsWith("pending/")) keys.add(tk);
        }
      }
    }
    return keys;
  }

  private static void setNullableString(PreparedStatement stmt, int idx, String value) throws SQLException {
    if (value == null) stmt.setNull(idx, Types.VARCHAR);
    else stmt.setString(idx, value);
  }

  private static void setNullableBoolean(PreparedStatement stmt, int idx, Boolean value) throws SQLException {
    if (value == null) stmt.setNull(idx, Types.TINYINT);
    else stmt.setBoolean(idx, value);
  }

  private static void setNullableInt(PreparedStatement stmt, int idx, Integer value) throws SQLException {
    if (value == null) stmt.setNull(idx, Types.INTEGER);
    else stmt.setInt(idx, value);
  }

  private static void safeRollback(Connection conn, Exception ex) {
    try {
      conn.rollback();
    } catch (SQLException rollbackEx) {
      ex.addSuppressed(rollbackEx);
    }
  }

  private static void restoreAutoCommit(Connection conn, boolean prevAuto) {
    try {
      conn.setAutoCommit(prevAuto);
    } catch (SQLException ignored) {
      // ignore
    }
  }

  private static void deletePathsQuietly(List<Path> paths) {
    for (Path p : paths) {
      try {
        Files.deleteIfExists(p);
      } catch (IOException ignored) {
        // best-effort compensating cleanup
      }
    }
  }
}
