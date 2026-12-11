package com.unimart.messaging;

import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import com.unimart.http.ApiException;
import com.unimart.http.ApiRouter;
import com.unimart.http.JsonUtil;
import com.unimart.model.ConversationRecord;
import com.unimart.model.MessageRecord;
import org.junit.jupiter.api.Test;

import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class MessagingValidatorTest {

  @Test
  void validatesMessageBodyBoundsUnicodeAndPlainTextWithoutTruncation() {
    assertEquals("Hello\nWorld 😊📚", MessagingValidator.validateMessageBody("  Hello\r\nWorld 😊📚  "));
    assertEquals("<script>alert(1)</script>", MessagingValidator.validateMessageBody("<script>alert(1)</script>"));
    assertEquals("a".repeat(1000), MessagingValidator.validateMessageBody("a".repeat(1000)));

    assertThrows(ApiException.class, () -> MessagingValidator.validateMessageBody(null));
    assertThrows(ApiException.class, () -> MessagingValidator.validateMessageBody(""));
    assertThrows(ApiException.class, () -> MessagingValidator.validateMessageBody("   \n\t  "));
    assertThrows(ApiException.class, () -> MessagingValidator.validateMessageBody("hello\0world"));
    ApiException tooLong = assertThrows(ApiException.class,
        () -> MessagingValidator.validateMessageBody("a".repeat(1001)));
    assertEquals(400, tooLong.statusCode());
    assertEquals("MESSAGE_TOO_LONG", tooLong.code());
  }

  @Test
  void validatesClientMessageIdsMessageTypesAndReactions() {
    assertEquals("msg_170000_abc-1", MessagingValidator.validateClientMessageId(" msg_170000_abc-1 "));
    assertThrows(ApiException.class, () -> MessagingValidator.validateClientMessageId(null));
    assertThrows(ApiException.class, () -> MessagingValidator.validateClientMessageId("   "));
    assertThrows(ApiException.class, () -> MessagingValidator.validateClientMessageId("bad id with spaces"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateClientMessageId("x".repeat(65)));

    assertEquals("text", MessagingValidator.validateMessageType(null));
    assertEquals("text", MessagingValidator.validateMessageType("TEXT"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateMessageType("image"));

    assertEquals("❤️", MessagingValidator.validateReactionEmoji("\u2764"));
    assertEquals("👍", MessagingValidator.validateReactionEmoji("👍"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateReactionEmoji("🤡"));

    assertEquals("toggle", MessagingValidator.validateReactionAction(null));
    assertEquals("set", MessagingValidator.validateReactionAction("SET"));
    assertEquals("add", MessagingValidator.validateReactionAction("ADD"));
    assertEquals("remove", MessagingValidator.validateReactionAction("remove"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateReactionAction("replace"));
  }

  @Test
  void buildPreviewTruncatesWithoutSplittingSurrogatePairs() {
    String emojiHeavy = "🔥".repeat(70); // 140 UTF-16 chars
    String preview = MessagingValidator.buildPreview(emojiHeavy);
    assertTrue(preview.endsWith("..."));
    assertTrue(preview.length() <= MessagingValidator.MAX_PREVIEW_LENGTH);
    for (int i = 0; i < preview.length(); i++) {
      if (Character.isHighSurrogate(preview.charAt(i))) {
        assertTrue(i + 1 < preview.length() && Character.isLowSurrogate(preview.charAt(i + 1)),
            "Preview must never leave an unpaired high surrogate");
      }
    }
  }

  @Test
  void conversationAndMessageDtosProtectPrivacyAndReceiptSemantics() {
    Instant now = Instant.parse("2026-12-09T12:00:00Z");
    ConversationRecord soldConv = new ConversationRecord(
        10L, 42L, 100L, 200L, 2L, 502L, 2L, 100L, "Is it available?", now, now,
        0L, null, 0, 1L, now, 1, now, now,
        "Buyer One", "CSE", "active",
        "Seller Two", "ECE", "active",
        "Graphing Calculator", "lab-engineering-gear", "calculators", "Like New",
        new BigDecimal("1800.00"), new BigDecimal("3500.00"), "Library Entrance",
        "sold", null, null, 77L, true
    );

    Map<String, Object> buyerView = soldConv.toResponseMap(100L);
    @SuppressWarnings("unchecked")
    Map<String, Object> buyerListing = (Map<String, Object>) buyerView.get("listing");
    assertEquals("sold", buyerListing.get("status"));
    assertNull(buyerListing.get("image"), "Sold listing photo URL must not be exposed to non-owner buyer");
    assertFalse((Boolean) buyerListing.get("canViewDetails"));
    assertTrue((Boolean) buyerView.get("canSendMessages"));

    Map<String, Object> sellerView = soldConv.toResponseMap(200L);
    @SuppressWarnings("unchecked")
    Map<String, Object> sellerListing = (Map<String, Object>) sellerView.get("listing");
    assertEquals("/api/listings/42/photos/77", sellerListing.get("image"));
    assertTrue((Boolean) sellerListing.get("canViewDetails"));

    ConversationRecord removedConv = new ConversationRecord(
        11L, 43L, 100L, 200L, 1L, 503L, 1L, 100L, "Hello", now, now,
        0L, null, 0, 0L, null, 1, now, now,
        "Buyer One", "CSE", "active",
        "Seller Two", "ECE", "active",
        "Restricted Title", "books-notes", null, "Good",
        new BigDecimal("250.00"), null, "Library Entrance",
        "approved", now, "Policy violation", 78L, true
    );
    Map<String, Object> removedBuyerView = removedConv.toResponseMap(100L);
    @SuppressWarnings("unchecked")
    Map<String, Object> removedListing = (Map<String, Object>) removedBuyerView.get("listing");
    assertEquals("Removed Listing", removedListing.get("title"));
    assertTrue((Boolean) removedListing.get("removed"));
    assertFalse((Boolean) removedBuyerView.get("canSendMessages"));

    MessageRecord msg1 = new MessageRecord(501L, 10L, 100L, "Buyer One", 1L, "c1", "Hi", now, List.of("👍"), List.of(), Map.of("👍", 1));
    MessageRecord msg2 = new MessageRecord(502L, 10L, 100L, "Buyer One", 2L, "c2", "Ping", now, List.of(), List.of(), Map.of());
    assertEquals("Read", msg1.toResponseMap(100L, 1L).get("readReceipt"));
    assertEquals("Sent", msg2.toResponseMap(100L, 1L).get("readReceipt"));
    assertNull(msg1.toResponseMap(200L, 0L).get("readReceipt"), "Incoming messages do not show outgoing readReceipt");
  }

  @Test
  void apiRouterGivesExactUnreadCountPrecedenceOverConversationId() throws Exception {
    ApiRouter router = new ApiRouter();
    router.register("GET", "/api/conversations/unread-count", (HttpExchange ex) ->
        JsonUtil.sendJson(ex, 200, Map.of("route", "unread-count")));
    router.register("GET", "/api/conversations/{id}", (HttpExchange ex) ->
        JsonUtil.sendJson(ex, 200, Map.of("route", "byId", "id", ApiRouter.pathParams(ex).get("id"))));

    var executor = Executors.newFixedThreadPool(2);
    HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/api/", router);
    server.setExecutor(executor);
    server.start();
    try {
      int port = server.getAddress().getPort();
      HttpClient client = HttpClient.newHttpClient();
      HttpResponse<String> unreadRes = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/conversations/unread-count")).GET().build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(200, unreadRes.statusCode());
      assertEquals("unread-count", JsonParser.parseString(unreadRes.body()).getAsJsonObject().get("route").getAsString());

      HttpResponse<String> idRes = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/conversations/42")).GET().build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(200, idRes.statusCode());
      assertEquals("byId", JsonParser.parseString(idRes.body()).getAsJsonObject().get("route").getAsString());
      assertEquals("42", JsonParser.parseString(idRes.body()).getAsJsonObject().get("id").getAsString());
    } finally {
      server.stop(0);
      executor.shutdownNow();
    }
  }

  @Test
  void f1ValidatorsNormalizeScopesAndRejectInvalidInputs() {
    assertEquals("me", MessagingValidator.validateDeleteScope("me"));
    assertEquals("everyone", MessagingValidator.validateDeleteScope("EVERYONE"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateDeleteScope("all"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateDeleteScope(null));

    assertEquals("active", MessagingValidator.validateInboxScope(null));
    assertEquals("archived", MessagingValidator.validateInboxScope("archived"));
    assertEquals("all", MessagingValidator.validateInboxScope("ALL"));
    assertThrows(ApiException.class, () -> MessagingValidator.validateInboxScope("trash"));

    assertEquals("", MessagingValidator.normalizeSearchQuery(null));
    assertEquals("calculus", MessagingValidator.normalizeSearchQuery("  calculus  "));
    assertEquals(80, MessagingValidator.normalizeSearchQuery("x".repeat(120)).length());
  }
}
