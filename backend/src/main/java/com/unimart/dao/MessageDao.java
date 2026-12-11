package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.http.ApiException;
import com.unimart.messaging.MessagingValidator;
import com.unimart.model.AuthUser;
import com.unimart.model.ConversationRecord;
import com.unimart.model.MessageRecord;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;

/**
 * JDBC Data Access Object for persistent conversation {@code messages} and {@code message_reactions}.
 * Serializes per-conversation message sequence assignment via {@code listings -> conversations FOR UPDATE}
 * locking so concurrent sends commit in exact {@code conversation_seq} order for reliable polling cursors.
 */
public class MessageDao {

  @FunctionalInterface
  public interface SendTransactionHook {
    void afterMessageInsert(Connection conn, long messageId) throws SQLException;
  }

  public record SendMessageOutcome(
      MessageRecord message,
      ConversationRecord conversation,
      boolean idempotentReplay
  ) {}

  public record MessagesPage(
      List<MessageRecord> items,
      ConversationRecord conversation,
      boolean hasMore,
      String nextCursor,
      long latestSeq
  ) {}

  public record ToggleReactionOutcome(
      MessageRecord message,
      ConversationRecord conversation
  ) {}

  private final DatabaseManager dbManager;

  public MessageDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public SendMessageOutcome sendMessage(
      long conversationId,
      AuthUser actor,
      String clientMessageId,
      String validatedBody
  ) throws SQLException {
    return sendMessage(conversationId, actor, clientMessageId, validatedBody, null);
  }

