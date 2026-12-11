package com.unimart.auth;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpServer;
import com.unimart.Main;
import com.unimart.config.AppConfig;
import com.unimart.config.AuthSettings;
import com.unimart.dao.UserDao;
import com.unimart.db.DatabaseManager;
import com.unimart.db.DatabaseReadiness;
import com.unimart.testutil.RecordingEmailSender;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;

import java.net.CookieManager;
import java.net.CookiePolicy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Full end-to-end M3 HTTP + MySQL integration tests against an isolated *_test schema.
 * Refuses to execute destructive cleanup against non-test schemas.
 */
@EnabledIfSystemProperty(named = "unimart.test.db.enabled", matches = "true")
class AuthIntegrationTest {

  private static final class MutableClock extends Clock {
    private Instant current = Instant.parse("2026-12-08T12:00:00Z");

    void advance(Duration delta) {
      current = current.plus(delta);
    }

    @Override
    public ZoneId getZone() {
      return ZoneId.of("UTC");
    }

    @Override
    public Clock withZone(ZoneId zone) {
      return this;
    }

    @Override
    public Instant instant() {
      return current;
    }
  }

  private static AppConfig testConfig;
  private static DatabaseManager dbManager;

  private MutableClock clock;
  private RecordingEmailSender emailSender;
  private RateLimiter rateLimiter;
  private HttpServer server;
  private ExecutorService executor;
  private int port;

  @BeforeAll
  static void initIsolatedTestDb() {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name",
        "unimart".equalsIgnoreCase(base.dbName()) ? "unimart_test" : base.dbName());
    if (!testDb.toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Refusing to run destructive integration tests against non-test DB: " + testDb);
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
    assertTrue(readiness.ready(), "Expected V005 schema in " + testDb + ": " + readiness.message());
  }

  @BeforeEach
  void setUp() throws Exception {
    cleanTestTables();
    clock = new MutableClock();
    emailSender = new RecordingEmailSender();
    rateLimiter = new RateLimiter(clock);
    executor = Executors.newFixedThreadPool(8);
    AuthSettings settings = AuthSettings.defaultsForTests();
    server = Main.startFullServer(
        "127.0.0.1",
        0,
        settings,
        dbManager,
        emailSender,
        GoogleTokenVerifier.fromSettings(settings),
        rateLimiter,
        clock,
        executor
    );
    port = server.getAddress().getPort();
  }

  @AfterEach
  void tearDown() {
    if (server != null) server.stop(0);
    if (executor != null) executor.shutdownNow();
  }

