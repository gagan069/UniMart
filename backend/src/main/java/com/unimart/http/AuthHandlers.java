package com.unimart.http;

import com.sun.net.httpserver.HttpExchange;
import com.unimart.auth.AuthGuard;
import com.unimart.auth.AuthService;
import com.unimart.auth.AuthValidator;
import com.unimart.auth.CsrfGuard;
import com.unimart.model.AuthSession;

import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;

/**
 * HTTP handlers for UniMart M3 authentication endpoints (/api/auth/*) and guarded admin check (/api/admin/status).
 */
public class AuthHandlers {
  private static final class RegisterRequest {
    String name;
    String email;
    String student_id;
    String studentId;
    String department;
    String password;
  }

  private static final class VerifyEmailRequest {
    String email;
    String otp;
    Boolean rememberMe;
  }

  private static final class EmailOnlyRequest {
    String email;
  }

  private static final class LoginRequest {
    String email;
    String password;
    Boolean rememberMe;
  }

  private static final class ResetPasswordRequest {
    String email;
    String otp;
    String newPassword;
  }

  private static final class GoogleSignInRequest {
    String idToken;
    String credential;
    Boolean rememberMe;
  }

  private final AuthService authService;
  private final AuthGuard authGuard;

  public AuthHandlers(AuthService authService, AuthGuard authGuard) {
    this.authService = Objects.requireNonNull(authService);
    this.authGuard = Objects.requireNonNull(authGuard);
  }

  public void registerRoutes(ApiRouter router) {
    router.register("GET", "/api/auth/config", this::handleConfig);
    router.register("GET", "/api/auth/session", this::handleSession);
    router.register("GET", "/api/auth/me", this::handleMe);
    router.register("POST", "/api/auth/register", this::handleRegister);
    router.register("POST", "/api/auth/email/verify", this::handleVerifyEmail);
    router.register("POST", "/api/auth/email/resend", this::handleResendVerification);
    router.register("POST", "/api/auth/login", this::handleLogin);
    router.register("POST", "/api/auth/logout", this::handleLogout);
    router.register("POST", "/api/auth/password/forgot", this::handleForgotPassword);
    router.register("POST", "/api/auth/password/reset", this::handleResetPassword);
    router.register("POST", "/api/auth/google", this::handleGoogle);
    router.register("GET", "/api/admin/status", this::handleAdminStatus);
  }

  private void handleConfig(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    JsonUtil.sendJson(exchange, 200, buildConfigMap());
  }

  private void handleSession(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    Optional<AuthSession> session = authGuard.resolveOptionalSession(exchange);
    if (session.isEmpty() && JsonUtil.readCookie(exchange, authService.settings().cookieName()) != null) {
      JsonUtil.clearSessionCookie(exchange, authService.settings().cookieName(), authService.settings().cookieSecure());
    }
    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("authenticated", session.isPresent());
    payload.put("user", session.map(s -> s.user().toPublicMap()).orElse(null));
    payload.put("config", buildConfigMap());
    JsonUtil.sendJson(exchange, 200, payload);
  }

  private void handleMe(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireVerified(exchange);
    JsonUtil.sendJson(exchange, 200, Map.of(
        "authenticated", true,
        "user", session.user().toPublicMap()
    ));
  }

  private void handleRegister(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    RegisterRequest req = JsonUtil.readJsonObject(exchange, RegisterRequest.class);
    String resolvedStudentId = (req.student_id != null && !req.student_id.isBlank()) ? req.student_id : req.studentId;
    AuthService.RegisterOutcome outcome = authService.registerStudent(
        req.name,
        req.email,
        resolvedStudentId,
        req.department,
        req.password,
        JsonUtil.extractClientIp(exchange)
    );
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("user", outcome.user().toPublicMap());
    body.put("verificationRequired", outcome.verificationRequired());
    body.put("verificationEmailSent", outcome.verificationEmailSent());
    body.put("deliveryStatus", outcome.deliveryStatus());
    body.put("message", outcome.message());
    JsonUtil.sendJson(exchange, 201, body);
  }

  private void handleVerifyEmail(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    VerifyEmailRequest req = JsonUtil.readJsonObject(exchange, VerifyEmailRequest.class);
    boolean rememberMe = !Boolean.FALSE.equals(req.rememberMe);
    Optional<AuthService.LoginOutcome> outcome = authService.verifyEmail(
        req.email,
        req.otp,
        rememberMe,
        JsonUtil.extractClientIp(exchange)
    );
    if (outcome.isEmpty()) {
      JsonUtil.sendJson(exchange, 200, Map.of(
          "verified", true,
          "alreadyVerified", true,
          "message", "Email is already verified. You can sign in now."
      ));
      return;
    }
    AuthService.LoginOutcome loginOutcome = outcome.get();
    JsonUtil.setSessionCookie(
        exchange,
        authService.settings().cookieName(),
        loginOutcome.rawSessionToken(),
        loginOutcome.cookieMaxAgeSeconds(),
        authService.settings().cookieSecure()
    );
    JsonUtil.sendJson(exchange, 200, Map.of(
        "verified", true,
        "user", loginOutcome.user().toPublicMap(),
        "message", "Email verified successfully. You are now signed in."
    ));
  }

