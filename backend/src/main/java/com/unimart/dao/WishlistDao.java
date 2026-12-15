package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.model.ListingRecord;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/**
 * JDBC Data Access Object for persistent user saved items ({@code wishlist}).
 * Reuses ListingDao row mapping and batched photo hydration without N+1 queries.
 */
public class WishlistDao {

  public record WishlistRow(long listingId, Instant savedAt, ListingRecord listing) {}

  private final DatabaseManager dbManager;

  public WishlistDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public List<WishlistRow> findByUserId(long userId) throws SQLException {
    String sql = """
        SELECT w.listing_id AS w_listing_id,
               w.created_at AS w_saved_at,
               l.id, l.seller_id, u.name AS seller_name, u.department AS seller_department,
               l.title, l.description, l.category_id, l.subcategory_id, l.item_condition,
               l.price, l.original_price, l.meetup_spot, l.has_notes, l.status, l.version,
               l.created_at, l.updated_at, l.deleted_at,
               l.last_approved_at, l.rejection_reason, l.removal_reason
        FROM wishlist w
        INNER JOIN listings l ON l.id = w.listing_id
        INNER JOIN users u ON u.id = l.seller_id
        WHERE w.user_id = ?
        ORDER BY w.created_at DESC, w.listing_id DESC
        """;

    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      List<Long> savedListingIds = new ArrayList<>();
      List<Instant> savedTimestamps = new ArrayList<>();
      List<ListingRecord> rawListings = new ArrayList<>();

      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          savedListingIds.add(rs.getLong("w_listing_id"));
          Timestamp ts = rs.getTimestamp("w_saved_at");
          savedTimestamps.add(ts == null ? null : ts.toInstant());
          rawListings.add(ListingDao.mapListingRow(rs));
        }
      }

      if (rawListings.isEmpty()) {
        return List.of();
      }

      List<ListingRecord> hydrated = ListingDao.hydratePhotosAndPendingEdits(conn, rawListings, false);
      List<WishlistRow> rows = new ArrayList<>(hydrated.size());
      for (int i = 0; i < hydrated.size(); i++) {
        rows.add(new WishlistRow(savedListingIds.get(i), savedTimestamps.get(i), hydrated.get(i)));
      }
      return rows;
    }
  }

  public void addSavedItem(long userId, long listingId) throws SQLException {
    String sql = "INSERT IGNORE INTO wishlist (user_id, listing_id) VALUES (?, ?)";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      stmt.setLong(2, listingId);
      stmt.executeUpdate();
    }
  }

  public void removeSavedItem(long userId, long listingId) throws SQLException {
    String sql = "DELETE FROM wishlist WHERE user_id = ? AND listing_id = ?";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      stmt.setLong(2, listingId);
      stmt.executeUpdate();
    }
  }
}
