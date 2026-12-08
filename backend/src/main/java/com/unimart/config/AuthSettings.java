package com.unimart.config;

import java.nio.file.Path;
import java.time.Duration;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * Runtime authentication, session, CSRF, challenge HMAC, email delivery, and OAuth settings.
 */
public final class AuthSettings {
  public static final String DEFAULT_COOKIE_NAME = "unimart_session";
  public static final int DEFAULT_SESSION_HOURS = 24;
  public static final int DEFAULT_REMEMBER_DAYS = 30;
  public static final int DEFAULT_SMTP_PORT = 587;
  public static final int MIN_CHALLENGE_SECRET_BYTES = 32;

  private final String cookieName;
  private final boolean cookieSecure;
  private final Set<String> allowedOrigins;
  private final Duration defaultSessionTtl;
  private final Duration rememberSessionTtl;
  private final byte[] challengeHmacKey;
  private final String smtpHost;
  private final int smtpPort;
  private final String smtpUsername;
  private final String smtpPassword;
  private final String smtpFrom;
  private final boolean smtpStartTls;
  private final String googleClientId;

  public AuthSettings(
      String cookieName,
      boolean cookieSecure,
      Set<String> allowedOrigins,
      Duration defaultSessionTtl,
      Duration rememberSessionTtl,
      byte[] challengeHmacKey,
      String smtpHost,
      int smtpPort,
      String smtpUsername,
      String smtpPassword,
      String smtpFrom,
      boolean smtpStartTls,
      String googleClientId
  ) {
    this.cookieName = (cookieName == null || cookieName.isBlank()) ? DEFAULT_COOKIE_NAME : cookieName.trim();
    this.cookieSecure = cookieSecure;
    this.allowedOrigins = allowedOrigins == null
        ? Set.of()
        : Collections.unmodifiableSet(new LinkedHashSet<>(allowedOrigins));
    this.defaultSessionTtl = defaultSessionTtl == null ? Duration.ofHours(DEFAULT_SESSION_HOURS) : defaultSessionTtl;
    this.rememberSessionTtl = rememberSessionTtl == null ? Duration.ofDays(DEFAULT_REMEMBER_DAYS) : rememberSessionTtl;
    this.challengeHmacKey = challengeHmacKey == null ? null : Arrays.copyOf(challengeHmacKey, challengeHmacKey.length);
    this.smtpHost = trimToEmpty(smtpHost);
    this.smtpPort = smtpPort <= 0 || smtpPort > 65535 ? DEFAULT_SMTP_PORT : smtpPort;
    this.smtpUsername = trimToEmpty(smtpUsername);
    this.smtpPassword = smtpPassword == null ? "" : smtpPassword;
    this.smtpFrom = trimToEmpty(smtpFrom);
    this.smtpStartTls = smtpStartTls;
    this.googleClientId = trimToEmpty(googleClientId);

    boolean hasHttpsOrigin = this.allowedOrigins.stream().anyMatch(o -> o.startsWith("https://"));
    boolean allLoopback = this.allowedOrigins.stream().allMatch(AuthSettings::isLoopbackOrigin);
    if ((hasHttpsOrigin || !allLoopback) && !this.cookieSecure) {
      throw new IllegalStateException(
          "AUTH_COOKIE_SECURE=true is required when non-loopback or HTTPS origins are configured."
      );
    }
  }

  public String cookieName() { return cookieName; }
  public boolean cookieSecure() { return cookieSecure; }
  public Set<String> allowedOrigins() { return allowedOrigins; }
  public Duration defaultSessionTtl() { return defaultSessionTtl; }
  public Duration rememberSessionTtl() { return rememberSessionTtl; }
  public String smtpHost() { return smtpHost; }
  public int smtpPort() { return smtpPort; }
  public String smtpUsername() { return smtpUsername; }
  public String smtpPassword() { return smtpPassword; }
  public String smtpFrom() { return smtpFrom; }
  public boolean smtpStartTls() { return smtpStartTls; }
  public String googleClientId() { return googleClientId; }

  public boolean hasChallengeSecret() {
    return challengeHmacKey != null && challengeHmacKey.length >= MIN_CHALLENGE_SECRET_BYTES;
  }

  public byte[] challengeHmacKeyCopy() {
    if (!hasChallengeSecret()) {
      throw new IllegalStateException("AUTH_CHALLENGE_SECRET is not configured (>= 32 bytes Base64 required).");
    }
    return Arrays.copyOf(challengeHmacKey, challengeHmacKey.length);
  }

  public boolean hasSmtpConfiguration() {
    return !smtpHost.isEmpty() && !smtpFrom.isEmpty();
  }

  public boolean hasGoogleClientId() {
    return !googleClientId.isEmpty();
  }

  public static AuthSettings load(AppConfig appConfig) {
    return load(System.getenv(), AppConfig.resolveDefaultEnvFilePath(), appConfig);
  }

