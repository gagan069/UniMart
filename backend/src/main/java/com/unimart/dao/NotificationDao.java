package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.model.ListingQuery;
import com.unimart.model.NotificationRecord;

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
 * JDBC Data Access Object for persistent seller moderation notifications ({@code notifications}).
 */
public class NotificationDao {

  public record NotificationsPage(
      List<NotificationRecord> items,
      long total,
      long unreadCount,
      int page,
      int pageSize,
      int totalPages
  ) {}

  private final DatabaseManager dbManager;

  public NotificationDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public static long insertWithinTransaction(
      Connection conn,
      long recipientUserId,
      Long listingId,
      String type,
      String title,
      String message,
      String metadataJson
  ) throws SQLException {
    String sql = """
        INSERT INTO notifications (
          recipient_user_id, listing_id, type, title, message, metadata_json
        )
        VALUES (?, ?, ?, ?, ?, ?)
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql, PreparedStatement.RETURN_GENERATED_KEYS)) {
      stmt.setLong(1, recipientUserId);
      if (listingId == null) {
        stmt.setNull(2, Types.BIGINT);
      } else {
        stmt.setLong(2, listingId);
      }
      stmt.setString(3, type);
      stmt.setString(4, title);
      stmt.setString(5, message);
      if (metadataJson == null) {
        stmt.setNull(6, Types.LONGVARCHAR);
      } else {
        stmt.setString(6, metadataJson);
      }
      stmt.executeUpdate();
      try (ResultSet keys = stmt.getGeneratedKeys()) {
        if (!keys.next()) {
          throw new SQLException("Inserting notification failed; no generated ID returned.");
        }
        return keys.getLong(1);
      }
    }
  }

  public NotificationsPage findByRecipient(long userId, int page, int pageSize) throws SQLException {
    int safePage = Math.max(1, page);
    int safeSize = Math.min(Math.max(1, pageSize), ListingQuery.MAX_PAGE_SIZE);
    int offset = (safePage - 1) * safeSize;

    String countSql = """
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread_count
        FROM notifications
        WHERE recipient_user_id = ?
        """;
    String listSql = """
        SELECT id, recipient_user_id, listing_id, type, title, message, metadata_json, created_at, read_at
        FROM notifications
        WHERE recipient_user_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
        """;

    try (Connection conn = dbManager.openConnection()) {
      long total = 0L;
      long unread = 0L;
      try (PreparedStatement countStmt = conn.prepareStatement(countSql)) {
        countStmt.setLong(1, userId);
        try (ResultSet rs = countStmt.executeQuery()) {
          if (rs.next()) {
            total = rs.getLong("total");
            unread = rs.getLong("unread_count");
          }
        }
      }

      List<NotificationRecord> items = new ArrayList<>();
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        stmt.setLong(1, userId);
        stmt.setInt(2, safeSize);
        stmt.setInt(3, offset);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            items.add(mapRow(rs));
          }
        }
      }
      int totalPages = total == 0 ? 0 : (int) ((total + safeSize - 1) / safeSize);
      return new NotificationsPage(items, total, unread, safePage, safeSize, totalPages);
    }
  }

  public NotificationRecord markAsRead(long notificationId, long recipientUserId) throws SQLException {
    String updateSql = """
        UPDATE notifications
        SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND recipient_user_id = ?
        """;
    String selectSql = """
        SELECT id, recipient_user_id, listing_id, type, title, message, metadata_json, created_at, read_at
        FROM notifications
        WHERE id = ? AND recipient_user_id = ?
        LIMIT 1
        """;
    try (Connection conn = dbManager.openConnection()) {
      int updated;
      try (PreparedStatement stmt = conn.prepareStatement(updateSql)) {
        stmt.setLong(1, notificationId);
        stmt.setLong(2, recipientUserId);
        updated = stmt.executeUpdate();
      }
      if (updated == 0) {
        return null;
      }
      try (PreparedStatement stmt = conn.prepareStatement(selectSql)) {
        stmt.setLong(1, notificationId);
        stmt.setLong(2, recipientUserId);
        try (ResultSet rs = stmt.executeQuery()) {
          return rs.next() ? mapRow(rs) : null;
        }
      }
    }
  }

  public int markAllAsRead(long recipientUserId) throws SQLException {
    String updateSql = """
        UPDATE notifications
        SET read_at = CURRENT_TIMESTAMP
        WHERE recipient_user_id = ? AND read_at IS NULL
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(updateSql)) {
      stmt.setLong(1, recipientUserId);
      return stmt.executeUpdate();
    }
  }

  private static NotificationRecord mapRow(ResultSet rs) throws SQLException {
    long listingIdVal = rs.getLong("listing_id");
    Long listingId = rs.wasNull() ? null : listingIdVal;
    return new NotificationRecord(
        rs.getLong("id"),
        rs.getLong("recipient_user_id"),
        listingId,
        rs.getString("type"),
        rs.getString("title"),
        rs.getString("message"),
        rs.getString("metadata_json"),
        toInstant(rs.getTimestamp("created_at")),
        toInstant(rs.getTimestamp("read_at"))
    );
  }

  private static Instant toInstant(Timestamp ts) {
    return ts == null ? null : ts.toInstant();
  }
}
