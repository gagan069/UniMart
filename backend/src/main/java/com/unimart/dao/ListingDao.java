package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.marketplace.ListingValidator.ValidatedListingInput;
import com.unimart.marketplace.PhotoStorageService.StagedPhoto;
import com.unimart.model.ListingPhotoRecord;
import com.unimart.model.ListingQuery;
import com.unimart.model.ListingRecord;

import java.math.BigDecimal;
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

  public record DeleteOutcome(MutationStatus status, Long deletedId, Integer newVersion) {}

  private static final String BASE_LISTING_SELECT = """
      SELECT l.id, l.seller_id, u.name AS seller_name, u.department AS seller_department,
             l.title, l.description, l.category_id, l.subcategory_id, l.item_condition,
             l.price, l.original_price, l.meetup_spot, l.has_notes, l.status, l.version,
             l.created_at, l.updated_at, l.deleted_at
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
    String sql = BASE_LISTING_SELECT + " WHERE l.id = ? AND l.deleted_at IS NULL LIMIT 1";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        ListingRecord base = mapListingRow(rs);
        Map<Long, List<ListingPhotoRecord>> photosByListing = loadPhotosByListingIds(conn, List.of(base.id()));
        return Optional.of(base.withPhotos(photosByListing.getOrDefault(base.id(), List.of())));
      }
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
      return hydratePhotos(conn, rows);
    }
  }

  public PublicListingsPage findPublicListings(ListingQuery query) throws SQLException {
    StringBuilder where = new StringBuilder(" WHERE l.status = 'approved' AND l.deleted_at IS NULL");
    List<Object> params = new ArrayList<>();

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
      for (String term : query.searchTerms()) {
        where.append(
            " AND LOWER(CONCAT_WS(' ', l.title, l.description, l.category_id, COALESCE(l.subcategory_id, ''), "
                + "l.meetup_spot, l.item_condition, u.name, COALESCE(u.department, ''))) LIKE ? ESCAPE '\\\\'"
        );
        params.add("%" + escapeLikeTerm(term) + "%");
      }
    }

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

  public DeleteOutcome softDeleteListing(
      long listingId,
      long actorUserId,
      boolean isAdmin,
      Integer expectedVersion
  ) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      Optional<RowMeta> metaOpt = inspectRowMeta(conn, listingId);
      if (metaOpt.isEmpty() || metaOpt.get().deletedAt() != null) {
        return new DeleteOutcome(MutationStatus.NOT_FOUND, null, null);
      }
      RowMeta meta = metaOpt.get();
      if (!isAdmin && meta.sellerId() != actorUserId) {
        return new DeleteOutcome(MutationStatus.FORBIDDEN, null, null);
      }
      if (expectedVersion != null && meta.version() != expectedVersion) {
        return new DeleteOutcome(MutationStatus.STALE_VERSION, null, null);
      }

      int targetVersion = expectedVersion != null ? expectedVersion : meta.version();
      String deleteSql = """
          UPDATE listings
          SET deleted_at = CURRENT_TIMESTAMP, version = version + 1
          WHERE id = ? AND version = ? AND deleted_at IS NULL
          """;
      try (PreparedStatement stmt = conn.prepareStatement(deleteSql)) {
        stmt.setLong(1, listingId);
        stmt.setInt(2, targetVersion);
        int updated = stmt.executeUpdate();
        if (updated == 1) {
          return new DeleteOutcome(MutationStatus.SUCCESS, listingId, targetVersion + 1);
        }
      }
      return new DeleteOutcome(MutationStatus.STALE_VERSION, null, null);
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
    String sql = BASE_LISTING_SELECT + " WHERE l.id = ? AND l.deleted_at IS NULL LIMIT 1";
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

  private List<ListingRecord> hydratePhotos(Connection conn, List<ListingRecord> rows) throws SQLException {
    if (rows.isEmpty()) {
      return List.of();
    }
    List<Long> ids = rows.stream().map(ListingRecord::id).toList();
    Map<Long, List<ListingPhotoRecord>> byListing = loadPhotosByListingIds(conn, ids);
    List<ListingRecord> hydrated = new ArrayList<>(rows.size());
    for (ListingRecord row : rows) {
      hydrated.add(row.withPhotos(byListing.getOrDefault(row.id(), List.of())));
    }
    return hydrated;
  }

  private Map<Long, List<ListingPhotoRecord>> loadPhotosByListingIds(Connection conn, List<Long> listingIds)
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

  private static ListingRecord mapListingRow(ResultSet rs) throws SQLException {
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
        List.of()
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
