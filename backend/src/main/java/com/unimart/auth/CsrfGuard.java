package com.unimart.auth;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.config.AuthSettings;
import com.unimart.http.ApiException;

import java.net.URI;
import java.util.Locale;

/**
 * Defense-in-depth CSRF guard for cookie-authenticated unsafe HTTP requests.
 * Enforces allowed Origin/Referer when supplied and requires either application/json
 * or explicit X-Requested-With header so cross-site HTML forms cannot submit requests.
 */
public final class CsrfGuard {
  private CsrfGuard() {}

  public static void verifyUnsafeRequest(HttpExchange exchange, AuthSettings settings, boolean requireJsonHeader) {
    String origin = exchange.getRequestHeaders().getFirst("Origin");
    if (origin != null) {
      String normOrigin = AuthSettings.normalizeOrigin(origin);
      if ("null".equals(normOrigin) || !settings.allowedOrigins().contains(normOrigin)) {
        throw ApiException.forbidden("CSRF_ORIGIN_REJECTED", "Cross-origin request rejected.");
      }
    } else {
      String referer = exchange.getRequestHeaders().getFirst("Referer");
      if (referer != null && !referer.isBlank()) {
        String refererOrigin = extractOriginFromUrl(referer);
        if (refererOrigin == null || !settings.allowedOrigins().contains(refererOrigin)) {
          throw ApiException.forbidden("CSRF_REFERER_REJECTED", "Cross-origin request rejected.");
        }
      }
    }

    String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
    boolean isJsonContent = contentType != null
        && "application/json".equals(contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT));
    String requestedWith = exchange.getRequestHeaders().getFirst("X-Requested-With");
    boolean hasCustomHeader = requestedWith != null && !requestedWith.isBlank();

    if (requireJsonHeader && !isJsonContent) {
      throw ApiException.unsupportedMediaType("Content-Type: application/json is required.");
    }
    if (!isJsonContent && !hasCustomHeader) {
      throw ApiException.forbidden(
          "CSRF_HEADER_REQUIRED",
          "State-changing requests require application/json or X-Requested-With header."
      );
    }
  }

  private static String extractOriginFromUrl(String url) {
    try {
      URI uri = URI.create(url.trim());
      if (uri.getScheme() == null || uri.getHost() == null) {
        return null;
      }
      int port = uri.getPort();
      String portPart = port > 0 ? ":" + port : "";
      return AuthSettings.normalizeOrigin(uri.getScheme() + "://" + uri.getHost() + portPart);
    } catch (IllegalArgumentException ex) {
      return null;
    }
  }
}
