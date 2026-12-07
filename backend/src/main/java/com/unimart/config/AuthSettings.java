package com.unimart.config;

import java.nio.file.Path;
import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

/**
 * Runtime authentication, session, CSRF, email delivery, and OAuth settings.
 */
public record AuthSettings(
    String cookieName,
    boolean cookieSecure,
    Set<String> allowedOrigins,
    Duration defaultSessionTtl,
    Duration rememberSessionTtl,
    String smtpHost,
    int smtpPort,
    String smtpUsername,
    String smtpPassword,
    String smtpFrom,
    boolean smtpStartTls,
    String googleClientId
) {
  public static final String DEFAULT_COOKIE_NAME = "unimart_session";
  public static final int DEFAULT_SESSION_HOURS = 24;
  public static final int DEFAULT_REMEMBER_DAYS = 30;
  public static final int DEFAULT_SMTP_PORT = 587;

  public AuthSettings {
    cookieName = (cookieName == null || cookieName.isBlank()) ? DEFAULT_COOKIE_NAME : cookieName.trim();
    allowedOrigins = allowedOrigins == null ? Set.of() : Collections.unmodifiableSet(new LinkedHashSet<>(allowedOrigins));
    defaultSessionTtl = defaultSessionTtl == null ? Duration.ofHours(DEFAULT_SESSION_HOURS) : defaultSessionTtl;
    rememberSessionTtl = rememberSessionTtl == null ? Duration.ofDays(DEFAULT_REMEMBER_DAYS) : rememberSessionTtl;
    smtpHost = trimToEmpty(smtpHost);
    smtpPort = smtpPort <= 0 || smtpPort > 65535 ? DEFAULT_SMTP_PORT : smtpPort;
    smtpUsername = trimToEmpty(smtpUsername);
    smtpPassword = smtpPassword == null ? "" : smtpPassword;
    smtpFrom = trimToEmpty(smtpFrom);
    googleClientId = trimToEmpty(googleClientId);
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
        smtpHost,
        smtpPort,
        smtpUsername,
        smtpPassword,
        smtpFrom,
        smtpStartTls,
        googleClientId
    );
  }

  public static AuthSettings defaultsForTests() {
    return load(Map.of(), null, null);
  }

  public boolean hasSmtpConfiguration() {
    return !smtpHost.isEmpty() && !smtpFrom.isEmpty();
  }

  public boolean hasGoogleClientId() {
    return !googleClientId.isEmpty();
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
        + ", smtpConfigured=" + hasSmtpConfiguration()
        + ", smtpPassword=" + (smtpPassword.isEmpty() ? "<unset>" : "****")
        + ", googleConfigured=" + hasGoogleClientId()
        + '}';
  }
}
