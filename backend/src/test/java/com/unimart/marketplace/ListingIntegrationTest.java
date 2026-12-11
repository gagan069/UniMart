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
import com.unimart.dao.UserDao;
import com.unimart.db.DatabaseManager;
import com.unimart.db.DatabaseReadiness;
import com.unimart.marketplace.ListingService.CreateListingCommand;
import com.unimart.marketplace.PhotoStorageService.PhotoUploadInput;
import com.unimart.model.AuthUser;
import com.unimart.model.ListingRecord;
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
import java.nio.charset.StandardCharsets;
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
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Full end-to-end M4.1 HTTP + MySQL + local photo storage integration tests against an isolated *_test schema
 * and @TempDir upload directory.
 */
@EnabledIfSystemProperty(named = "unimart.test.db.enabled", matches = "true")
class ListingIntegrationTest {
  private static AppConfig testConfig;
  private static DatabaseManager dbManager;

  @TempDir
  Path tempUploadDir;

  private HttpServer server;
  private ExecutorService executor;
  private int port;
  private MarketplaceSettings marketplaceSettings;
  private AuthUser adminUser;
  private AuthUser studentA;
  private AuthUser studentB;

  @BeforeAll
  static void initIsolatedTestDb() {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name",
        "unimart".equalsIgnoreCase(base.dbName()) ? "unimart_test" : base.dbName());
    if (!testDb.toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing to run destructive marketplace tests against non-test DB: " + testDb);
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
    assertTrue(readiness.ready(), "Expected V003 marketplace schema in " + testDb + ": " + readiness.message());
  }

