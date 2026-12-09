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
import java.time.Clock;
import java.time.Instant;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Live M4.3 integration tests for persistent wishlist (/api/wishlist) and bulk notification read-all.
 */
@EnabledIfSystemProperty(named = "unimart.test.db.enabled", matches = "true")
class WishlistIntegrationTest {
  private static AppConfig testConfig;
  private static DatabaseManager dbManager;

  @TempDir
  Path tempUploadDir;

  private HttpServer server;
  private ExecutorService executor;
  private int port;

  @BeforeAll
  static void initIsolatedTestDb() {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name",
        "unimart".equalsIgnoreCase(base.dbName()) ? "unimart_test" : base.dbName());
    if (!testDb.toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing to run destructive wishlist tests against non-test DB: " + testDb);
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
    UserDao userDao = new UserDao(dbManager);
    PasswordHasher hasher = new PasswordHasher();
    Instant now = Instant.now();

    AuthUser admin = userDao.upsertAdminAccount("Wishlist Admin", "wish.admin@chitkara.edu.in", "ADMIN-W1", "Administration", hasher.hash("AdminPass#2026"), now);
    assertTrue(admin.isAdmin());
    userDao.upsertDevelopmentAccount("Seller One", "wish.seller@chitkara.edu.in", "2310997001", "CSE", "student", hasher.hash("SellerPass#2026"), now);
    userDao.upsertDevelopmentAccount("Buyer Two", "wish.buyer@chitkara.edu.in", "2310997002", "ECE", "student", hasher.hash("BuyerPass#2026"), now);

    AuthSettings authSettings = AuthSettings.defaultsForTests();
    MarketplaceSettings marketplaceSettings = MarketplaceSettings.withUploadDir(tempUploadDir);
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
  void wishlistSaveRemoveIdempotencyAndPrivacyBoundariesWork() throws Exception {
    HttpClient anon = newCookieClient();
    HttpClient seller = login("wish.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient buyer = login("wish.buyer@chitkara.edu.in", "BuyerPass#2026");
    HttpClient admin = login("wish.admin@chitkara.edu.in", "AdminPass#2026");

    // Create two listings by seller: one stays pending, one gets approved
    long pendingId = createListing(seller, "Private Pending Kit");
    long approvedId = createListing(seller, "Public Approved Textbook");
    assertEquals(200, postJson(admin, "/api/admin/listings/" + approvedId + "/approve", "{\"expectedListingVersion\":1}").statusCode());

    // Anonymous requests fail with 401
    assertEquals(401, get(anon, "/api/wishlist").statusCode());
    assertEquals(401, putEmpty(anon, "/api/wishlist/" + approvedId).statusCode());

    // Buyer cannot save another seller's non-approved listing -> 404
    assertEquals(404, putEmpty(buyer, "/api/wishlist/" + pendingId).statusCode());

    // Buyer saves approved listing idempotently
    HttpResponse<String> put1 = putEmpty(buyer, "/api/wishlist/" + approvedId);
    assertEquals(200, put1.statusCode(), put1.body());
    assertTrue(JsonParser.parseString(put1.body()).getAsJsonObject().get("saved").getAsBoolean());

    HttpResponse<String> put2 = putEmpty(buyer, "/api/wishlist/" + approvedId);
    assertEquals(200, put2.statusCode(), put2.body());

    HttpResponse<String> listRes = get(buyer, "/api/wishlist");
    assertEquals(200, listRes.statusCode());
    JsonObject listJson = JsonParser.parseString(listRes.body()).getAsJsonObject();
    JsonArray items = listJson.getAsJsonArray("items");
    assertEquals(1, items.size());
    assertEquals("Public Approved Textbook", items.get(0).getAsJsonObject().get("title").getAsString());
    assertFalse(items.get(0).getAsJsonObject().get("unavailable").getAsBoolean());

    // Seller deletes approved listing -> buyer's wishlist now masks private fields cleanly as unavailable stub
    assertEquals(200, delete(seller, "/api/listings/" + approvedId + "?version=2").statusCode());
    HttpResponse<String> afterDelete = get(buyer, "/api/wishlist");
    assertEquals(200, afterDelete.statusCode());
    JsonObject stub = JsonParser.parseString(afterDelete.body()).getAsJsonObject().getAsJsonArray("items").get(0).getAsJsonObject();
    assertTrue(stub.get("unavailable").getAsBoolean());
    assertEquals("unavailable", stub.get("status").getAsString());
    assertNull(stub.get("title"));
    assertNull(stub.get("price"));

    // Buyer removes unavailable stub idempotently
    assertEquals(200, delete(buyer, "/api/wishlist/" + approvedId).statusCode());
    assertEquals(200, delete(buyer, "/api/wishlist/" + approvedId).statusCode());
    JsonObject afterRemove = JsonParser.parseString(get(buyer, "/api/wishlist").body()).getAsJsonObject();
    assertEquals(0, afterRemove.getAsJsonArray("items").size());
  }

  @Test
  void notificationReadAllMarksEveryUnreadSellerNotification() throws Exception {
    HttpClient seller = login("wish.seller@chitkara.edu.in", "SellerPass#2026");
    HttpClient admin = login("wish.admin@chitkara.edu.in", "AdminPass#2026");

    long id1 = createListing(seller, "First Item");
    long id2 = createListing(seller, "Second Item");
    assertEquals(200, postJson(admin, "/api/admin/listings/" + id1 + "/approve", "{\"expectedListingVersion\":1}").statusCode());
    assertEquals(200, postJson(admin, "/api/admin/listings/" + id2 + "/approve", "{\"expectedListingVersion\":1}").statusCode());

    JsonObject before = JsonParser.parseString(get(seller, "/api/notifications").body()).getAsJsonObject();
    assertEquals(2, before.get("unreadCount").getAsInt());

    HttpResponse<String> readAll = postJson(seller, "/api/notifications/read-all", "{}");
    assertEquals(200, readAll.statusCode(), readAll.body());
    assertEquals(2, JsonParser.parseString(readAll.body()).getAsJsonObject().get("updatedCount").getAsInt());

    JsonObject after = JsonParser.parseString(get(seller, "/api/notifications").body()).getAsJsonObject();
    assertEquals(0, after.get("unreadCount").getAsInt());
  }

  private long createListing(HttpClient client, String title) throws Exception {
    String body = """
        {
          "title": "%s",
          "description": "Clean test listing description for wishlist and notification integration tests.",
          "category_id": "books-notes",
          "subcategory_id": "engineering-textbooks",
          "condition": "Like New",
          "price": 350,
          "origPrice": 700,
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

  private HttpResponse<String> putEmpty(HttpClient client, String path) throws Exception {
    return client.send(
        HttpRequest.newBuilder(uri(path))
            .header("Origin", "http://127.0.0.1:5173")
            .header("X-Requested-With", "UniMart")
            .PUT(HttpRequest.BodyPublishers.noBody())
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
}
