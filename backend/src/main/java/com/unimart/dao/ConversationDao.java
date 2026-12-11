package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.http.ApiException;
import com.unimart.model.AuthUser;
import com.unimart.model.ConversationRecord;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLIntegrityConstraintViolationException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

/**
 * JDBC Data Access Object for persistent buyer-seller {@code conversations}.
 * Uses parameterized PreparedStatements, deterministic lock ordering ({@code listings -> conversations}),
 * batched listing primary-photo hydration (no N+1 queries), and safe concurrent deduplication.
 */
public class ConversationDao {

  public record StartConversationOutcome(ConversationRecord conversation, boolean created) {}

  public record ConversationsPage(
      List<ConversationRecord> items,
      long total,
      int page,
      int pageSize,
      int totalPages
  ) {}

  public record UnreadSummary(long totalUnreadMessages, long unreadConversationsCount) {}

  private record PrimaryPhotoMeta(long photoId, boolean hasThumb) {}

  static final String BASE_CONVERSATION_SELECT = """
      SELECT c.id, c.listing_id, c.buyer_id, c.seller_id,
             c.next_message_seq, c.last_message_id, c.last_message_seq,
             c.last_message_sender_id, c.last_message_preview, c.last_message_at, c.last_activity_at,
             c.buyer_last_read_seq, c.buyer_last_read_at, c.buyer_unread_count,
             c.seller_last_read_seq, c.seller_last_read_at, c.seller_unread_count,
             c.created_at, c.updated_at,
             ub.name AS buyer_name, ub.department AS buyer_department, ub.account_status AS buyer_account_status,
             us.name AS seller_name, us.department AS seller_department, us.account_status AS seller_account_status,
             l.title AS listing_title, l.category_id AS listing_category_id, l.subcategory_id AS listing_subcategory_id,
             l.item_condition AS listing_condition, l.price AS listing_price, l.original_price AS listing_original_price,
             l.meetup_spot AS listing_meetup_spot, l.status AS listing_status, l.deleted_at AS listing_deleted_at,
             l.removal_reason AS listing_removal_reason
      FROM conversations c
      INNER JOIN users ub ON ub.id = c.buyer_id
      INNER JOIN users us ON us.id = c.seller_id
      INNER JOIN listings l ON l.id = c.listing_id
      """;

  private final DatabaseManager dbManager;

  public ConversationDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public StartConversationOutcome startOrGetConversation(long listingId, AuthUser actor) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");

    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = enterReadCommittedTx(conn);
      try {
        requireActiveVerifiedUser(conn, actor.id());

        long sellerId;
        String listingStatus;
        Instant listingDeletedAt;
        String lockListingSql = "SELECT seller_id, status, deleted_at FROM listings WHERE id = ? FOR UPDATE";
        try (PreparedStatement stmt = conn.prepareStatement(lockListingSql)) {
          stmt.setLong(1, listingId);
          try (ResultSet rs = stmt.executeQuery()) {
            if (!rs.next()) {
              throw new ApiException(404, "Not Found", "LISTING_NOT_FOUND", "Listing not found.");
            }
            sellerId = rs.getLong("seller_id");
            listingStatus = rs.getString("status");
            listingDeletedAt = toInstant(rs.getTimestamp("deleted_at"));
          }
        }

        if (sellerId == actor.id()) {
          throw ApiException.badRequest("SELF_CHAT_FORBIDDEN", "You cannot start a conversation on your own listing.");
        }

        Optional<Long> existingId = findConversationIdForUpdate(conn, listingId, actor.id(), sellerId);
        if (existingId.isPresent()) {
          ConversationRecord existing = findByIdForUpdate(conn, existingId.get()).orElseThrow();
          conn.commit();
          return new StartConversationOutcome(existing, false);
        }

        // Enforce strict creation eligibility for new conversations
        if (listingDeletedAt != null || "pending".equals(listingStatus) || "rejected".equals(listingStatus)) {
          throw new ApiException(
              404,
              "Not Found",
              "LISTING_NOT_FOUND",
              "Listing not found or unavailable for messaging."
          );
        }
        if ("sold".equals(listingStatus)) {
          throw ApiException.conflict(
              "LISTING_SOLD",
              "This listing has already been sold. New conversations cannot be started for sold items."
          );
        }
        if (!"approved".equals(listingStatus)) {
          throw ApiException.conflict(
              "LISTING_UNAVAILABLE",
              "This listing is currently unavailable for messaging."
          );
        }

        if (!isUserActiveAndVerified(conn, sellerId)) {
          throw ApiException.conflict(
              "SELLER_UNAVAILABLE",
              "Seller account is currently unavailable for messaging."
          );
        }

        String insertSql = "INSERT INTO conversations (listing_id, buyer_id, seller_id) VALUES (?, ?, ?)";
        long convId;
        try (PreparedStatement stmt = conn.prepareStatement(insertSql, Statement.RETURN_GENERATED_KEYS)) {
          stmt.setLong(1, listingId);
          stmt.setLong(2, actor.id());
          stmt.setLong(3, sellerId);
          stmt.executeUpdate();
          try (ResultSet keys = stmt.getGeneratedKeys()) {
            if (!keys.next()) {
              throw new SQLException("Creating conversation failed; no generated ID returned.");
            }
            convId = keys.getLong(1);
          }
        }

        ConversationRecord created = findByIdWithConnection(conn, convId).orElseThrow();
        conn.commit();
        return new StartConversationOutcome(created, true);
      } catch (SQLIntegrityConstraintViolationException dupEx) {
        safeRollback(conn, dupEx);
        // Under MySQL REPEATABLE READ, open a fresh read after rollback so the winner's committed row is visible.
        Optional<ConversationRecord> winner = findByListingBuyerSeller(listingId, actor.id());
        if (winner.isPresent()) {
          return new StartConversationOutcome(winner.get(), false);
        }
        throw dupEx;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  public Optional<ConversationRecord> findByListingBuyerSeller(long listingId, long buyerId) throws SQLException {
    String sql = BASE_CONVERSATION_SELECT
        + " WHERE c.listing_id = ? AND c.buyer_id = ? LIMIT 1";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      stmt.setLong(2, buyerId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        ConversationRecord row = mapConversationRow(rs);
        return Optional.of(hydratePrimaryPhotos(conn, List.of(row)).get(0));
      }
    }
  }