  @BeforeEach
  void setUp() throws Exception {
    cleanTestTables();
    PasswordHasher hasher = new PasswordHasher();
    UserDao userDao = new UserDao(dbManager);
    adminUser = userDao.upsertDevelopmentAccount(
        "M4 Admin", "m4.admin@chitkara.edu.in", "ADMIN-M4", "Administration", "admin",
        hasher.hash("AdminPass#2026"), Instant.now()
    );
    studentA = userDao.upsertDevelopmentAccount(
        "Student Alpha", "alpha.m4@chitkara.edu.in", "2110990101", "CSE", "student",
        hasher.hash("AlphaPass#2026"), Instant.now()
    );
    studentB = userDao.upsertDevelopmentAccount(
        "Student Beta", "beta.m4@chitkara.edu.in", "2110990102", "ECE", "student",
        hasher.hash("BetaPass#2026"), Instant.now()
    );

    marketplaceSettings = MarketplaceSettings.withUploadDir(tempUploadDir);
    AuthSettings authSettings = AuthSettings.defaultsForTests();
    executor = Executors.newFixedThreadPool(8);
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
  void enforcesSessionCreationVisibilityOwnershipVersioningAndSoftDelete() throws Exception {
    HttpClient anonClient = newCookieClient();
    HttpClient clientA = newCookieClient();
    HttpClient clientB = newCookieClient();
    HttpClient adminClient = newCookieClient();

    login(clientA, "alpha.m4@chitkara.edu.in", "AlphaPass#2026");
    login(clientB, "beta.m4@chitkara.edu.in", "BetaPass#2026");
    login(adminClient, "m4.admin@chitkara.edu.in", "AdminPass#2026");

    String photoDataUri = samplePngDataUri(new Color(40, 90, 140), 800, 600);
    String secondPhotoDataUri = samplePngDataUri(new Color(140, 40, 40), 700, 700);
    String createPayload = """
        {
          "seller_id": %d,
          "status": "approved",
          "title": "PS5",
          "description": "Sony PlayStation 5 Disc Edition bought this semester with original box.",
          "category_id": "electronics-gadgets",
          "condition": "Like New",
          "price": 34500,
          "origPrice": 54990,
          "meetupSpot": "Square One",
          "photos": [
            { "data": "%s" },
            { "data": "%s" }
          ]
        }
        """.formatted(studentB.id(), photoDataUri, secondPhotoDataUri);

    // 1. Anonymous and CSRF-missing mutations must be rejected cleanly
    assertEquals(401, postJson(anonClient, "/api/listings", createPayload, true).statusCode());

    HttpRequest missingHeaderReq = HttpRequest.newBuilder(uri("/api/listings"))
        .header("Origin", "http://127.0.0.1:5173")
        .header("Content-Type", "application/json")
        .POST(HttpRequest.BodyPublishers.ofString(createPayload))
        .build();
    assertEquals(403, clientA.send(missingHeaderReq, HttpResponse.BodyHandlers.ofString()).statusCode());

    // 2. Authenticated creation ignores spoofed seller_id/status, starts pending v1, hides base64
    HttpResponse<String> createRes = postJson(clientA, "/api/listings", createPayload, true);
    assertEquals(201, createRes.statusCode(), createRes.body());
    JsonObject createdListing = JsonParser.parseString(createRes.body()).getAsJsonObject().getAsJsonObject("listing");
    long listingId = createdListing.get("id").getAsLong();
    assertEquals(studentA.id(), createdListing.get("seller_id").getAsLong());
    assertEquals("pending", createdListing.get("status").getAsString());
    assertEquals(1, createdListing.get("version").getAsInt());
    assertEquals("PS5", createdListing.get("title").getAsString());
    assertFalse(createRes.body().contains("data:image/png;base64"));
    assertFalse(createdListing.has("seller_email"));

    JsonArray photos = createdListing.getAsJsonArray("photos");
    assertEquals(2, photos.size());
    String photoUrl0 = photos.get(0).getAsString();
    String photoUrl1 = photos.get(1).getAsString();
    assertTrue(photoUrl0.startsWith("/api/listings/" + listingId + "/photos/"));

    // 3. Public browse hides pending listing; owner & admin can read private listing and photos; Student B/anon get 404
    JsonObject publicList = JsonParser.parseString(get(anonClient, "/api/listings").body()).getAsJsonObject();
    assertEquals(0, publicList.getAsJsonArray("items").size());

    assertEquals(401, get(anonClient, "/api/listings/mine").statusCode());
    assertEquals(405, clientA.send(HttpRequest.newBuilder(uri("/api/listings/mine"))
        .header("Origin", "http://127.0.0.1:5173")
        .header("X-Requested-With", "UniMart")
        .DELETE().build(), HttpResponse.BodyHandlers.ofString()).statusCode());
    assertEquals(400, get(anonClient, "/api/listings/not-an-id").statusCode());

    assertEquals(404, get(anonClient, "/api/listings/" + listingId).statusCode());
    assertEquals(404, get(clientB, "/api/listings/" + listingId).statusCode());
    assertEquals(404, get(anonClient, photoUrl0).statusCode());
    assertEquals(404, get(clientB, photoUrl0).statusCode());

    assertEquals(200, get(clientA, "/api/listings/" + listingId).statusCode());
    assertEquals(200, get(adminClient, "/api/listings/" + listingId).statusCode());

    HttpResponse<byte[]> ownerPhotoRes = clientA.send(
        HttpRequest.newBuilder(uri(photoUrl0)).GET().build(),
        HttpResponse.BodyHandlers.ofByteArray()
    );
    assertEquals(200, ownerPhotoRes.statusCode());
    assertEquals("image/png", ownerPhotoRes.headers().firstValue("Content-Type").orElse(""));
    assertTrue(ownerPhotoRes.headers().firstValue("Cache-Control").orElse("").contains("no-store"));

    HttpResponse<byte[]> thumbRes = clientA.send(
        HttpRequest.newBuilder(uri(photoUrl1 + "?variant=thumb")).GET().build(),
        HttpResponse.BodyHandlers.ofByteArray()
    );
    assertEquals(200, thumbRes.statusCode());
    assertEquals("image/jpeg", thumbRes.headers().firstValue("Content-Type").orElse(""));
    assertEquals(404, get(clientA, "/api/listings/" + listingId + "/photos/999999").statusCode());

    // 4. Ownership, disallowed status changes, version concurrency, approved-edit lock
    assertEquals(403, patchJson(clientB, "/api/listings/" + listingId, "{\"version\":1,\"price\":30000}").statusCode());
    assertEquals(403, patchJson(clientA, "/api/listings/" + listingId, "{\"version\":1,\"status\":\"approved\"}").statusCode());

    HttpResponse<String> patchOk = patchJson(clientA, "/api/listings/" + listingId, """
        { "version": 1, "price": 32000, "meetupSpot": "Turing Block" }
        """);
    assertEquals(200, patchOk.statusCode(), patchOk.body());
    JsonObject patched = JsonParser.parseString(patchOk.body()).getAsJsonObject().getAsJsonObject("listing");
    assertEquals(2, patched.get("version").getAsInt());
    assertEquals("pending", patched.get("status").getAsString());
    assertEquals("Turing Block", patched.get("meetupSpot").getAsString());

    // Stale version rejected with HTTP 409
    assertEquals(409, patchJson(clientA, "/api/listings/" + listingId, "{\"version\":1,\"price\":31000}").statusCode());

    // Soft delete preserves row + seller reference in DB while hiding from public/owner endpoints
    assertEquals(403, delete(clientB, "/api/listings/" + listingId).statusCode());
    assertEquals(409, delete(clientA, "/api/listings/" + listingId + "?version=1").statusCode());
    assertEquals(200, delete(clientA, "/api/listings/" + listingId + "?version=2").statusCode());
    assertEquals(404, get(clientA, "/api/listings/" + listingId).statusCode());
    assertEquals(404, get(clientA, photoUrl0).statusCode());
    assertEquals(0, JsonParser.parseString(get(clientA, "/api/listings/mine").body())
        .getAsJsonObject().getAsJsonArray("items").size());

    // Verify row still persisted softly in MySQL and fresh DAO reads reflect soft deletion
    ListingDao freshDao = new ListingDao(new DatabaseManager(testConfig));
    assertTrue(freshDao.findById(listingId).isEmpty());
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement("SELECT seller_id, deleted_at, version FROM listings WHERE id = ?")) {
      stmt.setLong(1, listingId);
      try (ResultSet rs = stmt.executeQuery()) {
        assertTrue(rs.next());
        assertEquals(studentA.id(), rs.getLong("seller_id"));
        assertNotNull(rs.getTimestamp("deleted_at"));
        assertEquals(3, rs.getInt("version"));
      }
    }

    // Approved listing blocks direct content edits (409) while allowing valid price-only PATCH (200)
    ListingRecord approvedFixture = insertFixtureListing(studentA.id(), "approved", "M2 MacBook Stand",
        "Aluminium adjustable desk riser used lightly in hostel room.", "electronics-gadgets", "Good", 1200, 2400);
    assertEquals(409, patchJson(clientA, "/api/listings/" + approvedFixture.id(),
        "{\"version\":1,\"title\":\"Blocked Direct Title\"}").statusCode());
    HttpResponse<String> livePricePatch = patchJson(clientA, "/api/listings/" + approvedFixture.id(),
        "{\"version\":1,\"price\":999}");
    assertEquals(200, livePricePatch.statusCode(), livePricePatch.body());
    assertEquals(2, JsonParser.parseString(livePricePatch.body()).getAsJsonObject()
        .getAsJsonObject("listing").get("version").getAsInt());
  }

