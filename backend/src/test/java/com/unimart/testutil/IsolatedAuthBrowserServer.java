package com.unimart.testutil;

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
import com.unimart.http.JsonUtil;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.time.Clock;
import java.time.Instant;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;

/**
 * Test-only HTTP server runner targeting isolated *_test database with in-memory RecordingEmailSender.
 * Never included in src/main or packaged production JARs.
 */
public final class IsolatedAuthBrowserServer {
  private IsolatedAuthBrowserServer() {}

  public static void main(String[] args) throws Exception {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name", "unimart_test");
    if (!testDb.toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing to start test server on non-test DB: " + testDb);
    }
    int port = Integer.parseInt(System.getProperty("unimart.test.port", "8089"));
    AppConfig testConfig = new AppConfig(
        "127.0.0.1",
        port,
        base.dbHost(),
        base.dbPort(),
        testDb,
        base.dbUser(),
        base.dbPassword()
    );
    byte[] testHmacKey = new byte[32];
    new java.security.SecureRandom().nextBytes(testHmacKey);
    String testChallengeSecret = java.util.Base64.getEncoder().encodeToString(testHmacKey);
    AuthSettings settings = AuthSettings.load(
        Map.of(
            "APP_PORT", String.valueOf(port),
            "AUTH_CHALLENGE_SECRET", testChallengeSecret,
            "AUTH_ALLOWED_ORIGINS",
            "http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:4179,http://localhost:4179,http://127.0.0.1:4181,http://localhost:4181,http://127.0.0.1:5173,http://localhost:5173,http://127.0.0.1:" + port
        ),
        null,
        testConfig
    );
    DatabaseManager dbManager = new DatabaseManager(testConfig);
    DatabaseReadiness readiness = dbManager.checkReadiness();
    if (!readiness.ready()) {
      throw new IllegalStateException("Test DB " + testDb + " not ready: " + readiness.message());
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

    // Seed one verified admin account in unimart_test cleanly (using non-production test credentials)
    new UserDao(dbManager).upsertAdminAccount(
        "Test Campus Admin",
        "testadmin@chitkara.edu.in",
        "ADMIN-900",
        "Administration",
        new PasswordHasher().hash("TestAdmin#2026"),
        Instant.now()
    );

    RecordingEmailSender emailSender = new RecordingEmailSender();
    RateLimiter rateLimiter = new RateLimiter(Clock.systemUTC());
    ExecutorService executor = Main.createBoundedExecutor();

    java.nio.file.Path isolatedUploads = java.nio.file.Files.createTempDirectory("unimart-browser-test-uploads-");
    MarketplaceSettings marketplaceSettings = MarketplaceSettings.withUploadDir(isolatedUploads);

    HttpServer server = Main.startFullServer(
        testConfig,
        settings,
        marketplaceSettings,
        dbManager,
        emailSender,
        GoogleTokenVerifier.fromSettings(settings),
        rateLimiter,
        Clock.systemUTC(),
        executor
    );

    // Non-production test helper context to retrieve OTP sent by RecordingEmailSender during E2E tests
    server.createContext("/_test/last-otp", exchange -> {
      try {
        Map<String, String> query = parseQuery(exchange.getRequestURI().getRawQuery());
        String email = query.getOrDefault("email", "");
        String kind = query.getOrDefault("kind", "verification");
        String otp = emailSender.latestOtp(email, kind);
        JsonUtil.sendJson(exchange, otp == null ? 404 : 200,
            otp == null ? Map.of("found", false) : Map.of("found", true, "otp", otp));
      } finally {
        exchange.close();
      }
    });

    Runtime.getRuntime().addShutdownHook(new Thread(() -> {
      server.stop(0);
      executor.shutdownNow();
    }));

    System.out.println("[TEST_SERVER_READY] http://127.0.0.1:" + port + " db=" + testDb);
    Thread.sleep(600_000L);
  }

  private static Map<String, String> parseQuery(String raw) {
    Map<String, String> map = new HashMap<>();
    if (raw == null || raw.isBlank()) return map;
    for (String pair : raw.split("&")) {
      int idx = pair.indexOf('=');
      if (idx > 0) {
        String k = URLDecoder.decode(pair.substring(0, idx), StandardCharsets.UTF_8);
        String v = URLDecoder.decode(pair.substring(idx + 1), StandardCharsets.UTF_8);
        map.put(k, v);
      }
    }
    return map;
  }
}
