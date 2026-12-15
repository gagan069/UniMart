package com.unimart.http;

import com.unimart.db.DatabaseReadiness;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.function.Supplier;

/**
 * Liveness (/api/health) and database/schema readiness (/api/ready) handlers.
 */
public final class HealthHandlers {
  private final Supplier<DatabaseReadiness> readinessSupplier;

  public HealthHandlers(Supplier<DatabaseReadiness> readinessSupplier) {
    this.readinessSupplier = Objects.requireNonNull(readinessSupplier, "readinessSupplier cannot be null");
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/health", exchange ->
        JsonUtil.sendJson(exchange, 200, Map.of(
            "status", "ok",
            "service", "unimart-backend"
        ))
    );

    router.register("GET", "/api/ready", exchange -> handleReady(exchange));
  }

  private void handleReady(com.sun.net.httpserver.HttpExchange exchange) throws IOException {
    DatabaseReadiness result = readinessSupplier.get();
    if (result != null && result.ready()) {
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("status", "ready");
      body.put("database", result.database());
      if (result.schemaVersion() != null) {
        body.put("schemaVersion", result.schemaVersion());
      }
      JsonUtil.sendJson(exchange, 200, body);
      return;
    }

    String safeMessage = (result != null && result.message() != null)
        ? result.message()
        : "Database connection or required schema is unavailable";

    JsonUtil.sendJson(exchange, 503, Map.of(
        "status", "not_ready",
        "database", "unavailable",
        "message", safeMessage
    ));
  }
}