  @Test
  void enforcesPhotoLimitsAndCompensatesFailuresWithoutPartialState() throws Exception {
    HttpClient clientA = newCookieClient();
    login(clientA, "alpha.m4@chitkara.edu.in", "AlphaPass#2026");

    String validImg = samplePngDataUri(new Color(20, 120, 80), 400, 400);

    // >4 photos rejected
    String fivePhotosPayload = """
        {
          "title": "3M Adhesive Hooks",
          "description": "Pack of heavy-duty removable wall hooks for hostel rooms.",
          "category_id": "hostel-room-essentials",
          "condition": "Brand New",
          "price": 199,
          "meetupSpot": "Hostel Gate",
          "photos": [{"data":"%s"},{"data":"%s"},{"data":"%s"},{"data":"%s"},{"data":"%s"}]
        }
        """.formatted(validImg, validImg, validImg, validImg, validImg);
    assertEquals(400, postJson(clientA, "/api/listings", fivePhotosPayload, true).statusCode());

    // Non-image disguised payload rejected
    String svgDataUri = "data:image/png;base64,"
        + Base64.getEncoder().encodeToString("<svg xmlns='http://www.w3.org/2000/svg'></svg>".getBytes(StandardCharsets.UTF_8));
    String badImagePayload = """
        {
          "title": "Bad Upload Test",
          "description": "Attempting to upload an inline SVG masquerading as a PNG image.",
          "category_id": "other",
          "condition": "Good",
          "price": 150,
          "meetupSpot": "Square One",
          "photos": [{"data":"%s"}]
        }
        """.formatted(svgDataUri);
    assertEquals(400, postJson(clientA, "/api/listings", badImagePayload, true).statusCode());

    // Failure injection 1: simulated DB failure AFTER listing insert & BEFORE photo metadata insert
    ListingDao dao = new ListingDao(dbManager);
    PhotoStorageService storage = new PhotoStorageService(marketplaceSettings);
    ListingService service = new ListingService(dao, storage);

    CreateListingCommand cmd = new CreateListingCommand(
        "Atomic Rollback Test",
        "Verifies SQL rollback and uploaded image compensation cleanup after failure.",
        "books-notes",
        null,
        "Like New",
        350,
        700,
        "Library Entrance",
        false,
        List.of(new PhotoUploadInput(validImg))
    );

    assertThrows(RuntimeException.class, () ->
        service.createListing(studentA, cmd, null, (conn, newListingId) -> {
          throw new SQLException("Simulated photo metadata constraint failure", "23000");
        })
    );

    assertEquals(0L, countRows("listings"), "Listing transaction must roll back on DB failure");
    assertEquals(0L, countRows("listing_photos"), "Photo metadata transaction must roll back on DB failure");
    assertEquals(0L, countRegularFiles(tempUploadDir), "All staged and promoted files must be deleted on DB failure");

    // Failure injection 2: simulated filesystem failure mid-staging
    assertThrows(RuntimeException.class, () ->
        service.createListing(studentA, cmd, idx -> {
          throw new IOException("Simulated disk full error");
        }, null)
    );
    assertEquals(0L, countRows("listings"));
    assertEquals(0L, countRegularFiles(tempUploadDir));
  }

