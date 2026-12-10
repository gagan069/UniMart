package com.unimart.http;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.sun.net.httpserver.HttpServer;
import com.unimart.Main;
import com.unimart.db.DatabaseReadiness;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ApiRouterAndHealthTest {

  private HttpServer server;
  private ExecutorService executor;

  @AfterEach
  void tearDown() {
    if (server != null) {
      server.stop(0);
    }
    if (executor != null) {
      executor.shutdownNow();
    }
  }

  private int startTestServer(AtomicReference<DatabaseReadiness> readinessRef) throws IOException {
    executor = Executors.newFixedThreadPool(4);
    server = Main.startServer("127.0.0.1", 0, readinessRef::get, executor);
    return server.getAddress().getPort();
  }

  @Test
  void healthReadyNotFoundAndMethodNotAllowedBehavePredictably() throws Exception {
    AtomicReference<DatabaseReadiness> readiness = new AtomicReference<>(DatabaseReadiness.connected("V001"));
    int port = startTestServer(readiness);
    HttpClient client = HttpClient.newHttpClient();

    // 1. GET /api/health -> 200
    HttpResponse<String> healthRes = client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/health")).GET().build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(200, healthRes.statusCode());
    assertTrue(healthRes.headers().firstValue("Content-Type").orElse("").contains("application/json"));
    JsonObject healthJson = JsonParser.parseString(healthRes.body()).getAsJsonObject();
    assertEquals("ok", healthJson.get("status").getAsString());
    assertEquals("unimart-backend", healthJson.get("service").getAsString());

    // 2. GET /api/ready (connected) -> 200
    HttpResponse<String> readyOk = client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/ready")).GET().build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(200, readyOk.statusCode());
    JsonObject readyOkJson = JsonParser.parseString(readyOk.body()).getAsJsonObject();
    assertEquals("ready", readyOkJson.get("status").getAsString());
    assertEquals("connected", readyOkJson.get("database").getAsString());
    assertEquals("V001", readyOkJson.get("schemaVersion").getAsString());

    // 3. GET /api/ready (unavailable) -> 503
    readiness.set(DatabaseReadiness.unavailable("Database connection or required schema is unavailable"));
    HttpResponse<String> readyDown = client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/ready")).GET().build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(503, readyDown.statusCode());
    JsonObject readyDownJson = JsonParser.parseString(readyDown.body()).getAsJsonObject();
    assertEquals("not_ready", readyDownJson.get("status").getAsString());
    assertEquals("unavailable", readyDownJson.get("database").getAsString());
    assertFalse(readyDown.body().contains("jdbc:mysql"));

    // 4. Unknown endpoint -> 404 JSON
    HttpResponse<String> notFound = client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/missing")).GET().build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(404, notFound.statusCode());
    assertEquals("Not Found", JsonParser.parseString(notFound.body()).getAsJsonObject().get("error").getAsString());

    // 5. Unsupported HTTP method -> 405 JSON + Allow header
    HttpResponse<String> methodNotAllowed = client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/health"))
            .POST(HttpRequest.BodyPublishers.noBody())
            .build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(405, methodNotAllowed.statusCode());
    assertEquals("GET", methodNotAllowed.headers().firstValue("Allow").orElse(""));
    assertEquals("Method Not Allowed", JsonParser.parseString(methodNotAllowed.body()).getAsJsonObject().get("error").getAsString());

    // 6. Verify bounded server executor uses an explicit bounded task queue
    var boundedExec = Main.createBoundedExecutor();
    try {
      assertEquals(128, boundedExec.getQueue().remainingCapacity());
      assertEquals(16, boundedExec.getMaximumPoolSize());
    } finally {
      boundedExec.shutdownNow();
    }
  }

  @Test
  void unhandledExceptionReturnsSafe500WithoutLeakingDetails() throws Exception {
    ApiRouter router = new ApiRouter();
    router.register("GET", "/api/boom", exchange -> {
      throw new RuntimeException("SENSITIVE_SECRET_TOKEN_123");
    });

    executor = Executors.newFixedThreadPool(2);
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/api/", router);
    server.setExecutor(executor);
    server.start();
    int port = server.getAddress().getPort();

    HttpClient client = HttpClient.newHttpClient();
    HttpResponse<String> res = client.send(
        HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/boom")).GET().build(),
        HttpResponse.BodyHandlers.ofString()
    );
    assertEquals(500, res.statusCode());
    assertFalse(res.body().contains("SENSITIVE_SECRET_TOKEN_123"));
    assertEquals("Internal Server Error", JsonParser.parseString(res.body()).getAsJsonObject().get("error").getAsString());
  }

  @Test
  void boundedBodyReaderRejectsOversizedRequests() {
    byte[] largeBytes = "0123456789ABCDEF".getBytes(StandardCharsets.UTF_8);
    com.sun.net.httpserver.HttpExchange stubExchange = new com.sun.net.httpserver.HttpExchange() {
      @Override public com.sun.net.httpserver.Headers getRequestHeaders() { return new com.sun.net.httpserver.Headers(); }
      @Override public com.sun.net.httpserver.Headers getResponseHeaders() { return new com.sun.net.httpserver.Headers(); }
      @Override public URI getRequestURI() { return URI.create("/api/test"); }
      @Override public String getRequestMethod() { return "POST"; }
      @Override public com.sun.net.httpserver.HttpContext getHttpContext() { return null; }
      @Override public void close() {}
      @Override public java.io.InputStream getRequestBody() { return new ByteArrayInputStream(largeBytes); }
      @Override public java.io.OutputStream getResponseBody() { return java.io.OutputStream.nullOutputStream(); }
      @Override public void sendResponseHeaders(int rCode, long responseLength) {}
      @Override public InetSocketAddress getRemoteAddress() { return null; }
      @Override public int getResponseCode() { return -1; }
      @Override public InetSocketAddress getLocalAddress() { return null; }
      @Override public String getProtocol() { return "HTTP/1.1"; }
      @Override public Object getAttribute(String name) { return null; }
      @Override public void setAttribute(String name, Object value) {}
      @Override public void setStreams(java.io.InputStream i, java.io.OutputStream o) {}
      @Override public com.sun.net.httpserver.HttpPrincipal getPrincipal() { return null; }
    };

    ApiException ex = assertThrows(ApiException.class, () -> JsonUtil.readBoundedBody(stubExchange, 8));
    assertEquals(413, ex.statusCode());
  }
}
