package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.CsrfGuard;
import com.unimart.auth.RateLimiter;
import com.unimart.config.AuthSettings;
import com.unimart.dao.ConversationDao.ConversationsPage;
import com.unimart.dao.ConversationDao.StartConversationOutcome;
import com.unimart.dao.ConversationDao.UnreadSummary;
import com.unimart.dao.MessageDao.DeleteMessageOutcome;
import com.unimart.dao.MessageDao.EditMessageOutcome;
import com.unimart.dao.MessageDao.MessagesPage;
import com.unimart.dao.MessageDao.SendMessageOutcome;
import com.unimart.dao.MessageDao.ToggleReactionOutcome;
import com.unimart.marketplace.ListingValidator;
import com.unimart.messaging.MessagingService;
import com.unimart.messaging.MessagingValidator;
import com.unimart.model.AuthSession;
import com.unimart.model.ConversationRecord;

import java.io.IOException;
import java.math.BigDecimal;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Authenticated HTTP handlers for UniMart M5 native persistent buyer-seller messaging APIs.
 * Exact routes (such as /api/conversations/unread-count) are resolved prior to /{id} patterns by ApiRouter.
 */
public class MessagingHandlers {
  private static final int CREATE_CONVERSATION_LIMIT = 30;
  private static final int SEND_MESSAGE_LIMIT = 30;
  private static final int READ_RECEIPT_LIMIT = 120;
  private static final int REACTION_LIMIT = 60;
  private static final long WINDOW_SECONDS = 60L;

  private final MessagingService messagingService;
  private final AuthGuard authGuard;
  private final AuthSettings authSettings;
  private final RateLimiter rateLimiter;

  public MessagingHandlers(
      MessagingService messagingService,
      AuthGuard authGuard,
      AuthSettings authSettings,
      RateLimiter rateLimiter
  ) {
    this.messagingService = Objects.requireNonNull(messagingService);
    this.authGuard = Objects.requireNonNull(authGuard);
    this.authSettings = Objects.requireNonNull(authSettings);
    this.rateLimiter = Objects.requireNonNull(rateLimiter);
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/conversations/unread-count", this::handleGetUnreadCount);
    router.register("GET", "/api/conversations", this::handleListConversations);
    router.register("POST", "/api/conversations", this::handleCreateOrGetConversation);
    router.register("GET", "/api/conversations/{id}", this::handleGetConversation);
    router.register("GET", "/api/conversations/{id}/messages", this::handleListMessages);
    router.register("POST", "/api/conversations/{id}/messages", this::handleSendMessage);
    router.register("PATCH", "/api/conversations/{id}/messages/{messageId}", this::handleEditMessage);
    router.register("DELETE", "/api/conversations/{id}/messages/{messageId}", this::handleDeleteMessage);
    router.register("POST", "/api/conversations/{id}/read", this::handleMarkAsRead);
    router.register("POST", "/api/conversations/{id}/clear", this::handleClearConversation);
    router.register("PATCH", "/api/conversations/{id}/archive", this::handleSetArchived);
    router.register("POST", "/api/conversations/{id}/messages/{messageId}/reactions", this::handleToggleReaction);
  }

  private static final class CreateConversationBody {
    Object listingId;
    Object listing_id;
    Object buyerId;
    Object buyer_id;
    Object sellerId;
    Object seller_id;
    Object senderId;
    Object sender_id;
    Object recipientId;
    Object recipient_id;
  }

  private static final class SendMessageBody {
    String body;
    String clientMessageId;
    String client_message_id;
    String type;
    Object replyToMessageId;
    Object reply_to_message_id;
    Object senderId;
    Object sender_id;
    Object conversationId;
    Object conversation_id;
  }

  private static final class EditMessageBody {
    String body;
    Object expectedMutationRev;
  }

  private static final class ArchiveBody {
    Boolean archived;
  }

  private static final class MarkReadBody {
    Object lastReadSeq;
    Object last_read_seq;
  }