  public static AuthSettings load(Map<String, String> processEnv, Path dotEnvPath, AppConfig appConfig) {
    Map<String, String> merged = AppConfig.loadMergedEnv(processEnv, dotEnvPath);

    String cookieName = valueOrDefault(merged.get("AUTH_COOKIE_NAME"), DEFAULT_COOKIE_NAME);
    boolean cookieSecure = Boolean.parseBoolean(valueOrDefault(merged.get("AUTH_COOKIE_SECURE"), "false"));

    Set<String> origins = new LinkedHashSet<>();
    String rawOrigins = merged.get("AUTH_ALLOWED_ORIGINS");
    if (rawOrigins != null && !rawOrigins.isBlank()) {
      for (String candidate : rawOrigins.split(",")) {
        String norm = normalizeOrigin(candidate);
        if (!norm.isEmpty()) {
          origins.add(norm);
        }
      }
    } else {
      origins.add("http://127.0.0.1:5173");
      origins.add("http://localhost:5173");
      origins.add("http://127.0.0.1:4173");
      origins.add("http://localhost:4173");
      origins.add("http://127.0.0.1:8080");
      origins.add("http://localhost:8080");
    }
    if (appConfig != null) {
      origins.add("http://" + appConfig.appHost() + ":" + appConfig.appPort());
      if ("127.0.0.1".equals(appConfig.appHost())) {
        origins.add("http://localhost:" + appConfig.appPort());
      }
    }

    int sessionHours = parsePositiveInt(merged.get("AUTH_DEFAULT_SESSION_HOURS"), DEFAULT_SESSION_HOURS);
    int rememberDays = parsePositiveInt(merged.get("AUTH_REMEMBER_SESSION_DAYS"), DEFAULT_REMEMBER_DAYS);
    byte[] challengeKey = parseChallengeKey(merged.get("AUTH_CHALLENGE_SECRET"));

    String smtpHost = trimToEmpty(merged.get("SMTP_HOST"));
    int smtpPort = parsePositiveInt(merged.get("SMTP_PORT"), DEFAULT_SMTP_PORT);
    String smtpUsername = trimToEmpty(merged.get("SMTP_USERNAME"));
    String smtpPassword = merged.getOrDefault("SMTP_PASSWORD", "");
    String smtpFrom = trimToEmpty(merged.get("SMTP_FROM"));
    boolean smtpStartTls = !"false".equalsIgnoreCase(valueOrDefault(merged.get("SMTP_STARTTLS"), "true"));
    String googleClientId = trimToEmpty(merged.get("GOOGLE_CLIENT_ID"));

    return new AuthSettings(
        cookieName,
        cookieSecure,
        origins,
        Duration.ofHours(sessionHours),
        Duration.ofDays(rememberDays),
        challengeKey,
        smtpHost,
        smtpPort,
        smtpUsername,
        smtpPassword,
        smtpFrom,
        smtpStartTls,
        googleClientId
    );
  }

  /**
   * Ephemeral test configuration carrying a fresh test-only HMAC challenge key.
   */
  public static AuthSettings defaultsForTests() {
    byte[] testKey = new byte[MIN_CHALLENGE_SECRET_BYTES];
    new java.security.SecureRandom().nextBytes(testKey);
    return load(
        Map.of("AUTH_CHALLENGE_SECRET", Base64.getEncoder().encodeToString(testKey)),
        null,
        null
    );
  }

  public static AuthSettings defaultsWithoutChallengeSecretForTests() {
    return load(Map.of(), null, null);
  }

  private static byte[] parseChallengeKey(String rawSecret) {
    if (rawSecret == null || rawSecret.isBlank()) {
      return null;
    }
    String trimmed = rawSecret.trim();
    if (trimmed.startsWith("REPLACE_WITH_")) {
      return null;
    }
    byte[] decoded;
    try {
      decoded = Base64.getDecoder().decode(trimmed);
    } catch (IllegalArgumentException ex) {
      throw new IllegalStateException("AUTH_CHALLENGE_SECRET must be valid Base64 encoded random key material.", ex);
    }
    if (decoded.length < MIN_CHALLENGE_SECRET_BYTES) {
      throw new IllegalStateException(
          "AUTH_CHALLENGE_SECRET must decode to at least " + MIN_CHALLENGE_SECRET_BYTES + " bytes."
      );
    }
    return decoded;
  }

  private static boolean isLoopbackOrigin(String origin) {
    return origin.startsWith("http://127.0.0.1:")
        || origin.equals("http://127.0.0.1")
        || origin.startsWith("http://localhost:")
        || origin.equals("http://localhost");
  }

  public static String normalizeOrigin(String value) {
    if (value == null) return "";
    String trimmed = value.trim().toLowerCase();
    while (trimmed.endsWith("/")) {
      trimmed = trimmed.substring(0, trimmed.length() - 1);
    }
    return trimmed;
  }

  private static String trimToEmpty(String v) {
    return v == null ? "" : v.trim();
  }

  private static String valueOrDefault(String v, String fallback) {
    return (v == null || v.isBlank()) ? fallback : v.trim();
  }

  private static int parsePositiveInt(String raw, int fallback) {
    if (raw == null || raw.isBlank()) return fallback;
    try {
      int parsed = Integer.parseInt(raw.trim());
      return parsed > 0 ? parsed : fallback;
    } catch (NumberFormatException ex) {
      return fallback;
    }
  }

  @Override
  public String toString() {
    return "AuthSettings{"
        + "cookieName='" + cookieName + '\''
        + ", cookieSecure=" + cookieSecure
        + ", allowedOrigins=" + allowedOrigins
        + ", defaultSessionTtl=" + defaultSessionTtl
        + ", rememberSessionTtl=" + rememberSessionTtl
        + ", challengeSecretConfigured=" + hasChallengeSecret()
        + ", smtpConfigured=" + hasSmtpConfiguration()
        + ", smtpPassword=" + (smtpPassword.isEmpty() ? "<unset>" : "****")
        + ", googleConfigured=" + hasGoogleClientId()
        + '}';
  }
}
