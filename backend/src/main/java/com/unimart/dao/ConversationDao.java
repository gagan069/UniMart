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
      int totalPages,
      long archivedCount,
      long archivedUnreadCount
  ) {
    public ConversationsPage(
        List<ConversationRecord> items,
        long total,
        int page,
        int pageSize,
        int totalPages
    ) {
      this(items, total, page, pageSize, totalPages, 0L, 0L);
    }
  }

  public record UnreadSummary(long totalUnreadMessages, long unreadConversationsCount) {}

  private record PrimaryPhotoMeta(long photoId, boolean hasThumb) {}

  static final String BASE_CONVERSATION_SELECT = """
      SELECT c.id, c.listing_id, c.buyer_id, c.seller_id,
             c.next_message_seq, c.last_message_id, c.last_message_seq,
             c.last_message_sender_id, c.last_message_preview, c.last_message_at, c.last_activity_at,
             c.last_mutation_rev, c.last_message_deleted,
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
      Optional<ConversationRecord> row = findByIdWithConnection(conn, conversationId)
          .filter(c -> c.isParticipant(userId));
      if (row.isEmpty()) {
        return Optional.empty();
      }
      return Optional.of(hydrateParticipantState(conn, userId, List.of(row.get())).get(0));
    }
  }

  public ConversationsPage listConversationsForUser(long userId, int page, int pageSize) throws SQLException {
    return listConversationsForUser(userId, page, pageSize, "active", "");
  }

  public ConversationsPage listConversationsForUser(
      long userId,
      int page,
      int pageSize,
      String scope,
      String searchQuery
  ) throws SQLException {
    int safePage = Math.max(1, page);
    int safeSize = Math.max(1, pageSize);
    int offset = (safePage - 1) * safeSize;
    String safeScope = (scope == null || scope.isBlank()) ? "active" : scope.trim().toLowerCase();
    String trimmedQ = searchQuery == null ? "" : searchQuery.trim().toLowerCase();
    boolean hasSearch = !trimmedQ.isEmpty();
    String likePattern = hasSearch
        ? "%" + trimmedQ.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        : null;

    String scopeClause = switch (safeScope) {
      case "archived" -> " AND COALESCE(cps.archived, 0) = 1 ";
      case "all" -> "";
      default -> " AND COALESCE(cps.archived, 0) = 0 ";
    };
    String searchClause = hasSearch
        ? " AND (LOWER(l.title) LIKE ? OR LOWER(ub.name) LIKE ? OR LOWER(us.name) LIKE ?) "
        : "";

    String fromWhereSql = """
        FROM (
          SELECT id, last_activity_at FROM conversations WHERE buyer_id = ?
          UNION ALL
          SELECT id, last_activity_at FROM conversations WHERE seller_id = ?
        ) uc
        INNER JOIN conversations c ON c.id = uc.id
        INNER JOIN users ub ON ub.id = c.buyer_id
        INNER JOIN users us ON us.id = c.seller_id
        INNER JOIN listings l ON l.id = c.listing_id
        LEFT JOIN conversation_participant_state cps
          ON cps.conversation_id = c.id AND cps.user_id = ?
        WHERE 1=1
        """ + scopeClause + searchClause;

    String countSql = "SELECT COUNT(*) AS total " + fromWhereSql;

    String listSql = """
        SELECT c.id, c.listing_id, c.buyer_id, c.seller_id,
               c.next_message_seq, c.last_message_id, c.last_message_seq,
               c.last_message_sender_id, c.last_message_preview, c.last_message_at, c.last_activity_at,
               c.last_mutation_rev, c.last_message_deleted,
               c.buyer_last_read_seq, c.buyer_last_read_at, c.buyer_unread_count,
               c.seller_last_read_seq, c.seller_last_read_at, c.seller_unread_count,
               c.created_at, c.updated_at,
               ub.name AS buyer_name, ub.department AS buyer_department, ub.account_status AS buyer_account_status,
               us.name AS seller_name, us.department AS seller_department, us.account_status AS seller_account_status,
               l.title AS listing_title, l.category_id AS listing_category_id, l.subcategory_id AS listing_subcategory_id,
               l.item_condition AS listing_condition, l.price AS listing_price, l.original_price AS listing_original_price,
               l.meetup_spot AS listing_meetup_spot, l.status AS listing_status, l.deleted_at AS listing_deleted_at,
               l.removal_reason AS listing_removal_reason
        """ + fromWhereSql + """
        ORDER BY uc.last_activity_at DESC, uc.id DESC
        LIMIT ? OFFSET ?
        """;

    String archivedStatsSql = """
        SELECT COUNT(*) AS archived_count,
               COALESCE(SUM(CASE WHEN c.buyer_id = ? THEN c.buyer_unread_count ELSE c.seller_unread_count END), 0) AS archived_unread
        FROM conversation_participant_state cps
        INNER JOIN conversations c ON c.id = cps.conversation_id
        WHERE cps.user_id = ? AND cps.archived = 1
        """;

    try (Connection conn = dbManager.openConnection()) {
      long total = 0L;
      try (PreparedStatement countStmt = conn.prepareStatement(countSql)) {
        int idx = 1;
        countStmt.setLong(idx++, userId);
        countStmt.setLong(idx++, userId);
        countStmt.setLong(idx++, userId);
        if (hasSearch) {
          countStmt.setString(idx++, likePattern);
          countStmt.setString(idx++, likePattern);
          countStmt.setString(idx++, likePattern);
        }
        try (ResultSet rs = countStmt.executeQuery()) {
          if (rs.next()) {
            total = rs.getLong("total");
          }
        }
      }

      long archivedCount = 0L;
      long archivedUnreadCount = 0L;
      try (PreparedStatement statStmt = conn.prepareStatement(archivedStatsSql)) {
        statStmt.setLong(1, userId);
        statStmt.setLong(2, userId);
        try (ResultSet rs = statStmt.executeQuery()) {
          if (rs.next()) {
            archivedCount = rs.getLong("archived_count");
            archivedUnreadCount = rs.getLong("archived_unread");
          }
        }
      }

      List<ConversationRecord> raw = new ArrayList<>();
      try (PreparedStatement stmt = conn.prepareStatement(listSql)) {
        int idx = 1;
        stmt.setLong(idx++, userId);
        stmt.setLong(idx++, userId);
        stmt.setLong(idx++, userId);
        if (hasSearch) {
          stmt.setString(idx++, likePattern);
          stmt.setString(idx++, likePattern);
          stmt.setString(idx++, likePattern);
        }
        stmt.setInt(idx++, safeSize);
        stmt.setInt(idx, offset);
        try (ResultSet rs = stmt.executeQuery()) {
          while (rs.next()) {
            raw.add(mapConversationRow(rs));
          }
        }
      }

      List<ConversationRecord> hydrated = hydrateParticipantState(conn, userId, hydratePrimaryPhotos(conn, raw));
      int totalPages = total == 0 ? 0 : (int) ((total + safeSize - 1) / safeSize);
      return new ConversationsPage(hydrated, total, safePage, safeSize, totalPages, archivedCount, archivedUnreadCount);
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

  public ConversationRecord clearConversation(long conversationId, AuthUser actor) throws SQLException {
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

        long clearSeq = locked.lastMessageSeq();
        String upsertState = """
            INSERT INTO conversation_participant_state (conversation_id, user_id, cleared_through_seq)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE
              cleared_through_seq = GREATEST(cleared_through_seq, VALUES(cleared_through_seq))
            """;
        try (PreparedStatement stmt = conn.prepareStatement(upsertState)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, actor.id());
          stmt.setLong(3, clearSeq);
          stmt.executeUpdate();
        }

        // Reset only unread count for requester without advancing last_read_seq (preserves honest read receipts)
        boolean isBuyer = actor.id() == locked.buyerId();
        String resetUnreadSql = isBuyer
            ? "UPDATE conversations SET buyer_unread_count = 0 WHERE id = ?"
            : "UPDATE conversations SET seller_unread_count = 0 WHERE id = ?";
        try (PreparedStatement updStmt = conn.prepareStatement(resetUnreadSql)) {
          updStmt.setLong(1, conversationId);
          updStmt.executeUpdate();
        }

        ConversationRecord updated = findByIdWithConnection(conn, conversationId).orElseThrow();
        ConversationRecord hydrated = hydrateParticipantState(conn, actor.id(), List.of(updated)).get(0);
        conn.commit();
        return hydrated;
      } catch (SQLException | RuntimeException ex) {
        safeRollback(conn, ex);
        throw ex;
      } finally {
        restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  public ConversationRecord setArchived(long conversationId, AuthUser actor, boolean archived) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = enterReadCommittedTx(conn);
      try {
        requireActiveVerifiedUser(conn, actor.id());
        findByIdForUpdate(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        String upsertState = """
            INSERT INTO conversation_participant_state (conversation_id, user_id, archived, archived_at)
            VALUES (?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              archived = VALUES(archived),
              archived_at = VALUES(archived_at)
            """;
        try (PreparedStatement stmt = conn.prepareStatement(upsertState)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, actor.id());
          stmt.setBoolean(3, archived);
          if (archived) {
            stmt.setTimestamp(4, Timestamp.from(Instant.now()));
          } else {
            stmt.setNull(4, java.sql.Types.TIMESTAMP);
          }
          stmt.executeUpdate();
        }

        ConversationRecord updated = findByIdWithConnection(conn, conversationId).orElseThrow();
        ConversationRecord hydrated = hydrateParticipantState(conn, actor.id(), List.of(updated)).get(0);
        conn.commit();
        return hydrated;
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
    long clearedSeq = loadClearedThroughSeq(conn, conversationId, viewerUserId);
    long effectiveFloor = Math.max(readSeq, clearedSeq);
    String sql = """
        SELECT COUNT(*)
        FROM messages m
        WHERE m.conversation_id = ?
          AND m.sender_id <> ?
          AND m.conversation_seq > ?
          AND NOT EXISTS (
            SELECT 1 FROM hidden_messages hm
            WHERE hm.conversation_id = m.conversation_id
              AND hm.user_id = ?
              AND hm.message_id = m.id
          )
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, conversationId);
      stmt.setLong(2, viewerUserId);
      stmt.setLong(3, effectiveFloor);
      stmt.setLong(4, viewerUserId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? rs.getInt(1) : 0;
      }
    }
  }

  static long loadClearedThroughSeq(Connection conn, long conversationId, long userId) throws SQLException {
    String sql = """
        SELECT cleared_through_seq
        FROM conversation_participant_state
        WHERE conversation_id = ? AND user_id = ?
        LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, conversationId);
      stmt.setLong(2, userId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? rs.getLong("cleared_through_seq") : 0L;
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
            row.listingRemovalReason(), meta.photoId(), meta.hasThumb(),
            row.lastMutationRev(), row.lastMessageDeleted(),
            row.clearedThroughSeq(), row.archived(), row.archivedAt()
        ));
      }
    }
    return hydrated;
  }

  private record ParticipantStateMeta(long clearedThroughSeq, boolean archived, Instant archivedAt) {}

  static List<ConversationRecord> hydrateParticipantState(
      Connection conn,
      long userId,
      List<ConversationRecord> rows
  ) throws SQLException {
    if (rows.isEmpty()) {
      return List.of();
    }
    List<Long> convIds = rows.stream().map(ConversationRecord::id).distinct().toList();
    String placeholders = String.join(", ", Collections.nCopies(convIds.size(), "?"));
    String sql = """
        SELECT conversation_id, cleared_through_seq, archived, archived_at
        FROM conversation_participant_state
        WHERE user_id = ? AND conversation_id IN (%s)
        """.formatted(placeholders);
    Map<Long, ParticipantStateMeta> byConv = new LinkedHashMap<>();
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      for (int i = 0; i < convIds.size(); i++) {
        stmt.setLong(i + 2, convIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          byConv.put(
              rs.getLong("conversation_id"),
              new ParticipantStateMeta(
                  rs.getLong("cleared_through_seq"),
                  rs.getBoolean("archived"),
                  toInstant(rs.getTimestamp("archived_at"))
              )
          );
        }
      }
    }
    if (byConv.isEmpty()) {
      return rows;
    }
    List<ConversationRecord> hydrated = new ArrayList<>(rows.size());
    for (ConversationRecord row : rows) {
      ParticipantStateMeta st = byConv.get(row.id());
      if (st == null) {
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
            row.listingRemovalReason(), row.listingPrimaryPhotoId(), row.listingPrimaryHasThumb(),
            row.lastMutationRev(), row.lastMessageDeleted(),
            st.clearedThroughSeq(), st.archived(), st.archivedAt()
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
        false,
        rs.getLong("last_mutation_rev"),
        rs.getBoolean("last_message_deleted"),
        0L,
        false,
        null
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
