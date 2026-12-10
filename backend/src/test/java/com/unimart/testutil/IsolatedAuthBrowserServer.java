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

    // Non-production test helper to seed bulk sequential messages (>100) into an isolated *_test conversation
    server.createContext("/_test/seed-messages", exchange -> {
      try {
        Map<String, String> q = parseQuery(exchange.getRequestURI().getRawQuery());
        long convId = Long.parseLong(q.get("conversationId"));
        int count = Math.min(Math.max(1, Integer.parseInt(q.getOrDefault("count", "110"))), 250);
        try (Connection conn = dbManager.openConnection()) {
          conn.setAutoCommit(false);
          long buyerId;
          long sellerId;
          long nextSeq;
          try (PreparedStatement ps = conn.prepareStatement(
              "SELECT buyer_id, seller_id, next_message_seq FROM conversations WHERE id = ? FOR UPDATE")) {
            ps.setLong(1, convId);
            try (var rs = ps.executeQuery()) {
              if (!rs.next()) {
                conn.rollback();
                JsonUtil.sendJson(exchange, 404, Map.of("error", "Conversation not found"));
                return;
              }
              buyerId = rs.getLong("buyer_id");
              sellerId = rs.getLong("seller_id");
              nextSeq = rs.getLong("next_message_seq");
            }
          }
          long lastMsgId = 0L;
          long lastSenderId = buyerId;
          String lastBody = "";
          java.sql.Timestamp lastTs = java.sql.Timestamp.from(Instant.now());
          String insSql = "INSERT INTO messages (conversation_id, sender_id, conversation_seq, client_message_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)";
          for (int i = 1; i <= count; i++) {
            nextSeq += 1;
            lastSenderId = (i % 2 == 1) ? buyerId : sellerId;
            lastBody = "Bulk Seed Msg #" + nextSeq;
            lastTs = java.sql.Timestamp.from(Instant.now().minusSeconds(Math.max(1, (count - i) * 5L)));
            try (PreparedStatement ins = conn.prepareStatement(insSql, java.sql.Statement.RETURN_GENERATED_KEYS)) {
              ins.setLong(1, convId);
              ins.setLong(2, lastSenderId);
              ins.setLong(3, nextSeq);
              ins.setString(4, "bulk-msg-" + convId + "-" + nextSeq);
              ins.setString(5, lastBody);
              ins.setTimestamp(6, lastTs);
              ins.executeUpdate();
              try (var keys = ins.getGeneratedKeys()) {
                if (keys.next()) lastMsgId = keys.getLong(1);
              }
            }
          }
          try (PreparedStatement upd = conn.prepareStatement(
              "UPDATE conversations SET next_message_seq = ?, last_message_id = ?, last_message_seq = ?, last_message_sender_id = ?, last_message_preview = ?, last_message_at = ?, last_activity_at = ?, buyer_unread_count = 0, seller_unread_count = 0 WHERE id = ?")) {
            upd.setLong(1, nextSeq);
            upd.setLong(2, lastMsgId);
            upd.setLong(3, nextSeq);
            upd.setLong(4, lastSenderId);
            upd.setString(5, lastBody);
            upd.setTimestamp(6, lastTs);
            upd.setTimestamp(7, lastTs);
            upd.setLong(8, convId);
            upd.executeUpdate();
          }
          conn.commit();
          JsonUtil.sendJson(exchange, 200, Map.of("seeded", count, "latestSeq", nextSeq));
        }
      } catch (Exception ex) {
        JsonUtil.sendJson(exchange, 500, Map.of("error", ex.getMessage() == null ? "Seed error" : ex.getMessage()));
      } finally {
        exchange.close();
      }
    });

    // Non-production test helper to seed >40 genuine conversations in *_test DB for inbox pagination verification
    server.createContext("/_test/seed-conversations", exchange -> {
      try {
        Map<String, String> q = parseQuery(exchange.getRequestURI().getRawQuery());
        String buyerEmail = q.get("buyerEmail");
        String sellerEmail = q.get("sellerEmail");
        int count = Math.min(Math.max(1, Integer.parseInt(q.getOrDefault("count", "45"))), 80);
        try (Connection conn = dbManager.openConnection()) {
          conn.setAutoCommit(false);
          long buyerId;
          long sellerId;
          try (PreparedStatement ps = conn.prepareStatement("SELECT id FROM users WHERE email = ?")) {
            ps.setString(1, buyerEmail);
            try (var rs = ps.executeQuery()) {
              rs.next();
              buyerId = rs.getLong("id");
            }
            ps.setString(1, sellerEmail);
            try (var rs = ps.executeQuery()) {
              rs.next();
              sellerId = rs.getLong("id");
            }
          }
          java.util.List<Long> convIds = new java.util.ArrayList<>();
          String insListSql = "INSERT INTO listings (seller_id, title, description, category_id, subcategory_id, item_condition, price, original_price, meetup_spot, has_notes, status, last_approved_at) VALUES (?, ?, ?, 'books-notes', 'engineering-textbooks', 'Like New', 350, 700, 'Library', 0, 'approved', NOW())";
          String insConvSql = "INSERT INTO conversations (listing_id, buyer_id, seller_id, created_at, updated_at, last_activity_at, last_message_at, next_message_seq, last_message_seq, last_message_sender_id, last_message_preview) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)";
          String insMsgSql = "INSERT INTO messages (conversation_id, sender_id, conversation_seq, client_message_id, body, created_at) VALUES (?, ?, 1, ?, ?, ?)";
          for (int i = 1; i <= count; i++) {
            long lid;
            String title = String.format("Bulk Thread Item #%02d", i);
            try (PreparedStatement psL = conn.prepareStatement(insListSql, java.sql.Statement.RETURN_GENERATED_KEYS)) {
              psL.setLong(1, sellerId);
              psL.setString(2, title);
              psL.setString(3, "Isolated test fixture listing for M7 conversation pagination #" + i);
              psL.executeUpdate();
              try (var ks = psL.getGeneratedKeys()) {
                ks.next();
                lid = ks.getLong(1);
              }
            }
            java.sql.Timestamp ts = java.sql.Timestamp.from(Instant.now().minusSeconds((count - i + 10L) * 15L));
            long cid;
            String preview = "Initial ping for thread #" + i;
            try (PreparedStatement psC = conn.prepareStatement(insConvSql, java.sql.Statement.RETURN_GENERATED_KEYS)) {
              psC.setLong(1, lid);
              psC.setLong(2, buyerId);
              psC.setLong(3, sellerId);
              psC.setTimestamp(4, ts);
              psC.setTimestamp(5, ts);
              psC.setTimestamp(6, ts);
              psC.setTimestamp(7, ts);
              psC.setLong(8, buyerId);
              psC.setString(9, preview);
              psC.executeUpdate();
              try (var ks = psC.getGeneratedKeys()) {
                ks.next();
                cid = ks.getLong(1);
              }
            }
            try (PreparedStatement psM = conn.prepareStatement(insMsgSql, java.sql.Statement.RETURN_GENERATED_KEYS)) {
              psM.setLong(1, cid);
              psM.setLong(2, buyerId);
              psM.setString(3, "bulk-conv-msg-" + cid);
              psM.setString(4, preview);
              psM.setTimestamp(5, ts);
              psM.executeUpdate();
              try (var ks = psM.getGeneratedKeys()) {
                ks.next();
                long mid = ks.getLong(1);
                try (PreparedStatement psU = conn.prepareStatement("UPDATE conversations SET last_message_id = ? WHERE id = ?")) {
                  psU.setLong(1, mid);
                  psU.setLong(2, cid);
                  psU.executeUpdate();
                }
              }
            }
            convIds.add(cid);
          }
          conn.commit();
          JsonUtil.sendJson(exchange, 200, Map.of("count", convIds.size(), "conversationIds", convIds));
        }
      } catch (Exception ex) {
        JsonUtil.sendJson(exchange, 500, Map.of("error", ex.getMessage() == null ? "Seed conv error" : ex.getMessage()));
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
