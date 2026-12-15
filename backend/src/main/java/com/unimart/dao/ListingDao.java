package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.marketplace.ListingValidator.ValidatedListingInput;
import com.unimart.marketplace.PhotoStorageService.StagedPhoto;
import com.unimart.model.AdminSummaryRecord;
import com.unimart.model.ListingPhotoRecord;
import com.unimart.model.ListingQuery;
import com.unimart.model.ListingRecord;
import com.unimart.model.PendingEditPhotoRecord;
import com.unimart.model.PendingEditRecord;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

/**
 * JDBC Data Access Object for {@code listings} and {@code listing_photos}.
 * Uses parameterized PreparedStatements, bounded pagination, strict sort allowlists,
 * atomic conditional version updates, and batched photo hydration (no N+1 queries).
 */
public class ListingDao {

  @FunctionalInterface
  public interface TransactionHook {
    void beforePhotoInsert(Connection conn, long listingId) throws SQLException;
  }

  public record PublicListingsPage(
      List<ListingRecord> items,
      long total,
      int page,
      int pageSize,
      int totalPages
  ) {}

  public record PhotoLookupResult(
      ListingPhotoRecord photo,
      long listingSellerId,
      String listingStatus
  ) {}

  public enum MutationStatus {
    SUCCESS,
    NOT_FOUND,
    FORBIDDEN,
    STALE_VERSION,
    MODERATION_REQUIRED
  }

  public record UpdateOutcome(MutationStatus status, ListingRecord listing) {}

  public record DeleteOutcome(
      MutationStatus status,
      Long deletedId,
      Integer newVersion,
      List<String> unreferencedPendingKeys
  ) {}

  public record ResubmitOutcome(
      MutationStatus status,
      ListingRecord listing,
      List<String> replacedLivePhotoKeys
  ) {}

  static final String BASE_LISTING_SELECT = """
      SELECT l.id, l.seller_id, u.name AS seller_name, u.department AS seller_department,
             u.seller_rating_avg, u.seller_rating_count,
             l.title, l.description, l.category_id, l.subcategory_id, l.item_condition,
             l.price, l.original_price, l.previous_public_price, l.price_dropped_at, l.price_revision,
             l.meetup_spot, l.has_notes, l.status, l.version,
             l.view_count, l.wishlist_count, l.enquiry_count,
             l.created_at, l.updated_at, l.deleted_at,
             l.last_approved_at, l.rejection_reason, l.removal_reason
      FROM listings l
      INNER JOIN users u ON l.seller_id = u.id
      """;

  private final DatabaseManager dbManager;

  public ListingDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public long createListingWithPhotos(
      long sellerId,
      ValidatedListingInput input,
      List<StagedPhoto> stagedPhotos
  ) throws SQLException {
    return createListingWithPhotos(sellerId, input, stagedPhotos, null);
  }

