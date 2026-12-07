package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;

/**
 * Minimal, explicit method + exact-path HTTP router for JDK HttpServer.
 * Handles 404, 405 (with Allow header), controlled ApiExceptions, and safe 500 responses.
 */
public class ApiRouter implements HttpHandler {

  @FunctionalInterface
  public interface RouteHandler {
    void handle(HttpExchange exchange) throws IOException;
  }

  private final Map<String, Map<String, RouteHandler>> routes = new LinkedHashMap<>();

  public ApiRouter register(String method, String path, RouteHandler handler) {
    String normalizedMethod = Objects.requireNonNull(method).trim().toUpperCase();
    String normalizedPath = normalizePath(Objects.requireNonNull(path));
    routes.computeIfAbsent(normalizedPath, ignored -> new LinkedHashMap<>())
        .put(normalizedMethod, Objects.requireNonNull(handler));
    return this;
  }

  @Override
  public void handle(HttpExchange exchange) throws IOException {
    String path = normalizePath(exchange.getRequestURI().getPath());
    String method = exchange.getRequestMethod() == null ? "" : exchange.getRequestMethod().trim().toUpperCase();

    try {
      Map<String, RouteHandler> methodHandlers = routes.get(path);
      if (methodHandlers == null) {
        JsonUtil.sendJson(exchange, 404, Map.of(
            "error", "Not Found",
            "message", "API endpoint not found",
            "path", path
        ));
        return;
      }

      RouteHandler handler = methodHandlers.get(method);
      if (handler == null) {
        exchange.getResponseHeaders().set("Allow", String.join(", ", methodHandlers.keySet()));
        JsonUtil.sendJson(exchange, 405, Map.of(
            "error", "Method Not Allowed",
            "message", "HTTP method " + method + " is not supported for " + path
        ));
        return;
      }

      handler.handle(exchange);
    } catch (ApiException ex) {
      ex.headers().forEach((name, value) -> exchange.getResponseHeaders().set(name, value));
      Map<String, Object> body = new LinkedHashMap<>();
      body.put("error", ex.error());
      if (ex.code() != null && !ex.code().isBlank()) {
        body.put("code", ex.code());
      }
      body.put("message", ex.getMessage());
      if (ex.headers().containsKey("Retry-After")) {
        try {
          body.put("retryAfterSeconds", Long.parseLong(ex.headers().get("Retry-After")));
        } catch (NumberFormatException ignored) {
          // ignore malformed retry header
        }
      }
      JsonUtil.sendJson(exchange, ex.statusCode(), body);
    } catch (Exception ex) {
      System.err.println("[HTTP] Unhandled exception on " + method + " " + path + ": " + ex.getClass().getSimpleName());
      if (!responseHeadersAlreadySent(exchange)) {
        JsonUtil.sendJson(exchange, 500, Map.of(
            "error", "Internal Server Error",
            "message", "An unexpected internal server error occurred"
        ));
      }
    } finally {
      exchange.close();
    }
  }

  static String normalizePath(String rawPath) {
    if (rawPath == null || rawPath.isBlank()) {
      return "/";
    }
    if (rawPath.length() > 1 && rawPath.endsWith("/")) {
      return rawPath.substring(0, rawPath.length() - 1);
    }
    return rawPath;
  }

  private static boolean responseHeadersAlreadySent(HttpExchange exchange) {
    return exchange.getResponseCode() != -1;
  }
}