  private static final class ToggleReactionBody {
    String emoji;
    String action;
  }

  private void handleGetUnreadCount(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    UnreadSummary summary = messagingService.getUnreadSummary(session.user());
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("totalUnreadMessages", summary.totalUnreadMessages());
    body.put("unreadTotal", summary.totalUnreadMessages());
    body.put("unreadConversationsCount", summary.unreadConversationsCount());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleListConversations(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    Map<String, String> query = ListingHandlers.parseQueryParams(exchange.getRequestURI().getRawQuery());

    int page = parsePositiveIntOrDefault(
        query.get("page"), 1, "INVALID_PAGINATION", "page must be a positive integer."
    );
    String rawSize = query.containsKey("pageSize") ? query.get("pageSize") : query.get("limit");
    int pageSize = Math.min(
        parsePositiveIntOrDefault(
            rawSize,
            MessagingValidator.DEFAULT_CONVERSATIONS_PAGE_SIZE,
            "INVALID_PAGINATION",
            "pageSize must be a positive integer."
        ),
        MessagingValidator.MAX_CONVERSATIONS_PAGE_SIZE
    );

    String scope = query.get("scope");
    String q = query.get("q");
    ConversationsPage result = messagingService.listConversations(session.user(), page, pageSize, scope, q);
    long viewerId = session.user().id();

    Map<String, Object> pagination = new LinkedHashMap<>();
    pagination.put("page", result.page());
    pagination.put("pageSize", result.pageSize());
    pagination.put("total", result.total());
    pagination.put("totalPages", result.totalPages());

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("items", result.items().stream().map(c -> c.toResponseMap(viewerId)).toList());
    body.put("pagination", pagination);
    body.put("archivedCount", result.archivedCount());
    body.put("archivedUnreadCount", result.archivedUnreadCount());
    body.put("searchTruncated", false);
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleCreateOrGetConversation(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit("msg:conv:create:" + session.user().id(), CREATE_CONVERSATION_LIMIT,
        "Too many conversation requests. Please wait before trying again.");

    CreateConversationBody req = JsonUtil.readJsonObject(exchange, CreateConversationBody.class);
    if (req.buyerId != null || req.buyer_id != null
        || req.sellerId != null || req.seller_id != null
        || req.senderId != null || req.sender_id != null
        || req.recipientId != null || req.recipient_id != null) {
      throw ApiException.badRequest(
          "PARTICIPANT_INJECTION_FORBIDDEN",
          "Participant identities cannot be supplied by the client."
      );
    }

    Object rawListingId = req.listingId != null ? req.listingId : req.listing_id;
    long listingId = parsePositiveJsonId(rawListingId, "INVALID_LISTING_ID", "listingId must be a positive integer.");

    StartConversationOutcome outcome = messagingService.startOrGetConversation(listingId, session.user());
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("conversation", outcome.conversation().toResponseMap(session.user().id()));
    body.put("created", outcome.created());
    JsonUtil.sendJson(exchange, outcome.created() ? 201 : 200, body);
  }

  private void handleGetConversation(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );
    ConversationRecord conv = messagingService.getConversation(conversationId, session.user());
    JsonUtil.sendJson(exchange, 200, Map.of("conversation", conv.toResponseMap(session.user().id())));
  }

  private void handleListMessages(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );

    Map<String, String> query = ListingHandlers.parseQueryParams(exchange.getRequestURI().getRawQuery());
    int limit = Math.min(
        parsePositiveIntOrDefault(
            query.get("limit"),
            MessagingValidator.DEFAULT_MESSAGES_PAGE_SIZE,
            "INVALID_PAGINATION",
            "limit must be a positive integer."
        ),
        MessagingValidator.MAX_MESSAGES_PAGE_SIZE
    );
    Long beforeSeq = parseOptionalLongQuery(query.get("beforeSeq"), 1L, "beforeSeq");
    Long afterSeq = parseOptionalLongQuery(query.get("afterSeq"), 0L, "afterSeq");
    Long afterMutationRev = parseOptionalLongQuery(query.get("afterMutationRev"), 0L, "afterMutationRev");

    MessagesPage page = messagingService.listMessages(
        conversationId, session.user(), limit, beforeSeq, afterSeq, afterMutationRev
    );
    long viewerId = session.user().id();
    long otherLastReadSeq = page.conversation().otherParticipantLastReadSeq(viewerId);

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("conversationId", conversationId);
    body.put("items", page.items().stream().map(m -> m.toResponseMap(viewerId, otherLastReadSeq)).toList());
    body.put("hasMore", page.hasMore());
    body.put("nextCursor", page.nextCursor());
    body.put("latestSeq", page.latestSeq());
    body.put("latestMutationRev", page.latestMutationRev());
    body.put("clearedThroughSeq", page.clearedThroughSeq());
    body.put("hiddenMessageIds", page.hiddenMessageIds());
    body.put("myLastReadSeq", page.conversation().myLastReadSeq(viewerId));
    body.put("otherParticipantLastReadSeq", otherLastReadSeq);
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleSendMessage(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit("msg:send:" + session.user().id(), SEND_MESSAGE_LIMIT,
        "You are sending messages too quickly. Please wait a moment and try again.");

    long conversationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );

    SendMessageBody req = JsonUtil.readJsonObject(exchange, SendMessageBody.class);
    if (req.senderId != null || req.sender_id != null
        || req.conversationId != null || req.conversation_id != null) {
      throw ApiException.badRequest(
          "SENDER_INJECTION_FORBIDDEN",
          "Sender and conversation identities cannot be supplied in the message body."
      );
    }

    String clientMessageId = req.clientMessageId != null ? req.clientMessageId : req.client_message_id;
    Object rawReplyId = req.replyToMessageId != null ? req.replyToMessageId : req.reply_to_message_id;
    Long replyToMessageId = parseOptionalNonNegativeJsonLong(
        rawReplyId, "INVALID_REPLY_TARGET", "replyToMessageId must be a valid message ID."
    );
    if (replyToMessageId != null && replyToMessageId < 1L) {
      throw ApiException.badRequest("INVALID_REPLY_TARGET", "replyToMessageId must be a positive integer.");
    }
    SendMessageOutcome outcome = messagingService.sendMessage(
        conversationId,
        session.user(),
        clientMessageId,
        req.body,
        req.type,
        replyToMessageId,
        null
    );

    long viewerId = session.user().id();
    long otherLastReadSeq = outcome.conversation().otherParticipantLastReadSeq(viewerId);

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("message", outcome.message().toResponseMap(viewerId, otherLastReadSeq));
    body.put("conversation", outcome.conversation().toResponseMap(viewerId));
    body.put("idempotentReplay", outcome.idempotentReplay());
    JsonUtil.sendJson(exchange, outcome.idempotentReplay() ? 200 : 201, body);
  }

