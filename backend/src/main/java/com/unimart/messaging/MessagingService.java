package com.unimart.messaging;

import com.unimart.dao.ConversationDao;
import com.unimart.dao.ConversationDao.ConversationsPage;
import com.unimart.dao.ConversationDao.StartConversationOutcome;
import com.unimart.dao.ConversationDao.UnreadSummary;
import com.unimart.dao.MessageDao;
import com.unimart.dao.MessageDao.MessagesPage;
import com.unimart.dao.MessageDao.SendMessageOutcome;
import com.unimart.dao.MessageDao.SendTransactionHook;
import com.unimart.dao.MessageDao.ToggleReactionOutcome;
import com.unimart.http.ApiException;
import com.unimart.model.AuthUser;
import com.unimart.model.ConversationRecord;

import java.sql.SQLException;
import java.util.Objects;

/**
 * Business logic orchestrator for UniMart M5 native persistent buyer-seller messaging.
 * Coordinates participant authorization, listing lifecycle policy, idempotent message submission,
 * monotonic per-conversation polling cursors, read-state tracking, and message reactions.
 */
public class MessagingService {
  private final ConversationDao conversationDao;
  private final MessageDao messageDao;

  public MessagingService(ConversationDao conversationDao, MessageDao messageDao) {
    this.conversationDao = Objects.requireNonNull(conversationDao, "ConversationDao cannot be null");
    this.messageDao = Objects.requireNonNull(messageDao, "MessageDao cannot be null");
  }

  public StartConversationOutcome startOrGetConversation(long listingId, AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return conversationDao.startOrGetConversation(listingId, actor);
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] Start conversation failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Messaging service is temporarily unavailable.");
    }
  }

  public ConversationsPage listConversations(AuthUser actor, int page, int pageSize) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    int safePage = Math.max(1, page);
    int safeSize = Math.min(Math.max(1, pageSize), MessagingValidator.MAX_CONVERSATIONS_PAGE_SIZE);
    try {
      return conversationDao.listConversationsForUser(actor.id(), safePage, safeSize);
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] List conversations failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Messaging service is temporarily unavailable.");
    }
  }

  public ConversationRecord getConversation(long conversationId, AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return conversationDao.findByIdForParticipant(conversationId, actor.id())
          .orElseThrow(() -> new ApiException(
              404, "Not Found", "CONVERSATION_NOT_FOUND", "Conversation not found."
          ));
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] Get conversation failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Messaging service is temporarily unavailable.");
    }
  }

  public UnreadSummary getUnreadSummary(AuthUser actor) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return conversationDao.getUnreadSummary(actor.id());
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] Unread count query failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Messaging service is temporarily unavailable.");
    }
  }

  public MessagesPage listMessages(
      long conversationId,
      AuthUser actor,
      int limit,
      Long beforeSeq,
      Long afterSeq
  ) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    if (beforeSeq != null && afterSeq != null) {
      throw ApiException.badRequest("INVALID_CURSOR", "Specify either beforeSeq or afterSeq, not both.");
    }
    if (beforeSeq != null && beforeSeq < 1) {
      throw ApiException.badRequest("INVALID_CURSOR", "beforeSeq must be at least 1.");
    }
    if (afterSeq != null && afterSeq < 0) {
      throw ApiException.badRequest("INVALID_CURSOR", "afterSeq must be 0 or greater.");
    }
    int safeLimit = Math.min(Math.max(1, limit), MessagingValidator.MAX_MESSAGES_PAGE_SIZE);
    try {
      return messageDao.listMessages(conversationId, actor.id(), safeLimit, beforeSeq, afterSeq);
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] List messages failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Messaging service is temporarily unavailable.");
    }
  }

  public SendMessageOutcome sendMessage(
      long conversationId,
      AuthUser actor,
      String rawClientMessageId,
      String rawBody,
      String rawType
  ) {
    return sendMessage(conversationId, actor, rawClientMessageId, rawBody, rawType, null);
  }

  public SendMessageOutcome sendMessage(
      long conversationId,
      AuthUser actor,
      String rawClientMessageId,
      String rawBody,
      String rawType,
      SendTransactionHook hook
  ) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    MessagingValidator.validateMessageType(rawType);
    String clientMessageId = MessagingValidator.validateClientMessageId(rawClientMessageId);
    String validatedBody = MessagingValidator.validateMessageBody(rawBody);

    try {
      return messageDao.sendMessage(conversationId, actor, clientMessageId, validatedBody, hook);
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] Send message failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to persist message.");
    }
  }

  public ConversationRecord markAsRead(long conversationId, AuthUser actor, Long lastReadSeq) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    try {
      return conversationDao.markAsRead(conversationId, actor, lastReadSeq);
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] Mark read failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to update read state.");
    }
  }

  public ToggleReactionOutcome toggleReaction(
      long conversationId,
      long messageId,
      AuthUser actor,
      String rawEmoji,
      String rawAction
  ) {
    Objects.requireNonNull(actor, "Authenticated user is required");
    String emoji = MessagingValidator.validateReactionEmoji(rawEmoji);
    String action = MessagingValidator.validateReactionAction(rawAction);
    try {
      return messageDao.toggleReaction(conversationId, messageId, actor, emoji, action);
    } catch (SQLException ex) {
      System.err.println("[MESSAGING] Toggle reaction failed: SQLState=" + ex.getSQLState());
      throw ApiException.serviceUnavailable("DATABASE_UNAVAILABLE", "Failed to update message reaction.");
    }
  }
}
