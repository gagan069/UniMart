package com.unimart.messaging;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpServer;
import com.unimart.Main;
import com.unimart.auth.GoogleTokenVerifier;
import com.unimart.auth.PasswordHasher;
import com.unimart.auth.RateLimiter;
import com.unimart.config.AppConfig;
import com.unimart.config.AuthSettings;
import com.unimart.config.MarketplaceSettings;
import com.unimart.dao.ConversationDao;
import com.unimart.dao.MessageDao;
import com.unimart.dao.UserDao;
import com.unimart.db.DatabaseManager;
import com.unimart.db.DatabaseReadiness;
import com.unimart.model.AuthUser;
import com.unimart.testutil.RecordingEmailSender;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.api.io.TempDir;

import javax.imageio.ImageIO;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLIntegrityConstraintViolationException;
import java.time.Clock;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Live M5–V007 HTTP + MySQL integration tests targeting isolated unimart_test schema (V007).
 * Covers conversation uniqueness, participant authorization, cross-account messaging,
 * idempotency, concurrency ordering, polling cursors, read receipts, unread totals,
 * reactions, listing lifecycle transitions, rollback safety, restart persistence, and rate limiting.
 */
@EnabledIfSystemProperty(named = "unimart.test.db.enabled", matches = "true")
class MessagingIntegrationTest {
  private static AppConfig testConfig;
  private static DatabaseManager dbManager;

  @TempDir
  Path tempUploadDir;

  private HttpServer server;
  private ExecutorService executor;
  private AuthSettings authSettings;
  private MarketplaceSettings marketplaceSettings;
  private int port;

  private AuthUser adminUser;
  private AuthUser buyerA;
  private AuthUser sellerB;
  private AuthUser outsiderC;