  private static void cleanTestTables() throws Exception {
    if (!testConfig.dbName().toLowerCase(Locale.ROOT).endsWith("_test")) {
      throw new IllegalStateException("Test cleanup blocked for non-test database: " + testConfig.dbName());
    }
    try (Connection conn = dbManager.openConnection()) {
      try (PreparedStatement smr = conn.prepareStatement("DELETE FROM message_reactions");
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
  }

  private HttpClient newCookieClient() {
    return HttpClient.newBuilder()
        .cookieHandler(new CookieManager(null, CookiePolicy.ACCEPT_ALL))
        .build();
  }

  private HttpResponse<String> postJson(HttpClient client, String path, String jsonBody) throws Exception {
    return client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
            .header("Content-Type", "application/json")
            .header("X-Requested-With", "UniMart")
            .POST(HttpRequest.BodyPublishers.ofString(jsonBody))
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
  }

  private HttpResponse<String> get(HttpClient client, String path) throws Exception {
    return client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
            .GET()
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
  }

  @Test
  void registrationEnforcesConstraintsVerificationAndServerAssignedRole() throws Exception {
    HttpClient client = newCookieClient();

    // Non-Chitkara email rejected
    HttpResponse<String> badDomain = postJson(client, "/api/auth/register", """
        {"name":"Riya Verma","email":"riya@gmail.com","student_id":"2110991100","password":"Password123"}
        """);
    assertEquals(400, badDomain.statusCode());

    // Client-supplied role='admin' MUST be ignored -> forced student
    HttpResponse<String> reg = postJson(client, "/api/auth/register", """
        {"name":"Riya Verma","email":"Riya.Verma@chitkara.edu.in","student_id":"2110991100","role":"admin","password":"Password123"}
        """);
    assertEquals(201, reg.statusCode());
    JsonObject regJson = JsonParser.parseString(reg.body()).getAsJsonObject();
    JsonObject userJson = regJson.getAsJsonObject("user");
    assertTrue(userJson.get("id").getAsLong() > 0);
    assertEquals("riya.verma@chitkara.edu.in", userJson.get("email").getAsString());
    assertEquals("student", userJson.get("role").getAsString());
    assertFalse(reg.body().contains("password_hash"));
    assertFalse(reg.body().contains("Password123"));

    // Duplicate email -> 409, duplicate student_id -> 409
    assertEquals(409, postJson(client, "/api/auth/register", """
        {"name":"Another Student","email":"riya.verma@chitkara.edu.in","student_id":"2110991199","password":"Password123"}
        """).statusCode());
    assertEquals(409, postJson(client, "/api/auth/register", """
        {"name":"Another Student","email":"other@chitkara.edu.in","student_id":"2110991100","password":"Password123"}
        """).statusCode());

    // Unverified user login MUST fail with 403 EMAIL_NOT_VERIFIED
    HttpResponse<String> unverifiedLogin = postJson(client, "/api/auth/login", """
        {"email":"riya.verma@chitkara.edu.in","password":"Password123"}
        """);
    assertEquals(403, unverifiedLogin.statusCode());
    assertEquals("EMAIL_NOT_VERIFIED", JsonParser.parseString(unverifiedLogin.body()).getAsJsonObject().get("code").getAsString());

    // Verify stored password_hash is PBKDF2, not plaintext, and OTP challenge uses HMAC-SHA256
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement("SELECT id, password_hash FROM users WHERE email = ?")) {
      stmt.setString(1, "riya.verma@chitkara.edu.in");
      try (ResultSet rs = stmt.executeQuery()) {
        assertTrue(rs.next());
        long userId = rs.getLong("id");
        String storedHash = rs.getString("password_hash");
        assertTrue(storedHash.startsWith("$pbkdf2-sha256$600000$"));
        assertFalse(storedHash.contains("Password123"));

        try (PreparedStatement chStmt = conn.prepareStatement("SELECT code_hash FROM auth_challenges WHERE user_id = ?")) {
          chStmt.setLong(1, userId);
          try (ResultSet chRs = chStmt.executeQuery()) {
            assertTrue(chRs.next());
            String codeHash = chRs.getString("code_hash");
            assertTrue(codeHash.startsWith("$hmac-sha256$v1$"), "Expected keyed HMAC-SHA256 prefix");
            String sentOtp = emailSender.latestOtp("riya.verma@chitkara.edu.in", "verification");
            assertFalse(codeHash.contains(sentOtp));
          }
        }
      }
    }
  }

  @Test
  void otpVerificationHandlesCooldownExpiryLockoutAndConcurrentSingleUse() throws Exception {
    HttpClient client = newCookieClient();
    assertEquals(201, postJson(client, "/api/auth/register", """
        {"name":"Kabir Mehta","email":"kabir.mehta@chitkara.edu.in","student_id":"2110992200","password":"Password123"}
        """).statusCode());

    String firstOtp = emailSender.latestOtp("kabir.mehta@chitkara.edu.in", "verification");
    assertNotNull(firstOtp);

    // Resend within 60s hits cooldown 429
    HttpResponse<String> earlyResend = postJson(client, "/api/auth/email/resend", """
        {"email":"kabir.mehta@chitkara.edu.in"}
        """);
    assertEquals(429, earlyResend.statusCode());

    // Advance 61s, resend invalidates old OTP
    clock.advance(Duration.ofSeconds(61));
    assertEquals(200, postJson(client, "/api/auth/email/resend", """
        {"email":"kabir.mehta@chitkara.edu.in"}
        """).statusCode());
    String secondOtp = emailSender.latestOtp("kabir.mehta@chitkara.edu.in", "verification");
    assertNotNull(secondOtp);

    // Old OTP fails
    assertEquals(400, postJson(client, "/api/auth/email/verify", String.format("""
        {"email":"kabir.mehta@chitkara.edu.in","otp":"%s"}
        """, firstOtp)).statusCode());

    // 5 wrong attempts lock out challenge -> then advance 61s, issue 3rd OTP and test expiry after 11 minutes
    for (int i = 0; i < 5; i++) {
      HttpResponse<String> wrong = postJson(client, "/api/auth/email/verify", """
          {"email":"kabir.mehta@chitkara.edu.in","otp":"000000"}
          """);
      assertTrue(wrong.statusCode() == 400 || wrong.statusCode() == 429);
    }

    clock.advance(Duration.ofSeconds(61));
    assertEquals(200, postJson(client, "/api/auth/email/resend", """
        {"email":"kabir.mehta@chitkara.edu.in"}
        """).statusCode());
    String thirdOtp = emailSender.latestOtp("kabir.mehta@chitkara.edu.in", "verification");

    // Advance past 10-minute TTL -> CHALLANGE_EXPIRED
    clock.advance(Duration.ofMinutes(11));
    HttpResponse<String> expiredRes = postJson(client, "/api/auth/email/verify", String.format("""
        {"email":"kabir.mehta@chitkara.edu.in","otp":"%s"}
        """, thirdOtp));
    assertEquals(400, expiredRes.statusCode());
    assertEquals("CHALLENGE_EXPIRED", JsonParser.parseString(expiredRes.body()).getAsJsonObject().get("code").getAsString());

    // Resend fresh 4th OTP and race two concurrent verifications -> exactly one wins
    clock.advance(Duration.ofSeconds(61));
    assertEquals(200, postJson(client, "/api/auth/email/resend", """
        {"email":"kabir.mehta@chitkara.edu.in"}
        """).statusCode());
    String fourthOtp = emailSender.latestOtp("kabir.mehta@chitkara.edu.in", "verification");

    CountDownLatch gate = new CountDownLatch(1);
    String verifyJson = String.format("""
        {"email":"kabir.mehta@chitkara.edu.in","otp":"%s"}
        """, fourthOtp);
    Future<HttpResponse<String>> f1 = executor.submit(() -> {
      gate.await();
      return postJson(newCookieClient(), "/api/auth/email/verify", verifyJson);
    });
    Future<HttpResponse<String>> f2 = executor.submit(() -> {
      gate.await();
      return postJson(newCookieClient(), "/api/auth/email/verify", verifyJson);
    });
    gate.countDown();

    List<Integer> statuses = List.of(f1.get().statusCode(), f2.get().statusCode());
    assertTrue(statuses.contains(200), "Exactly one concurrent verification should succeed: " + statuses);
    // Second gets either alreadyVerified (200) if serialized after commit, or 400 if invalidated; ensure DB shows verified once & only 1 consumed challenge
    try (Connection conn = dbManager.openConnection();
         PreparedStatement ps = conn.prepareStatement("SELECT COUNT(*) FROM auth_challenges WHERE consumed_at IS NOT NULL")) {
      try (ResultSet rs = ps.executeQuery()) {
        assertTrue(rs.next());
        assertEquals(1, rs.getInt(1), "Challenge must only be consumed once");
      }
    }
  }

  @Test
  void loginSessionsRememberMeRoleGuardsSuspensionAndLogoutWorkEndToEnd() throws Exception {
    HttpClient client = newCookieClient();
    assertEquals(201, postJson(client, "/api/auth/register", """
        {"name":"Ananya Roy","email":"ananya.roy@chitkara.edu.in","student_id":"2110993300","password":"Password123"}
        """).statusCode());
    String otp = emailSender.latestOtp("ananya.roy@chitkara.edu.in", "verification");
    assertEquals(200, postJson(client, "/api/auth/email/verify", String.format("""
        {"email":"ananya.roy@chitkara.edu.in","otp":"%s"}
        """, otp)).statusCode());

    // Unauthenticated client fails protected endpoints
    HttpClient anon = newCookieClient();
    assertEquals(401, get(anon, "/api/auth/me").statusCode());
    assertEquals(401, get(anon, "/api/admin/status").statusCode());

    // Remember=false sets session-scoped cookie without Max-Age and stores 24h expiry in DB
    HttpResponse<String> shortLogin = postJson(anon, "/api/auth/login", """
        {"email":"ananya.roy@chitkara.edu.in","password":"Password123","rememberMe":false}
        """);
    assertEquals(200, shortLogin.statusCode());
    String shortCookieHeader = shortLogin.headers().firstValue("Set-Cookie").orElse("");
    assertTrue(shortCookieHeader.contains("HttpOnly"));
    assertTrue(shortCookieHeader.contains("SameSite=Lax"));
    assertFalse(shortCookieHeader.contains("Max-Age="));

    // Student blocked on admin route (403)
    assertEquals(403, get(anon, "/api/admin/status").statusCode());
    assertEquals(200, get(anon, "/api/auth/me").statusCode());

    // Promote user to admin directly in MySQL -> live DB role lookup grants admin access immediately
    try (Connection conn = dbManager.openConnection();
         PreparedStatement ps = conn.prepareStatement("UPDATE users SET role = 'admin' WHERE email = ?")) {
      ps.setString(1, "ananya.roy@chitkara.edu.in");
      ps.executeUpdate();
    }
    assertEquals(200, get(anon, "/api/admin/status").statusCode());

    // Suspend user in DB -> existing session invalidated immediately (401 on /api/auth/me)
    try (Connection conn = dbManager.openConnection();
         PreparedStatement ps = conn.prepareStatement("UPDATE users SET account_status = 'suspended' WHERE email = ?")) {
      ps.setString(1, "ananya.roy@chitkara.edu.in");
      ps.executeUpdate();
    }
    assertEquals(401, get(anon, "/api/auth/me").statusCode());

    // Unsuspend & test rememberMe=true -> persistent Max-Age + logout revocation
    try (Connection conn = dbManager.openConnection();
         PreparedStatement ps = conn.prepareStatement("UPDATE users SET account_status = 'active', role = 'student' WHERE email = ?")) {
      ps.setString(1, "ananya.roy@chitkara.edu.in");
      ps.executeUpdate();
    }
    HttpResponse<String> longLogin = postJson(anon, "/api/auth/login", """
        {"email":"ananya.roy@chitkara.edu.in","password":"Password123","rememberMe":true}
        """);
    assertEquals(200, longLogin.statusCode());
    String longCookieHeader = longLogin.headers().firstValue("Set-Cookie").orElse("");
    assertTrue(longCookieHeader.contains("Max-Age=2592000"));
    String rawCookieVal = longCookieHeader.split(";", 2)[0].split("=", 2)[1];

    // Confirm raw cookie token is hashed in DB
    try (Connection conn = dbManager.openConnection();
         PreparedStatement ps = conn.prepareStatement("SELECT token_hash FROM sessions WHERE revoked_at IS NULL ORDER BY id DESC LIMIT 1")) {
      try (ResultSet rs = ps.executeQuery()) {
        assertTrue(rs.next());
        assertNotEquals(rawCookieVal, rs.getString("token_hash"));
        assertEquals(TokenCrypto.sha256Hex(rawCookieVal), rs.getString("token_hash"));
      }
    }

    // Logout clears cookie & revokes DB session; replaying captured Cookie header fails with 401
    assertEquals(200, postJson(anon, "/api/auth/logout", "{}").statusCode());
    assertEquals(401, get(anon, "/api/auth/me").statusCode());
    HttpResponse<String> replay = HttpClient.newHttpClient().send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/auth/me"))
            .header("Cookie", "unimart_session=" + rawCookieVal)
            .GET()
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(401, replay.statusCode());
  }

  @Test
  void passwordResetRevokesAllExistingSessionsAndBlocksOldPassword() throws Exception {
    HttpClient clientA = newCookieClient();
    HttpClient clientB = newCookieClient();
    assertEquals(201, postJson(clientA, "/api/auth/register", """
        {"name":"Dev Patel","email":"dev.patel@chitkara.edu.in","student_id":"2110994400","password":"OldPassword123"}
        """).statusCode());
    String verifyOtp = emailSender.latestOtp("dev.patel@chitkara.edu.in", "verification");
    assertEquals(200, postJson(clientA, "/api/auth/email/verify", String.format("""
        {"email":"dev.patel@chitkara.edu.in","otp":"%s"}
        """, verifyOtp)).statusCode());

    // Log in on second device/client too
    assertEquals(200, postJson(clientB, "/api/auth/login", """
        {"email":"dev.patel@chitkara.edu.in","password":"OldPassword123","rememberMe":true}
        """).statusCode());
    assertEquals(200, get(clientB, "/api/auth/me").statusCode());

    // Forgot password for nonexistent user returns generic 200 without leaking existence
    int emailsBeforeUnknown = emailSender.count();
    assertEquals(200, postJson(clientA, "/api/auth/password/forgot", """
        {"email":"nonexistent@chitkara.edu.in"}
        """).statusCode());
    assertEquals(emailsBeforeUnknown, emailSender.count());

    // Forgot password for real verified user issues OTP
    assertEquals(200, postJson(clientA, "/api/auth/password/forgot", """
        {"email":"dev.patel@chitkara.edu.in"}
        """).statusCode());
    String resetOtp = emailSender.latestOtp("dev.patel@chitkara.edu.in", "reset");
    assertNotNull(resetOtp);

    // Reset password succeeds, revokes clientA and clientB sessions, single-use enforced
    assertEquals(200, postJson(clientA, "/api/auth/password/reset", String.format("""
        {"email":"dev.patel@chitkara.edu.in","otp":"%s","newPassword":"NewPassword#999"}
        """, resetOtp)).statusCode());

    // Reuse fails
    assertEquals(400, postJson(clientA, "/api/auth/password/reset", String.format("""
        {"email":"dev.patel@chitkara.edu.in","otp":"%s","newPassword":"AnotherPass#999"}
        """, resetOtp)).statusCode());

    // Client B's prior session was revoked immediately
    assertEquals(401, get(clientB, "/api/auth/me").statusCode());

    // Old password rejected, new password works
    assertEquals(401, postJson(clientA, "/api/auth/login", """
        {"email":"dev.patel@chitkara.edu.in","password":"OldPassword123"}
        """).statusCode());
    assertEquals(200, postJson(clientA, "/api/auth/login", """
        {"email":"dev.patel@chitkara.edu.in","password":"NewPassword#999"}
        """).statusCode());
  }

  @Test
  void rateLimitingAndUnconfiguredEmailDeliveryFailHonestly() throws Exception {
    HttpClient client = newCookieClient();

    // Seed verified student via UserDao cleanly so we can test 8 wrong logins -> 9th gets 429 + Retry-After
    new UserDao(dbManager).upsertAdminAccount(
        "Rate Student",
        "rate.user@chitkara.edu.in",
        "2110995500",
        "CSE",
        new PasswordHasher().hash("ValidPassword123"),
        clock.instant()
    );

    for (int i = 0; i < 8; i++) {
      HttpResponse<String> wrong = postJson(client, "/api/auth/login", """
          {"email":"rate.user@chitkara.edu.in","password":"WrongPassword123"}
          """);
      assertEquals(401, wrong.statusCode());
    }
    long t0 = System.nanoTime();
    HttpResponse<String> throttled = postJson(client, "/api/auth/login", """
        {"email":"rate.user@chitkara.edu.in","password":"WrongPassword123"}
        """);
    long throttledMs = (System.nanoTime() - t0) / 1_000_000L;
    assertEquals(429, throttled.statusCode());
    assertTrue(throttled.headers().firstValue("Retry-After").isPresent());
    assertTrue(throttledMs < 50, "Rate limiting should short-circuit before expensive PBKDF2 hashing (took " + throttledMs + "ms)");

    // Separate server with UnavailableEmailSender + UnconfiguredGoogleTokenVerifier behaves honestly (503 / 501)
    ExecutorService unconfExec = Executors.newFixedThreadPool(2);
    AuthSettings unconfSettings = AuthSettings.defaultsWithoutChallengeSecretForTests();
    HttpServer unconfServer = Main.startFullServer(
        "127.0.0.1",
        0,
        unconfSettings,
        dbManager,
        new UnavailableEmailSender(),
        new GoogleTokenVerifier.UnconfiguredGoogleTokenVerifier(),
        new RateLimiter(clock),
        clock,
        unconfExec
    );
    int unconfPort = unconfServer.getAddress().getPort();
    try {
      HttpResponse<String> cfgRes = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + unconfPort + "/api/auth/config")).GET().build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(200, cfgRes.statusCode());
      JsonObject cfg = JsonParser.parseString(cfgRes.body()).getAsJsonObject();
      assertFalse(cfg.get("emailDeliveryConfigured").getAsBoolean());
      assertFalse(cfg.get("challengeReady").getAsBoolean());
      assertFalse(cfg.get("googleAuthConfigured").getAsBoolean());

      HttpResponse<String> verifyNoSecret = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + unconfPort + "/api/auth/email/verify"))
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("{\"email\":\"rate.user@chitkara.edu.in\",\"otp\":\"123456\"}"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(503, verifyNoSecret.statusCode());
      assertEquals("CHALLENGE_CONFIG_UNAVAILABLE", JsonParser.parseString(verifyNoSecret.body()).getAsJsonObject().get("code").getAsString());

      HttpResponse<String> forgotUnconf = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + unconfPort + "/api/auth/password/forgot"))
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("{\"email\":\"rate.user@chitkara.edu.in\"}"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(503, forgotUnconf.statusCode());

      HttpResponse<String> googleUnconf = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + unconfPort + "/api/auth/google"))
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("{\"credential\":\"fake-token\"}"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(501, googleUnconf.statusCode());
    } finally {
      unconfServer.stop(0);
      unconfExec.shutdownNow();
    }
  }

  @Test
  void staleUnverifiedRegistrationsReclaimSafelyWithoutEverOverwritingVerifiedUsers() throws Exception {
    HttpClient client = newCookieClient();

    // 1. Squatter registers victim email and student ID, leaves unverified
    assertEquals(201, postJson(client, "/api/auth/register", """
        {"name":"First Unverified","email":"victim@chitkara.edu.in","student_id":"2110996600","password":"SquatPassword1"}
        """).statusCode());

    // 2. Within 15-minute lock window, duplicate registration is blocked (409)
    clock.advance(Duration.ofMinutes(5));
    assertEquals(409, postJson(client, "/api/auth/register", """
        {"name":"Legit Student","email":"victim@chitkara.edu.in","student_id":"2110996600","password":"RealPassword#2"}
        """).statusCode());

    // 3. Past 15-minute reclaim window (and past 10-minute OTP TTL), legitimate student reclaims cleanly
    clock.advance(Duration.ofMinutes(11));
    assertEquals(201, postJson(client, "/api/auth/register", """
        {"name":"Legit Student","email":"victim@chitkara.edu.in","student_id":"2110996600","password":"RealPassword#2"}
        """).statusCode());

    String realOtp = emailSender.latestOtp("victim@chitkara.edu.in", "verification");
    assertNotNull(realOtp);
    assertEquals(200, postJson(client, "/api/auth/email/verify", String.format("""
        {"email":"victim@chitkara.edu.in","otp":"%s"}
        """, realOtp)).statusCode());

    // 4. Verified accounts can NEVER be overwritten even much later
    clock.advance(Duration.ofDays(5));
    assertEquals(409, postJson(client, "/api/auth/register", """
        {"name":"Attacker Later","email":"victim@chitkara.edu.in","student_id":"2110999999","password":"AttackPass#9"}
        """).statusCode());
    assertEquals(409, postJson(client, "/api/auth/register", """
        {"name":"Attacker Later","email":"attacker@chitkara.edu.in","student_id":"2110996600","password":"AttackPass#9"}
        """).statusCode());
  }

  @Test
  void registrationPreservesUnverifiedAccountOnDeliveryFailureAndResumesViaResend() throws Exception {
    java.util.concurrent.atomic.AtomicBoolean failNextSend = new java.util.concurrent.atomic.AtomicBoolean(true);
    RecordingEmailSender flakySender = new RecordingEmailSender() {
      @Override
      public void sendVerificationCode(String toEmail, String userName, String otpCode) {
        if (failNextSend.getAndSet(false)) {
          throw com.unimart.http.ApiException.serviceUnavailable(
              "EMAIL_DELIVERY_FAILED", "Simulated SMTP outage");
        }
        super.sendVerificationCode(toEmail, userName, otpCode);
      }
    };

    AuthSettings flakySettings = AuthSettings.defaultsForTests();
    ExecutorService flakyExec = Executors.newFixedThreadPool(2);
    HttpServer flakyServer = Main.startFullServer(
        "127.0.0.1",
        0,
        flakySettings,
        dbManager,
        flakySender,
        new GoogleTokenVerifier.UnconfiguredGoogleTokenVerifier(),
        new RateLimiter(clock),
        clock,
        flakyExec
    );
    try {
      int flakyPort = flakyServer.getAddress().getPort();
      HttpClient client = newCookieClient();

      HttpResponse<String> regRes = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + flakyPort + "/api/auth/register"))
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("""
                  {"name":"Flaky Mail Student","email":"flaky.mail@chitkara.edu.in","student_id":"2110997711","password":"Password123"}
                  """))
              .build(),
          HttpResponse.BodyHandlers.ofString());
      assertEquals(201, regRes.statusCode());
      JsonObject regJson = JsonParser.parseString(regRes.body()).getAsJsonObject();
      assertFalse(regJson.get("verificationEmailSent").getAsBoolean());
      assertEquals("failed", regJson.get("deliveryStatus").getAsString());
      assertFalse(regJson.get("message").getAsString().toLowerCase().contains("otp sent"));

      // Advance past cooldown and resend cleanly once SMTP recovers
      clock.advance(Duration.ofSeconds(61));
      HttpResponse<String> resendRes = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + flakyPort + "/api/auth/email/resend"))
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("{\"email\":\"flaky.mail@chitkara.edu.in\"}"))
              .build(),
          HttpResponse.BodyHandlers.ofString());
      assertEquals(200, resendRes.statusCode());
      String otp = flakySender.latestOtp("flaky.mail@chitkara.edu.in", "verification");
      assertNotNull(otp);

      HttpResponse<String> verifyRes = client.send(
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + flakyPort + "/api/auth/email/verify"))
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString(String.format(
                  "{\"email\":\"flaky.mail@chitkara.edu.in\",\"otp\":\"%s\"}", otp)))
              .build(),
          HttpResponse.BodyHandlers.ofString());
      assertEquals(200, verifyRes.statusCode());
    } finally {
      flakyServer.stop(0);
      flakyExec.shutdownNow();
    }
  }

  @Test
  void challengePurposesAreStrictlyIsolatedBetweenVerificationAndReset() throws Exception {
    HttpClient client = newCookieClient();
    assertEquals(201, postJson(client, "/api/auth/register", """
        {"name":"Purpose Test","email":"purpose.test@chitkara.edu.in","student_id":"2110998822","password":"Password123"}
        """).statusCode());
    String verifyOtp = emailSender.latestOtp("purpose.test@chitkara.edu.in", "verification");
    assertNotNull(verifyOtp);

    // Verification OTP must NOT reset password
    assertEquals(400, postJson(client, "/api/auth/password/reset", String.format("""
        {"email":"purpose.test@chitkara.edu.in","otp":"%s","newPassword":"NewPassword123"}
        """, verifyOtp)).statusCode());

    // Complete genuine email verification -> request password reset -> ensure reset OTP revokes active sessions
    assertEquals(200, postJson(client, "/api/auth/email/verify", String.format("""
        {"email":"purpose.test@chitkara.edu.in","otp":"%s"}
        """, verifyOtp)).statusCode());
    assertEquals(200, get(client, "/api/auth/me").statusCode());

    assertEquals(200, postJson(client, "/api/auth/password/forgot", """
        {"email":"purpose.test@chitkara.edu.in"}
        """).statusCode());
    String resetOtp = emailSender.latestOtp("purpose.test@chitkara.edu.in", "reset");
    assertNotNull(resetOtp);

    assertEquals(200, postJson(client, "/api/auth/password/reset", String.format("""
        {"email":"purpose.test@chitkara.edu.in","otp":"%s","newPassword":"ResetPass#456"}
        """, resetOtp)).statusCode());
    assertEquals(401, get(client, "/api/auth/me").statusCode(), "Existing session must be revoked after password reset");
    assertEquals(401, postJson(client, "/api/auth/login", """
        {"email":"purpose.test@chitkara.edu.in","password":"Password123"}
        """).statusCode());
    assertEquals(200, postJson(client, "/api/auth/login", """
        {"email":"purpose.test@chitkara.edu.in","password":"ResetPass#456"}
        """).statusCode());
  }

  @Test
  void campusNatAllowsThirtyPlusDistinctStudentsWhileEnforcingIpFailureLimit() throws Exception {
    UserDao userDao = new UserDao(dbManager);
    String sharedPassHash = new PasswordHasher().hash("CampusPass#2026");

    // Seed 32 verified students sharing the same campus NAT IP
    for (int i = 0; i < 32; i++) {
      String email = "wifi.s" + i + "@chitkara.edu.in";
      userDao.upsertDevelopmentAccount(
          "Wifi Student " + i,
          email,
          String.format("251099%04d", 1000 + i),
          "CSE",
          "student",
          sharedPassHash,
          clock.instant()
      );
    }

    for (int i = 0; i < 32; i++) {
      HttpClient c = newCookieClient();
      HttpResponse<String> ok = postJson(c, "/api/auth/login", String.format("""
          {"email":"wifi.s%d@chitkara.edu.in","password":"CampusPass#2026"}
          """, i));
      assertEquals(200, ok.statusCode(), "Student " + i + " should sign in cleanly from shared campus IP");
    }

    // Repeated wrong logins across distinct accounts hit IP failure ceiling (25), without clearing earlier account buckets
    for (int i = 0; i < 25; i++) {
      HttpClient c = newCookieClient();
      assertEquals(401, postJson(c, "/api/auth/login", String.format("""
          {"email":"wifi.s%d@chitkara.edu.in","password":"WrongPassword123"}
          """, i % 10)).statusCode());
    }
    HttpResponse<String> ipBlocked = postJson(newCookieClient(), "/api/auth/login", """
        {"email":"wifi.s30@chitkara.edu.in","password":"CampusPass#2026"}
        """);
    assertEquals(429, ipBlocked.statusCode());
  }
}
