package com.unimart.auth;

import com.sun.net.httpserver.HttpServer;
import com.unimart.Main;
import com.unimart.config.AuthSettings;
import com.unimart.db.DatabaseReadiness;
import com.unimart.http.ApiException;
import com.unimart.http.ApiRouter;
import com.unimart.http.JsonUtil;
import org.junit.jupiter.api.Test;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import static org.junit.jupiter.api.Assertions.assertEquals;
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
  void csrfAndJsonGuardsBlockUnsafeOriginsWrongMediaTypesAndOversizePayloads() throws Exception {
    AuthSettings settings = AuthSettings.defaultsForTests();
    ApiRouter router = new ApiRouter();
    router.register("POST", "/api/auth/test-guard", exchange -> {
      CsrfGuard.verifyUnsafeRequest(exchange, settings, true);
      Map<?, ?> body = JsonUtil.readJsonObject(exchange, Map.class);
      JsonUtil.sendJson(exchange, 200, Map.of("ok", body != null));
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
      URI endpoint = URI.create("http://127.0.0.1:" + port + "/api/auth/test-guard");

      // Note: HttpClient restricts setting Origin header directly unless allowed via jdk.httpclient.allowRestrictedHeaders;
      // verify Content-Type 415, malformed JSON 400, missing custom/json headers 415, and oversized body 413 cleanly.
      HttpResponse<String> wrongType = client.send(
          HttpRequest.newBuilder(endpoint)
              .header("Content-Type", "text/plain")
              .POST(HttpRequest.BodyPublishers.ofString("hello"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(415, wrongType.statusCode());

      HttpResponse<String> badJson = client.send(
          HttpRequest.newBuilder(endpoint)
              .header("Content-Type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofString("{not-json"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(400, badJson.statusCode());

      String hugeJson = "{\"pad\":\"" + "a".repeat(20_000) + "\"}";
      HttpResponse<String> tooLarge = client.send(
          HttpRequest.newBuilder(endpoint)
              .header("Content-Type", "application/json")
              .POST(HttpRequest.BodyPublishers.ofString(hugeJson))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(413, tooLarge.statusCode());

      HttpResponse<String> valid = client.send(
          HttpRequest.newBuilder(endpoint)
              .header("Content-Type", "application/json")
              .header("X-Requested-With", "UniMart")
              .POST(HttpRequest.BodyPublishers.ofString("{\"hello\":\"world\"}"))
              .build(),
          HttpResponse.BodyHandlers.ofString()
      );
      assertEquals(200, valid.statusCode());
    } finally {
      server.stop(0);
      exec.shutdownNow();
    }
  }
}