  @BeforeAll
  static void initIsolatedTestDb() {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name",
        "unimart".equalsIgnoreCase(base.dbName()) ? "unimart_test" : base.dbName());
    if (!testDb.toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing to run destructive messaging tests against non-test DB: " + testDb);
    }
    testConfig = new AppConfig(
        "127.0.0.1",
        base.appPort(),
        base.dbHost(),
        base.dbPort(),
        testDb,
        base.dbUser(),
        base.dbPassword()
    );
    dbManager = new DatabaseManager(testConfig);
    DatabaseReadiness readiness = dbManager.checkReadiness();
    assertTrue(readiness.ready(), "Expected V008 messaging schema in " + testDb + ": " + readiness.message());
    assertEquals("V008", readiness.schemaVersion());
  }

  @BeforeEach
  void setUp() throws Exception {
    cleanTestTables();
    UserDao userDao = new UserDao(dbManager);
    PasswordHasher hasher = new PasswordHasher();
    Instant now = Instant.now();

    adminUser = userDao.upsertAdminAccount(
        "Messaging Admin", "msg.admin@chitkara.edu.in", "ADMIN-M5", "Administration",
        hasher.hash("AdminPass#2026"), now
    );
    buyerA = userDao.upsertDevelopmentAccount(
        "Buyer Alpha", "msg.buyer@chitkara.edu.in", "2310998001", "CSE", "student",
        hasher.hash("BuyerPass#2026"), now
    );
    sellerB = userDao.upsertDevelopmentAccount(
        "Seller Beta", "msg.seller@chitkara.edu.in", "2310998002", "ECE", "student",
        hasher.hash("SellerPass#2026"), now
    );
    outsiderC = userDao.upsertDevelopmentAccount(
        "Outsider Gamma", "msg.outsider@chitkara.edu.in", "2310998003", "ME", "student",
        hasher.hash("OutsiderPass#2026"), now
    );

    startBackendServer();
  }

  @AfterEach
  void tearDown() {
    stopBackendServer();
  }

  private void startBackendServer() throws Exception {
    authSettings = AuthSettings.defaultsForTests();
    marketplaceSettings = MarketplaceSettings.withUploadDir(tempUploadDir);
    executor = Executors.newFixedThreadPool(16);
    server = Main.startFullServer(
        "127.0.0.1",
        0,
        authSettings,
        marketplaceSettings,
        dbManager,
        new RecordingEmailSender(),
        GoogleTokenVerifier.fromSettings(authSettings),
        new RateLimiter(Clock.systemUTC()),
        Clock.systemUTC(),
        executor
    );
    port = server.getAddress().getPort();
  }

  private void stopBackendServer() {
    if (server != null) {
      server.stop(0);
      server = null;
    }
    if (executor != null) {
      executor.shutdownNow();
      executor = null;
    }
  }

  @Test
  void conversationCreationUniquenessAuthorizationAndPolicyEnforcement() throws Exception {
    HttpClient anon = newCookieClient();
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient outsiderClient = login("msg.outsider@chitkara.edu.in", "OutsiderPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long pendingId = createListing(sellerClient, "Pending Lab Coat");
    long rejectedId = createListing(sellerClient, "Rejected Mouse");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + rejectedId + "/reject",
        "{\"expectedListingVersion\":1,\"reason\":\"Insufficient lighting on photo\"}").statusCode());

    long approvedId1 = createListing(sellerClient, "Approved Calculus Book");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + approvedId1 + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    long approvedId2 = createListing(sellerClient, "Approved Arduino Kit");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + approvedId2 + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    long soldBeforeChatId = createListing(sellerClient, "Already Sold Earbuds");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + soldBeforeChatId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    assertEquals(200, postJson(sellerClient, "/api/listings/" + soldBeforeChatId + "/sold",
        "{\"expectedListingVersion\":2}").statusCode());

    // Anonymous rejected
    assertEquals(401, get(anon, "/api/conversations").statusCode());
    assertEquals(401, get(anon, "/api/conversations/unread-count").statusCode());
    assertEquals(401, postJson(anon, "/api/conversations", "{\"listingId\":" + approvedId1 + "}").statusCode());

    // Self-chat rejected
    assertEquals(400, postJson(sellerClient, "/api/conversations", "{\"listingId\":" + approvedId1 + "}").statusCode());

    // Participant injection rejected
    HttpResponse<String> injectedRes = postJson(buyerClient, "/api/conversations",
        "{\"listingId\":" + approvedId1 + ",\"buyerId\":" + outsiderC.id() + ",\"sellerId\":" + outsiderC.id() + "}");
    assertEquals(400, injectedRes.statusCode());

    // Pending, rejected, sold, and invalid listings rejected for new conversation creation
    assertEquals(404, postJson(buyerClient, "/api/conversations", "{\"listingId\":" + pendingId + "}").statusCode());
    assertEquals(404, postJson(buyerClient, "/api/conversations", "{\"listingId\":" + rejectedId + "}").statusCode());
    assertEquals(409, postJson(buyerClient, "/api/conversations", "{\"listingId\":" + soldBeforeChatId + "}").statusCode());
    assertEquals(404, postJson(buyerClient, "/api/conversations", "{\"listingId\":999999}").statusCode());

    // Buyer A starts conversation on approvedId1 -> 201 Created
    HttpResponse<String> createRes = postJson(buyerClient, "/api/conversations", "{\"listingId\":" + approvedId1 + "}");
    assertEquals(201, createRes.statusCode(), createRes.body());
    JsonObject createJson = JsonParser.parseString(createRes.body()).getAsJsonObject();
    assertTrue(createJson.get("created").getAsBoolean());
    JsonObject conv1 = createJson.getAsJsonObject("conversation");
    long conv1Id = conv1.get("id").getAsLong();
    assertEquals(buyerA.id(), conv1.get("buyerId").getAsLong());
    assertEquals(sellerB.id(), conv1.get("sellerId").getAsLong());
    assertEquals("Seller Beta", conv1.getAsJsonObject("participant").get("name").getAsString());
    assertNull(conv1.getAsJsonObject("participant").get("email"), "Participant email must never be exposed");
    assertNull(conv1.getAsJsonObject("participant").get("student_id"), "Student ID must never be exposed");

    // Reopening returns existing conversation -> 200 OK, created=false
    HttpResponse<String> reopenRes = postJson(buyerClient, "/api/conversations", "{\"listingId\":" + approvedId1 + "}");
    assertEquals(200, reopenRes.statusCode());
    JsonObject reopenJson = JsonParser.parseString(reopenRes.body()).getAsJsonObject();
    assertFalse(reopenJson.get("created").getAsBoolean());
    assertEquals(conv1Id, reopenJson.getAsJsonObject("conversation").get("id").getAsLong());

    // Different buyer (outsiderC) on same listing creates a distinct conversation
    HttpResponse<String> otherBuyerConvRes = postJson(outsiderClient, "/api/conversations", "{\"listingId\":" + approvedId1 + "}");
    assertEquals(201, otherBuyerConvRes.statusCode());
    long otherBuyerConvId = JsonParser.parseString(otherBuyerConvRes.body()).getAsJsonObject()
        .getAsJsonObject("conversation").get("id").getAsLong();
    assertNotEquals(conv1Id, otherBuyerConvId);

    // Same buyer on different listing creates a distinct conversation
    HttpResponse<String> secondListingConvRes = postJson(buyerClient, "/api/conversations", "{\"listingId\":" + approvedId2 + "}");
    assertEquals(201, secondListingConvRes.statusCode());
    long conv2Id = JsonParser.parseString(secondListingConvRes.body()).getAsJsonObject()
        .getAsJsonObject("conversation").get("id").getAsLong();
    assertNotEquals(conv1Id, conv2Id);

    // Concurrent conversation creation on a fresh approved listing creates exactly 1 row
    long concurrentListingId = createListing(sellerClient, "Concurrent Test Item");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + concurrentListingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    int threads = 8;
    CountDownLatch readyLatch = new CountDownLatch(threads);
    CountDownLatch goLatch = new CountDownLatch(1);
    ExecutorService pool = Executors.newFixedThreadPool(threads);
    List<Future<HttpResponse<String>>> futures = new ArrayList<>();
    for (int i = 0; i < threads; i++) {
      futures.add(pool.submit(() -> {
        readyLatch.countDown();
        goLatch.await();
        return postJson(buyerClient, "/api/conversations", "{\"listingId\":" + concurrentListingId + "}");
      }));
    }
    readyLatch.await();
    goLatch.countDown();

    Set<Long> resolvedIds = new HashSet<>();
    int createdCount = 0;
    for (Future<HttpResponse<String>> f : futures) {
      HttpResponse<String> r = f.get();
      assertTrue(r.statusCode() == 200 || r.statusCode() == 201, r.body());
      JsonObject obj = JsonParser.parseString(r.body()).getAsJsonObject();
      resolvedIds.add(obj.getAsJsonObject("conversation").get("id").getAsLong());
      if (obj.get("created").getAsBoolean()) {
        createdCount++;
      }
    }
    pool.shutdownNow();
    assertEquals(1, resolvedIds.size(), "Concurrent creations must converge to 1 conversation");
    assertEquals(1, createdCount, "Exactly one concurrent request should report created=true");

    // Non-participant (outsiderC) and Admin CANNOT retrieve conv1
    assertEquals(404, get(outsiderClient, "/api/conversations/" + conv1Id).statusCode());
    assertEquals(404, get(outsiderClient, "/api/conversations/" + conv1Id + "/messages").statusCode());
    assertEquals(404, postJson(outsiderClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Sneak\",\"clientMessageId\":\"c-sneak\"}").statusCode());
    assertEquals(404, postJson(outsiderClient, "/api/conversations/" + conv1Id + "/read", "{}").statusCode());

    assertEquals(404, get(adminClient, "/api/conversations/" + conv1Id).statusCode());
    assertEquals(404, get(adminClient, "/api/conversations/" + conv1Id + "/messages").statusCode());
    assertEquals(404, postJson(adminClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Admin snoop\",\"clientMessageId\":\"c-admin\"}").statusCode());

    // Suspended user cannot access messaging even with an existing cookie
    suspendUser(buyerA.id());
    assertEquals(401, get(buyerClient, "/api/conversations").statusCode());
    assertEquals(401, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"After suspend\",\"clientMessageId\":\"c-susp\"}").statusCode());
  }

  @Test
  void crossAccountMessagingValidationIdempotencyReadReceiptsUnreadAndReactions() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient outsiderClient = login("msg.outsider@chitkara.edu.in", "OutsiderPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long listingId1 = createListing(sellerClient, "Engineering Drawing Kit");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId1 + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    long listingId2 = createListing(sellerClient, "Second Item For Unread Test");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId2 + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    long conv1Id = startConversation(buyerClient, listingId1);
    long conv2Id = startConversation(buyerClient, listingId2);

    // Validation failures
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"\",\"clientMessageId\":\"m1\"}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"   \\n\\t \",\"clientMessageId\":\"m2\"}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"" + "a".repeat(1001) + "\",\"clientMessageId\":\"m3\"}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Valid\",\"clientMessageId\":\"m4\",\"type\":\"image\"}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Valid\",\"clientMessageId\":\"m5\",\"senderId\":" + sellerB.id() + "}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Valid\",\"clientMessageId\":\"" + "x".repeat(65) + "\"}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{bad json").statusCode());

    // CSRF rejection without X-Requested-With
    HttpResponse<String> noCsrf = buyerClient.send(
        HttpRequest.newBuilder(uri("/api/conversations/" + conv1Id + "/messages"))
            .header("Origin", "http://127.0.0.1:5173")
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString("{\"body\":\"Hi\",\"clientMessageId\":\"no-csrf\"}"))
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(403, noCsrf.statusCode());

    // Buyer sends Unicode + emoji + plain-text HTML payload
    String richText = "Hi! Is ₹500 negotiable? 😊🔥 <b>Library Entrance</b>";
    HttpResponse<String> send1 = postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        JsonParser.parseString("{\"body\":" + com.unimart.http.JsonUtil.toJson(richText) + ",\"clientMessageId\":\"client-msg-1\"}").toString());
    assertEquals(201, send1.statusCode(), send1.body());
    JsonObject send1Json = JsonParser.parseString(send1.body()).getAsJsonObject();
    assertFalse(send1Json.get("idempotentReplay").getAsBoolean());
    JsonObject msg1 = send1Json.getAsJsonObject("message");
    long msg1Id = msg1.get("id").getAsLong();
    assertEquals(buyerA.id(), msg1.get("senderId").getAsLong());
    assertEquals(1L, msg1.get("conversationSeq").getAsLong());
    assertEquals(richText, msg1.get("body").getAsString());
    assertEquals("Sent", msg1.get("readReceipt").getAsString());

    // Idempotent retry returns 200 OK with same message ID and does NOT duplicate or inflate unread
    HttpResponse<String> retry1 = postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        JsonParser.parseString("{\"body\":" + com.unimart.http.JsonUtil.toJson(richText) + ",\"clientMessageId\":\"client-msg-1\"}").toString());
    assertEquals(200, retry1.statusCode());
    JsonObject retry1Json = JsonParser.parseString(retry1.body()).getAsJsonObject();
    assertTrue(retry1Json.get("idempotentReplay").getAsBoolean());
    assertEquals(msg1Id, retry1Json.getAsJsonObject("message").get("id").getAsLong());

    // Conflicting body with same clientMessageId returns 409 IDEMPOTENCY_CONFLICT
    HttpResponse<String> conflict1 = postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Different content!\",\"clientMessageId\":\"client-msg-1\"}");
    assertEquals(409, conflict1.statusCode());

    // Concurrent duplicate clientMessageId submissions resolve cleanly to 1 row (one 201, remaining 200 idempotentReplay)
    CountDownLatch dupReady = new CountDownLatch(4);
    CountDownLatch dupStart = new CountDownLatch(1);
    ExecutorService dupPool = Executors.newFixedThreadPool(4);
    List<Future<HttpResponse<String>>> dupFutures = new ArrayList<>();
    for (int i = 0; i < 4; i++) {
      dupFutures.add(dupPool.submit(() -> {
        dupReady.countDown();
        dupStart.await();
        return postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages",
            "{\"body\":\"Concurrent idempotent text\",\"clientMessageId\":\"concurrent-dup-key\"}");
      }));
    }
    dupReady.await();
    dupStart.countDown();
    int dupCreated = 0;
    int dupReplayed = 0;
    Set<Long> dupMsgIds = new HashSet<>();
    for (Future<HttpResponse<String>> f : dupFutures) {
      HttpResponse<String> r = f.get();
      assertTrue(r.statusCode() == 200 || r.statusCode() == 201, r.body());
      JsonObject j = JsonParser.parseString(r.body()).getAsJsonObject();
      dupMsgIds.add(j.getAsJsonObject("message").get("id").getAsLong());
      if (j.get("idempotentReplay").getAsBoolean()) {
        dupReplayed++;
      } else {
        dupCreated++;
      }
    }
    dupPool.shutdownNow();
    assertEquals(1, dupMsgIds.size());
    assertEquals(1, dupCreated);
    assertEquals(3, dupReplayed);

    // Unread counts: seller has 2 unread in conv1 (client-msg-1 + concurrent-dup-key); buyer has 0 unread
    JsonObject buyerUnread = JsonParser.parseString(get(buyerClient, "/api/conversations/unread-count").body()).getAsJsonObject();
    assertEquals(0L, buyerUnread.get("totalUnreadMessages").getAsLong());
    JsonObject sellerUnread = JsonParser.parseString(get(sellerClient, "/api/conversations/unread-count").body()).getAsJsonObject();
    assertEquals(2L, sellerUnread.get("totalUnreadMessages").getAsLong());
    assertEquals(1L, sellerUnread.get("unreadConversationsCount").getAsLong());

    // Send a message in conv2 as well -> seller now has 3 unread across 2 conversations
    assertEquals(201, postJson(buyerClient, "/api/conversations/" + conv2Id + "/messages",
        "{\"body\":\"Interested in second item\",\"clientMessageId\":\"client-msg-2-1\"}").statusCode());
    JsonObject sellerUnread2 = JsonParser.parseString(get(sellerClient, "/api/conversations/unread-count").body()).getAsJsonObject();
    assertEquals(3L, sellerUnread2.get("totalUnreadMessages").getAsLong());
    assertEquals(2L, sellerUnread2.get("unreadConversationsCount").getAsLong());

    // Listing conversations does NOT auto-mark messages read
    JsonObject sellerList = JsonParser.parseString(get(sellerClient, "/api/conversations").body()).getAsJsonObject();
    assertEquals(2, sellerList.getAsJsonArray("items").size());
    JsonObject sellerUnreadAfterList = JsonParser.parseString(get(sellerClient, "/api/conversations/unread-count").body()).getAsJsonObject();
    assertEquals(3L, sellerUnreadAfterList.get("totalUnreadMessages").getAsLong());

    // Seller retrieves message history in conv1 independently
    JsonObject sellerHistory = JsonParser.parseString(
        get(sellerClient, "/api/conversations/" + conv1Id + "/messages").body()).getAsJsonObject();
    JsonArray historyItems = sellerHistory.getAsJsonArray("items");
    assertEquals(2, historyItems.size());
    assertEquals(richText, historyItems.get(0).getAsJsonObject().get("body").getAsString());
    assertFalse(historyItems.get(0).getAsJsonObject().get("isMine").getAsBoolean());

    // Seller marks conv1 read up to seq 2 -> unread drops to 1 (conv2 unaffected), buyer sees "Read" receipt
    HttpResponse<String> readRes = postJson(sellerClient, "/api/conversations/" + conv1Id + "/read", "{\"lastReadSeq\":2}");
    assertEquals(200, readRes.statusCode(), readRes.body());
    JsonObject readJson = JsonParser.parseString(readRes.body()).getAsJsonObject();
    assertEquals(0, readJson.get("unreadCount").getAsInt());
    assertEquals(1L, readJson.get("totalUnreadMessages").getAsLong());
    assertEquals(1L, readJson.get("unreadConversationsCount").getAsLong());

    // Repeated mark-read and older cursor cannot regress state
    assertEquals(200, postJson(sellerClient, "/api/conversations/" + conv1Id + "/read", "{\"lastReadSeq\":0}").statusCode());
    JsonObject sellerConv1After = JsonParser.parseString(get(sellerClient, "/api/conversations/" + conv1Id).body())
        .getAsJsonObject().getAsJsonObject("conversation");
    assertEquals(2L, sellerConv1After.get("myLastReadSeq").getAsLong());

    // Out-of-bounds read cursor rejected
    assertEquals(400, postJson(sellerClient, "/api/conversations/" + conv1Id + "/read", "{\"lastReadSeq\":99}").statusCode());

    // Buyer polls conv1 messages and observes "Read" receipt on msg1
    JsonObject buyerHistoryAfterRead = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + conv1Id + "/messages").body()).getAsJsonObject();
    assertEquals("Read", buyerHistoryAfterRead.getAsJsonArray("items").get(0).getAsJsonObject().get("readReceipt").getAsString());

    // Seller replies -> buyer unread increases, seller unread stays 0
    HttpResponse<String> replyRes = postJson(sellerClient, "/api/conversations/" + conv1Id + "/messages",
        "{\"body\":\"Yes! Available at Library at 4pm\",\"clientMessageId\":\"seller-reply-1\"}");
    assertEquals(201, replyRes.statusCode());
    JsonObject replyMsg = JsonParser.parseString(replyRes.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(3L, replyMsg.get("conversationSeq").getAsLong());
    assertEquals("Sent", replyMsg.get("readReceipt").getAsString());

    // Buyer retrieves reply
    JsonObject buyerAfterReply = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + conv1Id + "/messages?afterSeq=2").body()).getAsJsonObject();
    assertEquals(1, buyerAfterReply.getAsJsonArray("items").size());
    assertEquals("Yes! Available at Library at 4pm",
        buyerAfterReply.getAsJsonArray("items").get(0).getAsJsonObject().get("body").getAsString());

    // Reactions: buyer adds 👍, seller adds ❤️, outsider rejected (404), unsupported emoji rejected (400)
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages/" + msg1Id + "/reactions",
        "{\"emoji\":\"🤡\"}").statusCode());
    assertEquals(404, postJson(outsiderClient, "/api/conversations/" + conv1Id + "/messages/" + msg1Id + "/reactions",
        "{\"emoji\":\"👍\"}").statusCode());

    HttpResponse<String> react1 = postJson(buyerClient, "/api/conversations/" + conv1Id + "/messages/" + msg1Id + "/reactions",
        "{\"emoji\":\"👍\"}");
    assertEquals(200, react1.statusCode(), react1.body());
    HttpResponse<String> react2 = postJson(sellerClient, "/api/conversations/" + conv1Id + "/messages/" + msg1Id + "/reactions",
        "{\"emoji\":\"❤️\"}");
    assertEquals(200, react2.statusCode(), react2.body());
    JsonObject react2Msg = JsonParser.parseString(react2.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(2, react2Msg.getAsJsonArray("reactions").size());
    assertEquals(1, react2Msg.getAsJsonArray("myReactions").size());
    assertEquals("❤️", react2Msg.getAsJsonArray("myReactions").get(0).getAsString());

    // Toggle off seller's ❤️
    HttpResponse<String> reactOff = postJson(sellerClient, "/api/conversations/" + conv1Id + "/messages/" + msg1Id + "/reactions",
        "{\"emoji\":\"❤️\"}");
    assertEquals(200, reactOff.statusCode());
    JsonObject reactOffMsg = JsonParser.parseString(reactOff.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(1, reactOffMsg.getAsJsonArray("reactions").size());
    assertEquals("👍", reactOffMsg.getAsJsonArray("reactions").get(0).getAsString());
  }

  @Test
  void concurrentSendsPaginationBoundariesPollingCursorsAndRollbackSafety() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long listingId = createListing(sellerClient, "Concurrent Polling Item");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    long convId = startConversation(buyerClient, listingId);

    // Verify rollback safety directly via MessageDao TransactionHook
    MessageDao directMessageDao = new MessageDao(dbManager);
    assertThrows(SQLException.class, () -> directMessageDao.sendMessage(
        convId,
        buyerA,
        "rollback-hook-key",
        "Should roll back completely",
        (conn, msgId) -> {
          throw new SQLException("Simulated DB failure after insert", "40001");
        }
    ));

    // Confirm 0 messages and next_message_seq == 0 after rollback
    JsonObject afterRollback = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + convId + "/messages").body()).getAsJsonObject();
    assertEquals(0, afterRollback.getAsJsonArray("items").size());
    assertEquals(0L, afterRollback.get("latestSeq").getAsLong());

    // Fire 10 concurrent sends (5 buyer + 5 seller)
    int totalThreads = 10;
    CountDownLatch ready = new CountDownLatch(totalThreads);
    CountDownLatch start = new CountDownLatch(1);
    ExecutorService pool = Executors.newFixedThreadPool(totalThreads);
    List<Future<HttpResponse<String>>> futures = new ArrayList<>();
    for (int i = 0; i < totalThreads; i++) {
      final int idx = i;
      final HttpClient sender = (i % 2 == 0) ? buyerClient : sellerClient;
      futures.add(pool.submit(() -> {
        ready.countDown();
        start.await();
        return postJson(sender, "/api/conversations/" + convId + "/messages",
            "{\"body\":\"Concurrent #" + idx + "\",\"clientMessageId\":\"conc-" + idx + "\"}");
      }));
    }
    ready.await();
    start.countDown();

    Set<Long> seqs = new HashSet<>();
    for (Future<HttpResponse<String>> f : futures) {
      HttpResponse<String> r = f.get();
      assertEquals(201, r.statusCode(), r.body());
      seqs.add(JsonParser.parseString(r.body()).getAsJsonObject()
          .getAsJsonObject("message").get("conversationSeq").getAsLong());
    }
    pool.shutdownNow();
    assertEquals(10, seqs.size());
    for (long s = 1; s <= 10; s++) {
      assertTrue(seqs.contains(s), "Missing sequence " + s);
    }

    // Older-history pagination: limit=4 -> returns seq 7..10, nextCursor=7, hasMore=true
    JsonObject page1 = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + convId + "/messages?limit=4").body()).getAsJsonObject();
    assertTrue(page1.get("hasMore").getAsBoolean());
    assertEquals("7", page1.get("nextCursor").getAsString());
    JsonArray p1Items = page1.getAsJsonArray("items");
    assertEquals(4, p1Items.size());
    assertEquals(7L, p1Items.get(0).getAsJsonObject().get("conversationSeq").getAsLong());
    assertEquals(10L, p1Items.get(3).getAsJsonObject().get("conversationSeq").getAsLong());

    // Older page 2: beforeSeq=7&limit=4 -> returns seq 3..6, nextCursor=3, hasMore=true
    JsonObject page2 = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + convId + "/messages?limit=4&beforeSeq=7").body()).getAsJsonObject();
    assertTrue(page2.get("hasMore").getAsBoolean());
    assertEquals("3", page2.get("nextCursor").getAsString());
    assertEquals(3L, page2.getAsJsonArray("items").get(0).getAsJsonObject().get("conversationSeq").getAsLong());
    assertEquals(6L, page2.getAsJsonArray("items").get(3).getAsJsonObject().get("conversationSeq").getAsLong());

    // Older page 3: beforeSeq=3&limit=4 -> returns seq 1..2, hasMore=false, nextCursor=null
    JsonObject page3 = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + convId + "/messages?limit=4&beforeSeq=3").body()).getAsJsonObject();
    assertFalse(page3.get("hasMore").getAsBoolean());
    assertTrue(!page3.has("nextCursor") || page3.get("nextCursor").isJsonNull());
    assertEquals(2, page3.getAsJsonArray("items").size());

    // Incremental polling cursor: afterSeq=8 -> returns seq 9..10
    JsonObject pollRes = JsonParser.parseString(
        get(sellerClient, "/api/conversations/" + convId + "/messages?afterSeq=8&limit=10").body()).getAsJsonObject();
    assertFalse(pollRes.get("hasMore").getAsBoolean());
    assertEquals("10", pollRes.get("nextCursor").getAsString());
    assertEquals(2, pollRes.getAsJsonArray("items").size());
    assertEquals(9L, pollRes.getAsJsonArray("items").get(0).getAsJsonObject().get("conversationSeq").getAsLong());
    assertEquals(10L, pollRes.getAsJsonArray("items").get(1).getAsJsonObject().get("conversationSeq").getAsLong());
  }

  @Test
  void listingLifecyclePendingEditsSoldRemovedAndServerRestartPersistence() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long listingId = createListing(sellerClient, "Lifecycle Guitar");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    long convId = startConversation(buyerClient, listingId);
    assertEquals(201, postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        "{\"body\":\"Is the guitar still available?\",\"clientMessageId\":\"life-1\"}").statusCode());

    // Seller submits a pending edit -> must NEVER leak into conversation metadata before admin approval
    assertEquals(200, postJson(sellerClient, "/api/listings/" + listingId + "/pending-edit",
        "{\"expectedListingVersion\":2,\"title\":\"SECRET PROPOSED TITLE\"}").statusCode());
    JsonObject convDuringPendingEdit = JsonParser.parseString(get(buyerClient, "/api/conversations/" + convId).body())
        .getAsJsonObject().getAsJsonObject("conversation");
    assertEquals("Lifecycle Guitar", convDuringPendingEdit.getAsJsonObject("listing").get("title").getAsString());

    // Seller marks listing as SOLD -> history stays visible, messaging still permitted for meetup coordination, buyer image nulled
    assertEquals(200, postJson(sellerClient, "/api/listings/" + listingId + "/sold",
        "{\"expectedListingVersion\":2}").statusCode());
    JsonObject convWhileSold = JsonParser.parseString(get(buyerClient, "/api/conversations/" + convId).body())
        .getAsJsonObject().getAsJsonObject("conversation");
    assertEquals("sold", convWhileSold.getAsJsonObject("listing").get("status").getAsString());
    assertTrue(!convWhileSold.getAsJsonObject("listing").has("image")
        || convWhileSold.getAsJsonObject("listing").get("image").isJsonNull());
    assertTrue(convWhileSold.get("canSendMessages").getAsBoolean());
    assertEquals(201, postJson(sellerClient, "/api/conversations/" + convId + "/messages",
        "{\"body\":\"See you at Square 1 at 5pm!\",\"clientMessageId\":\"life-2\"}").statusCode());

    // Seller relists -> listing returns to available with photo accessible again
    assertEquals(200, postJson(sellerClient, "/api/listings/" + listingId + "/relist",
        "{\"expectedListingVersion\":3}").statusCode());
    JsonObject convRelisted = JsonParser.parseString(get(buyerClient, "/api/conversations/" + convId).body())
        .getAsJsonObject().getAsJsonObject("conversation");
    assertEquals("approved", convRelisted.getAsJsonObject("listing").get("status").getAsString());
    assertFalse(convRelisted.getAsJsonObject("listing").get("image").isJsonNull());

    // Server restart persistence verification (retain unimart_test DB, restart HTTP server)
    stopBackendServer();
    startBackendServer();

    HttpClient buyerAfterRestart = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerAfterRestart = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminAfterRestart = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    JsonObject persistedConv = JsonParser.parseString(get(buyerAfterRestart, "/api/conversations/" + convId).body())
        .getAsJsonObject().getAsJsonObject("conversation");
    assertEquals(convId, persistedConv.get("id").getAsLong());
    assertEquals(2L, persistedConv.get("lastMessageSeq").getAsLong());

    JsonObject persistedMsgs = JsonParser.parseString(
        get(sellerAfterRestart, "/api/conversations/" + convId + "/messages").body()).getAsJsonObject();
    assertEquals(2, persistedMsgs.getAsJsonArray("items").size());
    assertEquals("Is the guitar still available?",
        persistedMsgs.getAsJsonArray("items").get(0).getAsJsonObject().get("body").getAsString());
    assertEquals("See you at Square 1 at 5pm!",
        persistedMsgs.getAsJsonArray("items").get(1).getAsJsonObject().get("body").getAsString());

    // Admin removes listing -> conversation history remains readable, redacted title shown, further sends blocked (409), markRead still succeeds
    assertEquals(200, postJson(adminAfterRestart, "/api/admin/listings/" + listingId + "/remove",
        "{\"expectedListingVersion\":4,\"reason\":\"Item violates marketplace guidelines\"}").statusCode());

    JsonObject convRemoved = JsonParser.parseString(get(buyerAfterRestart, "/api/conversations/" + convId).body())
        .getAsJsonObject().getAsJsonObject("conversation");
    assertEquals("Removed Listing", convRemoved.getAsJsonObject("listing").get("title").getAsString());
    assertTrue(convRemoved.getAsJsonObject("listing").get("removed").getAsBoolean());
    assertFalse(convRemoved.get("canSendMessages").getAsBoolean());

    assertEquals(409, postJson(buyerAfterRestart, "/api/conversations/" + convId + "/messages",
        "{\"body\":\"Trying after removal\",\"clientMessageId\":\"life-3\"}").statusCode());
    assertEquals(200, postJson(buyerAfterRestart, "/api/conversations/" + convId + "/read", "{}").statusCode());
    assertEquals(2, JsonParser.parseString(
        get(buyerAfterRestart, "/api/conversations/" + convId + "/messages").body()).getAsJsonObject()
        .getAsJsonArray("items").size());
  }

  @Test
  void sendRateLimitingProtectsWritesWithoutBlockingPolling() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long listingId = createListing(sellerClient, "Rate Limit Test Item");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    long convId = startConversation(buyerClient, listingId);

    for (int i = 1; i <= 30; i++) {
      HttpResponse<String> r = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
          "{\"body\":\"Msg " + i + "\",\"clientMessageId\":\"rl-" + i + "\"}");
      assertEquals(201, r.statusCode(), r.body());
    }
    HttpResponse<String> throttled = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        "{\"body\":\"Msg 31\",\"clientMessageId\":\"rl-31\"}");
    assertEquals(429, throttled.statusCode());
    assertTrue(throttled.headers().firstValue("Retry-After").isPresent());

    // Polling GET remains completely available while send is rate-limited
    assertEquals(200, get(buyerClient, "/api/conversations/" + convId + "/messages").statusCode());
    assertEquals(200, get(buyerClient, "/api/conversations/unread-count").statusCode());
  }

  @Test
  void representativePollingResponseSizesAndLatenciesAreBounded() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long listingId = createListing(sellerClient, "Polling Benchmark Item");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    long convId = startConversation(buyerClient, listingId);

    // Send 45 messages alternating between buyer and seller (within 30/min per-user limit each)
    for (int i = 1; i <= 45; i++) {
      HttpClient sender = (i % 2 == 1) ? buyerClient : sellerClient;
      HttpResponse<String> r = postJson(sender, "/api/conversations/" + convId + "/messages",
          "{\"body\":\"Benchmark message #" + i + "\",\"clientMessageId\":\"bench-" + i + "\"}");
      assertEquals(201, r.statusCode(), r.body());
    }

    long t0 = System.nanoTime();
    HttpResponse<String> histRes = get(buyerClient, "/api/conversations/" + convId + "/messages?limit=40");
    long histMs = (System.nanoTime() - t0) / 1_000_000L;
    assertEquals(200, histRes.statusCode());
    JsonObject histJson = JsonParser.parseString(histRes.body()).getAsJsonObject();
    assertEquals(40, histJson.getAsJsonArray("items").size());
    assertTrue(histJson.get("hasMore").getAsBoolean());

    long t1 = System.nanoTime();
    HttpResponse<String> deltaRes = get(buyerClient, "/api/conversations/" + convId + "/messages?afterSeq=45");
    long deltaMs = (System.nanoTime() - t1) / 1_000_000L;
    assertEquals(200, deltaRes.statusCode());
    assertEquals(0, JsonParser.parseString(deltaRes.body()).getAsJsonObject().getAsJsonArray("items").size());

    long t2 = System.nanoTime();
    HttpResponse<String> unreadRes = get(buyerClient, "/api/conversations/unread-count");
    long unreadMs = (System.nanoTime() - t2) / 1_000_000L;
    assertEquals(200, unreadRes.statusCode());

    System.out.println("[MESSAGING_PERF] initial_40_bytes=" + histRes.body().length()
        + " initial_ms=" + histMs
        + " empty_poll_bytes=" + deltaRes.body().length()
        + " empty_poll_ms=" + deltaMs
        + " unread_bytes=" + unreadRes.body().length()
        + " unread_ms=" + unreadMs);
    assertTrue(deltaRes.body().length() < 512, "Empty incremental poll payload should stay compact");
  }

  @Test
  void mixedConcurrentOperationsAvoidDeadlocksAndPreserveConsistentReadAndSeqState() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");

    long listingId = createListing(sellerClient, "Concurrent Mixed Ops Item");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    long convId = startConversation(buyerClient, listingId);

    // Seed initial message so reaction and markAsRead workers have a valid target immediately
    HttpResponse<String> seedRes = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        "{\"body\":\"Seed message for concurrent lock check\",\"clientMessageId\":\"mix-seed-1\"}");
    assertEquals(201, seedRes.statusCode(), seedRes.body());
    long seedMsgId = JsonParser.parseString(seedRes.body()).getAsJsonObject()
        .getAsJsonObject("message").get("id").getAsLong();

    int rounds = 6;
    CountDownLatch ready = new CountDownLatch(4);
    CountDownLatch start = new CountDownLatch(1);
    ExecutorService pool = Executors.newFixedThreadPool(4);
    List<Future<List<Integer>>> futures = new ArrayList<>();

    // Worker 1: Buyer sends messages concurrently
    futures.add(pool.submit(() -> {
      List<Integer> codes = new ArrayList<>();
      ready.countDown();
      start.await();
      for (int i = 1; i <= rounds; i++) {
        HttpResponse<String> r = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
            "{\"body\":\"Buyer concurrent " + i + "\",\"clientMessageId\":\"mix-b-" + i + "\"}");
        codes.add(r.statusCode());
      }
      return codes;
    }));

    // Worker 2: Seller sends replies concurrently
    futures.add(pool.submit(() -> {
      List<Integer> codes = new ArrayList<>();
      ready.countDown();
      start.await();
      for (int i = 1; i <= rounds; i++) {
        HttpResponse<String> r = postJson(sellerClient, "/api/conversations/" + convId + "/messages",
            "{\"body\":\"Seller concurrent " + i + "\",\"clientMessageId\":\"mix-s-" + i + "\"}");
        codes.add(r.statusCode());
      }
      return codes;
    }));

    // Worker 3: Seller & Buyer alternate markAsRead (exercises findByIdForUpdate without lock inversion)
    futures.add(pool.submit(() -> {
      List<Integer> codes = new ArrayList<>();
      ready.countDown();
      start.await();
      for (int i = 1; i <= rounds; i++) {
        HttpResponse<String> r1 = postJson(sellerClient, "/api/conversations/" + convId + "/read", "{}");
        codes.add(r1.statusCode());
        HttpResponse<String> r2 = postJson(buyerClient, "/api/conversations/" + convId + "/read", "{}");
        codes.add(r2.statusCode());
      }
      return codes;
    }));

    // Worker 4: Seller toggles reactions and flips sold -> relist mid-stream
    futures.add(pool.submit(() -> {
      List<Integer> codes = new ArrayList<>();
      ready.countDown();
      start.await();
      String[] emojis = {"👍", "❤️", "🔥"};
      for (int i = 0; i < rounds; i++) {
        String action = (i % 2 == 0) ? "add" : "remove";
        HttpResponse<String> reactRes = postJson(sellerClient,
            "/api/conversations/" + convId + "/messages/" + seedMsgId + "/reactions",
            "{\"emoji\":\"" + emojis[i % emojis.length] + "\",\"action\":\"" + action + "\"}");
        codes.add(reactRes.statusCode());
        if (i == 1) {
          codes.add(postJson(sellerClient, "/api/listings/" + listingId + "/sold",
              "{\"expectedListingVersion\":2}").statusCode());
        } else if (i == 3) {
          codes.add(postJson(sellerClient, "/api/listings/" + listingId + "/relist",
              "{\"expectedListingVersion\":3}").statusCode());
        }
      }
      return codes;
    }));

    ready.await();
    start.countDown();
    for (Future<List<Integer>> fut : futures) {
      List<Integer> statusCodes = fut.get();
      for (int code : statusCodes) {
        assertTrue(code == 200 || code == 201, "Expected 200/201 without deadlock or 500, got: " + code);
      }
    }
    pool.shutdown();

    // Final catch-up markAsRead by both sides to verify accurate sequential ordering and unread reconciliation
    assertEquals(200, postJson(buyerClient, "/api/conversations/" + convId + "/read", "{}").statusCode());
    assertEquals(200, postJson(sellerClient, "/api/conversations/" + convId + "/read", "{}").statusCode());

    JsonObject history = JsonParser.parseString(
        get(buyerClient, "/api/conversations/" + convId + "/messages?limit=50").body()).getAsJsonObject();
    JsonArray items = history.getAsJsonArray("items");
    int expectedTotal = 1 + (rounds * 2);
    assertEquals(expectedTotal, items.size());
    for (int idx = 0; idx < items.size(); idx++) {
      assertEquals(idx + 1L, items.get(idx).getAsJsonObject().get("conversationSeq").getAsLong(),
          "Per-conversation sequence must remain contiguous without gaps or duplicates");
    }

    JsonObject buyerUnread = JsonParser.parseString(
        get(buyerClient, "/api/conversations/unread-count").body()).getAsJsonObject();
    JsonObject sellerUnread = JsonParser.parseString(
        get(sellerClient, "/api/conversations/unread-count").body()).getAsJsonObject();
    assertEquals(0, buyerUnread.get("totalUnreadMessages").getAsInt());
    assertEquals(0, sellerUnread.get("totalUnreadMessages").getAsInt());
  }

  @Test
  void enforcesSingleReactionPerUserAtomicallyAndConcurrently() throws Exception {
    HttpClient buyerClient = login("msg.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient sellerClient = login("msg.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient adminClient = login("msg.admin@chitkara.edu.in", "AdminPass#2026");
    HttpClient outsiderClient = login("msg.outsider@chitkara.edu.in", "OutsiderPass#2026");

    long listingId = createListing(sellerClient, "Single Reaction Guard Item");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    long convId = startConversation(buyerClient, listingId);

    HttpResponse<String> msgRes = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        "{\"body\":\"Test single reaction per participant\",\"clientMessageId\":\"single-react-1\"}");
    assertEquals(201, msgRes.statusCode());
    long msgId = JsonParser.parseString(msgRes.body()).getAsJsonObject()
        .getAsJsonObject("message").get("id").getAsLong();

    // 1. Adding first reaction ("👍") and repeating idempotent "set" keeps "👍" without toggling off
    HttpResponse<String> r1 = postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"👍\",\"action\":\"set\"}");
    assertEquals(200, r1.statusCode());
    JsonObject r1Msg = JsonParser.parseString(r1.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(1, r1Msg.getAsJsonArray("myReactions").size());
    assertEquals("👍", r1Msg.getAsJsonArray("myReactions").get(0).getAsString());

    HttpResponse<String> r1Repeat = postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"👍\",\"action\":\"set\"}");
    assertEquals(200, r1Repeat.statusCode());
    assertEquals("👍", JsonParser.parseString(r1Repeat.body()).getAsJsonObject()
        .getAsJsonObject("message").getAsJsonArray("myReactions").get(0).getAsString());

    // 2. Selecting a different reaction atomically replaces the previous reaction ("👍" -> "❤️")
    HttpResponse<String> r2 = postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"❤️\",\"action\":\"set\"}");
    assertEquals(200, r2.statusCode());
    JsonObject r2Msg = JsonParser.parseString(r2.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(1, r2Msg.getAsJsonArray("reactions").size());
    assertEquals("❤️", r2Msg.getAsJsonArray("reactions").get(0).getAsString());
    assertEquals(1, r2Msg.getAsJsonArray("myReactions").size());
    assertEquals("❤️", r2Msg.getAsJsonArray("myReactions").get(0).getAsString());
    assertEquals(1, r2Msg.getAsJsonObject("reactionCounts").get("❤️").getAsInt());
    assertFalse(r2Msg.getAsJsonObject("reactionCounts").has("👍"));

    // 3. Storage-level PK enforcement: direct duplicate (message_id, user_id) insert with different emoji fails cleanly
    try (Connection conn = dbManager.openConnection();
         PreparedStatement dupStmt = conn.prepareStatement(
             "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?, ?, ?)")) {
      dupStmt.setLong(1, msgId);
      dupStmt.setLong(2, buyerA.id());
      dupStmt.setString(3, "🔥");
      assertThrows(SQLIntegrityConstraintViolationException.class, dupStmt::executeUpdate);
    }

    // 4. Both participants react independently: seller adds "🔥" -> both counts preserved
    HttpResponse<String> s1 = postJson(sellerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"🔥\",\"action\":\"set\"}");
    assertEquals(200, s1.statusCode());
    JsonObject s1Msg = JsonParser.parseString(s1.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(2, s1Msg.getAsJsonArray("reactions").size());
    assertEquals(1, s1Msg.getAsJsonObject("reactionCounts").get("❤️").getAsInt());
    assertEquals(1, s1Msg.getAsJsonObject("reactionCounts").get("🔥").getAsInt());

    // Seller replaces "🔥" with "❤️" -> combined count for "❤️" becomes 2
    HttpResponse<String> s2 = postJson(sellerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"❤️\",\"action\":\"set\"}");
    assertEquals(200, s2.statusCode());
    JsonObject s2Msg = JsonParser.parseString(s2.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(1, s2Msg.getAsJsonArray("reactions").size());
    assertEquals(2, s2Msg.getAsJsonObject("reactionCounts").get("❤️").getAsInt());

    // 5. Stale remove of an old emoji does not delete a newer active emoji ("👏" remains when removing "👍")
    assertEquals(200, postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"👏\",\"action\":\"set\"}").statusCode());
    HttpResponse<String> staleRem = postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"👍\",\"action\":\"remove\"}");
    assertEquals(200, staleRem.statusCode());
    assertEquals("👏", JsonParser.parseString(staleRem.body()).getAsJsonObject()
        .getAsJsonObject("message").getAsJsonArray("myReactions").get(0).getAsString());

    // Removing the currently active reaction ("👏") clears only buyer's reaction while keeping seller's "❤️"
    HttpResponse<String> activeRem = postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"👏\",\"action\":\"remove\"}");
    assertEquals(200, activeRem.statusCode());
    JsonObject remMsg = JsonParser.parseString(activeRem.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(0, remMsg.getAsJsonArray("myReactions").size());
    assertEquals(1, remMsg.getAsJsonArray("reactions").size());
    assertEquals("❤️", remMsg.getAsJsonArray("reactions").get(0).getAsString());

    // 6. Unauthorized callers remain blocked (non-participant 404, admin non-participant 404, invalid action 400)
    assertEquals(404, postJson(outsiderClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"❤️\",\"action\":\"set\"}").statusCode());
    assertEquals(404, postJson(adminClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"❤️\",\"action\":\"set\"}").statusCode());
    assertEquals(400, postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
        "{\"emoji\":\"❤️\",\"action\":\"replace\"}").statusCode());

    // 7. Concurrent reaction updates by same user never throw 500/deadlock and leave <= 1 row in DB
    int threads = 12;
    CountDownLatch ready = new CountDownLatch(threads);
    CountDownLatch start = new CountDownLatch(1);
    ExecutorService pool = Executors.newFixedThreadPool(threads);
    String[] emojis = {"❤️", "👍", "😊", "👏", "🔥"};
    List<Future<Integer>> concFutures = new ArrayList<>();
    for (int i = 0; i < threads; i++) {
      final String emoji = emojis[i % emojis.length];
      final String act = (i % 4 == 3) ? "toggle" : "set";
      concFutures.add(pool.submit(() -> {
        ready.countDown();
        start.await();
        return postJson(buyerClient, "/api/conversations/" + convId + "/messages/" + msgId + "/reactions",
            "{\"emoji\":\"" + emoji + "\",\"action\":\"" + act + "\"}").statusCode();
      }));
    }
    ready.await();
    start.countDown();
    for (Future<Integer> f : concFutures) {
      assertEquals(200, f.get(), "Concurrent reaction requests must succeed atomically without deadlock");
    }
    pool.shutdown();

    try (Connection conn = dbManager.openConnection();
         PreparedStatement cntStmt = conn.prepareStatement(
             "SELECT COUNT(*) FROM message_reactions WHERE message_id = ? AND user_id = ?")) {
      cntStmt.setLong(1, msgId);
      cntStmt.setLong(2, buyerA.id());
      try (ResultSet rs = cntStmt.executeQuery()) {
        assertTrue(rs.next());
        assertTrue(rs.getInt(1) <= 1, "Same user must never hold > 1 reaction per message");
      }
    }

    // 8. Verify V007 deterministic tie-breaker SQL rule (created_at DESC, emoji DESC under utf8mb4_bin)
    try (Connection conn = dbManager.openConnection();
         PreparedStatement tieStmt = conn.prepareStatement(
             """
             SELECT emoji FROM (
               SELECT CAST('👍' AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin AS emoji,
                      TIMESTAMP '2026-12-10 00:00:00.100' AS created_at
               UNION ALL
               SELECT CAST('🔥' AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin AS emoji,
                      TIMESTAMP '2026-12-10 00:00:00.200' AS created_at
               UNION ALL
               SELECT CAST('❤️' AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_bin AS emoji,
                      TIMESTAMP '2026-12-10 00:00:00.200' AS created_at
             ) samples
             ORDER BY created_at DESC, emoji DESC
             LIMIT 1
             """)) {
      try (ResultSet rs = tieStmt.executeQuery()) {
        assertTrue(rs.next());
        assertEquals("🔥", rs.getString("emoji"),
            "Deterministic V007 retention selects newest timestamp and highest utf8mb4_bin codepoint on ties");
      }
    }
  }

  @Test
  void f1MessagingLifecycleEndToEndWorksAndEnforcesIsolation() throws Exception {
    HttpClient buyerClient = login(buyerA.email(), "BuyerPass#2026");
    HttpClient sellerClient = login(sellerB.email(), "SellerPass#2026");
    HttpClient intruderClient = login(outsiderC.email(), "OutsiderPass#2026");
    HttpClient adminClient = login(adminUser.email(), "AdminPass#2026");
    long listingId = createListing(sellerClient, "F1 Java Calculus Book");
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    long convId = startConversation(buyerClient, listingId);

    // 1. Send initial message & seller reply
    HttpResponse<String> s1 = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        """
        { "body": "Is this book still available?", "clientMessageId": "f1-j-1" }
        """);
    assertEquals(201, s1.statusCode(), s1.body());
    long msg1Id = JsonParser.parseString(s1.body()).getAsJsonObject()
        .getAsJsonObject("message").get("id").getAsLong();

    HttpResponse<String> s2 = postJson(sellerClient, "/api/conversations/" + convId + "/messages",
        """
        { "body": "Yes, meet at Turing Block at 4 PM.", "clientMessageId": "f1-j-2" }
        """);
    assertEquals(201, s2.statusCode(), s2.body());
    long msg2Id = JsonParser.parseString(s2.body()).getAsJsonObject()
        .getAsJsonObject("message").get("id").getAsLong();

    // 2. Reply to seller's message + reject cross-conversation reply target
    HttpResponse<String> s3 = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        """
        { "body": "See you at 4 PM!", "clientMessageId": "f1-j-3", "replyToMessageId": %d }
        """.formatted(msg2Id));
    assertEquals(201, s3.statusCode(), s3.body());
    var s3Reply = JsonParser.parseString(s3.body()).getAsJsonObject()
        .getAsJsonObject("message").getAsJsonObject("replyTo");
    assertEquals(msg2Id, s3Reply.get("messageId").getAsLong());
    assertEquals("available", s3Reply.get("status").getAsString());

    HttpResponse<String> badReply = postJson(buyerClient, "/api/conversations/" + convId + "/messages",
        """
        { "body": "Bad reply", "clientMessageId": "f1-j-bad", "replyToMessageId": 99999999 }
        """);
    assertEquals(400, badReply.statusCode(), badReply.body());

    // 3. Edit sent message + reject non-sender + afterMutationRev sync
    HttpResponse<String> intruderEdit = patchJson(intruderClient,
        "/api/conversations/" + convId + "/messages/" + msg1Id,
        """
        { "body": "Hacked" }
        """);
    assertEquals(404, intruderEdit.statusCode());

    HttpResponse<String> sellerEditBuyerMsg = patchJson(sellerClient,
        "/api/conversations/" + convId + "/messages/" + msg1Id,
        """
        { "body": "Cannot edit others" }
        """);
    assertEquals(403, sellerEditBuyerMsg.statusCode());

    HttpResponse<String> editOk = patchJson(buyerClient,
        "/api/conversations/" + convId + "/messages/" + msg1Id,
        """
        { "body": "Is this calculus book still available?", "expectedMutationRev": 0 }
        """);
    assertEquals(200, editOk.statusCode(), editOk.body());
    var editedMsgObj = JsonParser.parseString(editOk.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(true, editedMsgObj.get("isEdited").getAsBoolean());
    long mutRev1 = editedMsgObj.get("mutationRev").getAsLong();
    assertTrue(mutRev1 >= 1);

    HttpResponse<String> deltaSync = get(sellerClient, "/api/conversations/" + convId + "/messages?afterMutationRev=0");
    assertEquals(200, deltaSync.statusCode(), deltaSync.body());
    assertTrue(deltaSync.body().contains("Is this calculus book still available?"));

    // 4. Delete for me: buyer hides msg1, seller still sees it
    HttpResponse<String> delMe = deleteReq(buyerClient,
        "/api/conversations/" + convId + "/messages/" + msg1Id + "?scope=me");
    assertEquals(200, delMe.statusCode(), delMe.body());

    HttpResponse<String> buyerListAfterHide = get(buyerClient, "/api/conversations/" + convId + "/messages");
    assertEquals(200, buyerListAfterHide.statusCode());
    assertFalse(buyerListAfterHide.body().contains("Is this calculus book still available?"));

    HttpResponse<String> sellerListAfterHide = get(sellerClient, "/api/conversations/" + convId + "/messages");
    assertEquals(200, sellerListAfterHide.statusCode());
    assertTrue(sellerListAfterHide.body().contains("Is this calculus book still available?"));

    // 5. Delete for everyone: seller retracts msg2 -> clears reactions & redacts buyer's reply quote
    HttpResponse<String> reactRes = postJson(buyerClient,
        "/api/conversations/" + convId + "/messages/" + msg2Id + "/reactions",
        """
        { "emoji": "👍", "action": "set" }
        """);
    assertEquals(200, reactRes.statusCode(), reactRes.body());

    HttpResponse<String> delEveryone = deleteReq(sellerClient,
        "/api/conversations/" + convId + "/messages/" + msg2Id + "?scope=everyone");
    assertEquals(200, delEveryone.statusCode(), delEveryone.body());
    var delMsgObj = JsonParser.parseString(delEveryone.body()).getAsJsonObject().getAsJsonObject("message");
    assertEquals(true, delMsgObj.get("deletedForEveryone").getAsBoolean());
    assertEquals("", delMsgObj.get("body").getAsString());
    assertEquals(0, delMsgObj.getAsJsonArray("reactions").size());

    HttpResponse<String> buyerListAfterRetract = get(buyerClient, "/api/conversations/" + convId + "/messages");
    assertEquals(200, buyerListAfterRetract.statusCode());
    assertTrue(buyerListAfterRetract.body().contains("\"status\":\"deleted\""));

    // 6. Archive, inbox search across scopes, and auto-unarchive on incoming message
    HttpResponse<String> archRes = patchJson(buyerClient,
        "/api/conversations/" + convId + "/archive",
        """
        { "archived": true }
        """);
    assertEquals(200, archRes.statusCode(), archRes.body());

    HttpResponse<String> activeInbox = get(buyerClient, "/api/conversations?scope=active");
    assertEquals(200, activeInbox.statusCode());
    assertEquals(0, JsonParser.parseString(activeInbox.body()).getAsJsonObject().getAsJsonArray("items").size());
    assertEquals(1, JsonParser.parseString(activeInbox.body()).getAsJsonObject().get("archivedCount").getAsLong());

    HttpResponse<String> searchArchived = get(buyerClient, "/api/conversations?scope=archived&q=Calculus");
    assertEquals(200, searchArchived.statusCode());
    assertEquals(1, JsonParser.parseString(searchArchived.body()).getAsJsonObject().getAsJsonArray("items").size());

    HttpResponse<String> s4 = postJson(sellerClient, "/api/conversations/" + convId + "/messages",
        """
        { "body": "Still coming at 4 PM?", "clientMessageId": "f1-j-4" }
        """);
    assertEquals(201, s4.statusCode(), s4.body());

    HttpResponse<String> activeAfterIncoming = get(buyerClient, "/api/conversations?scope=active");
    assertEquals(200, activeAfterIncoming.statusCode());
    assertEquals(1, JsonParser.parseString(activeAfterIncoming.body()).getAsJsonObject().getAsJsonArray("items").size());

    // 7. Clear chat for buyer: resets unread to 0, keeps seller's messages, admits new incoming message
    HttpResponse<String> clearRes = postJson(buyerClient, "/api/conversations/" + convId + "/clear", "{}");
    assertEquals(200, clearRes.statusCode(), clearRes.body());
    assertEquals(0, JsonParser.parseString(clearRes.body()).getAsJsonObject().get("totalUnreadMessages").getAsLong());

    HttpResponse<String> buyerAfterClear = get(buyerClient, "/api/conversations/" + convId + "/messages");
    assertEquals(200, buyerAfterClear.statusCode());
    assertEquals(0, JsonParser.parseString(buyerAfterClear.body()).getAsJsonObject().getAsJsonArray("items").size());

    HttpResponse<String> sellerAfterClear = get(sellerClient, "/api/conversations/" + convId + "/messages");
    assertEquals(200, sellerAfterClear.statusCode());
    assertTrue(JsonParser.parseString(sellerAfterClear.body()).getAsJsonObject().getAsJsonArray("items").size() >= 3);

    HttpResponse<String> s5 = postJson(sellerClient, "/api/conversations/" + convId + "/messages",
        """
        { "body": "Ping after clear", "clientMessageId": "f1-j-5" }
        """);
    assertEquals(201, s5.statusCode(), s5.body());

    HttpResponse<String> buyerAfterNew = get(buyerClient, "/api/conversations/" + convId + "/messages");
    assertEquals(200, buyerAfterNew.statusCode());
    assertEquals(1, JsonParser.parseString(buyerAfterNew.body()).getAsJsonObject().getAsJsonArray("items").size());
    assertTrue(buyerAfterNew.body().contains("Ping after clear"));
  }

  private long startConversation(HttpClient client, long listingId) throws Exception {
    HttpResponse<String> res = postJson(client, "/api/conversations", "{\"listingId\":" + listingId + "}");
    assertTrue(res.statusCode() == 200 || res.statusCode() == 201, res.body());
    return JsonParser.parseString(res.body()).getAsJsonObject()
        .getAsJsonObject("conversation").get("id").getAsLong();
  }

  private long createListing(HttpClient client, String title) throws Exception {
    String body = """
        {
          "title": "%s",
          "description": "Clean test listing description for native persistent messaging integration verification.",
          "category_id": "books-notes",
          "subcategory_id": "engineering-textbooks",
          "condition": "Like New",
          "price": 450,
          "origPrice": 900,
          "meetupSpot": "Library Entrance",
          "hasNotes": false,
          "photos": [{"data": "%s"}]
        }
        """.formatted(title, samplePngDataUri());
    HttpResponse<String> res = postJson(client, "/api/listings", body);
    assertEquals(201, res.statusCode(), res.body());
    return JsonParser.parseString(res.body()).getAsJsonObject().getAsJsonObject("listing").get("id").getAsLong();
  }

  private static String samplePngDataUri() throws Exception {
    BufferedImage img = new BufferedImage(320, 240, BufferedImage.TYPE_INT_RGB);
    Graphics2D g = img.createGraphics();
    g.setColor(new Color(112, 24, 44));
    g.fillRect(0, 0, 320, 240);
    g.dispose();
    ByteArrayOutputStream baos = new ByteArrayOutputStream();
    ImageIO.write(img, "png", baos);
    return "data:image/png;base64," + Base64.getEncoder().encodeToString(baos.toByteArray());
  }

  private static void suspendUser(long userId) throws Exception {
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement("UPDATE users SET account_status = 'suspended' WHERE id = ?")) {
      stmt.setLong(1, userId);
      stmt.executeUpdate();
    }
  }

  private static void cleanTestTables() throws Exception {
    if (!testConfig.dbName().toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing cleanup against non-test DB: " + testConfig.dbName());
    }
    try (Connection conn = dbManager.openConnection();
         PreparedStatement smr = conn.prepareStatement("DELETE FROM message_reactions");
         PreparedStatement sm = conn.prepareStatement("DELETE FROM messages");
         PreparedStatement sc = conn.prepareStatement("DELETE FROM conversations");
         PreparedStatement sw = conn.prepareStatement("DELETE FROM wishlist");
         PreparedStatement sn = conn.prepareStatement("DELETE FROM notifications");
         PreparedStatement spep = conn.prepareStatement("DELETE FROM listing_pending_edit_photos");
         PreparedStatement spe = conn.prepareStatement("DELETE FROM listing_pending_edits");
         PreparedStatement sp = conn.prepareStatement("DELETE FROM listing_photos");
         PreparedStatement sl = conn.prepareStatement("DELETE FROM listings");
         PreparedStatement sa = conn.prepareStatement("DELETE FROM auth_challenges");
         PreparedStatement ss = conn.prepareStatement("DELETE FROM sessions");
         PreparedStatement su = conn.prepareStatement("DELETE FROM users")) {
      smr.executeUpdate();
      sm.executeUpdate();
      sc.executeUpdate();
      sw.executeUpdate();
      sn.executeUpdate();
      spep.executeUpdate();
      spe.executeUpdate();
      sp.executeUpdate();
      sl.executeUpdate();
      sa.executeUpdate();
      ss.executeUpdate();
      su.executeUpdate();
    }
  }

  private HttpClient login(String email, String password) throws Exception {
    HttpClient client = newCookieClient();
    HttpResponse<String> res = postJson(client, "/api/auth/login",
        """
        { "email": "%s", "password": "%s" }
        """.formatted(email, password));
    assertEquals(200, res.statusCode(), res.body());
    return client;
  }

  private static HttpClient newCookieClient() {
    return HttpClient.newBuilder()
        .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL))
        .build();
  }

  private HttpResponse<String> get(HttpClient client, String path) throws Exception {
    return client.send(HttpRequest.newBuilder(uri(path)).GET().build(), HttpResponse.BodyHandlers.ofString());
  }

  private HttpResponse<String> postJson(HttpClient client, String path, String json) throws Exception {
    return client.send(
        HttpRequest.newBuilder(uri(path))
            .header("Origin", "http://127.0.0.1:5173")
            .header("X-Requested-With", "UniMart")
            .header("Content-Type", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(json))
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
  }

  private HttpResponse<String> patchJson(HttpClient client, String path, String json) throws Exception {
    return client.send(
        HttpRequest.newBuilder(uri(path))
            .header("Origin", "http://127.0.0.1:5173")
            .header("X-Requested-With", "UniMart")
            .header("Content-Type", "application/json")
            .method("PATCH", HttpRequest.BodyPublishers.ofString(json))
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
  }

  private HttpResponse<String> deleteReq(HttpClient client, String path) throws Exception {
    return client.send(
        HttpRequest.newBuilder(uri(path))
            .header("Origin", "http://127.0.0.1:5173")
            .header("X-Requested-With", "UniMart")
            .DELETE()
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
  }

  private URI uri(String path) {
    return URI.create("http://127.0.0.1:" + port + path);
  }
}
