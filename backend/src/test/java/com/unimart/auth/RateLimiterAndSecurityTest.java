package com.unimart.auth;

import com.sun.net.httpserver.HttpServer;
import com.unimart.Main;
import com.unimart.config.AuthSettings;
import com.unimart.db.DatabaseReadiness;
import com.unimart.http.ApiException;
import com.unimart.http.ApiRouter;
import com.unimart.http.JsonUtil;
import org.junit.jupiter.api.Test;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class RateLimiterAndSecurityTest {

  private static final class MutableClock extends Clock {
    private Instant instant;

    MutableClock(Instant initial) {
      this.instant = initial;
    }

    void advance(Duration duration) {
      this.instant = this.instant.plus(duration);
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
      return instant;
    }
  }

  @Test
  void rateLimiterEnforcesWindowAndResetsAfterExpiry() {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-08T10:00:00Z"));
    RateLimiter limiter = new RateLimiter(clock);

    for (int i = 0; i < 3; i++) {
      limiter.checkAndConsume("login:test", 3, Duration.ofMinutes(5), "Slow down");
    }

    ApiException blocked = assertThrows(ApiException.class, () ->
        limiter.checkAndConsume("login:test", 3, Duration.ofMinutes(5), "Slow down"));
    assertEquals(429, blocked.statusCode());
    assertTrue(Integer.parseInt(blocked.headers().get("Retry-After")) >= 1);

    clock.advance(Duration.ofMinutes(5).plusSeconds(1));
    limiter.checkAndConsume("login:test", 3, Duration.ofMinutes(5), "Slow down");
  }

  @Test
  void sharedCampusIpAllowsSeparateFailureCountersAndWindowReset() {
    MutableClock clock = new MutableClock(Instant.parse("2026-12-11T05:00:00Z"));
    RateLimiter limiter = new RateLimiter(clock);
    Duration window = Duration.ofMinutes(5);
    String ipReqKey = "login:ip:req:10.0.1.50";
    String ipFailKey = "login:ip:fail:10.0.1.50";

    // Simulate 35 distinct legitimate logins from the same campus NAT IP
    for (int i = 0; i < 35; i++) {
      limiter.checkAndConsume(ipReqKey, 120, window, "Too many requests");
      limiter.checkNotExceeded(ipFailKey, 25, window, "Too many failures");
      limiter.checkNotExceeded("login:acct:10.0.1.50:s" + i + "@chitkara.edu.in", 8, window, "Too many acct failures");
      limiter.reset("login:acct:10.0.1.50:s" + i + "@chitkara.edu.in");
    }

    // 8 failures on one account lock only that account while leaving a sibling student's counter untouched
    String badAcct = "login:acct:10.0.1.50:bad@chitkara.edu.in";
    for (int i = 0; i < 8; i++) {
      limiter.checkNotExceeded(badAcct, 8, window, "Too many acct failures");
      limiter.recordAttempt(ipFailKey, window);
      limiter.recordAttempt(badAcct, window);
    }
    ApiException acctBlocked = assertThrows(ApiException.class, () ->
        limiter.checkNotExceeded(badAcct, 8, window, "Too many acct failures"));
    assertEquals(429, acctBlocked.statusCode());

    // Another student on the same IP still passes checkNotExceeded & successful reset keeps ipFailKey intact
    limiter.checkNotExceeded(ipFailKey, 25, window, "Too many failures");
    limiter.reset("login:acct:10.0.1.50:good@chitkara.edu.in");

    // 17 more failures across accounts reach 25 -> IP fail guard triggers until window expires
    for (int i = 0; i < 17; i++) {
      limiter.recordAttempt(ipFailKey, window);
    }
    assertEquals(429, assertThrows(ApiException.class, () ->
        limiter.checkNotExceeded(ipFailKey, 25, window, "Too many failures")).statusCode());

    clock.advance(window.plusSeconds(1));
    limiter.checkNotExceeded(ipFailKey, 25, window, "Too many failures");
  }

  @Test
  void authSettingsRequireSecureCookiesForHttpsOriginsAndEmitCookieFlags() {
    assertThrows(IllegalStateException.class, () ->
        AuthSettings.load(Map.of(
            "AUTH_ALLOWED_ORIGINS", "https://unimart.edu.in",
            "AUTH_COOKIE_SECURE", "false"
        ), null, null));

    AuthSettings prod = AuthSettings.load(Map.of(
        "AUTH_ALLOWED_ORIGINS", "https://unimart.edu.in",
        "AUTH_COOKIE_SECURE", "true"
    ), null, null);
    assertTrue(prod.cookieSecure());
    assertFalse(prod.hasChallengeSecret());

    AuthSettings local = AuthSettings.defaultsForTests();
    assertFalse(local.cookieSecure());
    assertTrue(local.hasChallengeSecret());
  }

  @Test
  void csrfAndJsonGuardsEnforceOriginRefererCustomHeaderAndMediaTypes() throws Exception {
    AuthSettings settings = AuthSettings.defaultsForTests();
    ApiRouter router = new ApiRouter();
    router.register("POST", "/api/auth/test-json", exchange -> {
      CsrfGuard.verifyJsonMutation(exchange, settings);
      Map<?, ?> body = JsonUtil.readJsonObject(exchange, Map.class);
      JsonUtil.sendJson(exchange, 200, Map.of("ok", body != null));
    });
    router.register("POST", "/api/auth/test-action", exchange -> {
      CsrfGuard.verifyActionMutation(exchange, settings);
      JsonUtil.sendJson(exchange, 200, Map.of("ok", true));
    });

    ExecutorService exec = Executors.newFixedThreadPool(2);
    HttpServer server = Main.startServer("127.0.0.1", 0, () -> DatabaseReadiness.connected("V002"), exec);
    server.removeContext("/api/");
    server.removeContext("/api");
    server.createContext("/api/", router);
    server.createContext("/api", router);
    int port = server.getAddress().getPort();

    try {
      HttpClient client = HttpClient.newHttpClient();
      URI jsonEndpoint = URI.create("http://127.0.0.1:" + port + "/api/auth/test-json");

      // Missing X-Requested-With -> 403
      HttpResponse<String> noHeader = client.send(
          HttpRequest.newBuilder(jsonEndpoint)
              .header("Content-Type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofString("{}"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(403, noHeader.statusCode());

      // Wrong Content-Type -> 415
      HttpResponse<String> wrongType = client.send(
          HttpRequest.newBuilder(jsonEndpoint)
              .header("Content-Type", "text/plain")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("hello"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(415, wrongType.statusCode());

      // Malformed JSON -> 400
      HttpResponse<String> badJson = client.send(
          HttpRequest.newBuilder(jsonEndpoint)
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("{not-json"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(400, badJson.statusCode());

      // Oversized body -> 413
      String hugeJson = "{\"pad\":\"" + "a".repeat(20_000) + "\"}";
      HttpResponse<String> tooLarge = client.send(
          HttpRequest.newBuilder(jsonEndpoint)
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString(hugeJson))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(413, tooLarge.statusCode());

      // Raw HTTP socket verification for Origin & Referer policy
      assertEquals(403, sendRawPost(port, "/api/auth/test-json", "Origin: https://evil.example\r\nX-Requested-With: UniMart\r\nContent-Type: application/json\r\n", "{}"));
      assertEquals(403, sendRawPost(port, "/api/auth/test-json", "Origin: null\r\nX-Requested-With: UniMart\r\nContent-Type: application/json\r\n", "{}"));
      assertEquals(403, sendRawPost(port, "/api/auth/test-json", "Referer: https://evil.example/steal\r\nX-Requested-With: UniMart\r\nContent-Type: application/json\r\n", "{}"));
      assertEquals(403, sendRawPost(port, "/api/auth/test-action", "Content-Type: application/x-www-form-urlencoded\r\n", "a=1"));
      assertEquals(200, sendRawPost(port, "/api/auth/test-json", "Origin: http://127.0.0.1:5173\r\nX-Requested-With: UniMart\r\nContent-Type: application/json\r\n", "{\"hello\":\"world\"}"));
      assertEquals(200, sendRawPost(port, "/api/auth/test-action", "Origin: http://127.0.0.1:5173\r\nX-Requested-With: UniMart\r\n", ""));
    } finally {
      server.stop(0);
      exec.shutdownNow();
    }
  }

  private static int sendRawPost(int port, String path, String extraHeaders, String body) throws Exception {
    byte[] bodyBytes = body.getBytes(StandardCharsets.UTF_8);
    String req = "POST " + path + " HTTP/1.1\r\n"
        + "Host: 127.0.0.1:" + port + "\r\n"
        + "Connection: close\r\n"
        + extraHeaders
        + "Content-Length: " + bodyBytes.length + "\r\n\r\n"
        + body;
    try (Socket socket = new Socket("127.0.0.1", port)) {
      OutputStream out = socket.getOutputStream();
      out.write(req.getBytes(StandardCharsets.UTF_8));
      out.flush();
      BufferedReader reader = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
      String statusLine = reader.readLine();
      if (statusLine == null || statusLine.split(" ").length < 2) {
        return -1;
      }
      return Integer.parseInt(statusLine.split(" ")[1]);
    }
  }
}