  @Test
  void supportsSearchFilteringSortingPaginationAndVisibilityRules() throws Exception {
    insertFixtureListing(studentA.id(), "approved", "TI-84 Graphing Calculator",
        "Color graphing calculator approved for engineering calculus and physics exams.",
        "lab-engineering-gear", "Like New", 2500, 6999);
    insertFixtureListing(studentA.id(), "approved", "Calculus Starter Workbook",
        "Solved multivariable calculus practice book with neat notes.",
        "books-notes", "Good", 400, 1200);
    insertFixtureListing(studentB.id(), "approved", "Arduino Uno Kit",
        "Complete microcontroller kit with sensors and breadboard cables.",
        "lab-engineering-gear", "Brand New", 1100, 2200);

    // Non-public items must NEVER appear in GET /api/listings
    insertFixtureListing(studentA.id(), "pending", "Pending Graphing Calculator",
        "Still waiting for admin approval should never appear publicly.",
        "lab-engineering-gear", "Good", 2400, 5000);
    insertFixtureListing(studentA.id(), "rejected", "Rejected Graphing Calculator",
        "Rejected listing must remain hidden from public marketplace searches.",
        "lab-engineering-gear", "Fair", 2300, 5000);
    ListingRecord soldItem = insertFixtureListing(studentB.id(), "sold", "Sold Graphing Calculator",
        "Already sold item should be excluded from public catalog.",
        "lab-engineering-gear", "Good", 2100, 5000);

    HttpClient anon = newCookieClient();

    // Two-word query + category + price filter
    HttpResponse<String> searchRes = get(anon,
        "/api/listings?q=Graphing+Calculator&category=lab-engineering-gear&minPrice=2000&maxPrice=3000");
    assertEquals(200, searchRes.statusCode());
    JsonArray items = JsonParser.parseString(searchRes.body()).getAsJsonObject().getAsJsonArray("items");
    assertEquals(1, items.size());
    assertEquals("TI-84 Graphing Calculator", items.get(0).getAsJsonObject().get("title").getAsString());

    // Searching internal status keywords like "pending" or mid-word substrings ("art" vs "Starter") must not match
    HttpResponse<String> statusSearchRes = get(anon, "/api/listings?q=pending");
    assertEquals(200, statusSearchRes.statusCode());
    assertEquals(0, JsonParser.parseString(statusSearchRes.body()).getAsJsonObject().getAsJsonArray("items").size());

    HttpResponse<String> midWordSearchRes = get(anon, "/api/listings?q=art");
    assertEquals(200, midWordSearchRes.statusCode());
    assertEquals(0, JsonParser.parseString(midWordSearchRes.body()).getAsJsonObject().getAsJsonArray("items").size());

    // Invalid sort expression rejected cleanly; SQL injection query parameterized safely
    assertEquals(400, get(anon, "/api/listings?sort=price%3B+DROP+TABLE+listings").statusCode());
    assertEquals(200, get(anon, "/api/listings?q=%25%27%3B+DROP+TABLE+users%3B--").statusCode());

    // Valid sort + pagination + max pageSize clamp (50) + public cacheable photo retrieval
    HttpResponse<String> sortedPage = get(anon, "/api/listings?sort=price-asc&page=1&limit=2");
    assertEquals(200, sortedPage.statusCode());
    JsonObject sortedObj = JsonParser.parseString(sortedPage.body()).getAsJsonObject();
    JsonArray sortedItems = sortedObj.getAsJsonArray("items");
    assertEquals(2, sortedItems.size());
    assertEquals(400, sortedItems.get(0).getAsJsonObject().get("price").getAsInt());
    assertEquals(1100, sortedItems.get(1).getAsJsonObject().get("price").getAsInt());
    assertEquals(3, sortedObj.getAsJsonObject("pagination").get("total").getAsInt());

    HttpResponse<String> clampedRes = get(anon, "/api/listings?limit=500");
    assertEquals(50, JsonParser.parseString(clampedRes.body())
        .getAsJsonObject().getAsJsonObject("pagination").get("pageSize").getAsInt());

    // Public photo on approved listing is readable anonymously with public cache header; sold listing excluded publicly
    String approvedPhotoUrl = sortedItems.get(0).getAsJsonObject().get("image").getAsString();
    HttpResponse<byte[]> pubPhoto = anon.send(HttpRequest.newBuilder(uri(approvedPhotoUrl)).GET().build(),
        HttpResponse.BodyHandlers.ofByteArray());
    assertEquals(200, pubPhoto.statusCode());
    assertTrue(pubPhoto.headers().firstValue("Cache-Control").orElse("").contains("public"));
    assertEquals(404, get(anon, "/api/listings/" + soldItem.id()).statusCode());
  }

