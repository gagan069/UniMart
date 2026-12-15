package com.unimart.auth;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.http.ApiException;
import com.unimart.http.JsonUtil;
import com.unimart.model.AuthSession;
import com.unimart.model.AuthUser;

import java.util.Objects;
import java.util.Optional;

/**
 * Reusable server-side authentication and role-based authorization guards.
 * Role and account status are always read from the authoritative MySQL row via active session lookup.
 */
public class AuthGuard {
  private final AuthService authService;

  public AuthGuard(AuthService authService) {
    this.authService = Objects.requireNonNull(authService);
  }

  public Optional<AuthSession> resolveOptionalSession(HttpExchange exchange) {
    String rawToken = JsonUtil.readCookie(exchange, authService.settings().cookieName());
    return authService.resolveActiveSession(rawToken);
  }

  public AuthSession requireAuth(HttpExchange exchange) {
    Optional<AuthSession> session = resolveOptionalSession(exchange);
    if (session.isEmpty()) {
      throw ApiException.unauthorized("UNAUTHENTICATED", "Authentication is required.");
    }
    return session.get();
  }

  public AuthSession requireVerified(HttpExchange exchange) {
    AuthSession session = requireAuth(exchange);
    AuthUser user = session.user();
    if (!user.isEmailVerified()) {
      throw ApiException.forbidden("EMAIL_NOT_VERIFIED", "Verified campus email is required.");
    }
    return session;
  }

  public AuthSession requireAdmin(HttpExchange exchange) {
    AuthSession session = requireVerified(exchange);
    if (!session.user().isAdmin()) {
      throw ApiException.forbidden("ADMIN_REQUIRED", "Administrator privileges are required.");
    }
    return session;
  }
}