  public long createListingWithPhotos(
      long sellerId,
      ValidatedListingInput input,
      List<StagedPhoto> stagedPhotos,
      TransactionHook hook
  ) throws SQLException {
    String insertListingSql = """
        INSERT INTO listings (
          seller_id, title, description, category_id, subcategory_id, item_condition,
          price, original_price, meetup_spot, has_notes, status, version
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 1)
        """;
    String insertPhotoSql = """
        INSERT INTO listing_photos (
          listing_id, storage_key, thumbnail_storage_key, mime_type,
          file_size, width, height, display_order
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """;

    try (Connection conn = dbManager.openConnection()) {
      boolean previousAutoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        long listingId;
        try (PreparedStatement stmt = conn.prepareStatement(insertListingSql, Statement.RETURN_GENERATED_KEYS)) {
          stmt.setLong(1, sellerId);
          stmt.setString(2, input.title());
          stmt.setString(3, input.description());
          stmt.setString(4, input.categoryId());
          if (input.subcategoryId() == null) {
            stmt.setNull(5, Types.VARCHAR);
          } else {
            stmt.setString(5, input.subcategoryId());
          }
          stmt.setString(6, input.condition());
          stmt.setBigDecimal(7, input.price());
          if (input.originalPrice() == null) {
            stmt.setNull(8, Types.DECIMAL);
          } else {
            stmt.setBigDecimal(8, input.originalPrice());
          }
          stmt.setString(9, input.meetupSpot());
          stmt.setBoolean(10, input.hasNotes());
          stmt.executeUpdate();
          try (ResultSet keys = stmt.getGeneratedKeys()) {
            if (!keys.next()) {
              throw new SQLException("Creating listing failed; no generated ID returned.");
            }
            listingId = keys.getLong(1);
          }
        }

        if (hook != null) {
          hook.beforePhotoInsert(conn, listingId);
        }

        try (PreparedStatement photoStmt = conn.prepareStatement(insertPhotoSql)) {
          for (StagedPhoto photo : stagedPhotos) {
            photoStmt.setLong(1, listingId);
            photoStmt.setString(2, photo.storageKey());
            if (photo.thumbnailStorageKey() == null) {
              photoStmt.setNull(3, Types.VARCHAR);
            } else {
              photoStmt.setString(3, photo.thumbnailStorageKey());
            }
            photoStmt.setString(4, photo.mimeType());
            photoStmt.setInt(5, photo.fileSize());
            if (photo.width() == null) {
              photoStmt.setNull(6, Types.INTEGER);
            } else {
              photoStmt.setInt(6, photo.width());
            }
            if (photo.height() == null) {
              photoStmt.setNull(7, Types.INTEGER);
            } else {
              photoStmt.setInt(7, photo.height());
            }
            photoStmt.setInt(8, photo.displayOrder());
            photoStmt.addBatch();
          }
          photoStmt.executeBatch();
        }

        NotificationDao.notifyActiveAdminsWithinTransaction(
            conn,
            "listing_created:" + listingId + ":v1",
            "admin_moderation",
            "admin_new_listing",
            "New listing awaiting review",
            "Submitted \"" + input.title() + "\" (" + input.categoryId() + ") for approval.",
            listingId,
            null,
            null,
            "/admin?view=pending&listingId=" + listingId
        );

        conn.commit();
        return listingId;
      } catch (SQLException | RuntimeException ex) {
        try {
          conn.rollback();
        } catch (SQLException rollbackEx) {
          ex.addSuppressed(rollbackEx);
        }
        throw ex;
      } finally {
        try {
          conn.setAutoCommit(previousAutoCommit);
        } catch (SQLException ignored) {
          // Connection closing in try-with-resources
        }
      }
    }
  }

  public Optional<ListingRecord> findById(long listingId) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      return findByIdWithConnection(conn, listingId, true);
    }
  }

  public List<ListingRecord> findBySeller(long sellerId) throws SQLException {
    String sql = BASE_LISTING_SELECT
        + " WHERE l.seller_id = ? AND l.deleted_at IS NULL ORDER BY l.created_at DESC, l.id DESC";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, sellerId);
      List<ListingRecord> rows = new ArrayList<>();
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          rows.add(mapListingRow(rs));
        }
      }
      return hydratePhotosAndPendingEdits(conn, rows, true);
    }
  }

  public PublicListingsPage findAdminListings(ListingQuery query, String adminStatusFilter) throws SQLException {
    StringBuilder where = new StringBuilder(" WHERE l.deleted_at IS NULL");
    List<Object> params = new ArrayList<>();

    String normFilter = adminStatusFilter == null ? "all" : adminStatusFilter.trim().toLowerCase();
    switch (normFilter) {
      case "pending" -> where.append(" AND l.status = 'pending'");
      case "pending_edits", "edit_pending" -> where.append(
          " AND EXISTS (SELECT 1 FROM listing_pending_edits pe WHERE pe.listing_id = l.id AND pe.review_status = 'pending')"
      );
      case "pending_queue", "needs_review" -> where.append(
          " AND (l.status = 'pending' OR EXISTS (SELECT 1 FROM listing_pending_edits pe WHERE pe.listing_id = l.id AND pe.review_status = 'pending'))"
      );
      case "approved" -> where.append(" AND l.status = 'approved'");
      case "rejected" -> where.append(" AND l.status = 'rejected'");
      case "sold" -> where.append(" AND l.status = 'sold'");
      case "all" -> {
        // include all non-deleted listings across statuses
      }
      default -> {
        // invalid filter validated upstream
      }
    }

    appendCommonSearchAndFilters(where, params, query);

    String countSql = "SELECT COUNT(*) FROM listings l INNER JOIN users u ON l.seller_id = u.id" + where;
    String orderBy = resolveOrderBy(query.sort());
    String selectSql = BASE_LISTING_SELECT + where + " ORDER BY " + orderBy + " LIMIT ? OFFSET ?";

    try (Connection conn = dbManager.openConnection()) {
      long total;
      try (PreparedStatement countStmt = conn.prepareStatement(countSql)) {
        bindParams(countStmt, params);
        try (ResultSet rs = countStmt.executeQuery()) {
          total = rs.next() ? rs.getLong(1) : 0L;
        }
      }

      List<ListingRecord> rows = new ArrayList<>();
      try (PreparedStatement listStmt = conn.prepareStatement(selectSql)) {
        int nextIdx = bindParams(listStmt, params);
        listStmt.setInt(nextIdx, query.pageSize());
        listStmt.setInt(nextIdx + 1, query.offset());
        try (ResultSet rs = listStmt.executeQuery()) {
          while (rs.next()) {
            rows.add(mapListingRow(rs));
          }
        }
      }

      List<ListingRecord> hydrated = hydratePhotosAndPendingEdits(conn, rows, true);
      int totalPages = total == 0 ? 0 : (int) ((total + query.pageSize() - 1) / query.pageSize());
      return new PublicListingsPage(hydrated, total, query.page(), query.pageSize(), totalPages);
    }
  }

  public AdminSummaryRecord getAdminSummary() throws SQLException {
    String sql = """
        SELECT
          COUNT(*) AS total_listings,
          COALESCE(SUM(CASE WHEN l.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_listings,
          COALESCE(SUM(CASE WHEN l.status = 'approved' THEN 1 ELSE 0 END), 0) AS approved_listings,
          COALESCE(SUM(CASE WHEN l.status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected_listings,
          COALESCE(SUM(CASE WHEN l.status = 'sold' THEN 1 ELSE 0 END), 0) AS sold_listings,
          COALESCE(SUM(CASE WHEN pe.id IS NOT NULL THEN 1 ELSE 0 END), 0) AS pending_edits_count,
          COALESCE(SUM(CASE WHEN l.status = 'pending' OR pe.id IS NOT NULL THEN 1 ELSE 0 END), 0) AS needs_review_count,
          COALESCE(SUM(CASE WHEN l.status = 'approved' THEN l.price ELSE 0 END), 0.00) AS approved_value
        FROM listings l
        LEFT JOIN listing_pending_edits pe
          ON pe.listing_id = l.id AND pe.review_status = 'pending'
        WHERE l.deleted_at IS NULL
        """;
    try (Connection conn = dbManager.openConnection()) {
      long totalListings = 0;
      long pendingListings = 0;
      long approvedListings = 0;
      long rejectedListings = 0;
      long soldListings = 0;
      long pendingEditsCount = 0;
      long needsReviewCount = 0;
      BigDecimal approvedValue = BigDecimal.ZERO;

      try (PreparedStatement stmt = conn.prepareStatement(sql);
           ResultSet rs = stmt.executeQuery()) {
        if (rs.next()) {
          totalListings = rs.getLong("total_listings");
          pendingListings = rs.getLong("pending_listings");
          approvedListings = rs.getLong("approved_listings");
          rejectedListings = rs.getLong("rejected_listings");
          soldListings = rs.getLong("sold_listings");
          pendingEditsCount = rs.getLong("pending_edits_count");
          needsReviewCount = rs.getLong("needs_review_count");
          BigDecimal val = rs.getBigDecimal("approved_value");
          approvedValue = val == null ? BigDecimal.ZERO : val;
        }
      }

      long openReports = 0;
      long underReviewReports = 0;
      try (PreparedStatement rStmt = conn.prepareStatement("""
          SELECT
            COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open_cnt,
            COALESCE(SUM(CASE WHEN status = 'under_review' THEN 1 ELSE 0 END), 0) AS under_cnt
          FROM reports
          """);
           ResultSet rs = rStmt.executeQuery()) {
        if (rs.next()) {
          openReports = rs.getLong("open_cnt");
          underReviewReports = rs.getLong("under_cnt");
        }
      }

      long unreviewedFeedback = 0;
      try (PreparedStatement fStmt = conn.prepareStatement(
          "SELECT COALESCE(COUNT(*), 0) FROM website_feedback WHERE status = 'new'");
           ResultSet rs = fStmt.executeQuery()) {
        if (rs.next()) {
          unreviewedFeedback = rs.getLong(1);
        }
      }

      return new AdminSummaryRecord(
          totalListings,
          pendingListings,
          approvedListings,
          rejectedListings,
          soldListings,
          pendingEditsCount,
          needsReviewCount,
          approvedValue,
          openReports,
          underReviewReports,
          openReports + underReviewReports,
          unreviewedFeedback
      );
    }
  }

  public List<ListingRecord> findPublicByIds(List<Long> ids) throws SQLException {
    if (ids == null || ids.isEmpty()) {
      return List.of();
    }
    List<Long> deduped = ids.stream().filter(id -> id != null && id > 0).distinct().limit(20).toList();
    if (deduped.isEmpty()) {
      return List.of();
    }
    String placeholders = String.join(", ", Collections.nCopies(deduped.size(), "?"));
    String sql = BASE_LISTING_SELECT
        + " WHERE l.id IN (" + placeholders + ") AND l.status = 'approved' AND l.deleted_at IS NULL";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      for (int i = 0; i < deduped.size(); i++) {
        stmt.setLong(i + 1, deduped.get(i));
      }
      List<ListingRecord> raw = new ArrayList<>();
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          raw.add(mapListingRow(rs));
        }
      }
      List<ListingRecord> hydrated = hydratePhotos(conn, raw);
      Map<Long, ListingRecord> byId = new LinkedHashMap<>();
      for (ListingRecord rec : hydrated) {
        byId.put(rec.id(), rec);
      }
      List<ListingRecord> ordered = new ArrayList<>(deduped.size());
      for (Long id : deduped) {
        ListingRecord found = byId.get(id);
        if (found != null) {
          ordered.add(found);
        }
      }
      return ordered;
    }
  }

  public PublicListingsPage findPublicListings(ListingQuery query) throws SQLException {
    StringBuilder where = new StringBuilder(" WHERE l.status = 'approved' AND l.deleted_at IS NULL");
    List<Object> params = new ArrayList<>();
    appendCommonSearchAndFilters(where, params, query);

    String countSql = "SELECT COUNT(*) FROM listings l INNER JOIN users u ON l.seller_id = u.id" + where;
    String orderBy = resolveOrderBy(query.sort());
    String selectSql = BASE_LISTING_SELECT + where + " ORDER BY " + orderBy + " LIMIT ? OFFSET ?";

    try (Connection conn = dbManager.openConnection()) {
      long total;
      try (PreparedStatement countStmt = conn.prepareStatement(countSql)) {
        bindParams(countStmt, params);
        try (ResultSet rs = countStmt.executeQuery()) {
          total = rs.next() ? rs.getLong(1) : 0L;
        }
      }

      List<ListingRecord> rows = new ArrayList<>();
      try (PreparedStatement listStmt = conn.prepareStatement(selectSql)) {
        int nextIdx = bindParams(listStmt, params);
        listStmt.setInt(nextIdx, query.pageSize());
        listStmt.setInt(nextIdx + 1, query.offset());
        try (ResultSet rs = listStmt.executeQuery()) {
          while (rs.next()) {
            rows.add(mapListingRow(rs));
          }
        }
      }

      List<ListingRecord> hydrated = hydratePhotos(conn, rows);
      int totalPages = total == 0 ? 0 : (int) ((total + query.pageSize() - 1) / query.pageSize());
      return new PublicListingsPage(hydrated, total, query.page(), query.pageSize(), totalPages);
    }
  }

  public UpdateOutcome updateOwnEditableListing(
      long listingId,
      long sellerId,
      int expectedVersion,
      ValidatedListingInput input
  ) throws SQLException {
    String updateSql = """
        UPDATE listings
        SET title = ?, description = ?, category_id = ?, subcategory_id = ?,
            item_condition = ?, price = ?, original_price = ?, meetup_spot = ?,
            has_notes = ?, status = 'pending', version = version + 1
        WHERE id = ? AND seller_id = ? AND version = ?
          AND status IN ('pending', 'rejected') AND deleted_at IS NULL
        """;

    try (Connection conn = dbManager.openConnection()) {
      int updated;
      try (PreparedStatement stmt = conn.prepareStatement(updateSql)) {
        stmt.setString(1, input.title());
        stmt.setString(2, input.description());
        stmt.setString(3, input.categoryId());
        if (input.subcategoryId() == null) {
          stmt.setNull(4, Types.VARCHAR);
        } else {
          stmt.setString(4, input.subcategoryId());
        }
        stmt.setString(5, input.condition());
        stmt.setBigDecimal(6, input.price());
        if (input.originalPrice() == null) {
          stmt.setNull(7, Types.DECIMAL);
        } else {
          stmt.setBigDecimal(7, input.originalPrice());
        }
        stmt.setString(8, input.meetupSpot());
        stmt.setBoolean(9, input.hasNotes());
        stmt.setLong(10, listingId);
        stmt.setLong(11, sellerId);
        stmt.setInt(12, expectedVersion);
        updated = stmt.executeUpdate();
      }

      if (updated == 1) {
        ListingRecord refreshed = findByIdWithConnection(conn, listingId).orElse(null);
        return new UpdateOutcome(MutationStatus.SUCCESS, refreshed);
      }

      Optional<RowMeta> metaOpt = inspectRowMeta(conn, listingId);
      if (metaOpt.isEmpty() || metaOpt.get().deletedAt() != null) {
        return new UpdateOutcome(MutationStatus.NOT_FOUND, null);
      }
      RowMeta meta = metaOpt.get();
      if (meta.sellerId() != sellerId) {
        return new UpdateOutcome(MutationStatus.FORBIDDEN, null);
      }
      if (!"pending".equals(meta.status()) && !"rejected".equals(meta.status())) {
        return new UpdateOutcome(MutationStatus.MODERATION_REQUIRED, null);
      }
      return new UpdateOutcome(MutationStatus.STALE_VERSION, null);
    }
  }

  public UpdateOutcome updateApprovedPriceOnlyConditional(
      long listingId,
      long sellerId,
      int expectedVersion,
      BigDecimal nextPrice,
      BigDecimal nextOriginalPrice
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord existing = findByIdForUpdate(conn, listingId).orElse(null);
        if (existing == null || existing.deletedAt() != null) {
          conn.rollback();
          return new UpdateOutcome(MutationStatus.NOT_FOUND, null);
        }
        if (existing.sellerId() != sellerId) {
          conn.rollback();
          return new UpdateOutcome(MutationStatus.FORBIDDEN, null);
        }
        if (!"approved".equals(existing.status()) && !"sold".equals(existing.status())) {
          conn.rollback();
          return new UpdateOutcome(MutationStatus.MODERATION_REQUIRED, null);
        }
        if (existing.version() != expectedVersion) {
          conn.rollback();
          return new UpdateOutcome(MutationStatus.STALE_VERSION, null);
        }

        boolean isPublicPriceDrop = "approved".equals(existing.status())
            && existing.price() != null
            && nextPrice.compareTo(existing.price()) < 0;
        boolean isPriceIncrease = existing.price() != null && nextPrice.compareTo(existing.price()) > 0;
        int nextPriceRevision = isPublicPriceDrop ? existing.priceRevision() + 1 : existing.priceRevision();

        String txUpdateSql;
        if (isPublicPriceDrop) {
          txUpdateSql = """
              UPDATE listings
              SET price = ?, original_price = ?, previous_public_price = ?,
                  price_dropped_at = CURRENT_TIMESTAMP(3), price_revision = ?, version = version + 1
              WHERE id = ? AND seller_id = ? AND version = ?
                AND status IN ('approved', 'sold') AND deleted_at IS NULL
              """;
        } else if (isPriceIncrease) {
          txUpdateSql = """
              UPDATE listings
              SET price = ?, original_price = ?, previous_public_price = NULL,
                  price_dropped_at = NULL, version = version + 1
              WHERE id = ? AND seller_id = ? AND version = ?
                AND status IN ('approved', 'sold') AND deleted_at IS NULL
              """;
        } else {
          txUpdateSql = """
              UPDATE listings
              SET price = ?, original_price = ?, version = version + 1
              WHERE id = ? AND seller_id = ? AND version = ?
                AND status IN ('approved', 'sold') AND deleted_at IS NULL
              """;
        }

        int updated;
        try (PreparedStatement stmt = conn.prepareStatement(txUpdateSql)) {
          int idx = 1;
          stmt.setBigDecimal(idx++, nextPrice);
          if (nextOriginalPrice == null) {
            stmt.setNull(idx++, Types.DECIMAL);
          } else {
            stmt.setBigDecimal(idx++, nextOriginalPrice);
          }
          if (isPublicPriceDrop) {
            stmt.setBigDecimal(idx++, existing.price());
            stmt.setInt(idx++, nextPriceRevision);
          }
          stmt.setLong(idx++, listingId);
          stmt.setLong(idx++, sellerId);
          stmt.setInt(idx, expectedVersion);
          updated = stmt.executeUpdate();
        }
        if (updated != 1) {
          conn.rollback();
          return new UpdateOutcome(MutationStatus.STALE_VERSION, null);
        }

        if (isPublicPriceDrop) {
          String subSql = """
              SELECT w.user_id
              FROM wishlist w
              INNER JOIN users u ON u.id = w.user_id
              WHERE w.listing_id = ?
                AND u.price_drop_alerts_enabled = 1
                AND u.account_status = 'active'
                AND u.id <> ?
              """;
          List<Long> subscriberIds = new ArrayList<>();
          try (PreparedStatement subStmt = conn.prepareStatement(subSql)) {
            subStmt.setLong(1, listingId);
            subStmt.setLong(2, sellerId);
            try (ResultSet rs = subStmt.executeQuery()) {
              while (rs.next()) {
                subscriberIds.add(rs.getLong("user_id"));
              }
            }
          }
          if (!subscriberIds.isEmpty()) {
            BigDecimal dropAmt = existing.price().subtract(nextPrice);
            int dropPct = existing.price().compareTo(BigDecimal.ZERO) > 0
                ? dropAmt.multiply(BigDecimal.valueOf(100)).divide(existing.price(), 0, RoundingMode.HALF_UP).intValue()
                : 0;
            String eventId = "price_drop:" + listingId + ":rev" + nextPriceRevision;
            String titleText = "Price dropped on saved item";
            String msgText = "\"" + existing.title() + "\" dropped from Rs."
                + existing.price().stripTrailingZeros().toPlainString()
                + " to Rs." + nextPrice.stripTrailingZeros().toPlainString()
                + " (-" + dropPct + "%).";
            String metaJson = "{\"listingId\":" + listingId
                + ",\"oldPrice\":" + existing.price().toPlainString()
                + ",\"newPrice\":" + nextPrice.toPlainString()
                + ",\"dropAmount\":" + dropAmt.toPlainString()
                + ",\"dropPercent\":" + dropPct
                + ",\"priceRevision\":" + nextPriceRevision + "}";
            for (Long subId : subscriberIds) {
              NotificationDao.insertIdempotentWithinTransaction(
                  conn,
                  subId,
                  listingId,
                  null,
                  null,
                  "wishlist",
                  eventId,
                  "price_drop",
                  titleText,
                  msgText,
                  metaJson,
                  "/listing/" + listingId,
                  "student"
              );
            }
          }
        }

        ListingRecord refreshed = findByIdWithConnection(conn, listingId, true).orElse(null);
        conn.commit();
        return new UpdateOutcome(MutationStatus.SUCCESS, refreshed);
      } catch (SQLException | RuntimeException ex) {
        try {
          conn.rollback();
        } catch (SQLException rollbackEx) {
          ex.addSuppressed(rollbackEx);
        }
        throw ex;
      } finally {
        try {
          conn.setAutoCommit(prevAuto);
        } catch (SQLException ignored) {
          // ignore
        }
      }
    }
  }

  public UpdateOutcome transitionOwnerAvailabilityConditional(
      long listingId,
      long sellerId,
      int expectedVersion,
      String fromStatus,
      String toStatus,
      boolean requirePriorApproval
  ) throws SQLException {
    String sql = """
        UPDATE listings
        SET status = ?, version = version + 1
        WHERE id = ? AND seller_id = ? AND version = ?
          AND status = ? AND deleted_at IS NULL AND removal_reason IS NULL
        """ + (requirePriorApproval ? " AND last_approved_at IS NOT NULL" : "");

    try (Connection conn = dbManager.openConnection()) {
      int updated;
      try (PreparedStatement stmt = conn.prepareStatement(sql)) {
        stmt.setString(1, toStatus);
        stmt.setLong(2, listingId);
        stmt.setLong(3, sellerId);
        stmt.setInt(4, expectedVersion);
        stmt.setString(5, fromStatus);
        updated = stmt.executeUpdate();
      }
      if (updated == 1) {
        return new UpdateOutcome(MutationStatus.SUCCESS, findByIdWithConnection(conn, listingId, true).orElse(null));
      }
      Optional<RowMeta> metaOpt = inspectRowMeta(conn, listingId);
      if (metaOpt.isEmpty() || metaOpt.get().deletedAt() != null) {
        return new UpdateOutcome(MutationStatus.NOT_FOUND, null);
      }
      if (metaOpt.get().sellerId() != sellerId) {
        return new UpdateOutcome(MutationStatus.FORBIDDEN, null);
      }
      if (!fromStatus.equals(metaOpt.get().status())) {
        return new UpdateOutcome(MutationStatus.MODERATION_REQUIRED, null);
      }
      return new UpdateOutcome(MutationStatus.STALE_VERSION, null);
    }
  }

  public ResubmitOutcome resubmitRejectedListing(
      long listingId,
      long sellerId,
      int expectedVersion,
      ValidatedListingInput input,
      List<StagedPhoto> replacementPhotos
  ) throws SQLException {
    String updateSql = """
        UPDATE listings
        SET title = ?, description = ?, category_id = ?, subcategory_id = ?,
            item_condition = ?, price = ?, original_price = ?, meetup_spot = ?,
            has_notes = ?, status = 'pending', rejection_reason = NULL, version = version + 1
        WHERE id = ? AND seller_id = ? AND version = ?
          AND status = 'rejected' AND deleted_at IS NULL AND removal_reason IS NULL
        """;
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAutoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        ListingRecord existing = findByIdForUpdate(conn, listingId).orElse(null);
        if (existing == null || existing.deletedAt() != null) {
          conn.rollback();
          return new ResubmitOutcome(MutationStatus.NOT_FOUND, null, List.of());
        }
        if (existing.sellerId() != sellerId) {
          conn.rollback();
          return new ResubmitOutcome(MutationStatus.FORBIDDEN, null, List.of());
        }
        if (!"rejected".equals(existing.status())) {
          conn.rollback();
          return new ResubmitOutcome(MutationStatus.MODERATION_REQUIRED, null, List.of());
        }
        if (existing.version() != expectedVersion) {
          conn.rollback();
          return new ResubmitOutcome(MutationStatus.STALE_VERSION, null, List.of());
        }

        List<String> oldKeys = new ArrayList<>();
        if (replacementPhotos != null && !replacementPhotos.isEmpty()) {
          for (ListingPhotoRecord oldPhoto : existing.photos()) {
            oldKeys.add(oldPhoto.storageKey());
            if (oldPhoto.thumbnailStorageKey() != null) {
              oldKeys.add(oldPhoto.thumbnailStorageKey());
            }
          }
          try (PreparedStatement delPhotos = conn.prepareStatement("DELETE FROM listing_photos WHERE listing_id = ?")) {
            delPhotos.setLong(1, listingId);
            delPhotos.executeUpdate();
          }
          insertPhotosBatch(conn, listingId, replacementPhotos);
        }

        try (PreparedStatement stmt = conn.prepareStatement(updateSql)) {
          stmt.setString(1, input.title());
          stmt.setString(2, input.description());
          stmt.setString(3, input.categoryId());
          if (input.subcategoryId() == null) {
            stmt.setNull(4, Types.VARCHAR);
          } else {
            stmt.setString(4, input.subcategoryId());
          }
          stmt.setString(5, input.condition());
          stmt.setBigDecimal(6, input.price());
          if (input.originalPrice() == null) {
            stmt.setNull(7, Types.DECIMAL);
          } else {
            stmt.setBigDecimal(7, input.originalPrice());
          }
          stmt.setString(8, input.meetupSpot());
          stmt.setBoolean(9, input.hasNotes());
          stmt.setLong(10, listingId);
          stmt.setLong(11, sellerId);
          stmt.setInt(12, expectedVersion);
          if (stmt.executeUpdate() != 1) {
            conn.rollback();
            return new ResubmitOutcome(MutationStatus.STALE_VERSION, null, List.of());
          }
        }

        NotificationDao.notifyActiveAdminsWithinTransaction(
            conn,
            "listing_resubmitted:" + listingId + ":v" + (expectedVersion + 1),
            "admin_moderation",
            "admin_listing_resubmitted",
            "Listing resubmitted for review",
            "\"" + input.title() + "\" was revised and resubmitted for moderation.",
            listingId,
            null,
            null,
            "/admin?view=pending&listingId=" + listingId
        );

        ListingRecord refreshed = findByIdWithConnection(conn, listingId, true).orElse(null);
        conn.commit();
        return new ResubmitOutcome(MutationStatus.SUCCESS, refreshed, oldKeys);
      } catch (SQLException | RuntimeException ex) {
        try {
          conn.rollback();
        } catch (SQLException rollbackEx) {
          ex.addSuppressed(rollbackEx);
        }
        throw ex;
      } finally {
        try {
          conn.setAutoCommit(prevAutoCommit);
        } catch (SQLException ignored) {
          // ignore
        }
      }
    }
  }

  public DeleteOutcome softDeleteListing(
      long listingId,
      long actorUserId,
      boolean isAdmin,
      Integer expectedVersion
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAutoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        Optional<RowMeta> metaOpt = inspectRowMetaForUpdate(conn, listingId);
        if (metaOpt.isEmpty() || metaOpt.get().deletedAt() != null) {
          conn.rollback();
          return new DeleteOutcome(MutationStatus.NOT_FOUND, null, null, List.of());
        }
        RowMeta meta = metaOpt.get();
        if (!isAdmin && meta.sellerId() != actorUserId) {
          conn.rollback();
          return new DeleteOutcome(MutationStatus.FORBIDDEN, null, null, List.of());
        }
        if (expectedVersion != null && meta.version() != expectedVersion) {
          conn.rollback();
          return new DeleteOutcome(MutationStatus.STALE_VERSION, null, null, List.of());
        }

        int targetVersion = expectedVersion != null ? expectedVersion : meta.version();
        String deleteSql = """
            UPDATE listings
            SET deleted_at = CURRENT_TIMESTAMP, version = version + 1
            WHERE id = ? AND version = ? AND deleted_at IS NULL
            """;
        int updated;
        try (PreparedStatement stmt = conn.prepareStatement(deleteSql)) {
          stmt.setLong(1, listingId);
          stmt.setInt(2, targetVersion);
          updated = stmt.executeUpdate();
        }
        if (updated != 1) {
          conn.rollback();
          return new DeleteOutcome(MutationStatus.STALE_VERSION, null, null, List.of());
        }

        List<String> pendingKeysToClean = invalidateActivePendingEdits(conn, listingId, "Listing was soft-deleted.");
        conn.commit();
        return new DeleteOutcome(MutationStatus.SUCCESS, listingId, targetVersion + 1, pendingKeysToClean);
      } catch (SQLException | RuntimeException ex) {
        try {
          conn.rollback();
        } catch (SQLException rollbackEx) {
          ex.addSuppressed(rollbackEx);
        }
        throw ex;
      } finally {
        try {
          conn.setAutoCommit(prevAutoCommit);
        } catch (SQLException ignored) {
          // ignore
        }
      }
    }
  }

  public Optional<PhotoLookupResult> findPhotoWithListing(long listingId, long photoId) throws SQLException {
    String sql = """
        SELECT lp.id, lp.listing_id, lp.storage_key, lp.thumbnail_storage_key, lp.mime_type,
               lp.file_size, lp.width, lp.height, lp.display_order, lp.created_at,
               l.seller_id, l.status
        FROM listing_photos lp
        INNER JOIN listings l ON lp.listing_id = l.id
        WHERE lp.listing_id = ? AND lp.id = ? AND l.deleted_at IS NULL
        LIMIT 1
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      stmt.setLong(2, photoId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        return Optional.of(new PhotoLookupResult(
            mapPhotoRow(rs),
            rs.getLong("seller_id"),
            rs.getString("status")
        ));
      }
    }
  }

  private Optional<ListingRecord> findByIdWithConnection(Connection conn, long listingId) throws SQLException {
    return findByIdWithConnection(conn, listingId, true);
  }

  static Optional<ListingRecord> findByIdWithConnection(
      Connection conn,
      long listingId,
      boolean includePendingEdits
  ) throws SQLException {
    String sql = BASE_LISTING_SELECT + " WHERE l.id = ? AND l.deleted_at IS NULL LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        List<ListingRecord> hydrated = hydratePhotosAndPendingEdits(conn, List.of(mapListingRow(rs)), includePendingEdits);
        return hydrated.isEmpty() ? Optional.empty() : Optional.of(hydrated.get(0));
      }
    }
  }

  static Optional<ListingRecord> findByIdForUpdate(Connection conn, long listingId) throws SQLException {
    String sql = BASE_LISTING_SELECT + " WHERE l.id = ? LIMIT 1 FOR UPDATE";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        ListingRecord base = mapListingRow(rs);
        Map<Long, List<ListingPhotoRecord>> photos = loadPhotosByListingIds(conn, List.of(base.id()));
        return Optional.of(base.withPhotos(photos.getOrDefault(base.id(), List.of())));
      }
    }
  }

  static void insertPhotosBatch(Connection conn, long listingId, List<StagedPhoto> stagedPhotos) throws SQLException {
    String insertPhotoSql = """
        INSERT INTO listing_photos (
          listing_id, storage_key, thumbnail_storage_key, mime_type,
          file_size, width, height, display_order
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """;
    try (PreparedStatement photoStmt = conn.prepareStatement(insertPhotoSql)) {
      for (StagedPhoto photo : stagedPhotos) {
        photoStmt.setLong(1, listingId);
        photoStmt.setString(2, photo.storageKey());
        if (photo.thumbnailStorageKey() == null) {
          photoStmt.setNull(3, Types.VARCHAR);
        } else {
          photoStmt.setString(3, photo.thumbnailStorageKey());
        }
        photoStmt.setString(4, photo.mimeType());
        photoStmt.setInt(5, photo.fileSize());
        if (photo.width() == null) {
          photoStmt.setNull(6, Types.INTEGER);
        } else {
          photoStmt.setInt(6, photo.width());
        }
        if (photo.height() == null) {
          photoStmt.setNull(7, Types.INTEGER);
        } else {
          photoStmt.setInt(7, photo.height());
        }
        photoStmt.setInt(8, photo.displayOrder());
        photoStmt.addBatch();
      }
      photoStmt.executeBatch();
    }
  }

  static List<String> invalidateActivePendingEdits(Connection conn, long listingId, String reason) throws SQLException {
    List<String> keysToClean = new ArrayList<>();
    String findPendingPhotos = """
        SELECT pep.storage_key, pep.thumbnail_storage_key
        FROM listing_pending_edit_photos pep
        INNER JOIN listing_pending_edits pe ON pep.pending_edit_id = pe.id
        WHERE pe.listing_id = ? AND pe.review_status = 'pending'
        """;
    try (PreparedStatement stmt = conn.prepareStatement(findPendingPhotos)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          String sk = rs.getString("storage_key");
          String tk = rs.getString("thumbnail_storage_key");
          if (sk != null && sk.startsWith("pending/")) keysToClean.add(sk);
          if (tk != null && tk.startsWith("pending/")) keysToClean.add(tk);
        }
      }
    }
    String invalidateSql = """
        UPDATE listing_pending_edits
        SET review_status = 'invalidated', review_reason = ?, reviewed_at = CURRENT_TIMESTAMP
        WHERE listing_id = ? AND review_status = 'pending'
        """;
    try (PreparedStatement stmt = conn.prepareStatement(invalidateSql)) {
      stmt.setString(1, reason);
      stmt.setLong(2, listingId);
      stmt.executeUpdate();
    }
    return keysToClean;
  }

  private List<ListingRecord> hydratePhotos(Connection conn, List<ListingRecord> rows) throws SQLException {
    return hydratePhotosAndPendingEdits(conn, rows, false);
  }

  static List<ListingRecord> hydratePhotosAndPendingEdits(
      Connection conn,
      List<ListingRecord> rows,
      boolean includePendingEdits
  ) throws SQLException {
    if (rows.isEmpty()) {
      return List.of();
    }
    List<Long> ids = rows.stream().map(ListingRecord::id).toList();
    Map<Long, List<ListingPhotoRecord>> byListing = loadPhotosByListingIds(conn, ids);
    Map<Long, PendingEditRecord> pendingByListing = includePendingEdits
        ? loadActivePendingEditsByListingIds(conn, ids)
        : Map.of();
    List<ListingRecord> hydrated = new ArrayList<>(rows.size());
    for (ListingRecord row : rows) {
      ListingRecord withPhotos = row.withPhotos(byListing.getOrDefault(row.id(), List.of()));
      hydrated.add(withPhotos.withPendingEdit(pendingByListing.get(row.id())));
    }
    return hydrated;
  }

  static Map<Long, List<ListingPhotoRecord>> loadPhotosByListingIds(Connection conn, List<Long> listingIds)
      throws SQLException {
    if (listingIds == null || listingIds.isEmpty()) {
      return Map.of();
    }
    String placeholders = String.join(", ", Collections.nCopies(listingIds.size(), "?"));
    String sql = "SELECT id, listing_id, storage_key, thumbnail_storage_key, mime_type, file_size, "
        + "width, height, display_order, created_at "
        + "FROM listing_photos WHERE listing_id IN (" + placeholders + ") "
        + "ORDER BY listing_id ASC, display_order ASC, id ASC";
    Map<Long, List<ListingPhotoRecord>> grouped = new LinkedHashMap<>();
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      for (int i = 0; i < listingIds.size(); i++) {
        stmt.setLong(i + 1, listingIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          ListingPhotoRecord photo = mapPhotoRow(rs);
          grouped.computeIfAbsent(photo.listingId(), ignored -> new ArrayList<>()).add(photo);
        }
      }
    }
    return grouped;
  }

  static Map<Long, PendingEditRecord> loadActivePendingEditsByListingIds(Connection conn, List<Long> listingIds)
      throws SQLException {
    if (listingIds == null || listingIds.isEmpty()) {
      return Map.of();
    }
    String placeholders = String.join(", ", Collections.nCopies(listingIds.size(), "?"));
    String sql = """
        SELECT id, listing_id, proposal_version, base_listing_version,
               title, description, category_id, subcategory_id, item_condition,
               meetup_spot, has_notes, photos_changed, review_status, review_reason,
               reviewed_by, reviewed_at, created_at, updated_at
        FROM listing_pending_edits
        WHERE listing_id IN (%s) AND review_status = 'pending'
        """.formatted(placeholders);
    Map<Long, PendingEditRecord> editsByListing = new LinkedHashMap<>();
    List<Long> editIds = new ArrayList<>();
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      for (int i = 0; i < listingIds.size(); i++) {
        stmt.setLong(i + 1, listingIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          PendingEditRecord edit = mapPendingEditRow(rs);
          editsByListing.put(edit.listingId(), edit);
          editIds.add(edit.id());
        }
      }
    }
    if (editIds.isEmpty()) {
      return editsByListing;
    }
    String editPlaceholders = String.join(", ", Collections.nCopies(editIds.size(), "?"));
    String photoSql = """
        SELECT pep.id, pep.pending_edit_id, pe.listing_id, pep.source_photo_id,
               pep.storage_key, pep.thumbnail_storage_key, pep.mime_type, pep.file_size,
               pep.width, pep.height, pep.display_order, pep.created_at
        FROM listing_pending_edit_photos pep
        INNER JOIN listing_pending_edits pe ON pep.pending_edit_id = pe.id
        WHERE pep.pending_edit_id IN (%s)
        ORDER BY pep.pending_edit_id ASC, pep.display_order ASC, pep.id ASC
        """.formatted(editPlaceholders);
    Map<Long, List<PendingEditPhotoRecord>> photosByEdit = new LinkedHashMap<>();
    try (PreparedStatement stmt = conn.prepareStatement(photoSql)) {
      for (int i = 0; i < editIds.size(); i++) {
        stmt.setLong(i + 1, editIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          PendingEditPhotoRecord p = mapPendingEditPhotoRow(rs);
          photosByEdit.computeIfAbsent(p.pendingEditId(), ignored -> new ArrayList<>()).add(p);
        }
      }
    }
    Map<Long, PendingEditRecord> hydrated = new LinkedHashMap<>();
    for (Map.Entry<Long, PendingEditRecord> entry : editsByListing.entrySet()) {
      PendingEditRecord pe = entry.getValue();
      hydrated.put(entry.getKey(), pe.withPhotos(photosByEdit.getOrDefault(pe.id(), List.of())));
    }
    return hydrated;
  }

  private static void appendCommonSearchAndFilters(StringBuilder where, List<Object> params, ListingQuery query) {
    if (query.sellerId() != null) {
      where.append(" AND l.seller_id = ?");
      params.add(query.sellerId());
    }
    if (query.categoryId() != null) {
      where.append(" AND l.category_id = ?");
      params.add(query.categoryId());
    }
    if (query.minPrice() != null) {
      where.append(" AND l.price >= ?");
      params.add(query.minPrice());
    }
    if (query.maxPrice() != null) {
      where.append(" AND l.price <= ?");
      params.add(query.maxPrice());
    }
    if (query.meetupSpot() != null && !query.meetupSpot().isBlank()) {
      where.append(" AND LOWER(l.meetup_spot) = LOWER(?)");
      params.add(query.meetupSpot());
    }
    if (query.conditions() != null && !query.conditions().isEmpty()) {
      String placeholders = String.join(", ", Collections.nCopies(query.conditions().size(), "?"));
      where.append(" AND l.item_condition IN (").append(placeholders).append(")");
      params.addAll(query.conditions());
    }
    if (query.searchTerms() != null && !query.searchTerms().isEmpty()) {
      String haystackExpr =
          "LOWER(CONCAT_WS(' ', l.title, l.description, l.category_id, COALESCE(l.subcategory_id, ''), "
              + "l.meetup_spot, l.item_condition, u.name, COALESCE(u.department, '')))";
      for (String term : query.searchTerms()) {
        String lowerTerm = term.toLowerCase(Locale.ROOT);
        if (lowerTerm.matches("^[a-z0-9]+$")) {
          // Use `expr REGEXP ?` rather than `REGEXP_LIKE` for MySQL 8 and MariaDB compatibility
          where.append(" AND (").append(haystackExpr).append(" REGEXP ?)");
          params.add("(^|[^a-z0-9])" + lowerTerm);
        } else {
          where.append(" AND ").append(haystackExpr).append(" LIKE ? ESCAPE '\\\\'");
          params.add("%" + escapeLikeTerm(lowerTerm) + "%");
        }
      }
    }
  }

  private record RowMeta(long sellerId, String status, int version, Instant deletedAt) {}

  private Optional<RowMeta> inspectRowMeta(Connection conn, long listingId) throws SQLException {
    String sql = "SELECT seller_id, status, version, deleted_at FROM listings WHERE id = ? LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        return Optional.of(new RowMeta(
            rs.getLong("seller_id"),
            rs.getString("status"),
            rs.getInt("version"),
            toInstant(rs.getTimestamp("deleted_at"))
        ));
      }
    }
  }

  private Optional<RowMeta> inspectRowMetaForUpdate(Connection conn, long listingId) throws SQLException {
    String sql = "SELECT seller_id, status, version, deleted_at FROM listings WHERE id = ? LIMIT 1 FOR UPDATE";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        return Optional.of(new RowMeta(
            rs.getLong("seller_id"),
            rs.getString("status"),
            rs.getInt("version"),
            toInstant(rs.getTimestamp("deleted_at"))
        ));
      }
    }
  }

  private static String resolveOrderBy(String canonicalSort) {
    return switch (canonicalSort) {
      case "price_asc" -> "l.price ASC, l.id ASC";
      case "price_desc" -> "l.price DESC, l.id DESC";
      case "savings_desc" ->
          "CASE WHEN l.original_price IS NOT NULL AND l.original_price > l.price "
              + "THEN ((l.original_price - l.price) / l.original_price) ELSE 0 END DESC, "
              + "COALESCE(l.original_price - l.price, 0) DESC, l.id ASC";
      case "newest", "default" -> "l.created_at DESC, l.id DESC";
      default -> "l.created_at DESC, l.id DESC";
    };
  }

  private static String escapeLikeTerm(String raw) {
    return raw.replace("\\", "\\\\")
        .replace("%", "\\%")
        .replace("_", "\\_");
  }

  private static int bindParams(PreparedStatement stmt, List<Object> params) throws SQLException {
    int idx = 1;
    for (Object value : params) {
      if (value instanceof BigDecimal dec) {
        stmt.setBigDecimal(idx++, dec);
      } else {
        stmt.setObject(idx++, value);
      }
    }
    return idx;
  }

  static ListingRecord mapListingRow(ResultSet rs) throws SQLException {
    return new ListingRecord(
        rs.getLong("id"),
        rs.getLong("seller_id"),
        rs.getString("seller_name"),
        rs.getString("seller_department"),
        rs.getString("title"),
        rs.getString("description"),
        rs.getString("category_id"),
        rs.getString("subcategory_id"),
        rs.getString("item_condition"),
        rs.getBigDecimal("price"),
        rs.getBigDecimal("original_price"),
        rs.getString("meetup_spot"),
        rs.getBoolean("has_notes"),
        rs.getString("status"),
        rs.getInt("version"),
        toInstant(rs.getTimestamp("created_at")),
        toInstant(rs.getTimestamp("updated_at")),
        toInstant(rs.getTimestamp("deleted_at")),
        toInstant(rs.getTimestamp("last_approved_at")),
        rs.getString("rejection_reason"),
        rs.getString("removal_reason"),
        List.of(),
        null,
        rs.getBigDecimal("previous_public_price"),
        toInstant(rs.getTimestamp("price_dropped_at")),
        rs.getInt("price_revision"),
        rs.getInt("view_count"),
        rs.getInt("wishlist_count"),
        rs.getInt("enquiry_count"),
        rs.getBigDecimal("seller_rating_avg"),
        rs.getInt("seller_rating_count")
    );
  }

  static PendingEditRecord mapPendingEditRow(ResultSet rs) throws SQLException {
    Boolean hasNotes = rs.getObject("has_notes") == null ? null : rs.getBoolean("has_notes");
    long revByVal = rs.getLong("reviewed_by");
    Long reviewedBy = rs.wasNull() ? null : revByVal;
    return new PendingEditRecord(
        rs.getLong("id"),
        rs.getLong("listing_id"),
        rs.getInt("proposal_version"),
        rs.getInt("base_listing_version"),
        rs.getString("title"),
        rs.getString("description"),
        rs.getString("category_id"),
        rs.getString("subcategory_id"),
        rs.getString("item_condition"),
        rs.getString("meetup_spot"),
        hasNotes,
        rs.getBoolean("photos_changed"),
        rs.getString("review_status"),
        rs.getString("review_reason"),
        reviewedBy,
        toInstant(rs.getTimestamp("reviewed_at")),
        toInstant(rs.getTimestamp("created_at")),
        toInstant(rs.getTimestamp("updated_at")),
        List.of()
    );
  }

  static PendingEditPhotoRecord mapPendingEditPhotoRow(ResultSet rs) throws SQLException {
    long srcPhotoVal = rs.getLong("source_photo_id");
    Long sourcePhotoId = rs.wasNull() ? null : srcPhotoVal;
    int widthVal = rs.getInt("width");
    Integer width = rs.wasNull() ? null : widthVal;
    int heightVal = rs.getInt("height");
    Integer height = rs.wasNull() ? null : heightVal;
    return new PendingEditPhotoRecord(
        rs.getLong("id"),
        rs.getLong("pending_edit_id"),
        rs.getLong("listing_id"),
        sourcePhotoId,
        rs.getString("storage_key"),
        rs.getString("thumbnail_storage_key"),
        rs.getString("mime_type"),
        rs.getInt("file_size"),
        width,
        height,
        rs.getInt("display_order"),
        toInstant(rs.getTimestamp("created_at"))
    );
  }

  private static ListingPhotoRecord mapPhotoRow(ResultSet rs) throws SQLException {
    int widthVal = rs.getInt("width");
    Integer width = rs.wasNull() ? null : widthVal;
    int heightVal = rs.getInt("height");
    Integer height = rs.wasNull() ? null : heightVal;
    return new ListingPhotoRecord(
        rs.getLong("id"),
        rs.getLong("listing_id"),
        rs.getString("storage_key"),
        rs.getString("thumbnail_storage_key"),
        rs.getString("mime_type"),
        rs.getInt("file_size"),
        width,
        height,
        rs.getInt("display_order"),
        toInstant(rs.getTimestamp("created_at"))
    );
  }

  private static Instant toInstant(Timestamp ts) {
    return ts == null ? null : ts.toInstant();
  }
}
