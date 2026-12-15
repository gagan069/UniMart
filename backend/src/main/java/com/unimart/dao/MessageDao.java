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
      long latestSeq,
      long latestMutationRev,
      long clearedThroughSeq,
      List<Long> hiddenMessageIds
  ) {
    public MessagesPage(
        List<MessageRecord> items,
        ConversationRecord conversation,
        boolean hasMore,
        String nextCursor,
        long latestSeq
    ) {
      this(items, conversation, hasMore, nextCursor, latestSeq, 0L, 0L, List.of());
    }
  }

  public record ToggleReactionOutcome(
      MessageRecord message,
      ConversationRecord conversation
  ) {}

  public record EditMessageOutcome(
      MessageRecord message,
      ConversationRecord conversation,
      long latestMutationRev
  ) {}

  public record DeleteMessageOutcome(
      String scope,
      long deletedMessageId,
      boolean alreadyHidden,
      MessageRecord message,
      ConversationRecord conversation,
      long latestMutationRev
  ) {}

  private static final String MESSAGE_COLUMNS = """
      m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
      m.conversation_seq, m.client_message_id, m.body, m.created_at,
      m.edited_at, m.deleted_for_everyone, m.deleted_at, m.reply_to_message_id, m.mutation_rev
      """;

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
    return sendMessage(conversationId, actor, clientMessageId, validatedBody, null, hook);
  }

  public SendMessageOutcome sendMessage(
      long conversationId,
      AuthUser actor,
      String clientMessageId,
      String validatedBody,
      Long replyToMessageId,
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

        if (replyToMessageId != null) {
          String checkReplySql = "SELECT id FROM messages WHERE id = ? AND conversation_id = ? LIMIT 1";
          try (PreparedStatement checkStmt = conn.prepareStatement(checkReplySql)) {
            checkStmt.setLong(1, replyToMessageId);
            checkStmt.setLong(2, conversationId);
            try (ResultSet rs = checkStmt.executeQuery()) {
              if (!rs.next()) {
                throw ApiException.badRequest("INVALID_REPLY_TARGET", "Reply target message does not exist in this conversation.");
              }
            }
          }
        }

        long nextSeq = lockedConv.nextMessageSeq() + 1L;
        String insertSql = """
            INSERT INTO messages (conversation_id, sender_id, conversation_seq, client_message_id, body, reply_to_message_id)
            VALUES (?, ?, ?, ?, ?, ?)
            """;
        long messageId;
        try (PreparedStatement insStmt = conn.prepareStatement(insertSql, Statement.RETURN_GENERATED_KEYS)) {
          insStmt.setLong(1, conversationId);
          insStmt.setLong(2, actor.id());
          insStmt.setLong(3, nextSeq);
          insStmt.setString(4, clientMessageId);
          insStmt.setString(5, validatedBody);
          if (replyToMessageId != null) {
            insStmt.setLong(6, replyToMessageId);
          } else {
            insStmt.setNull(6, java.sql.Types.BIGINT);
          }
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
        boolean isFirstBuyerMessage = false;
        if (senderIsBuyer) {
          try (PreparedStatement checkBuyerStmt = conn.prepareStatement(
              "SELECT buyer_sent_count FROM conversations WHERE id = ? LIMIT 1")) {
            checkBuyerStmt.setLong(1, conversationId);
            try (ResultSet rs = checkBuyerStmt.executeQuery()) {
              if (rs.next() && rs.getInt("buyer_sent_count") == 0) {
                isFirstBuyerMessage = true;
              }
            }
          }
        }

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
                  last_message_deleted = 0,
                  seller_unread_count = seller_unread_count + 1,
                  buyer_sent_count = buyer_sent_count + 1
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
                  last_message_deleted = 0,
                  buyer_unread_count = buyer_unread_count + 1,
                  seller_sent_count = seller_sent_count + 1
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

        if (isFirstBuyerMessage) {
          try (PreparedStatement enqStmt = conn.prepareStatement(
              "UPDATE listings SET enquiry_count = enquiry_count + 1 WHERE id = ?")) {
            enqStmt.setLong(1, lockedConv.listingId());
            enqStmt.executeUpdate();
          }
        }

        // Auto-unarchive recipient if they had archived this conversation
        String unarchiveRecipientSql = """
            UPDATE conversation_participant_state
            SET archived = 0, archived_at = NULL
            WHERE conversation_id = ? AND user_id = ? AND archived = 1
            """;
        try (PreparedStatement unarchStmt = conn.prepareStatement(unarchiveRecipientSql)) {
          unarchStmt.setLong(1, conversationId);
          unarchStmt.setLong(2, recipientId);
          unarchStmt.executeUpdate();
        }

        MessageRecord createdMsg = hydrateReplyPreviews(
            conn,
            List.of(findMessageById(conn, messageId).orElseThrow(() -> new SQLException("Inserted message missing after update."))),
            actor.id(),
            ConversationDao.loadClearedThroughSeq(conn, conversationId, actor.id())
        ).get(0);
        ConversationRecord updatedConv = ConversationDao.hydrateParticipantState(
            conn,
            actor.id(),
            List.of(ConversationDao.findByIdWithConnection(conn, conversationId).orElseThrow())
        ).get(0);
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
    return listMessages(conversationId, viewerUserId, limit, beforeSeq, afterSeq, null);
  }

  public MessagesPage listMessages(
      long conversationId,
      long viewerUserId,
      int limit,
      Long beforeSeq,
      Long afterSeq,
      Long afterMutationRev
  ) throws SQLException {
    int safeLimit = Math.min(Math.max(1, limit), MessagingValidator.MAX_MESSAGES_PAGE_SIZE);
    int fetchLimit = safeLimit + 1;

    try (Connection conn = dbManager.openConnection()) {
      ConversationRecord baseConv = ConversationDao.findByIdWithConnection(conn, conversationId)
          .filter(c -> c.isParticipant(viewerUserId))
          .orElseThrow(() -> new ApiException(
              404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
          ));
      ConversationRecord conv = ConversationDao.hydrateParticipantState(conn, viewerUserId, List.of(baseConv)).get(0);
      long clearedThroughSeq = conv.clearedThroughSeq();

      List<Long> hiddenMessageIds = new ArrayList<>();
      String hiddenSql = """
          SELECT message_id
          FROM hidden_messages
          WHERE conversation_id = ? AND user_id = ? AND conversation_seq > ?
          """;
      try (PreparedStatement hStmt = conn.prepareStatement(hiddenSql)) {
        hStmt.setLong(1, conversationId);
        hStmt.setLong(2, viewerUserId);
        hStmt.setLong(3, clearedThroughSeq);
        try (ResultSet rs = hStmt.executeQuery()) {
          while (rs.next()) {
            hiddenMessageIds.add(rs.getLong("message_id"));
          }
        }
      }

      List<MessageRecord> raw = new ArrayList<>();
      boolean isAfterMode = afterSeq != null;
      boolean isMutationMode = afterMutationRev != null;

      String visibleClause = """
          AND m.conversation_seq > ?
          AND NOT EXISTS (
            SELECT 1 FROM hidden_messages hm
            WHERE hm.conversation_id = m.conversation_id
              AND hm.user_id = ?
              AND hm.message_id = m.id
          )
          """;

      if (isMutationMode) {
        String sql = "SELECT " + MESSAGE_COLUMNS + """
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.mutation_rev > ?
            """ + visibleClause + """
            ORDER BY m.mutation_rev ASC, m.conversation_seq ASC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, afterMutationRev);
          stmt.setLong(3, clearedThroughSeq);
          stmt.setLong(4, viewerUserId);
          stmt.setInt(5, fetchLimit);
          try (ResultSet rs = stmt.executeQuery()) {
            while (rs.next()) {
              raw.add(mapMessageRow(rs));
            }
          }
        }
      } else if (isAfterMode) {
        String sql = "SELECT " + MESSAGE_COLUMNS + """
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.conversation_seq > ?
            """ + visibleClause + """
            ORDER BY m.conversation_seq ASC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, afterSeq);
          stmt.setLong(3, clearedThroughSeq);
          stmt.setLong(4, viewerUserId);
          stmt.setInt(5, fetchLimit);
          try (ResultSet rs = stmt.executeQuery()) {
            while (rs.next()) {
              raw.add(mapMessageRow(rs));
            }
          }
        }
      } else if (beforeSeq != null) {
        String sql = "SELECT " + MESSAGE_COLUMNS + """
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ? AND m.conversation_seq < ?
            """ + visibleClause + """
            ORDER BY m.conversation_seq DESC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, beforeSeq);
          stmt.setLong(3, clearedThroughSeq);
          stmt.setLong(4, viewerUserId);
          stmt.setInt(5, fetchLimit);
          try (ResultSet rs = stmt.executeQuery()) {
            while (rs.next()) {
              raw.add(mapMessageRow(rs));
            }
          }
        }
      } else {
        String sql = "SELECT " + MESSAGE_COLUMNS + """
            FROM messages m
            INNER JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = ?
            """ + visibleClause + """
            ORDER BY m.conversation_seq DESC
            LIMIT ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(sql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, clearedThroughSeq);
          stmt.setLong(3, viewerUserId);
          stmt.setInt(4, fetchLimit);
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
      if (!isAfterMode && !isMutationMode) {
        Collections.reverse(raw);
      }

      List<MessageRecord> hydrated = hydrateReplyPreviews(
          conn,
          hydrateReactions(conn, raw, viewerUserId),
          viewerUserId,
          clearedThroughSeq
      );
      String nextCursor;
      if (isMutationMode) {
        nextCursor = hydrated.isEmpty()
            ? String.valueOf(afterMutationRev)
            : String.valueOf(hydrated.get(hydrated.size() - 1).mutationRev());
      } else if (isAfterMode) {
        nextCursor = hydrated.isEmpty()
            ? String.valueOf(afterSeq)
            : String.valueOf(hydrated.get(hydrated.size() - 1).conversationSeq());
      } else {
        nextCursor = (hasMore && !hydrated.isEmpty())
            ? String.valueOf(hydrated.get(0).conversationSeq())
            : null;
      }

      long latestSeq = conv.lastMessageSeq();
      return new MessagesPage(
          hydrated,
          conv,
          hasMore,
          nextCursor,
          latestSeq,
          conv.lastMutationRev(),
          clearedThroughSeq,
          hiddenMessageIds
      );
    }
  }

  public EditMessageOutcome editMessage(
      long conversationId,
      long messageId,
      AuthUser actor,
      String validatedBody,
      Long expectedMutationRev
  ) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = ConversationDao.enterReadCommittedTx(conn);
      try {
        ConversationDao.requireActiveVerifiedUser(conn, actor.id());
        ConversationRecord lockedConv = ConversationDao.findByIdForUpdate(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        if (lockedConv.listingDeletedAt() != null) {
          throw ApiException.conflict("LISTING_REMOVED", "Messages cannot be edited on removed listings.");
        }

        MessageRecord msg = findMessageByIdForUpdate(conn, messageId)
            .filter(m -> m.conversationId() == conversationId)
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "MESSAGE_NOT_FOUND", "Message not found in this conversation."
            ));
        if (msg.senderId() != actor.id()) {
          throw ApiException.forbidden("FORBIDDEN", "You can only edit your own messages.");
        }
        if (msg.deletedForEveryone()) {
          throw ApiException.conflict("MESSAGE_DELETED", "Deleted messages cannot be edited.");
        }
        if (expectedMutationRev != null && msg.mutationRev() != expectedMutationRev) {
          throw ApiException.conflict("STALE_MESSAGE_VERSION", "This message was updated elsewhere. Please refresh.");
        }

        long nextMutRev = lockedConv.lastMutationRev() + 1L;
        String updMsgSql = """
            UPDATE messages
            SET body = ?, edited_at = CURRENT_TIMESTAMP(3), mutation_rev = ?
            WHERE id = ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(updMsgSql)) {
          stmt.setString(1, validatedBody);
          stmt.setLong(2, nextMutRev);
          stmt.setLong(3, messageId);
          stmt.executeUpdate();
        }

        boolean isLast = lockedConv.lastMessageId() != null && lockedConv.lastMessageId() == messageId;
        String updConvSql = isLast
            ? "UPDATE conversations SET last_mutation_rev = ?, last_message_preview = ? WHERE id = ?"
            : "UPDATE conversations SET last_mutation_rev = ? WHERE id = ?";
        try (PreparedStatement stmt = conn.prepareStatement(updConvSql)) {
          stmt.setLong(1, nextMutRev);
          if (isLast) {
            stmt.setString(2, MessagingValidator.buildPreview(validatedBody));
            stmt.setLong(3, conversationId);
          } else {
            stmt.setLong(2, conversationId);
          }
          stmt.executeUpdate();
        }

        long clearedSeq = ConversationDao.loadClearedThroughSeq(conn, conversationId, actor.id());
        MessageRecord updatedMsg = hydrateReplyPreviews(
            conn,
            hydrateReactions(conn, List.of(findMessageById(conn, messageId).orElseThrow()), actor.id()),
            actor.id(),
            clearedSeq
        ).get(0);
        ConversationRecord updatedConv = ConversationDao.hydrateParticipantState(
            conn,
            actor.id(),
            List.of(ConversationDao.findByIdWithConnection(conn, conversationId).orElseThrow())
        ).get(0);
        conn.commit();
        return new EditMessageOutcome(updatedMsg, updatedConv, nextMutRev);
      } catch (SQLException | RuntimeException ex) {
        ConversationDao.safeRollback(conn, ex);
        throw ex;
      } finally {
        ConversationDao.restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  public DeleteMessageOutcome deleteMessageForMe(
      long conversationId,
      long messageId,
      AuthUser actor
  ) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = ConversationDao.enterReadCommittedTx(conn);
      try {
        ConversationDao.requireActiveVerifiedUser(conn, actor.id());
        ConversationRecord lockedConv = ConversationDao.findByIdForUpdate(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        MessageRecord msg = findMessageById(conn, messageId)
            .filter(m -> m.conversationId() == conversationId)
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "MESSAGE_NOT_FOUND", "Message not found in this conversation."
            ));

        String insSql = """
            INSERT IGNORE INTO hidden_messages (conversation_id, user_id, message_id, conversation_seq)
            VALUES (?, ?, ?, ?)
            """;
        boolean alreadyHidden;
        try (PreparedStatement stmt = conn.prepareStatement(insSql)) {
          stmt.setLong(1, conversationId);
          stmt.setLong(2, actor.id());
          stmt.setLong(3, messageId);
          stmt.setLong(4, msg.conversationSeq());
          alreadyHidden = stmt.executeUpdate() == 0;
        }

        // Recompute unread count for requester so hiding an unread message clears its unread count accurately
        int unread = ConversationDao.countUnreadIncoming(
            conn, conversationId, actor.id(), lockedConv.myLastReadSeq(actor.id())
        );
        boolean isBuyer = actor.id() == lockedConv.buyerId();
        String updUnreadSql = isBuyer
            ? "UPDATE conversations SET buyer_unread_count = ? WHERE id = ?"
            : "UPDATE conversations SET seller_unread_count = ? WHERE id = ?";
        try (PreparedStatement stmt = conn.prepareStatement(updUnreadSql)) {
          stmt.setInt(1, unread);
          stmt.setLong(2, conversationId);
          stmt.executeUpdate();
        }

        ConversationRecord updatedConv = ConversationDao.hydrateParticipantState(
            conn,
            actor.id(),
            List.of(ConversationDao.findByIdWithConnection(conn, conversationId).orElseThrow())
        ).get(0);
        conn.commit();
        return new DeleteMessageOutcome("me", messageId, alreadyHidden, null, updatedConv, updatedConv.lastMutationRev());
      } catch (SQLException | RuntimeException ex) {
        ConversationDao.safeRollback(conn, ex);
        throw ex;
      } finally {
        ConversationDao.restoreTx(conn, prevAuto, prevIsolation);
      }
    }
  }

  public DeleteMessageOutcome deleteMessageForEveryone(
      long conversationId,
      long messageId,
      AuthUser actor
  ) throws SQLException {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAuto = conn.getAutoCommit();
      int prevIsolation = ConversationDao.enterReadCommittedTx(conn);
      try {
        ConversationDao.requireActiveVerifiedUser(conn, actor.id());
        ConversationRecord lockedConv = ConversationDao.findByIdForUpdate(conn, conversationId)
            .filter(c -> c.isParticipant(actor.id()))
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
            ));

        MessageRecord msg = findMessageByIdForUpdate(conn, messageId)
            .filter(m -> m.conversationId() == conversationId)
            .orElseThrow(() -> new ApiException(
                404, "Not Found", "MESSAGE_NOT_FOUND", "Message not found in this conversation."
            ));
        if (msg.senderId() != actor.id()) {
          throw ApiException.forbidden("FORBIDDEN", "You can only delete your own messages for everyone.");
        }

        if (msg.deletedForEveryone()) {
          ConversationRecord hydratedConv = ConversationDao.hydrateParticipantState(
              conn, actor.id(), List.of(lockedConv)
          ).get(0);
          conn.commit();
          return new DeleteMessageOutcome("everyone", messageId, false, msg, hydratedConv, lockedConv.lastMutationRev());
        }

        long nextMutRev = lockedConv.lastMutationRev() + 1L;
        String updMsgSql = """
            UPDATE messages
            SET deleted_for_everyone = 1, deleted_at = CURRENT_TIMESTAMP(3), mutation_rev = ?
            WHERE id = ?
            """;
        try (PreparedStatement stmt = conn.prepareStatement(updMsgSql)) {
          stmt.setLong(1, nextMutRev);
          stmt.setLong(2, messageId);
          stmt.executeUpdate();
        }

        try (PreparedStatement delReactStmt = conn.prepareStatement("DELETE FROM message_reactions WHERE message_id = ?")) {
          delReactStmt.setLong(1, messageId);
          delReactStmt.executeUpdate();
        }

        boolean isLast = lockedConv.lastMessageId() != null && lockedConv.lastMessageId() == messageId;
        String updConvSql = isLast
            ? "UPDATE conversations SET last_mutation_rev = ?, last_message_deleted = 1, last_message_preview = 'This message was deleted.' WHERE id = ?"
            : "UPDATE conversations SET last_mutation_rev = ? WHERE id = ?";
        try (PreparedStatement stmt = conn.prepareStatement(updConvSql)) {
          stmt.setLong(1, nextMutRev);
          if (isLast) {
            stmt.setLong(2, conversationId);
          } else {
            stmt.setLong(2, conversationId);
          }
          stmt.executeUpdate();
        }

        MessageRecord updatedMsg = findMessageById(conn, messageId).orElseThrow();
        ConversationRecord updatedConv = ConversationDao.hydrateParticipantState(
            conn,
            actor.id(),
            List.of(ConversationDao.findByIdWithConnection(conn, conversationId).orElseThrow())
        ).get(0);
        conn.commit();
        return new DeleteMessageOutcome("everyone", messageId, false, updatedMsg, updatedConv, nextMutRev);
      } catch (SQLException | RuntimeException ex) {
        ConversationDao.safeRollback(conn, ex);
        throw ex;
      } finally {
        ConversationDao.restoreTx(conn, prevAuto, prevIsolation);
      }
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
        if (msg.deletedForEveryone()) {
          throw ApiException.conflict("MESSAGE_DELETED", "Deleted messages cannot be reacted to.");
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
    String sql = "SELECT " + MESSAGE_COLUMNS + """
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
    String sql = "SELECT " + MESSAGE_COLUMNS + """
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

  private static Optional<MessageRecord> findMessageByIdForUpdate(Connection conn, long messageId) throws SQLException {
    String sql = "SELECT " + MESSAGE_COLUMNS + """
        FROM messages m
        INNER JOIN users u ON u.id = m.sender_id
        WHERE m.id = ?
        LIMIT 1
        FOR UPDATE
        """;
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, messageId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapMessageRow(rs)) : Optional.empty();
      }
    }
  }

  private static List<MessageRecord> hydrateReplyPreviews(
      Connection conn,
      List<MessageRecord> rows,
      long viewerUserId,
      long clearedThroughSeq
  ) throws SQLException {
    if (rows.isEmpty()) {
      return List.of();
    }
    List<Long> replyIds = rows.stream()
        .filter(r -> !r.deletedForEveryone() && r.replyToMessageId() != null)
        .map(MessageRecord::replyToMessageId)
        .distinct()
        .toList();
    if (replyIds.isEmpty()) {
      return rows;
    }

    String placeholders = String.join(", ", Collections.nCopies(replyIds.size(), "?"));
    String sql = """
        SELECT m.id, m.conversation_seq, m.sender_id, u.name AS sender_name,
               m.body, m.deleted_for_everyone,
               EXISTS (
                 SELECT 1 FROM hidden_messages hm
                 WHERE hm.conversation_id = m.conversation_id
                   AND hm.user_id = ?
                   AND hm.message_id = m.id
               ) AS is_hidden
        FROM messages m
        INNER JOIN users u ON u.id = m.sender_id
        WHERE m.id IN (%s)
        """.formatted(placeholders);

    Map<Long, Map<String, Object>> previewById = new LinkedHashMap<>();
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, viewerUserId);
      for (int i = 0; i < replyIds.size(); i++) {
        stmt.setLong(i + 2, replyIds.get(i));
      }
      try (ResultSet rs = stmt.executeQuery()) {
        while (rs.next()) {
          long id = rs.getLong("id");
          long seq = rs.getLong("conversation_seq");
          boolean deleted = rs.getBoolean("deleted_for_everyone");
          boolean hidden = rs.getBoolean("is_hidden") || seq <= clearedThroughSeq;
          Map<String, Object> q = new LinkedHashMap<>();
          q.put("messageId", id);
          q.put("conversationSeq", seq);
          q.put("senderId", rs.getLong("sender_id"));
          q.put("senderName", rs.getString("sender_name"));
          if (deleted) {
            q.put("status", "deleted");
            q.put("preview", "");
          } else if (hidden) {
            q.put("status", "unavailable");
            q.put("preview", "");
          } else {
            q.put("status", "available");
            q.put("preview", MessagingValidator.buildPreview(rs.getString("body")));
          }
          previewById.put(id, q);
        }
      }
    }

    List<MessageRecord> hydrated = new ArrayList<>(rows.size());
    for (MessageRecord row : rows) {
      if (row.deletedForEveryone() || row.replyToMessageId() == null) {
        hydrated.add(row);
        continue;
      }
      Map<String, Object> quote = previewById.get(row.replyToMessageId());
      if (quote == null) {
        Map<String, Object> fallback = new LinkedHashMap<>();
        fallback.put("messageId", row.replyToMessageId());
        fallback.put("status", "unavailable");
        fallback.put("preview", "");
        quote = fallback;
      }
      hydrated.add(row.withReplyTo(quote));
    }
    return hydrated;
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
    long replyVal = rs.getLong("reply_to_message_id");
    Long replyToMessageId = rs.wasNull() ? null : replyVal;
    return new MessageRecord(
        rs.getLong("id"),
        rs.getLong("conversation_id"),
        rs.getLong("sender_id"),
        rs.getString("sender_name"),
        rs.getLong("conversation_seq"),
        rs.getString("client_message_id"),
        rs.getString("body"),
        ConversationDao.toInstant(rs.getTimestamp("created_at")),
        ConversationDao.toInstant(rs.getTimestamp("edited_at")),
        rs.getBoolean("deleted_for_everyone"),
        ConversationDao.toInstant(rs.getTimestamp("deleted_at")),
        replyToMessageId,
        rs.getLong("mutation_rev"),
        null,
        List.of(),
        List.of(),
        Map.of()
    );
  }
}
