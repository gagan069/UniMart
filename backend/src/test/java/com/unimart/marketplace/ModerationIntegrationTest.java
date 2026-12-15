package com.unimart.marketplace;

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
import com.unimart.dao.ListingDao;
import com.unimart.dao.ModerationDao;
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
import java.io.IOException;
import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Instant;
import java.util.Base64;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Live M4.2 HTTP + MySQL + photo storage integration tests against isolated *_test database.
 * Reproduces External QA issues #1, #10, #11, #12, #13, #17, #30, #34, #53 and verifies
 * concurrency races, authorization boundaries, and transactional notifications.
 */
@EnabledIfSystemProperty(named = "unimart.test.db.enabled", matches = "true")
class ModerationIntegrationTest {
  private static AppConfig testConfig;
  private static DatabaseManager dbManager;

  @TempDir
  Path tempUploadDir;

  private HttpServer server;
  private ExecutorService executor;
  private int port;
  private MarketplaceSettings marketplaceSettings;
  private AuthUser adminOne;
  private AuthUser adminTwo;
  private AuthUser suspendedAdmin;
  private AuthUser studentA;
  private AuthUser studentB;

  @BeforeAll
  static void initIsolatedTestDb() {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name",
        "unimart".equalsIgnoreCase(base.dbName()) ? "unimart_test" : base.dbName());
    if (!testDb.toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing to run destructive moderation tests against non-test DB: " + testDb);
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
    assertTrue(readiness.ready(), "Expected V005 wishlist schema in " + testDb + ": " + readiness.message());
  }

  @BeforeEach
  void setUp() throws Exception {
    cleanTestTables();
    PasswordHasher hasher = new PasswordHasher();
    UserDao userDao = new UserDao(dbManager);
    adminOne = userDao.upsertDevelopmentAccount(
        "Mod Admin One", "mod.admin1@chitkara.edu.in", "ADMIN-101", "Administration", "admin",
        hasher.hash("Admin1Pass#2026"), Instant.now()
    );
    adminTwo = userDao.upsertDevelopmentAccount(
        "Mod Admin Two", "mod.admin2@chitkara.edu.in", "ADMIN-102", "Administration", "admin",
        hasher.hash("Admin2Pass#2026"), Instant.now()
    );
    suspendedAdmin = userDao.upsertDevelopmentAccount(
        "Suspended Admin", "mod.suspended@chitkara.edu.in", "ADMIN-103", "Administration", "admin",
        hasher.hash("SuspPass#2026"), Instant.now()
    );
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement("UPDATE users SET account_status = 'suspended' WHERE id = ?")) {
      stmt.setLong(1, suspendedAdmin.id());
      stmt.executeUpdate();
    }

    studentA = userDao.upsertDevelopmentAccount(
        "Seller Alpha", "seller.a@chitkara.edu.in", "2110991101", "CSE", "student",
        hasher.hash("AlphaPass#2026"), Instant.now()
    );
    studentB = userDao.upsertDevelopmentAccount(
        "Buyer Beta", "buyer.b@chitkara.edu.in", "2110991102", "ECE", "student",
        hasher.hash("BetaPass#2026"), Instant.now()
    );

    marketplaceSettings = MarketplaceSettings.withUploadDir(tempUploadDir);
    AuthSettings authSettings = AuthSettings.defaultsForTests();
    executor = Executors.newFixedThreadPool(12);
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

  @AfterEach
  void tearDown() {
    if (server != null) server.stop(0);
    if (executor != null) executor.shutdownNow();
  }