  private void handleMarkAsRead(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit("msg:read:" + session.user().id(), READ_RECEIPT_LIMIT,
        "Too many read receipt updates. Please wait briefly.");

    long conversationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );

    MarkReadBody req = JsonUtil.readJsonObject(exchange, MarkReadBody.class, 4096);
    Object rawSeq = req.lastReadSeq != null ? req.lastReadSeq : req.last_read_seq;
    Long lastReadSeq = parseOptionalNonNegativeJsonLong(rawSeq, "INVALID_READ_CURSOR", "lastReadSeq must be a non-negative integer.");

    ConversationRecord updated = messagingService.markAsRead(conversationId, session.user(), lastReadSeq);
    UnreadSummary unreadSummary = messagingService.getUnreadSummary(session.user());

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("conversation", updated.toResponseMap(session.user().id()));
    body.put("myLastReadSeq", updated.myLastReadSeq(session.user().id()));
    body.put("unreadCount", updated.unreadCountFor(session.user().id()));
    body.put("totalUnreadMessages", unreadSummary.totalUnreadMessages());
    body.put("unreadConversationsCount", unreadSummary.unreadConversationsCount());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleToggleReaction(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit("msg:react:" + session.user().id(), REACTION_LIMIT,
        "Too many reaction updates. Please wait briefly.");

    Map<String, String> params = ApiRouter.pathParams(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        params.get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );
    long messageId = ListingValidator.parsePositiveId(
        params.get("messageId"),
        "INVALID_MESSAGE_ID",
        "Message ID must be a positive integer."
    );

    ToggleReactionBody req = JsonUtil.readJsonObject(exchange, ToggleReactionBody.class, 4096);
    ToggleReactionOutcome outcome = messagingService.toggleReaction(
        conversationId,
        messageId,
        session.user(),
        req.emoji,
        req.action
    );

    long viewerId = session.user().id();
    long otherLastReadSeq = outcome.conversation().otherParticipantLastReadSeq(viewerId);

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("message", outcome.message().toResponseMap(viewerId, otherLastReadSeq));
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleEditMessage(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit("msg:edit:" + session.user().id(), REACTION_LIMIT,
        "Too many edit requests. Please wait a moment and try again.");

    Map<String, String> params = ApiRouter.pathParams(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        params.get("id"), "INVALID_CONVERSATION_ID", "Conversation ID must be a positive integer."
    );
    long messageId = ListingValidator.parsePositiveId(
        params.get("messageId"), "INVALID_MESSAGE_ID", "Message ID must be a positive integer."
    );

    EditMessageBody req = JsonUtil.readJsonObject(exchange, EditMessageBody.class);
    Long expectedMutationRev = parseOptionalNonNegativeJsonLong(
        req.expectedMutationRev, "INVALID_VERSION", "expectedMutationRev must be a non-negative integer."
    );
    EditMessageOutcome outcome = messagingService.editMessage(
        conversationId, messageId, session.user(), req.body, expectedMutationRev
    );

    long viewerId = session.user().id();
    long otherLastReadSeq = outcome.conversation().otherParticipantLastReadSeq(viewerId);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("message", outcome.message().toResponseMap(viewerId, otherLastReadSeq));
    body.put("conversation", outcome.conversation().toResponseMap(viewerId));
    body.put("latestMutationRev", outcome.latestMutationRev());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleDeleteMessage(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyActionMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    enforceRateLimit("msg:delete:" + session.user().id(), REACTION_LIMIT,
        "Too many delete requests. Please wait a moment and try again.");

    Map<String, String> params = ApiRouter.pathParams(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        params.get("id"), "INVALID_CONVERSATION_ID", "Conversation ID must be a positive integer."
    );
    long messageId = ListingValidator.parsePositiveId(
        params.get("messageId"), "INVALID_MESSAGE_ID", "Message ID must be a positive integer."
    );
    Map<String, String> query = ListingHandlers.parseQueryParams(exchange.getRequestURI().getRawQuery());
    DeleteMessageOutcome outcome = messagingService.deleteMessage(
        conversationId, messageId, session.user(), query.get("scope")
    );

    long viewerId = session.user().id();
    long otherLastReadSeq = outcome.conversation().otherParticipantLastReadSeq(viewerId);
    UnreadSummary summary = messagingService.getUnreadSummary(session.user());

    Map<String, Object> body = new LinkedHashMap<>();
    body.put("scope", outcome.scope());
    body.put("deletedMessageId", outcome.deletedMessageId());
    body.put("alreadyHidden", outcome.alreadyHidden());
    if (outcome.message() != null) {
      body.put("message", outcome.message().toResponseMap(viewerId, otherLastReadSeq));
    }
    body.put("conversation", outcome.conversation().toResponseMap(viewerId));
    body.put("latestMutationRev", outcome.latestMutationRev());
    body.put("totalUnreadMessages", summary.totalUnreadMessages());
    body.put("unreadConversationsCount", summary.unreadConversationsCount());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleClearConversation(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );

    ConversationRecord updated = messagingService.clearConversation(conversationId, session.user());
    UnreadSummary summary = messagingService.getUnreadSummary(session.user());
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("clearedThroughSeq", updated.clearedThroughSeq());
    body.put("conversation", updated.toResponseMap(session.user().id()));
    body.put("totalUnreadMessages", summary.totalUnreadMessages());
    body.put("unreadConversationsCount", summary.unreadConversationsCount());
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void handleSetArchived(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyJsonMutation(exchange, authSettings);
    AuthSession session = authGuard.requireVerified(exchange);
    long conversationId = ListingValidator.parsePositiveId(
        ApiRouter.pathParams(exchange).get("id"),
        "INVALID_CONVERSATION_ID",
        "Conversation ID must be a positive integer."
    );

    ArchiveBody req = JsonUtil.readJsonObject(exchange, ArchiveBody.class, 1024);
    if (req.archived == null) {
      throw ApiException.badRequest("INVALID_ARCHIVE_FLAG", "archived boolean is required.");
    }
    ConversationRecord updated = messagingService.setArchived(conversationId, session.user(), req.archived);
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("archived", updated.archived());
    body.put("conversation", updated.toResponseMap(session.user().id()));
    JsonUtil.sendJson(exchange, 200, body);
  }

  private void enforceRateLimit(String key, int maxAttempts, String message) {
    rateLimiter.checkAndConsume(key, maxAttempts, Duration.ofSeconds(WINDOW_SECONDS), message);
  }

  private static int parsePositiveIntOrDefault(String raw, int fallback, String code, String message) {
    if (raw == null || raw.isBlank()) {
      return fallback;
    }
    try {
      int parsed = Integer.parseInt(raw.trim());
      if (parsed < 1) {
        throw ApiException.badRequest(code, message);
      }
      return parsed;
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest(code, message);
    }
  }

  private static Long parseOptionalLongQuery(String raw, long minVal, String fieldName) {
    if (raw == null || raw.isBlank()) {
      return null;
    }
    try {
      long parsed = Long.parseLong(raw.trim());
      if (parsed < minVal) {
        throw ApiException.badRequest("INVALID_CURSOR", fieldName + " must be at least " + minVal + ".");
      }
      return parsed;
    } catch (NumberFormatException ex) {
      throw ApiException.badRequest("INVALID_CURSOR", fieldName + " must be a valid integer.");
    }
  }

  private static long parsePositiveJsonId(Object raw, String code, String message) {
    Long parsed = parseOptionalNonNegativeJsonLong(raw, code, message);
    if (parsed == null || parsed < 1L) {
      throw ApiException.badRequest(code, message);
    }
    return parsed;
  }

  private static Long parseOptionalNonNegativeJsonLong(Object raw, String code, String message) {
    if (raw == null) {
      return null;
    }
    if (raw instanceof Boolean) {
      throw ApiException.badRequest(code, message);
    }
    if (raw instanceof Number num) {
      BigDecimal dec;
      try {
        dec = new BigDecimal(num.toString());
      } catch (NumberFormatException ex) {
        throw ApiException.badRequest(code, message);
      }
      if (dec.stripTrailingZeros().scale() > 0) {
        throw ApiException.badRequest(code, message);
      }
      long val;
      try {
        val = dec.longValueExact();
      } catch (ArithmeticException ex) {
        throw ApiException.badRequest(code, message);
      }
      if (val < 0L) {
        throw ApiException.badRequest(code, message);
      }
      return val;
    }
    if (raw instanceof String s) {
      String trimmed = s.trim();
      if (trimmed.isEmpty()) {
        return null;
      }
      try {
        long val = Long.parseLong(trimmed);
        if (val < 0L) {
          throw ApiException.badRequest(code, message);
        }
        return val;
      } catch (NumberFormatException ex) {
        throw ApiException.badRequest(code, message);
      }
    }
    throw ApiException.badRequest(code, message);
  }
}