  @Test
  void multiConditionFilteringRunsOnServerBeforePaginationAcross105Listings() throws Exception {
    UserDao userDao = new UserDao(dbManager);
    AuthUser seller = userDao.findByEmail("alpha.m4@chitkara.edu.in").orElseThrow();

    // Insert 105 approved fixtures directly:
    // - 60 cheapest "Good" items (prices 101..160) fill the first 50 unfiltered records completely
    // - 30 "Like New" items (prices 2001..2030) and 15 "Fair" items (prices 3001..3015) sit outside top 50
    String sql = """
        INSERT INTO listings (
          seller_id, title, description, category_id, item_condition,
          price, original_price, meetup_spot, has_notes, status, version, last_approved_at
        )
        VALUES (?, ?, ?, 'books-notes', ?, ?, ?, 'Library Entrance', FALSE, 'approved', 1, CURRENT_TIMESTAMP)
        """;
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      for (int i = 1; i <= 105; i++) {
        String condition;
        int price;
        if (i <= 60) {
          condition = "Good";
          price = 100 + i;
        } else if (i <= 90) {
          condition = "Like New";
          price = 2000 + (i - 60);
        } else {
          condition = "Fair";
          price = 3000 + (i - 90);
        }
        stmt.setLong(1, seller.id());
        stmt.setString(2, "Scale Fixture Item " + i);
        stmt.setString(3, "Fixture listing description for multi-condition server pagination test #" + i);
        stmt.setString(4, condition);
        stmt.setInt(5, price);
        stmt.setInt(6, price + 500);
        stmt.addBatch();
      }
      stmt.executeBatch();
    }

    HttpClient anon = newCookieClient();