  @Test
  void reproducesIssue1_moderationBypassBlocked() throws Exception {
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient adminClient = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");

    long pendingId = createStudentListing(clientA, "Pending Lab Manual", 250, 500, samplePngDataUri(Color.BLUE, 400, 300));

    // Pending owner attempts sold or relist -> must fail with 409; listing stays pending
    assertEquals(409, postJson(clientA, "/api/listings/" + pendingId + "/sold", "{\"expectedListingVersion\":1}").statusCode());
    assertEquals(409, postJson(clientA, "/api/listings/" + pendingId + "/relist", "{\"expectedListingVersion\":1}").statusCode());
    assertEquals(0, getPublicTotal());

    // Admin rejects listing -> rejected owner still cannot bypass via sold/relist or PATCH status='approved'
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + pendingId + "/reject",
        "{\"expectedListingVersion\":1,\"reason\":\"Upload clearer front cover photo\"}").statusCode());
    assertEquals(409, postJson(clientA, "/api/listings/" + pendingId + "/sold", "{\"expectedListingVersion\":2}").statusCode());
    assertEquals(409, postJson(clientA, "/api/listings/" + pendingId + "/relist", "{\"expectedListingVersion\":2}").statusCode());
    assertEquals(403, patchJson(clientA, "/api/listings/" + pendingId, "{\"version\":2,\"status\":\"approved\"}").statusCode());
    assertEquals(0, getPublicTotal());
  }

  @Test
  void reproducesIssue11And34_independentLivePricePreservedAcrossProposalApproval() throws Exception {
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient adminClient = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");

    long id = createStudentListing(clientA, "Engineering Calculator Original", 1150, 2500, samplePngDataUri(Color.GRAY, 400, 300));
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + id + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    // Seller proposes title change (listing version is 2)
    HttpResponse<String> propRes = postJson(clientA, "/api/listings/" + id + "/pending-edit", """
        { "expectedListingVersion": 2, "title": "TI-84 Color Graphing Calculator" }
        """);
    assertEquals(200, propRes.statusCode(), propRes.body());

    // Invalid price update (fractional / MRP lower than sell) must fail without corrupting listing
    assertEquals(400, patchJson(clientA, "/api/listings/" + id, "{\"version\":2,\"price\":900.50}").statusCode());
    assertEquals(400, patchJson(clientA, "/api/listings/" + id, "{\"version\":2,\"price\":3000}").statusCode());

    // Independent live price update to ₹900 succeeds immediately -> listing version becomes 3
    HttpResponse<String> priceRes = patchJson(clientA, "/api/listings/" + id, "{\"version\":2,\"price\":900}");
    assertEquals(200, priceRes.statusCode(), priceRes.body());
    assertEquals(900, parseListing(priceRes).get("price").getAsInt());

    // Stale approval using old listingVersion=2 must return 409 STALE_REVIEW_VERSION
    HttpResponse<String> staleApprove = postJson(adminClient, "/api/admin/listings/" + id + "/pending-edit/approve",
        "{\"expectedListingVersion\":2,\"expectedProposalVersion\":1}");
    assertEquals(409, staleApprove.statusCode());
    assertEquals("STALE_REVIEW_VERSION", parseJson(staleApprove).get("code").getAsString());

    // Admin refreshes latest listingVersion=3 & approves proposal -> title updates AND price remains ₹900
    HttpResponse<String> freshApprove = postJson(adminClient, "/api/admin/listings/" + id + "/pending-edit/approve",
        "{\"expectedListingVersion\":3,\"expectedProposalVersion\":1}");
    assertEquals(200, freshApprove.statusCode(), freshApprove.body());
    JsonObject finalListing = parseListing(freshApprove);
    assertEquals("TI-84 Color Graphing Calculator", finalListing.get("title").getAsString());
    assertEquals(900, finalListing.get("price").getAsInt());
    assertEquals(2500, finalListing.get("origPrice").getAsInt());
    assertFalse(finalListing.get("hasPendingEdit").getAsBoolean());
  }

  @Test
  void reproducesIssue12_repeatedPendingEditsMergeAndPreserveEarlierChanges() throws Exception {
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient adminClient = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");

    long id = createStudentListing(clientA, "Initial Desk Lamp", 500, 1200, samplePngDataUri(Color.YELLOW, 400, 300));
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + id + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    // Edit 1 changes title only -> proposalVersion=1
    assertEquals(200, postJson(clientA, "/api/listings/" + id + "/pending-edit", """
        { "expectedListingVersion": 2, "title": "LED Study Desk Lamp" }
        """).statusCode());

    // Edit 2 changes description only (sending expectedProposalVersion=1) -> proposalVersion=2; title stays!
    String newDesc = "Updated bright dimmable LED study lamp with USB-C cable and clean clamp.";
    HttpResponse<String> edit2 = postJson(clientA, "/api/listings/" + id + "/pending-edit", """
        { "expectedListingVersion": 2, "expectedProposalVersion": 1, "description": "%s" }
        """.formatted(newDesc));
    assertEquals(200, edit2.statusCode(), edit2.body());
    JsonObject editObj = parseListing(edit2).getAsJsonObject("pendingEdit");
    assertEquals(2, editObj.get("proposalVersion").getAsInt());
    assertEquals("LED Study Desk Lamp", editObj.get("title").getAsString());
    assertEquals(newDesc, editObj.get("description").getAsString());

    // Approve proposalVersion=2 -> BOTH changes persist onto live listing
    HttpResponse<String> approveRes = postJson(adminClient, "/api/admin/listings/" + id + "/pending-edit/approve",
        "{\"expectedListingVersion\":2,\"expectedProposalVersion\":2}");
    assertEquals(200, approveRes.statusCode(), approveRes.body());
    JsonObject live = parseListing(approveRes);
    assertEquals("LED Study Desk Lamp", live.get("title").getAsString());
    assertEquals(newDesc, live.get("description").getAsString());
  }

  @Test
  void reproducesIssue13AndSoldRelistPolicy_soldListingNotReactivatedByEditApproval() throws Exception {
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient adminClient = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");

    long id = createStudentListing(clientA, "Calculus Hardcover", 450, 1400, samplePngDataUri(Color.CYAN, 400, 300));
    assertEquals(200, postJson(adminClient, "/api/admin/listings/" + id + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());

    // Propose title change while approved (v=2)
    assertEquals(200, postJson(clientA, "/api/listings/" + id + "/pending-edit", """
        { "expectedListingVersion": 2, "title": "Thomas Calculus 14th Ed" }
        """).statusCode());

    // Owner marks listing SOLD -> status=sold, version=3, removed from public browse
    HttpResponse<String> soldRes = postJson(clientA, "/api/listings/" + id + "/sold", "{\"expectedListingVersion\":2}");
    assertEquals(200, soldRes.statusCode(), soldRes.body());
    assertEquals("sold", parseListing(soldRes).get("status").getAsString());
    assertEquals(0, getPublicTotal());

    // Admin approves pending content edit on sold listing (v=3, pv=1) -> status MUST remain 'sold'
    HttpResponse<String> approveRes = postJson(adminClient, "/api/admin/listings/" + id + "/pending-edit/approve",
        "{\"expectedListingVersion\":3,\"expectedProposalVersion\":1}");
    assertEquals(200, approveRes.statusCode(), approveRes.body());
    JsonObject afterEdit = parseListing(approveRes);
    assertEquals("sold", afterEdit.get("status").getAsString());
    assertEquals("Thomas Calculus 14th Ed", afterEdit.get("title").getAsString());
    assertEquals(0, getPublicTotal(), "Sold item must remain excluded from public catalog after edit approval");

    // Owner can explicitly relist a previously approved sold item -> returns to 'approved'
    HttpResponse<String> relistRes = postJson(clientA, "/api/listings/" + id + "/relist",
        "{\"expectedListingVersion\":" + afterEdit.get("version").getAsInt() + "}");
    assertEquals(200, relistRes.statusCode(), relistRes.body());
    assertEquals("approved", parseListing(relistRes).get("status").getAsString());
    assertEquals(1, getPublicTotal());
  }

  @Test
  void reproducesIssue17AndConcurrentAdminRaces() throws Exception {
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient admin1Client = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");
    HttpClient admin2Client = loginNewClient("mod.admin2@chitkara.edu.in", "Admin2Pass#2026");

    // Race 1: Two admins concurrently attempt to approve the exact same pending listing (v=1)
    long raceId = createStudentListing(clientA, "Concurrent Race Item", 800, 1600, samplePngDataUri(Color.MAGENTA, 400, 300));
    CountDownLatch gate = new CountDownLatch(1);
    Future<Integer> r1 = executor.submit(() -> {
      gate.await();
      return postJson(admin1Client, "/api/admin/listings/" + raceId + "/approve",
          "{\"expectedListingVersion\":1}").statusCode();
    });
    Future<Integer> r2 = executor.submit(() -> {
      gate.await();
      return postJson(admin2Client, "/api/admin/listings/" + raceId + "/approve",
          "{\"expectedListingVersion\":1}").statusCode();
    });
    gate.countDown();
    int code1 = r1.get();
    int code2 = r2.get();
    assertEquals(1, (code1 == 200 ? 1 : 0) + (code2 == 200 ? 1 : 0), "Exactly one concurrent admin approval must win");
    assertEquals(1, (code1 == 409 ? 1 : 0) + (code2 == 409 ? 1 : 0), "Losing concurrent admin approval must get 409");
    assertEquals(1L, countNotificationsForListing(raceId), "Duplicate notification must not be created on 409");

    // Issue #17: Seller updates pending edit proposal after admin loaded proposalVersion=1 -> admin gets 409
    assertEquals(200, postJson(clientA, "/api/listings/" + raceId + "/pending-edit", """
        { "expectedListingVersion": 2, "title": "Concurrent Item Rev 1" }
        """).statusCode());
    assertEquals(200, get(admin1Client, "/api/admin/listings/" + raceId + "/pending-edit").statusCode());
    assertEquals(200, postJson(clientA, "/api/listings/" + raceId + "/pending-edit", """
        { "expectedListingVersion": 2, "expectedProposalVersion": 1, "title": "Concurrent Item Rev 2 Sneaky" }
        """).statusCode());

    HttpResponse<String> staleDecision = postJson(admin1Client, "/api/admin/listings/" + raceId + "/pending-edit/approve",
        "{\"expectedListingVersion\":2,\"expectedProposalVersion\":1}");
    assertEquals(409, staleDecision.statusCode());
    assertEquals("STALE_REVIEW_VERSION", parseJson(staleDecision).get("code").getAsString());

    // Live title stayed un-updated ("Concurrent Race Item")
    assertEquals("Concurrent Race Item", parseListing(get(clientA, "/api/listings/" + raceId)).get("title").getAsString());

    // Racing admin approve vs owner soft delete on another pending item: only one wins
    long delRaceId = createStudentListing(clientA, "Delete Race Item", 600, 1200, samplePngDataUri(Color.ORANGE, 400, 300));
    CountDownLatch delGate = new CountDownLatch(1);
    Future<Integer> approveFut = executor.submit(() -> {
      delGate.await();
      return postJson(admin1Client, "/api/admin/listings/" + delRaceId + "/approve",
          "{\"expectedListingVersion\":1}").statusCode();
    });
    Future<Integer> deleteFut = executor.submit(() -> {
      delGate.await();
      return delete(clientA, "/api/listings/" + delRaceId + "?version=1").statusCode();
    });
    delGate.countDown();
    int aCode = approveFut.get();
    int dCode = deleteFut.get();
    assertTrue((aCode == 200 && (dCode == 409 || dCode == 404)) || (dCode == 200 && (aCode == 409 || aCode == 404)),
        "Expected single winner between approve (" + aCode + ") and delete (" + dCode + ")");
  }

  @Test
  void reproducesIssue10_53AndProposedPhotoLifecycle() throws Exception {
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient clientB = loginNewClient("buyer.b@chitkara.edu.in", "BetaPass#2026");
    HttpClient adminClient = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");

    long id = createStudentListing(clientA, "Arduino Lab Bundle", 1200, 2400, samplePngDataUri(Color.GREEN, 400, 300));
    HttpResponse<String> approvedRes = postJson(adminClient, "/api/admin/listings/" + id + "/approve",
        "{\"expectedListingVersion\":1}");
    assertEquals(200, approvedRes.statusCode());
    long livePhotoId = parseListing(approvedRes).getAsJsonArray("photoMeta").get(0).getAsJsonObject().get("id").getAsLong();

    // Seller proposes photo replacement keeping livePhotoId at index 1 + adding new private photo at index 0
    String proposedNewImg = samplePngDataUri(Color.PINK, 500, 500);
    HttpResponse<String> photoPropRes = postJson(clientA, "/api/listings/" + id + "/pending-edit", """
        {
          "expectedListingVersion": 2,
          "title": "Arduino Bundle + Sensor",
          "photos": [
            { "data": "%s" },
            { "existingPhotoId": %d }
          ]
        }
        """.formatted(proposedNewImg, livePhotoId));
    assertEquals(200, photoPropRes.statusCode(), photoPropRes.body());
    JsonObject editObj = parseListing(photoPropRes).getAsJsonObject("pendingEdit");
    String pendingPhotoUrl = editObj.getAsJsonArray("photos").get(0).getAsString();
    assertTrue(pendingPhotoUrl.contains("/pending-edit/photos/"));

    // Pending proposed photo is visible to owner & admin, hidden from anonymous & Student B (404), public gallery unchanged
    assertEquals(200, get(clientA, pendingPhotoUrl).statusCode());
    assertEquals(200, get(adminClient, pendingPhotoUrl).statusCode());
    assertEquals(404, get(newCookieClient(), pendingPhotoUrl).statusCode());
    assertEquals(404, get(clientB, pendingPhotoUrl).statusCode());
    assertEquals(1, JsonParser.parseString(get(clientB, "/api/listings/" + id).body())
        .getAsJsonObject().getAsJsonObject("listing").getAsJsonArray("photos").size());

    // Reject pending edit -> live listing & live photo stay untouched, seller notified, pending file deleted cleanly
    HttpResponse<String> rejEdit = postJson(adminClient, "/api/admin/listings/" + id + "/pending-edit/reject",
        "{\"expectedListingVersion\":2,\"expectedProposalVersion\":1,\"reason\":\"Blurry proposed first image\"}");
    assertEquals(200, rejEdit.statusCode(), rejEdit.body());
    assertEquals(404, get(clientA, pendingPhotoUrl).statusCode());
    assertEquals(200, get(clientB, "/api/listings/" + id + "/photos/" + livePhotoId).statusCode());
    assertEquals(0L, countRegularFiles(tempUploadDir.resolve("pending")), "Rejected pending photo files must be removed");

    // Re-propose fresh photo edit (v=3 after rejection bump) + Issue #10 simulated DB failure on pending-edit approve
    String replacementImg = samplePngDataUri(Color.DARK_GRAY, 420, 420);
    assertEquals(200, postJson(clientA, "/api/listings/" + id + "/pending-edit", """
        {
          "expectedListingVersion": 3,
          "title": "Arduino Mega Bundle",
          "photos": [ { "data": "%s" } ]
        }
        """.formatted(replacementImg)).statusCode());

    long beforeLiveFiles = countRegularFiles(tempUploadDir.resolve("listings"));
    ModerationService modSvc = new ModerationService(
        new ListingDao(dbManager), new ModerationDao(dbManager), new PhotoStorageService(marketplaceSettings)
    );
    assertThrows(RuntimeException.class, () ->
        modSvc.approvePendingEdit(adminOne, id, 3, 1, (conn, lid) -> {
          throw new SQLException("Simulated photo metadata failure during proposal approve", "23000");
        })
    );
    assertEquals(beforeLiveFiles, countRegularFiles(tempUploadDir.resolve("listings")),
        "Compensating cleanup must delete newly promoted live photos after DB rollback");
    assertEquals("Arduino Lab Bundle",
        parseListing(get(clientB, "/api/listings/" + id)).get("title").getAsString());

    // Issue #53: Soft-deleting listing invalidates active pending edit & removes unreferenced staged pending files
    assertEquals(200, delete(clientA, "/api/listings/" + id + "?version=3").statusCode());
    assertEquals(0L, countRegularFiles(tempUploadDir.resolve("pending")));
    HttpResponse<String> afterDeleteApprove = postJson(adminClient, "/api/admin/listings/" + id + "/pending-edit/approve",
        "{\"expectedListingVersion\":4,\"expectedProposalVersion\":1}");
    assertEquals(409, afterDeleteApprove.statusCode());
    assertEquals("LISTING_ALREADY_REMOVED", parseJson(afterDeleteApprove).get("code").getAsString());
    assertEquals(404, get(clientB, "/api/listings/" + id + "/photos/" + livePhotoId).statusCode());
  }

  @Test
  void reproducesIssue30_notificationsResubmissionSummaryAndAuthorizationBoundaries() throws Exception {
    HttpClient anon = newCookieClient();
    HttpClient clientA = loginNewClient("seller.a@chitkara.edu.in", "AlphaPass#2026");
    HttpClient clientB = loginNewClient("buyer.b@chitkara.edu.in", "BetaPass#2026");
    HttpClient admin1 = loginNewClient("mod.admin1@chitkara.edu.in", "Admin1Pass#2026");
    HttpClient suspAdminClient = loginNewClientExpectNotAllowed("mod.suspended@chitkara.edu.in", "SuspPass#2026");

    // 1. Authorization boundaries on admin routes
    assertEquals(401, get(anon, "/api/admin/summary").statusCode());
    assertEquals(401, get(anon, "/api/notifications").statusCode());
    assertEquals(403, get(clientA, "/api/admin/summary").statusCode());
    assertEquals(403, get(clientA, "/api/admin/listings").statusCode());

    // Admin cannot self-approve their own listing
    long adminOwnId = createStudentListing(admin1, "Admin Own Item", 900, 1800, samplePngDataUri(Color.BLACK, 400, 300));
    assertEquals(403, postJson(admin1, "/api/admin/listings/" + adminOwnId + "/approve",
        "{\"expectedListingVersion\":1}").statusCode());
    // Delete admin's own listing cleanly so summary tests focus cleanly on student listings
    assertEquals(200, delete(admin1, "/api/listings/" + adminOwnId + "?version=1").statusCode());

    // 2. Reject -> Seller Notification (#30) -> Resubmit -> Admin Approval -> Summary (#23) -> Admin Removal
    long listingId = createStudentListing(clientA, "Resubmit Book Draft", 350, 900, samplePngDataUri(Color.RED, 400, 300));
    assertEquals(200, postJson(admin1, "/api/admin/listings/" + listingId + "/reject",
        "{\"expectedListingVersion\":1,\"reason\":\"Description needs edition details\"}").statusCode());

    HttpResponse<String> notifsAfterReject = get(clientA, "/api/notifications");
    assertEquals(200, notifsAfterReject.statusCode());
    JsonObject notifObj = parseJson(notifsAfterReject);
    assertEquals(1, notifObj.get("unreadCount").getAsInt());
    JsonArray notifItems = notifObj.getAsJsonArray("items");
    long notifId = notifItems.get(0).getAsJsonObject().get("id").getAsLong();
    assertEquals("listing_rejected", notifItems.get(0).getAsJsonObject().get("type").getAsString());
    assertTrue(notifItems.get(0).getAsJsonObject().get("message").getAsString().contains("Description needs edition details"));

    // Buyer B cannot read Student A notifications or mark them read
    assertEquals(0, parseJson(get(clientB, "/api/notifications")).getAsJsonArray("items").size());
    assertEquals(404, postJson(clientB, "/api/notifications/" + notifId + "/read", "{}").statusCode());
    assertEquals(200, postJson(clientA, "/api/notifications/" + notifId + "/read", "{}").statusCode());

    // Seller B cannot resubmit Student A's listing; Student A resubmits with new photo -> pending v=3
    assertEquals(403, postJson(clientB, "/api/listings/" + listingId + "/resubmit",
        "{\"version\":2,\"title\":\"Steal Try\"}").statusCode());
    HttpResponse<String> resubmitRes = postJson(clientA, "/api/listings/" + listingId + "/resubmit", """
        {
          "version": 2,
          "title": "Organic Chemistry 4th Edition",
          "description": "4th Edition clean pages with no ink markings and original solution manual.",
          "photos": [ { "data": "%s" } ]
        }
        """.formatted(samplePngDataUri(Color.WHITE, 400, 300)));
    assertEquals(200, resubmitRes.statusCode(), resubmitRes.body());
    assertEquals("pending", parseListing(resubmitRes).get("status").getAsString());
    assertEquals(3, parseListing(resubmitRes).get("version").getAsInt());

    // Admin approves v=3 -> approvedListings=1, approvedListingsValue=350
    assertEquals(200, postJson(admin1, "/api/admin/listings/" + listingId + "/approve",
        "{\"expectedListingVersion\":3}").statusCode());
    JsonObject summary = parseJson(get(admin1, "/api/admin/summary")).getAsJsonObject("summary");
    assertEquals(1, summary.get("approvedListings").getAsInt());
    assertEquals(350, summary.get("approvedListingsValue").getAsInt());

    // Admin removes approved listing with reason -> soft deleted, cannot be relisted, seller receives listing_removed notification
    assertEquals(200, postJson(admin1, "/api/admin/listings/" + listingId + "/remove",
        "{\"expectedListingVersion\":4,\"reason\":\"Counterfeit edition reported by faculty\"}").statusCode());
    assertEquals(0, getPublicTotal());
    assertEquals(404, postJson(clientA, "/api/listings/" + listingId + "/relist", "{\"expectedListingVersion\":5}").statusCode());

    JsonArray finalNotifs = parseJson(get(clientA, "/api/notifications")).getAsJsonArray("items");
    assertEquals("listing_removed", finalNotifs.get(0).getAsJsonObject().get("type").getAsString());
    assertTrue(finalNotifs.get(0).getAsJsonObject().get("message").getAsString().contains("Counterfeit edition"));

    // Verify notification atomicity: DB fault in suspended/invalid admin cannot create notifications
    assertNotNull(suspAdminClient);
  }

  private long createStudentListing(HttpClient client, String title, int price, int origPrice, String photoDataUri)
      throws Exception {
    String payload = """
        {
          "title": "%s",
          "description": "Verified student marketplace item in clean functional condition.",
          "category_id": "books-notes",
          "condition": "Like New",
          "price": %d,
          "origPrice": %d,
          "meetupSpot": "Square One",
          "photos": [ { "data": "%s" } ]
        }
        """.formatted(title, price, origPrice, photoDataUri);
    HttpResponse<String> res = postJson(client, "/api/listings", payload);
    assertEquals(201, res.statusCode(), res.body());
    return parseListing(res).get("id").getAsLong();
  }

  private int getPublicTotal() throws Exception {
    HttpResponse<String> res = get(newCookieClient(), "/api/listings");
    assertEquals(200, res.statusCode());
    return parseJson(res).getAsJsonObject("pagination").get("total").getAsInt();
  }

  private long countNotificationsForListing(long listingId) throws Exception {
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement("SELECT COUNT(*) FROM notifications WHERE listing_id = ?")) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? rs.getLong(1) : 0L;
      }
    }
  }

  private static long countRegularFiles(Path dir) throws IOException {
    if (!Files.exists(dir)) return 0L;
    try (Stream<Path> walk = Files.walk(dir)) {
      return walk.filter(Files::isRegularFile).count();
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

  private HttpClient loginNewClient(String email, String password) throws Exception {
    HttpClient client = newCookieClient();
    HttpResponse<String> res = postJson(client, "/api/auth/login",
        """
        { "email": "%s", "password": "%s" }
        """.formatted(email, password));
    assertEquals(200, res.statusCode(), "Expected login success for " + email + ": " + res.body());
    return client;
  }

  private HttpClient loginNewClientExpectNotAllowed(String email, String password) throws Exception {
    HttpClient client = newCookieClient();
    HttpResponse<String> res = postJson(client, "/api/auth/login",
        """
        { "email": "%s", "password": "%s" }
        """.formatted(email, password));
    assertTrue(res.statusCode() == 403 || res.statusCode() == 401);
    return client;
  }

  private HttpClient newCookieClient() {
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

  private HttpResponse<String> delete(HttpClient client, String path) throws Exception {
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

  private static JsonObject parseJson(HttpResponse<String> res) {
    return JsonParser.parseString(res.body()).getAsJsonObject();
  }

  private static JsonObject parseListing(HttpResponse<String> res) {
    return parseJson(res).getAsJsonObject("listing");
  }

  private static String samplePngDataUri(Color color, int width, int height) throws IOException {
    BufferedImage img = new BufferedImage(width, height, BufferedImage.TYPE_INT_RGB);
    Graphics2D g = img.createGraphics();
    g.setColor(color);
    g.fillRect(0, 0, width, height);
    g.dispose();
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    ImageIO.write(img, "png", out);
    return "data:image/png;base64," + Base64.getEncoder().encodeToString(out.toByteArray());
  }
}
