package com.unimart.auth;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.config.AuthSettings;
import com.unimart.http.ApiException;

import java.net.URI;
import java.util.Locale;

/**
 * Reusable CSRF guard for cookie-authenticated state-changing endpoints across M3, M4, and M5+.
 *
 * Security policy:
 * 1. If Origin is present: reject "null" and any origin absent from allowedOrigins (403 CSRF_ORIGIN_REJECTED).
 * 2. Else if Referer is present: extract scheme://host[:port] and reject unknown origins (403 CSRF_REFERER_REJECTED).
 * 3. Enforce X-Requested-With: UniMart on all state-changing requests (403 CSRF_HEADER_REQUIRED) so browser
 *    HTML forms and cross-site simple requests cannot bypass custom-header CORS preflight, even when
 *    privacy extensions strip Origin and Referer headers.
 * 4. When requireJsonContentType=true, require Content-Type: application/json (415 UNSUPPORTED_MEDIA_TYPE).
 */
public final class CsrfGuard {
  public static final String EXPECTED_REQUESTED_WITH = "UniMart";

  private CsrfGuard() {}

  public static void verifyJsonMutation(HttpExchange exchange, AuthSettings settings) {
    verifyUnsafeRequest(exchange, settings, true);
  }

  public static void verifyActionMutation(HttpExchange exchange, AuthSettings settings) {
    verifyUnsafeRequest(exchange, settings, false);
  }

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

    String requestedWith = exchange.getRequestHeaders().getFirst("X-Requested-With");
    if (requestedWith == null || !EXPECTED_REQUESTED_WITH.equals(requestedWith.trim())) {
      throw ApiException.forbidden(
          "CSRF_HEADER_REQUIRED",
          "State-changing requests require the X-Requested-With header."
      );
    }

    if (requireJsonHeader) {
      String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
      boolean isJsonContent = contentType != null
          && "application/json".equals(contentType.split(";", 2)[0].trim().toLowerCase(Locale.ROOT));
      if (!isJsonContent) {
        throw ApiException.unsupportedMediaType("Content-Type: application/json is required.");
      }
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