    // Unfiltered page 1 (size 50) contains only the 50 cheapest Good items — zero Like New or Fair items
    HttpResponse<String> top50Res = get(anon, "/api/listings?sort=price-asc&page=1&pageSize=50");
    assertEquals(200, top50Res.statusCode(), top50Res.body());
    JsonObject top50Obj = JsonParser.parseString(top50Res.body()).getAsJsonObject();
    assertTrue(top50Obj.getAsJsonObject("pagination").get("total").getAsInt() >= 105);
    for (var el : top50Obj.getAsJsonArray("items")) {
      String cond = el.getAsJsonObject().get("condition").getAsString();
      assertEquals("Good", cond);
    }

    // Server-side multi-condition query (?condition=Like New,Fair) across all 105+ rows
    HttpResponse<String> multiPage2 = get(
        anon,
        "/api/listings?condition=Like%20New,Fair&sort=price-asc&page=2&pageSize=25"
    );
    assertEquals(200, multiPage2.statusCode(), multiPage2.body());
    JsonObject multiObj = JsonParser.parseString(multiPage2.body()).getAsJsonObject();
    JsonObject pag = multiObj.getAsJsonObject("pagination");
    assertEquals(45, pag.get("total").getAsInt());
    assertEquals(2, pag.get("page").getAsInt());
    assertEquals(25, pag.get("pageSize").getAsInt());
    assertEquals(2, pag.get("totalPages").getAsInt());
    JsonArray page2Items = multiObj.getAsJsonArray("items");
    assertEquals(20, page2Items.size());
    for (var el : page2Items) {
      String cond = el.getAsJsonObject().get("condition").getAsString();
      assertTrue("Like New".equals(cond) || "Fair".equals(cond), "Unexpected condition on page 2: " + cond);
    }

    // Repeated query param form (?condition=Like New&condition=Fair) must also work identically
    HttpResponse<String> repeatedRes = get(
        anon,
        "/api/listings?condition=Like%20New&condition=Fair&sort=price-asc&page=1&pageSize=25"
    );
    assertEquals(200, repeatedRes.statusCode(), repeatedRes.body());
    JsonObject repeatedObj = JsonParser.parseString(repeatedRes.body()).getAsJsonObject();
    assertEquals(45, repeatedObj.getAsJsonObject("pagination").get("total").getAsInt());
    assertEquals(25, repeatedObj.getAsJsonArray("items").size());

    // Mixed condition & conditions aliases (?condition=Like New&conditions=Fair) preserve all values before pagination
    HttpResponse<String> mixedAliasRes = get(
        anon,
        "/api/listings?condition=Like%20New&conditions=Fair&sort=price-asc&page=2&pageSize=25"
    );
    assertEquals(200, mixedAliasRes.statusCode(), mixedAliasRes.body());
    JsonObject mixedAliasObj = JsonParser.parseString(mixedAliasRes.body()).getAsJsonObject();
    assertEquals(45, mixedAliasObj.getAsJsonObject("pagination").get("total").getAsInt());
    assertEquals(20, mixedAliasObj.getAsJsonArray("items").size());

