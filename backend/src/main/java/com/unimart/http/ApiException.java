package com.unimart.http;

/**
 * Controlled HTTP exception carrying an explicit HTTP status code and client-safe message.
 */
public class ApiException extends RuntimeException {
  private final int statusCode;
  private final String error;

  public ApiException(int statusCode, String error, String safeMessage) {
    super(safeMessage);
    this.statusCode = statusCode;
    this.error = error;
  }

  public int statusCode() {
    return statusCode;
  }

  public String error() {
    return error;
  }

  public static ApiException badRequest(String message) {
    return new ApiException(400, "Bad Request", message);
  }

  public static ApiException payloadTooLarge(String message) {
    return new ApiException(413, "Payload Too Large", message);
  }

  public static ApiException serviceUnavailable(String message) {
    return new ApiException(503, "Service Unavailable", message);
  }
}
