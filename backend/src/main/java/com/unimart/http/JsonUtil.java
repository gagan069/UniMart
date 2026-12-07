package com.unimart.http;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * Shared JSON serialization and safe bounded HTTP body helpers.
 */
public final class JsonUtil {
  private static final Gson GSON = new GsonBuilder().create();
  public static final int DEFAULT_MAX_BODY_BYTES = 64 * 1024;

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

  /**
   * Reads a bounded UTF-8 request body to guard against oversized payloads.
   */
  public static String readBoundedBody(HttpExchange exchange, int maxBytes) throws IOException {
    int limit = maxBytes > 0 ? maxBytes : DEFAULT_MAX_BODY_BYTES;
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
}
