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
 * JDBC Data Access Object for unified persistent seller, price-drop, and admin notifications ({@code notifications}).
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
    return insertIdempotentWithinTransaction(
        conn,
        recipientUserId,
        listingId,
        null,
        null,
        type != null && type.startsWith("admin_") ? "admin_moderation" : "moderation",
        null,
        type,
        title,
        message,
        metadataJson,
        null,
        type != null && type.startsWith("admin_") ? "admin" : null
    );
  }

  public static long insertIdempotentWithinTransaction(
      Connection conn,
      long recipientUserId,
      Long listingId,
      Long reportId,
      Long feedbackId,
      String category,
      String eventId,
      String type,
      String title,
      String message,
      String metadataJson,
      String linkTo,
      String workspaceModeRequired
  ) throws SQLException {
    String sql = """
        INSERT IGNORE INTO notifications (
          recipient_user_id, listing_id, report_id, feedback_id, category, event_id,
          type, title, message, metadata_json, link_to, workspace_mode_required
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql, PreparedStatement.RETURN_GENERATED_KEYS)) {
      stmt.setLong(1, recipientUserId);
      setNullableLong(stmt, 2, listingId);
      setNullableLong(stmt, 3, reportId);
      setNullableLong(stmt, 4, feedbackId);
      stmt.setString(5, category == null ? "moderation" : category);
      setNullableString(stmt, 6, eventId);
      stmt.setString(7, type);
      stmt.setString(8, title);
      stmt.setString(9, message);
      if (metadataJson == null) {
        stmt.setNull(10, Types.LONGVARCHAR);
      } else {
        stmt.setString(10, metadataJson);
      }
      setNullableString(stmt, 11, linkTo);
      setNullableString(stmt, 12, workspaceModeRequired);
      int rows = stmt.executeUpdate();
      if (rows == 0) {
        return 0L; // Duplicate event_id ignored idempotently
      }
      try (ResultSet keys = stmt.getGeneratedKeys()) {
        if (keys.next()) {
          return keys.getLong(1);
        }
        return 0L;
      }
    }
  }

  public static void notifyActiveAdminsWithinTransaction(
      Connection conn,
      String eventId,
      String category,
      String type,
      String title,
      String message,
      Long listingId,
      Long reportId,
      Long feedbackId,
      String linkTo
  ) throws SQLException {
    String adminSql = """
        SELECT id
        FROM users
        WHERE role = 'admin'
          AND account_status = 'active'
          AND email_verified_at IS NOT NULL
        LIMIT 25
        """;
    List<Long> adminIds = new ArrayList<>();
    try (PreparedStatement stmt = conn.prepareStatement(adminSql);
         ResultSet rs = stmt.executeQuery()) {
      while (rs.next()) {
        adminIds.add(rs.getLong("id"));
      }
    }
    for (Long adminId : adminIds) {
      insertIdempotentWithinTransaction(
          conn,
          adminId,
          listingId,
          reportId,
          feedbackId,
          category,
          eventId,
          type,
          title,
          message,
          null,
          linkTo,
          "admin"
      );
    }
  }

  public NotificationsPage findByRecipient(long userId, int page, int pageSize) throws SQLException {
    return findByRecipient(userId, true, page, pageSize);
  }

  public NotificationsPage findByRecipient(long userId, boolean includeAdminAlerts, int page, int pageSize)
      throws SQLException {
    int safePage = Math.max(1, page);
    int safeSize = Math.min(Math.max(1, pageSize), ListingQuery.MAX_PAGE_SIZE);
    int offset = (safePage - 1) * safeSize;

    String adminFilter = includeAdminAlerts
        ? ""
        : " AND category NOT LIKE 'admin\\_%' AND type NOT LIKE 'admin\\_%' ";

    String countSql = """
        SELECT COUNT(*) AS total,
               COALESCE(SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END), 0) AS unread_count
        FROM notifications
        WHERE recipient_user_id = ?
        """ + adminFilter;
    String listSql = """
        SELECT id, recipient_user_id, listing_id, report_id, feedback_id, category,
               type, title, message, metadata_json, link_to, workspace_mode_required, created_at, read_at
        FROM notifications
        WHERE recipient_user_id = ?
        """ + adminFilter + """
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

  public NotificationRecord markAsRead(long notificationId, long recipientUserId, boolean isAdmin) throws SQLException {
    String adminFilter = isAdmin ? "" : " AND category NOT LIKE 'admin\\_%' AND type NOT LIKE 'admin\\_%' ";
    String updateSql = """
        UPDATE notifications
        SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
        WHERE id = ? AND recipient_user_id = ?
        """ + adminFilter;
    String selectSql = """
        SELECT id, recipient_user_id, listing_id, report_id, feedback_id, category,
               type, title, message, metadata_json, link_to, workspace_mode_required, created_at, read_at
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

  public NotificationRecord markAsRead(long notificationId, long recipientUserId) throws SQLException {
    return markAsRead(notificationId, recipientUserId, true);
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

  public boolean isPriceDropAlertsEnabled(long userId) throws SQLException {
    String sql = "SELECT price_drop_alerts_enabled FROM users WHERE id = ? LIMIT 1";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        return !rs.next() || rs.getBoolean(1);
      }
    }
  }

  public boolean setPriceDropAlertsEnabled(long userId, boolean enabled) throws SQLException {
    String sql = "UPDATE users SET price_drop_alerts_enabled = ? WHERE id = ?";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setBoolean(1, enabled);
      stmt.setLong(2, userId);
      stmt.executeUpdate();
      return enabled;
    }
  }

  private static void setNullableLong(PreparedStatement stmt, int idx, Long val) throws SQLException {
    if (val == null) stmt.setNull(idx, Types.BIGINT);
    else stmt.setLong(idx, val);
  }

  private static void setNullableString(PreparedStatement stmt, int idx, String val) throws SQLException {
    if (val == null) stmt.setNull(idx, Types.VARCHAR);
    else stmt.setString(idx, val);
  }

  private static NotificationRecord mapRow(ResultSet rs) throws SQLException {
    long listingIdVal = rs.getLong("listing_id");
    Long listingId = rs.wasNull() ? null : listingIdVal;
    long reportIdVal = rs.getLong("report_id");
    Long reportId = rs.wasNull() ? null : reportIdVal;
    long feedbackIdVal = rs.getLong("feedback_id");
    Long feedbackId = rs.wasNull() ? null : feedbackIdVal;
    return new NotificationRecord(
        rs.getLong("id"),
        rs.getLong("recipient_user_id"),
        listingId,
        reportId,
        feedbackId,
        rs.getString("category"),
        rs.getString("type"),
        rs.getString("title"),
        rs.getString("message"),
        rs.getString("metadata_json"),
        rs.getString("link_to"),
        rs.getString("workspace_mode_required"),
        toInstant(rs.getTimestamp("created_at")),
        toInstant(rs.getTimestamp("read_at"))
    );
  }

  private static Instant toInstant(Timestamp ts) {
    return ts == null ? null : ts.toInstant();
  }
}
