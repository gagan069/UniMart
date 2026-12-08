package com.unimart.http;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonParseException;
import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;

/**
 * Shared JSON serialization, strict body reading, and cookie helpers.
 */
public final class JsonUtil {
  private static final Gson GSON = new GsonBuilder().create();
  public static final int DEFAULT_MAX_BODY_BYTES = 64 * 1024;
  public static final int AUTH_MAX_BODY_BYTES = 16 * 1024;

  private JsonUtil() {}

  public static String toJson(Object payload) {
    return GSON.toJson(payload);
  }

  public static <T> T fromJson(String json, Class<T> type) {
    return GSON.fromJson(json, type);
  }

  public static void sendJson(HttpExchange exchange, int statusCode, Object payload) throws IOException {
    byte[] body = GSON.toJson(payload).getBytes(StandardCharsets.UTF_8);
    Headers headers = exchange.getResponseHeaders();
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.set("X-Content-Type-Options", "nosniff");
    exchange.sendResponseHeaders(statusCode, body.length);
    try (OutputStream os = exchange.getResponseBody()) {
      os.write(body);
    }
  }

  public static void applyNoStoreHeaders(HttpExchange exchange) {
    Headers headers = exchange.getResponseHeaders();
    headers.set("Cache-Control", "no-store");
    headers.set("Pragma", "no-cache");
  }

  /**
   * Reads and parses a required JSON object payload, enforcing Content-Type: application/json
   * and bounded body limits.
   */
  public static <T> T readJsonObject(HttpExchange exchange, Class<T> type) throws IOException {
    return readJsonObject(exchange, type, AUTH_MAX_BODY_BYTES);
  }

  public static <T> T readJsonObject(HttpExchange exchange, Class<T> type, int maxBytes) throws IOException {
    requireJsonContentType(exchange);
    String raw = readBoundedBody(exchange, maxBytes);
    if (raw.isBlank()) {
      throw ApiException.badRequest("INVALID_JSON", "Request body must be a non-empty JSON object.");
    }
    try {
      T parsed = GSON.fromJson(raw, type);
      if (parsed == null) {
        throw ApiException.badRequest("INVALID_JSON", "Request body must be a valid JSON object.");
      }
      return parsed;
    } catch (JsonParseException ex) {
      throw ApiException.badRequest("INVALID_JSON", "Malformed JSON request body.");
    }
  }

  public static void requireJsonContentType(HttpExchange exchange) {
    String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
    if (contentType == null) {
      throw ApiException.unsupportedMediaType("Content-Type: application/json is required.");
    }
    String baseType = contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
    if (!"application/json".equals(baseType)) {
      throw ApiException.unsupportedMediaType("Unsupported Content-Type. Use application/json.");
    }
  }

  /**
   * Reads a bounded UTF-8 request body to guard against oversized payloads.
   */
  public static String readBoundedBody(HttpExchange exchange, int maxBytes) throws IOException {
    int limit = maxBytes > 0 ? maxBytes : DEFAULT_MAX_BODY_BYTES;
    String contentLengthHeader = exchange.getRequestHeaders().getFirst("Content-Length");
    if (contentLengthHeader != null && !contentLengthHeader.isBlank()) {
      try {
        long declaredLength = Long.parseLong(contentLengthHeader.trim());
        if (declaredLength > limit) {
          throw ApiException.payloadTooLarge("Request body exceeds maximum allowed size of " + limit + " bytes.");
        }
      } catch (NumberFormatException ignored) {
        // Fall through to stream byte limit enforcement
      }
    }
    try (InputStream is = exchange.getRequestBody();
         ByteArrayOutputStream out = new ByteArrayOutputStream()) {
      byte[] buffer = new byte[4096];
      int total = 0;
      int read;
      while ((read = is.read(buffer)) != -1) {
        total += read;
        if (total > limit) {
          throw ApiException.payloadTooLarge("Request body exceeds maximum allowed size of " + limit + " bytes.");
        }
        out.write(buffer, 0, read);
      }
      return out.toString(StandardCharsets.UTF_8);
    }
  }

  public static String readCookie(HttpExchange exchange, String cookieName) {
    List<String> cookieHeaders = exchange.getRequestHeaders().get("Cookie");
    if (cookieHeaders == null || cookieHeaders.isEmpty()) {
      return null;
    }
    for (String header : cookieHeaders) {
      if (header == null || header.isBlank()) continue;
      String[] pairs = header.split("[;,]");
      for (String pair : pairs) {
        int eq = pair.indexOf('=');
        if (eq <= 0) continue;
        String name = pair.substring(0, eq).trim();
        if (cookieName.equals(name)) {
          String value = pair.substring(eq + 1).trim();
          if (value.length() >= 2 && value.startsWith("\"") && value.endsWith("\"")) {
            value = value.substring(1, value.length() - 1);
          }
          return value.isEmpty() ? null : value;
        }
      }
    }
    return null;
  }

  public static void setSessionCookie(
      HttpExchange exchange,
      String name,
      String value,
      Long maxAgeSeconds,
      boolean secure
  ) {
    StringBuilder sb = new StringBuilder();
    sb.append(name).append('=').append(value)
        .append("; Path=/")
        .append("; HttpOnly")
        .append("; SameSite=Lax");
    if (maxAgeSeconds != null && maxAgeSeconds >= 0) {
      sb.append("; Max-Age=").append(maxAgeSeconds);
    }
    if (secure) {
      sb.append("; Secure");
    }
    exchange.getResponseHeaders().add("Set-Cookie", sb.toString());
  }

  public static void clearSessionCookie(HttpExchange exchange, String name, boolean secure) {
    StringBuilder sb = new StringBuilder();
    sb.append(name).append("=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
    if (secure) {
      sb.append("; Secure");
    }
    exchange.getResponseHeaders().add("Set-Cookie", sb.toString());
  }

  public static String extractClientIp(HttpExchange exchange) {
    // Only trust direct peer socket address on local deployment (no proxy spoofing via X-Forwarded-For).
    if (exchange.getRemoteAddress() != null && exchange.getRemoteAddress().getAddress() != null) {
      return exchange.getRemoteAddress().getAddress().getHostAddress();
    }
    return "unknown";
  }
}
