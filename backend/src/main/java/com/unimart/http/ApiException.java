package com.unimart.http;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Controlled HTTP exception carrying an explicit HTTP status code, optional error code,
 * optional response headers (e.g. Retry-After), and client-safe message.
 */
public class ApiException extends RuntimeException {
  private final int statusCode;
  private final String error;
  private final String code;
  private final Map<String, String> headers;

  public ApiException(int statusCode, String error, String safeMessage) {
    this(statusCode, error, null, safeMessage, Map.of());
  }

  public ApiException(int statusCode, String error, String code, String safeMessage) {
    this(statusCode, error, code, safeMessage, Map.of());
  }

  public ApiException(
      int statusCode,
      String error,
      String code,
      String safeMessage,
      Map<String, String> headers
  ) {
    super(safeMessage);
    this.statusCode = statusCode;
    this.error = error;
    this.code = code;
    this.headers = headers == null || headers.isEmpty()
        ? Map.of()
        : Collections.unmodifiableMap(new LinkedHashMap<>(headers));
  }

  public int statusCode() {
    return statusCode;
  }

  public String error() {
    return error;
  }

  public String code() {
    return code;
  }

  public Map<String, String> headers() {
    return headers;
  }

  public static ApiException badRequest(String message) {
    return new ApiException(400, "Bad Request", null, message);
  }

  public static ApiException badRequest(String code, String message) {
    return new ApiException(400, "Bad Request", code, message);
  }

  public static ApiException unauthorized(String code, String message) {
    return new ApiException(401, "Unauthorized", code, message);
  }

  public static ApiException forbidden(String code, String message) {
    return new ApiException(403, "Forbidden", code, message);
  }

  public static ApiException conflict(String code, String message) {
    return new ApiException(409, "Conflict", code, message);
  }

  public static ApiException payloadTooLarge(String message) {
    return new ApiException(413, "Payload Too Large", "PAYLOAD_TOO_LARGE", message);
  }

  public static ApiException unsupportedMediaType(String message) {
    return new ApiException(415, "Unsupported Media Type", "UNSUPPORTED_MEDIA_TYPE", message);
  }

  public static ApiException tooManyRequests(String message, long retryAfterSeconds) {
    long safeRetry = Math.max(1L, retryAfterSeconds);
    return new ApiException(
        429,
        "Too Many Requests",
        "RATE_LIMITED",
        message,
        Map.of("Retry-After", String.valueOf(safeRetry))
    );
  }

  public static ApiException notImplemented(String code, String message) {
    return new ApiException(501, "Not Implemented", code, message);
  }

  public static ApiException serviceUnavailable(String message) {
    return new ApiException(503, "Service Unavailable", null, message);
  }

  public static ApiException serviceUnavailable(String code, String message) {
    return new ApiException(503, "Service Unavailable", code, message);
  }
}