  public SendMessageOutcome sendMessage(
      long conversationId,
      AuthUser actor,
      String clientMessageId,
      String validatedBody,
      SendTransactionHook hook
  ) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");

    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = ConversationDao.enterReadCommittedTx(conn);
      try {
        ConversationDao.requireActiveVerifiedUser(conn, actor.id());

        long listingId;
        String metaSql = "SELECT listing_id, buyer_id, seller_id FROM conversations WHERE id = ? LIMIT 1";
        try (PreparedStatement metaStmt = conn.prepareStatement(metaSql)) {
          metaStmt.setLong(1, conversationId);
          try (ResultSet rs = metaStmt.executeQuery()) {
            if (!rs.next()) {
              throw new ApiException(404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found.");
            }
            long buyerId = rs.getLong("buyer_id");
            long sellerId = rs.getLong("seller_id");
            if (actor.id() != buyerId && actor.id() != sellerId) {
              throw new ApiException(404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found.");
            }
            listingId = rs.getLong("listing_id");
          }
        }

        // Consistent lock order across DAOs: listings FOR UPDATE -> conversations FOR UPDATE
        try (PreparedStatement lockListingStmt = conn.prepareStatement("SELECT id FROM listings WHERE id = ? FOR UPDATE")) {
          lockListingStmt.setLong(1, listingId);
          lockListingStmt.executeQuery();
        }

        ConversationRecord lockedConv = ConversationDao.findByIdForUpdate(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        // Idempotency check before inserting or rejecting on lifecycle changes
        Optional<MessageRecord> existingIdempotent = findByIdempotencyKey(conn, conversationId, actor.id(), clientMessageId);
        if (existingIdempotent.isPresent()) {
          MessageRecord existing = existingIdempotent.get();
          if (!existing.body().equals(validatedBody)) {
            throw ApiException.conflict(
                "IDEMPOTENCY_CONFLICT",
                "clientMessageId has already been used for a different message body."
            );
          }
          MessageRecord hydratedMsg = hydrateReactions(conn, List.of(existing), actor.id()).get(0);
          conn.commit();
          return new SendMessageOutcome(hydratedMsg, lockedConv, true);
        }

        // Enforce listing & recipient lifecycle policy for new message insertion
        if (lockedConv.listingDeletedAt() != null) {
          throw ApiException.conflict(
              "LISTING_REMOVED",
              lockedConv.sendDisabledReason(actor.id())
          );
        }
        if (!"approved".equals(lockedConv.listingStatus()) && !"sold".equals(lockedConv.listingStatus())) {
          throw ApiException.conflict(
              "LISTING_UNAVAILABLE",
              lockedConv.sendDisabledReason(actor.id())
          );
        }
        long recipientId = lockedConv.otherParticipantId(actor.id());
        if (!ConversationDao.isUserActiveAndVerified(conn, recipientId)) {
          throw ApiException.conflict(
              "PARTICIPANT_UNAVAILABLE",
              "The other participant's account is currently unavailable."
          );
        }

        long nextSeq = lockedConv.nextMessageSeq() + 1L;
        String insertSql = """
            INSERT INTO messages (conversation_id, sender_id, conversation_seq, client_message_id, body)
            VALUES (?, ?, ?, ?, ?)
            """;
        long messageId;
        try (PreparedStatement insStmt = conn.prepareStatement(insertSql, Statement.RETURN_GENERATED_KEYS)) {
          insStmt.setLong(1, conversationId);
          insStmt.setLong(2, actor.id());
          insStmt.setLong(3, nextSeq);
          insStmt.setString(4, clientMessageId);
          insStmt.setString(5, validatedBody);
          insStmt.executeUpdate();
          try (ResultSet keys = insStmt.getGeneratedKeys()) {
            if (!keys.next()) {
              throw new SQLException("Inserting message failed; no generated ID returned.");
            }
            messageId = keys.getLong(1);
          }
        }

        if (hook != null) {
          hook.afterMessageInsert(conn, messageId);
        }

        Timestamp msgCreatedTs;
        try (PreparedStatement tsStmt = conn.prepareStatement("SELECT created_at FROM messages WHERE id = ? LIMIT 1")) {
          tsStmt.setLong(1, messageId);
          try (ResultSet rs = tsStmt.executeQuery()) {
            if (!rs.next()) {
              throw new SQLException("Inserted message could not be loaded.");
            }
            msgCreatedTs = rs.getTimestamp("created_at");
          }
        }

        String preview = MessagingValidator.buildPreview(validatedBody);
        boolean senderIsBuyer = actor.id() == lockedConv.buyerId();
        String updateConvSql = senderIsBuyer
            ? """
              UPDATE conversations
              SET next_message_seq = ?,
                  last_message_id = ?,
                  last_message_seq = ?,
                  last_message_sender_id = ?,
                  last_message_preview = ?,
                  last_message_at = ?,
                  last_activity_at = ?,
                  seller_unread_count = seller_unread_count + 1
              WHERE id = ?
              """
            : """
              UPDATE conversations
              SET next_message_seq = ?,
                  last_message_id = ?,
                  last_message_seq = ?,
                  last_message_sender_id = ?,
                  last_message_preview = ?,
                  last_message_at = ?,
                  last_activity_at = ?,
                  buyer_unread_count = buyer_unread_count + 1
              WHERE id = ?
              """;

        try (PreparedStatement updStmt = conn.prepareStatement(updateConvSql)) {
          updStmt.setLong(1, nextSeq);
          updStmt.setLong(2, messageId);
          updStmt.setLong(3, nextSeq);
          updStmt.setLong(4, actor.id());
          updStmt.setString(5, preview);
          updStmt.setTimestamp(6, msgCreatedTs);
          updStmt.setTimestamp(7, msgCreatedTs);
          updStmt.setLong(8, conversationId);
          updStmt.executeUpdate();
        }

        MessageRecord createdMsg = findMessageById(conn, messageId)
            .orElseThrow(() -> new SQLException("Inserted message missing after update."));
        ConversationRecord updatedConv = ConversationDao.findByIdWithConnection(conn, conversationId)
            .orElseThrow();
        conn.commit();
        return new SendMessageOutcome(createdMsg, updatedConv, false);
      } catch (SQLException | RuntimeException ex) {
        ConversationDao.safeRollback(conn, ex);
        throw ex;
      } finally {
        ConversationDao.restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  public MessagesPage listMessages(
      long conversationId,
      long viewerUserId,
      int limit,
      Long beforeSeq,
      Long afterSeq
  ) throws SQLException {
    int safeLimit = Math.min(Math.max(1, limit), MessagingValidator.MAX_MESSAGES_PAGE_SIZE);
    int fetchLimit = safeLimit + 1;

    try (Connection conn = dbManager.openConnection()) {
      ConversationRecord conv = ConversationDao.findByIdWithConnection(conn, conversationId)
          .filter(c -> c.isParticipant(viewerUserId))
          .orElseThrow(() -> new ApiException(
              404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
          ));

      List<MessageRecord> raw = new ArrayList<>();
      boolean isAfterMode = afterSeq != null;

      if (isAfterMode) {
        String sql = """
            SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
                   m.conversation_seq, m.client_message_id, m.body, m.created_at
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.conversation_seq > ?
            ORDER BY m.conversation_seq ASC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, afterSeq);
          stmt.setInt(3, fetchLimit);
          try (ResultSet rs = stmt.executeQuery()) {
            while (rs.next()) {
              raw.add(mapMessageRow(rs));
            }
          }
        }
      } else if (beforeSeq != null) {
        String sql = """
            SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
                   m.conversation_seq, m.client_message_id, m.body, m.created_at
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.conversation_seq < ?
            ORDER BY m.conversation_seq DESC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, beforeSeq);
          stmt.setInt(3, fetchLimit);
          try (ResultSet rs = stmt.executeQuery()) {
            while (rs.next()) {
              raw.add(mapMessageRow(rs));
            }
          }
        }
      } else {
        String sql = """
            SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
                   m.conversation_seq, m.client_message_id, m.body, m.created_at
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ?
            ORDER BY m.conversation_seq DESC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setInt(2, fetchLimit);
          try (ResultSet rs = stmt.executeQuery()) {
            while (rs.next()) {
              raw.add(mapMessageRow(rs));
            }
          }
        }
      }

      boolean hasMore = raw.size() > safeLimit;
      if (hasMore) {
        raw = new ArrayList<>(raw.subList(0, safeLimit));
      }
      if (!isAfterMode) {
        Collections.reverse(raw);
      }

      List<MessageRecord> hydrated = hydrateReactions(conn, raw, viewerUserId);
      String nextCursor;
      if (isAfterMode) {
        nextCursor = hydrated.isEmpty()
            ? String.valueOf(afterSeq)
            : String.valueOf(hydrated.get(hydrated.size() - 1).conversationSeq());
      } else {
        nextCursor = (hasMore && !hydrated.isEmpty())
            ? String.valueOf(hydrated.get(0).conversationSeq())
            : null;
      }

      long latestSeq = conv.lastMessageSeq();
      return new MessagesPage(hydrated, conv, hasMore, nextCursor, latestSeq);
    }
  }

  public ToggleReactionOutcome toggleReaction(
      long conversationId,
      long messageId,
      AuthUser actor,
      String emoji,
      String action
  ) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");

    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = ConversationDao.enterReadCommittedTx(conn);
      try {
        ConversationDao.requireActiveVerifiedUser(conn, actor.id());

        ConversationRecord conv = ConversationDao.findByIdWithConnection(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        MessageRecord msg = findMessageById(conn, messageId)
            .filter(m -> m.conversationId() == conversationId)
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "MESSAGE_NOT_FOUND", "Message not found in this conversation."
            ));

        if (conv.listingDeletedAt() != null) {
          throw ApiException.conflict(
              "LISTING_REMOVED",
              "Reactions cannot be modified on conversations for removed listings."
          );
        }

        if ("set".equals(action) || "add".equals(action)) {
          upsertReactionRow(conn, messageId, actor.id(), emoji);
        } else if ("remove".equals(action)) {
          deleteReactionRow(conn, messageId, actor.id(), emoji);
        } else {
          // Lock the parent message row first so concurrent toggles never deadlock on missing reaction gap locks
          try (PreparedStatement lockStmt = conn.prepareStatement("SELECT id FROM messages WHERE id = ? FOR UPDATE")) {
            lockStmt.setLong(1, messageId);
            try (ResultSet ignored = lockStmt.executeQuery()) {
              // Parent lock acquired
            }
          }
          String existingEmoji = null;
          String checkSql = "SELECT emoji FROM message_reactions WHERE message_id = ? AND user_id = ? LIMIT 1";
          try (PreparedStatement stmt = conn.prepareStatement(checkSql)) {
            stmt.setLong(1, messageId);
            stmt.setLong(2, actor.id());
            try (ResultSet rs = stmt.executeQuery()) {
              if (rs.next()) {
                existingEmoji = rs.getString("emoji");
              }
            }
          }
          if (emoji.equals(existingEmoji)) {
            deleteReactionRow(conn, messageId, actor.id(), emoji);
          } else {
            upsertReactionRow(conn, messageId, actor.id(), emoji);
          }
        }

        MessageRecord hydrated = hydrateReactions(conn, List.of(msg), actor.id()).get(0);
        conn.commit();
        return new ToggleReactionOutcome(hydrated, conv);
      } catch (SQLException | RuntimeException ex) {
        ConversationDao.safeRollback(conn, ex);
        throw ex;
      } finally {
        ConversationDao.restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  private static void upsertReactionRow(Connection conn, long messageId, long userId, String emoji)
      throws SQLException {
    String upsertSql = """
        INSERT INTO message_reactions (message_id, user_id, emoji)
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE
          created_at = IF(emoji = VALUES(emoji), created_at, CURRENT_TIMESTAMP(3)),
          emoji = VALUES(emoji)
        """;
    try (PreparedStatement stmt = conn.prepareStatement(upsertSql)) {
      stmt.setLong(1, messageId);
      stmt.setLong(2, userId);
      stmt.setString(3, emoji);
      stmt.executeUpdate();
    }
  }

  private static void deleteReactionRow(Connection conn, long messageId, long userId, String emoji)
      throws SQLException {
    String delSql = "DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?";
    try (PreparedStatement stmt = conn.prepareStatement(delSql)) {
      stmt.setLong(1, messageId);
      stmt.setLong(2, userId);
      stmt.setString(3, emoji);
      stmt.executeUpdate();
    }
  }

  private static Optional<MessageRecord> findByIdempotencyKey(
      Connection conn,
      long conversationId,
      long senderId,
      String clientMessageId
  ) throws SQLException {
    String sql = """
        SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
               m.conversation_seq, m.client_message_id, m.body, m.created_at
        FROM messages m
        INNER JOIN users u ON u.id = m.sender_id
        WHERE m.conversation_id = ? AND m.sender_id = ? AND m.client_message_id = ?
        LIMIT 1
        FOR UPDATE
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, conversationId);
      stmt.setLong(2, senderId);
      stmt.setString(3, clientMessageId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapMessageRow(rs)) : Optional.empty();
      }
    }
  }

  private static Optional<MessageRecord> findMessageById(Connection conn, long messageId) throws SQLException {
    String sql = """
        SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
               m.conversation_seq, m.client_message_id, m.body, m.created_at
        FROM messages m
        INNER JOIN users u ON u.id = m.sender_id
        WHERE m.id = ?
        LIMIT 1
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, messageId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapMessageRow(rs)) : Optional.empty();
      }
    }
  }

  private static List<MessageRecord> hydrateReactions(
      Connection conn,
      List<MessageRecord> rows,
      long viewerUserId
  ) throws SQLException {
    if (rows.isEmpty()) {
      return List.of();
    }
    List<Long> messageIds = rows.stream().map(MessageRecord::id).toList();
    String placeholders = String.join(", ", Collections.nCopies(messageIds.size(), "?"));
    String sql = """
        SELECT message_id, user_id, emoji
        FROM message_reactions
        WHERE message_id IN (%s)
        ORDER BY message_id ASC, created_at ASC, user_id ASC
        """.formatted(placeholders);

    Map<Long, Set<String>> allEmojisByMsg = new LinkedHashMap<>();
    Map<Long, Set<String>> myEmojisByMsg = new LinkedHashMap<>();
    Map<Long, Map<String, Integer>> countsByMsg = new LinkedHashMap<>();

    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      for (int i = 0; i < messageIds.size(); i++) {
        stmt.setLong(i + 1, messageIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          long msgId = rs.getLong("message_id");
          long uid = rs.getLong("user_id");
          String emoji = rs.getString("emoji");

          allEmojisByMsg.computeIfAbsent(msgId, ignored -> new LinkedHashSet<>()).add(emoji);
          if (uid == viewerUserId) {
            myEmojisByMsg.computeIfAbsent(msgId, ignored -> new LinkedHashSet<>()).add(emoji);
          }
          Map<String, Integer> counts = countsByMsg.computeIfAbsent(msgId, ignored -> new LinkedHashMap<>());
          counts.put(emoji, counts.getOrDefault(emoji, 0) + 1);
        }
      }
    }

    List<MessageRecord> hydrated = new ArrayList<>(rows.size());
    for (MessageRecord row : rows) {
      long id = row.id();
      List<String> allList = allEmojisByMsg.containsKey(id)
          ? List.copyOf(allEmojisByMsg.get(id))
          : List.of();
      List<String> myList = myEmojisByMsg.containsKey(id)
          ? List.copyOf(myEmojisByMsg.get(id))
          : List.of();
      Map<String, Integer> counts = countsByMsg.getOrDefault(id, Map.of());
      hydrated.add(row.withReactions(allList, myList, counts));
    }
    return hydrated;
  }

  private static MessageRecord mapMessageRow(ResultSet rs) throws SQLException {
    return new MessageRecord(
        rs.getLong("id"),
        rs.getLong("conversation_id"),
        rs.getLong("sender_id"),
        rs.getString("sender_name"),
        rs.getLong("conversation_seq"),
        rs.getString("client_message_id"),
        rs.getString("body"),
        ConversationDao.toInstant(rs.getTimestamp("created_at")),
        List.of(),
        List.of(),
        Map.of()
    );
  }
}