    // Invalid condition inside multi-condition filter fails with 400
    assertEquals(400, get(anon, "/api/listings?condition=Like%20New,NotARealCondition").statusCode());
  }

  private ListingRecord insertFixtureListing(
      long sellerId,
      String status,
      String title,
      String description,
      String categoryId,
      String condition,
      int price,
      int originalPrice
  ) throws Exception {
    PhotoStorageService storage = new PhotoStorageService(marketplaceSettings);
    PhotoStorageService.StagedPhotoBatch batch = storage.stagePhotos(
        List.of(new PhotoUploadInput(samplePngDataUri(new Color(80, 60, 140), 400, 300)))
    );

    ListingDao dao = new ListingDao(dbManager);
    ListingValidator.ValidatedListingInput input = ListingValidator.validateFullListingInput(
        title, description, categoryId, null, condition, price, originalPrice, "Square One", false
    );
    long id = dao.createListingWithPhotos(sellerId, input, batch.photos());

    if (!"pending".equals(status)) {
      try (Connection conn = dbManager.openConnection();
           PreparedStatement stmt = conn.prepareStatement("UPDATE listings SET status = ? WHERE id = ?")) {
        stmt.setString(1, status);
        stmt.setLong(2, id);
        stmt.executeUpdate();
      }
    }
    return dao.findById(id).orElseThrow();
  }

  private long countRows(String table) throws Exception {
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement("SELECT COUNT(*) FROM " + table);
         ResultSet rs = stmt.executeQuery()) {
      return rs.next() ? rs.getLong(1) : 0L;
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
         PreparedStatement s0 = conn.prepareStatement("DELETE FROM listing_photos");
         PreparedStatement s0b = conn.prepareStatement("DELETE FROM listings");
         PreparedStatement s1 = conn.prepareStatement("DELETE FROM auth_challenges");
         PreparedStatement s2 = conn.prepareStatement("DELETE FROM sessions");
         PreparedStatement s3 = conn.prepareStatement("DELETE FROM users")) {
      smr.executeUpdate();
      sm.executeUpdate();
      sc.executeUpdate();
      sw.executeUpdate();
      sn.executeUpdate();
      spep.executeUpdate();
      spe.executeUpdate();
      s0.executeUpdate();
      s0b.executeUpdate();
      s1.executeUpdate();
      s2.executeUpdate();
      s3.executeUpdate();
    }
  }

  private HttpClient newCookieClient() {
    return HttpClient.newBuilder()
        .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL))
        .build();
  }

  private void login(HttpClient client, String email, String password) throws Exception {
    String json = """
        { "email": "%s", "password": "%s" }
        """.formatted(email, password);
    HttpResponse<String> res = postJson(client, "/api/auth/login", json, true);
    assertEquals(200, res.statusCode(), "Expected fixture login success for " + email + ": " + res.body());
  }

  private HttpResponse<String> get(HttpClient client, String path) throws Exception {
    return client.send(HttpRequest.newBuilder(uri(path)).GET().build(), HttpResponse.BodyHandlers.ofString());
  }

  private HttpResponse<String> postJson(HttpClient client, String path, String json, boolean includeCsrf) throws Exception {
    HttpRequest.Builder builder = HttpRequest.newBuilder(uri(path))
        .header("Content-Type", "application/json");
    if (includeCsrf) {
      builder.header("Origin", "http://127.0.0.1:5173")
          .header("X-Requested-With", "UniMart");
    }
    return client.send(builder.POST(HttpRequest.BodyPublishers.ofString(json)).build(),
        HttpResponse.BodyHandlers.ofString());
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

  @Test
  void clientRequestIdPreventsDuplicateRetryWhileSameTitleSeparateItemsSucceed() throws Exception {
    HttpClient client = newCookieClient();
    login(client, "alpha.m4@chitkara.edu.in", "AlphaPass#2026");

    String png = samplePngDataUri(new Color(112, 24, 44), 300, 220);
    String bodyA = String.format("""
        {
          "title": "TI-84 Plus Calculator",
          "description": "Clean scientific graphing calculator used one semester.",
          "category_id": "lab-engineering-gear",
          "condition": "Like New",
          "price": 2400,
          "meetupSpot": "Turing Block",
          "clientRequestId": "m9-req-retry-001",
          "photos": [{"data": "%s"}]
        }
        """, png);

    HttpResponse<String> first = postJson(client, "/api/listings", bodyA, true);
    assertEquals(201, first.statusCode());
    long firstId = JsonParser.parseString(first.body()).getAsJsonObject()
        .getAsJsonObject("listing").get("id").getAsLong();

    HttpResponse<String> retry = postJson(client, "/api/listings", bodyA, true);
    assertEquals(201, retry.statusCode());
    long retryId = JsonParser.parseString(retry.body()).getAsJsonObject()
        .getAsJsonObject("listing").get("id").getAsLong();
    assertEquals(firstId, retryId);

    String bodyB = String.format("""
        {
          "title": "TI-84 Plus Calculator",
          "description": "Second copy of graphing calculator in fair condition.",
          "category_id": "lab-engineering-gear",
          "condition": "Fair",
          "price": 1700,
          "meetupSpot": "Library",
          "clientRequestId": "m9-req-retry-002",
          "photos": [{"data": "%s"}]
        }
        """, png);
    HttpResponse<String> second = postJson(client, "/api/listings", bodyB, true);
    assertEquals(201, second.statusCode());
    long secondId = JsonParser.parseString(second.body()).getAsJsonObject()
        .getAsJsonObject("listing").get("id").getAsLong();
    assertNotEquals(firstId, secondId);
  }
}