  private void handleResendVerification(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    EmailOnlyRequest req = JsonUtil.readJsonObject(exchange, EmailOnlyRequest.class);
    authService.resendVerification(req.email, JsonUtil.extractClientIp(exchange));
    JsonUtil.sendJson(exchange, 200, Map.of(
        "sent", true,
        "message", "If your account requires email verification, a new 6-digit code has been sent."
    ));
  }

  private void handleLogin(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    LoginRequest req = JsonUtil.readJsonObject(exchange, LoginRequest.class);
    boolean rememberMe = Boolean.TRUE.equals(req.rememberMe);
    AuthService.LoginOutcome outcome = authService.login(
        req.email,
        req.password,
        rememberMe,
        JsonUtil.extractClientIp(exchange)
    );
    JsonUtil.setSessionCookie(
        exchange,
        authService.settings().cookieName(),
        outcome.rawSessionToken(),
        outcome.cookieMaxAgeSeconds(),
        authService.settings().cookieSecure()
    );
    JsonUtil.sendJson(exchange, 200, Map.of(
        "user", outcome.user().toPublicMap(),
        "message", "Login successful."
    ));
  }

  private void handleLogout(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), false);
    // Drain empty or tiny body cleanly if provided
    JsonUtil.readBoundedBody(exchange, JsonUtil.AUTH_MAX_BODY_BYTES);
    String rawToken = JsonUtil.readCookie(exchange, authService.settings().cookieName());
    authService.logout(rawToken);
    JsonUtil.clearSessionCookie(exchange, authService.settings().cookieName(), authService.settings().cookieSecure());
    JsonUtil.sendJson(exchange, 200, Map.of(
        "success", true,
        "message", "Logged out successfully."
    ));
  }

  private void handleForgotPassword(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    EmailOnlyRequest req = JsonUtil.readJsonObject(exchange, EmailOnlyRequest.class);
    authService.requestPasswordReset(req.email, JsonUtil.extractClientIp(exchange));
    JsonUtil.sendJson(exchange, 200, Map.of(
        "sent", true,
        "message", "If an active verified account exists for this email, a 6-digit reset code has been sent."
    ));
  }

  private void handleResetPassword(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    ResetPasswordRequest req = JsonUtil.readJsonObject(exchange, ResetPasswordRequest.class);
    authService.resetPassword(req.email, req.otp, req.newPassword, JsonUtil.extractClientIp(exchange));
    JsonUtil.clearSessionCookie(exchange, authService.settings().cookieName(), authService.settings().cookieSecure());
    JsonUtil.sendJson(exchange, 200, Map.of(
        "reset", true,
        "message", "Password updated successfully. Please sign in with your new password."
    ));
  }

  private void handleGoogle(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    CsrfGuard.verifyUnsafeRequest(exchange, authService.settings(), true);
    GoogleSignInRequest req = JsonUtil.readJsonObject(exchange, GoogleSignInRequest.class);
    String token = (req.credential != null && !req.credential.isBlank()) ? req.credential : req.idToken;
    AuthService.LoginOutcome outcome = authService.authenticateWithGoogle(
        token,
        Boolean.TRUE.equals(req.rememberMe),
        JsonUtil.extractClientIp(exchange)
    );
    JsonUtil.setSessionCookie(
        exchange,
        authService.settings().cookieName(),
        outcome.rawSessionToken(),
        outcome.cookieMaxAgeSeconds(),
        authService.settings().cookieSecure()
    );
    JsonUtil.sendJson(exchange, 200, Map.of(
        "user", outcome.user().toPublicMap(),
        "message", "Signed in with Google."
    ));
  }

  private void handleAdminStatus(HttpExchange exchange) throws IOException {
    JsonUtil.applyNoStoreHeaders(exchange);
    AuthSession session = authGuard.requireAdmin(exchange);
    JsonUtil.sendJson(exchange, 200, Map.of(
        "status", "authorized",
        "role", session.user().role(),
        "adminUserId", session.user().id(),
        "message", "Campus administrator session verified."
    ));
  }

  private Map<String, Object> buildConfigMap() {
    Map<String, Object> config = new LinkedHashMap<>();
    config.put("emailDeliveryConfigured", authService.isEmailDeliveryConfigured());
    config.put("challengeReady", authService.isChallengeSecretConfigured());
    config.put("googleAuthConfigured", authService.isGoogleAuthConfigured());
    config.put("passwordMinLength", AuthValidator.MIN_PASSWORD_LENGTH);
    return config;
  }
}