  public Optional<ConversationRecord> findByIdForParticipant(long conversationId, long userId) throws SQLException {
    try (Connection conn = dbManager.openConnection()) {
      Optional<ConversationRecord> row = findByIdWithConnection(conn, conversationId);
      return row.filter(c -> c.isParticipant(userId));
    }
  }

  public ConversationsPage listConversationsForUser(long userId, int page, int pageSize) throws SQLException {
    int safePage = Math.max(1, page);
    int safeSize = Math.max(1, pageSize);
    int offset = (safePage - 1) * safeSize;

    String countSql = """
        SELECT (SELECT COUNT(*) FROM conversations WHERE buyer_id = ?)
             + (SELECT COUNT(*) FROM conversations WHERE seller_id = ?) AS total
        """;

    String listSql = """
        SELECT c.id, c.listing_id, c.buyer_id, c.seller_id,
               c.next_message_seq, c.last_message_id, c.last_message_seq,
               c.last_message_sender_id, c.last_message_preview, c.last_message_at, c.last_activity_at,
               c.buyer_last_read_seq, c.buyer_last_read_at, c.buyer_unread_count,
               c.seller_last_read_seq, c.seller_last_read_at, c.seller_unread_count,
               c.created_at, c.updated_at,
               ub.name AS buyer_name, ub.department AS buyer_department, ub.account_status AS buyer_account_status,
               us.name AS seller_name, us.department AS seller_department, us.account_status AS seller_account_status,
               l.title AS listing_title, l.category_id AS listing_category_id, l.subcategory_id AS listing_subcategory_id,
               l.item_condition AS listing_condition, l.price AS listing_price, l.original_price AS listing_original_price,
               l.meetup_spot AS listing_meetup_spot, l.status AS listing_status, l.deleted_at AS listing_deleted_at,
               l.removal_reason AS listing_removal_reason
        FROM (
          SELECT id, last_activity_at FROM conversations WHERE buyer_id = ?
          UNION ALL
          SELECT id, last_activity_at FROM conversations WHERE seller_id = ?
        ) uc
        INNER JOIN conversations c ON c.id = uc.id
        INNER JOIN users ub ON ub.id = c.buyer_id
        INNER JOIN users us ON us.id = c.seller_id
        INNER JOIN listings l ON l.id = c.listing_id
        ORDER BY uc.last_activity_at DESC, uc.id DESC
        LIMIT ? OFFSET ?
        """;

    try (Connection conn = dbManager.openConnection()) {
      long total = 0L;
      try (PreparedStatement countStmt = conn.prepareStatement(countSql)) {
        countStmt.setLong(1, userId);
        countStmt.setLong(2, userId);
        try (ResultSet rs = countStmt.executeQuery()) {
          if (rs.next()) {
            total = rs.getLong("total");
          }
        }
      }

      List<ConversationRecord> raw = new ArrayList<>();
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        stmt.setLong(1, userId);
        stmt.setLong(2, userId);
        stmt.setInt(3, safeSize);
        stmt.setInt(4, offset);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            raw.add(mapConversationRow(rs));
          }
        }
      }

      List<ConversationRecord> hydrated = hydratePrimaryPhotos(conn, raw);
      int totalPages = total == 0 ? 0 : (int) ((total + safeSize - 1) / safeSize);
      return new ConversationsPage(hydrated, total, safePage, safeSize, totalPages);
    }
  }

  public UnreadSummary getUnreadSummary(long userId) throws SQLException {
    String sql = """
        SELECT
          (SELECT COALESCE(SUM(buyer_unread_count), 0) FROM conversations WHERE buyer_id = ?)
          + (SELECT COALESCE(SUM(seller_unread_count), 0) FROM conversations WHERE seller_id = ?) AS total_unread,
          (SELECT COUNT(*) FROM conversations WHERE buyer_id = ? AND buyer_unread_count > 0)
          + (SELECT COUNT(*) FROM conversations WHERE seller_id = ? AND seller_unread_count > 0) AS unread_convs
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      stmt.setLong(2, userId);
      stmt.setLong(3, userId);
      stmt.setLong(4, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (rs.next()) {
          return new UnreadSummary(rs.getLong("total_unread"), rs.getLong("unread_convs"));
        }
        return new UnreadSummary(0L, 0L);
      }
    }
  }

  public ConversationRecord markAsRead(long conversationId, AuthUser actor, Long requestedLastReadSeq)
      throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");

    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = enterReadCommittedTx(conn);
      try {
        requireActiveVerifiedUser(conn, actor.id());

        ConversationRecord locked = findByIdForUpdate(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        long currentReadSeq = locked.myLastReadSeq(actor.id());
        long maxSeq = locked.lastMessageSeq();
        long targetSeq;
        if (requestedLastReadSeq != null) {
          if (requestedLastReadSeq < 0 || requestedLastReadSeq > maxSeq) {
            throw ApiException.badRequest(
                "INVALID_READ_CURSOR",
                "lastReadSeq must be between 0 and " + maxSeq + "."
            );
          }
          // Monotonic read cursor: never regress past already-recorded read progress
          targetSeq = Math.max(currentReadSeq, requestedLastReadSeq);
        } else {
          targetSeq = Math.max(currentReadSeq, maxSeq);
        }

        int unreadCount = countUnreadIncoming(conn, conversationId, actor.id(), targetSeq);
        boolean isBuyer = actor.id() == locked.buyerId();

        String updateSql = isBuyer
            ? """
              UPDATE conversations
              SET buyer_last_read_seq = ?,
                  buyer_last_read_at = CASE WHEN ? > buyer_last_read_seq THEN CURRENT_TIMESTAMP(3) ELSE buyer_last_read_at END,
                  buyer_unread_count = ?
              WHERE id = ?
              """
            : """
              UPDATE conversations
              SET seller_last_read_seq = ?,
                  seller_last_read_at = CASE WHEN ? > seller_last_read_seq THEN CURRENT_TIMESTAMP(3) ELSE seller_last_read_at END,
                  seller_unread_count = ?
              WHERE id = ?
              """;

        try (PreparedStatement stmt = conn.prepareStatement(updateSql)) {
          stmt.setLong(1, targetSeq);
          stmt.setLong(2, targetSeq);
          stmt.setInt(3, unreadCount);
          stmt.setLong(4, conversationId);
          stmt.executeUpdate();
        }

        ConversationRecord updated = findByIdWithConnection(conn, conversationId).orElseThrow();
        conn.commit();
        return updated;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  static int countUnreadIncoming(Connection conn, long conversationId, long viewerUserId, long readSeq)
      throws SQLException {
    String sql = """
        SELECT COUNT(*)
        FROM messages
        WHERE conversation_id = ?
          AND sender_id <> ?
          AND conversation_seq > ?
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, conversationId);
      stmt.setLong(2, viewerUserId);
      stmt.setLong(3, readSeq);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? rs.getInt(1) : 0;
      }
    }
  }

  static Optional<ConversationRecord> findByIdWithConnection(Connection conn, long conversationId)
      throws SQLException {
    String sql = BASE_CONVERSATION_SELECT + " WHERE c.id = ? LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, conversationId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        ConversationRecord row = mapConversationRow(rs);
        return Optional.of(hydratePrimaryPhotos(conn, List.of(row)).get(0));
      }
    }
  }

  static Optional<ConversationRecord> findByIdForUpdate(Connection conn, long conversationId)
      throws SQLException {
    // Lock strictly the conversation row first (`FOR UPDATE` without `OF alias` works identically on MySQL 8 and MariaDB)
    String lockSql = "SELECT id FROM conversations WHERE id = ? LIMIT 1 FOR UPDATE";
    try (PreparedStatement lockStmt = conn.prepareStatement(lockSql)) {
      lockStmt.setLong(1, conversationId);
      try (ResultSet lockRs = lockStmt.executeQuery()) {
        if (!lockRs.next()) {
          return Optional.empty();
        }
      }
    }
    return findByIdWithConnection(conn, conversationId);
  }

  static void requireActiveVerifiedUser(Connection conn, long userId) throws SQLException {
    String sql = "SELECT account_status, email_verified_at FROM users WHERE id = ? LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          throw ApiException.unauthorized("UNAUTHENTICATED", "Authenticated account not found.");
        }
        String status = rs.getString("account_status");
        if (!"active".equalsIgnoreCase(status)) {
          throw ApiException.forbidden("ACCOUNT_SUSPENDED", "This account has been suspended.");
        }
        if (rs.getTimestamp("email_verified_at") == null) {
          throw ApiException.forbidden("EMAIL_NOT_VERIFIED", "Verified campus email is required.");
        }
      }
    }
  }

  static boolean isUserActiveAndVerified(Connection conn, long userId) throws SQLException {
    String sql = "SELECT account_status, email_verified_at FROM users WHERE id = ? LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return false;
        }
        return "active".equalsIgnoreCase(rs.getString("account_status"))
            && rs.getTimestamp("email_verified_at") != null;
      }
    }
  }

  private static Optional<Long> findConversationIdForUpdate(
      Connection conn,
      long listingId,
      long buyerId,
      long sellerId
  ) throws SQLException {
    String sql = """
        SELECT id
        FROM conversations
        WHERE listing_id = ? AND buyer_id = ? AND seller_id = ?
        LIMIT 1
        FOR UPDATE
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, listingId);
      stmt.setLong(2, buyerId);
      stmt.setLong(3, sellerId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(rs.getLong("id")) : Optional.empty();
      }
    }
  }

  static List<ConversationRecord> hydratePrimaryPhotos(Connection conn, List<ConversationRecord> rows)
      throws SQLException {
    if (rows.isEmpty()) {
      return List.of();
    }
    List<Long> listingIds = rows.stream().map(ConversationRecord::listingId).distinct().toList();
    String placeholders = String.join(", ", Collections.nCopies(listingIds.size(), "?"));
    String sql = """
        SELECT listing_id, id, thumbnail_storage_key
        FROM listing_photos
        WHERE listing_id IN (%s)
        ORDER BY listing_id ASC, display_order ASC, id ASC
        """.formatted(placeholders);

    Map<Long, PrimaryPhotoMeta> primaryByListing = new LinkedHashMap<>();
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      for (int i = 0; i < listingIds.size(); i++) {
        stmt.setLong(i + 1, listingIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          long lid = rs.getLong("listing_id");
          if (!primaryByListing.containsKey(lid)) {
            String thumbKey = rs.getString("thumbnail_storage_key");
            primaryByListing.put(lid, new PrimaryPhotoMeta(rs.getLong("id"), thumbKey != null && !thumbKey.isBlank()));
          }
        }
      }
    }

    List<ConversationRecord> hydrated = new ArrayList<>(rows.size());
    for (ConversationRecord row : rows) {
      PrimaryPhotoMeta meta = primaryByListing.get(row.listingId());
      if (meta == null) {
        hydrated.add(row);
      } else {
        hydrated.add(new ConversationRecord(
            row.id(), row.listingId(), row.buyerId(), row.sellerId(),
            row.nextMessageSeq(), row.lastMessageId(), row.lastMessageSeq(),
            row.lastMessageSenderId(), row.lastMessagePreview(), row.lastMessageAt(), row.lastActivityAt(),
            row.buyerLastReadSeq(), row.buyerLastReadAt(), row.buyerUnreadCount(),
            row.sellerLastReadSeq(), row.sellerLastReadAt(), row.sellerUnreadCount(),
            row.createdAt(), row.updatedAt(),
            row.buyerName(), row.buyerDepartment(), row.buyerAccountStatus(),
            row.sellerName(), row.sellerDepartment(), row.sellerAccountStatus(),
            row.listingTitle(), row.listingCategoryId(), row.listingSubcategoryId(),
            row.listingCondition(), row.listingPrice(), row.listingOriginalPrice(),
            row.listingMeetupSpot(), row.listingStatus(), row.listingDeletedAt(),
            row.listingRemovalReason(), meta.photoId(), meta.hasThumb()
        ));
      }
    }
    return hydrated;
  }

  static ConversationRecord mapConversationRow(ResultSet rs) throws SQLException {
    long lastMsgIdVal = rs.getLong("last_message_id");
    Long lastMessageId = rs.wasNull() ? null : lastMsgIdVal;
    long lastSenderVal = rs.getLong("last_message_sender_id");
    Long lastMessageSenderId = rs.wasNull() ? null : lastSenderVal;

    return new ConversationRecord(
        rs.getLong("id"),
        rs.getLong("listing_id"),
        rs.getLong("buyer_id"),
        rs.getLong("seller_id"),
        rs.getLong("next_message_seq"),
        lastMessageId,
        rs.getLong("last_message_seq"),
        lastMessageSenderId,
        rs.getString("last_message_preview"),
        toInstant(rs.getTimestamp("last_message_at")),
        toInstant(rs.getTimestamp("last_activity_at")),
        rs.getLong("buyer_last_read_seq"),
        toInstant(rs.getTimestamp("buyer_last_read_at")),
        rs.getInt("buyer_unread_count"),
        rs.getLong("seller_last_read_seq"),
        toInstant(rs.getTimestamp("seller_last_read_at")),
        rs.getInt("seller_unread_count"),
        toInstant(rs.getTimestamp("created_at")),
        toInstant(rs.getTimestamp("updated_at")),
        rs.getString("buyer_name"),
        rs.getString("buyer_department"),
        rs.getString("buyer_account_status"),
        rs.getString("seller_name"),
        rs.getString("seller_department"),
        rs.getString("seller_account_status"),
        rs.getString("listing_title"),
        rs.getString("listing_category_id"),
        rs.getString("listing_subcategory_id"),
        rs.getString("listing_condition"),
        rs.getBigDecimal("listing_price"),
        rs.getBigDecimal("listing_original_price"),
        rs.getString("listing_meetup_spot"),
        rs.getString("listing_status"),
        toInstant(rs.getTimestamp("listing_deleted_at")),
        rs.getString("listing_removal_reason"),
        null,
        false
    );
  }

  static Instant toInstant(Timestamp ts) {
    return ts == null ? null : ts.toInstant();
  }

  static void safeRollback(Connection conn, Throwable primary) {
    try {
      conn.rollback();
    } catch (SQLException rollbackEx) {
      primary.addSuppressed(rollbackEx);
    }
  }

  static int enterReadCommittedTx(Connection conn) throws SQLException {
    int prevIsolation = conn.getTransactionIsolation();
    if (prevIsolation != Connection.TRANSACTION_READ_COMMITTED) {
      conn.setTransactionIsolation(Connection.TRANSACTION_READ_COMMITTED);
    }
    conn.setAutoCommit(false);
    return prevIsolation;
  }

  static void restoreTx(Connection conn, boolean prevAuto, int prevIsolation) {
    restoreAutoCommit(conn, prevAuto);
    try {
      if (prevIsolation != Connection.TRANSACTION_READ_COMMITTED) {
        conn.setTransactionIsolation(prevIsolation);
      }
    } catch (SQLException ignored) {
      // Connection closing in try-with-resources
    }
  }

  static void restoreAutoCommit(Connection conn, boolean prevAuto) {
    try {
      conn.setAutoCommit(prevAuto);
    } catch (SQLException ignored) {
      // Connection closing in try-with-resources
    }
  }
}
