package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.model.ListingRecord;

import java.math.BigDecimal;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;

/**
 * JDBC Data Access Object for persistent user saved items ({@code wishlist}).
 * Reuses ListingDao row mapping and batched photo hydration without N+1 queries.
 */
public class WishlistDao {

  public record WishlistRow(long listingId, Instant savedAt, BigDecimal savedPrice, ListingRecord listing) {
    public WishlistRow(long listingId, Instant savedAt, ListingRecord listing) {
      this(listingId, savedAt, null, listing);
    }
  }

  private final DatabaseManager dbManager;

  public WishlistDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public List<WishlistRow> findByUserId(long userId) throws SQLException {
    String sql = """
        SELECT w.listing_id AS w_listing_id,
               w.created_at AS w_saved_at,
               w.saved_price AS w_saved_price,
               l.id, l.seller_id, u.name AS seller_name, u.department AS seller_department,
               u.seller_rating_avg, u.seller_rating_count,
               l.title, l.description, l.category_id, l.subcategory_id, l.item_condition,
               l.price, l.original_price, l.previous_public_price, l.price_dropped_at, l.price_revision,
               l.meetup_spot, l.has_notes, l.status, l.version,
               l.view_count, l.wishlist_count, l.enquiry_count,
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
      List<BigDecimal> savedPrices = new ArrayList<>();
      List<ListingRecord> rawListings = new ArrayList<>();

      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          savedListingIds.add(rs.getLong("w_listing_id"));
          Timestamp ts = rs.getTimestamp("w_saved_at");
          savedTimestamps.add(ts == null ? null : ts.toInstant());
          savedPrices.add(rs.getBigDecimal("w_saved_price"));
          rawListings.add(ListingDao.mapListingRow(rs));
        }
      }

      if (rawListings.isEmpty()) {
        return List.of();
      }

      List<ListingRecord> hydrated = ListingDao.hydratePhotosAndPendingEdits(conn, rawListings, false);
      List<WishlistRow> rows = new ArrayList<>(hydrated.size());
      for (int i = 0; i < hydrated.size(); i++) {
        rows.add(new WishlistRow(savedListingIds.get(i), savedTimestamps.get(i), savedPrices.get(i), hydrated.get(i)));
      }
      return rows;
    }
  }

  public void addSavedItem(long userId, long listingId) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        BigDecimal currentPrice = null;
        try (PreparedStatement priceStmt = conn.prepareStatement("SELECT price FROM listings WHERE id = ? LIMIT 1 FOR UPDATE")) {
          priceStmt.setLong(1, listingId);
          try (ResultSet rs = priceStmt.executeQuery()) {
            if (rs.next()) {
              currentPrice = rs.getBigDecimal("price");
            }
          }
        }
        String insertSql = "INSERT IGNORE INTO wishlist (user_id, listing_id, saved_price) VALUES (?, ?, ?)";
        int inserted;
        try (PreparedStatement stmt = conn.prepareStatement(insertSql)) {
          stmt.setLong(1, userId);
          stmt.setLong(2, listingId);
          if (currentPrice == null) {
            stmt.setNull(3, Types.DECIMAL);
          } else {
            stmt.setBigDecimal(3, currentPrice);
          }
          inserted = stmt.executeUpdate();
        }
        if (inserted > 0) {
          try (PreparedStatement updStmt = conn.prepareStatement(
              "UPDATE listings SET wishlist_count = wishlist_count + 1 WHERE id = ?")) {
            updStmt.setLong(1, listingId);
            updStmt.executeUpdate();
          }
        }
        conn.commit();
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

  public void removeSavedItem(long userId, long listingId) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        int deleted;
        try (PreparedStatement stmt = conn.prepareStatement(
            "DELETE FROM wishlist WHERE user_id = ? AND listing_id = ?")) {
          stmt.setLong(1, userId);
          stmt.setLong(2, listingId);
          deleted = stmt.executeUpdate();
        }
        if (deleted > 0) {
          try (PreparedStatement updStmt = conn.prepareStatement(
              "UPDATE listings SET wishlist_count = GREATEST(0, wishlist_count - 1) WHERE id = ?")) {
            updStmt.setLong(1, listingId);
            updStmt.executeUpdate();
          }
        }
        conn.commit();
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
}
