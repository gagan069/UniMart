package com.unimart.config;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;

/**
 * Validated runtime configuration loaded from process environment variables
 * with optional fallback to a local gitignored {@code .env} file.
 */
public record AppConfig(
    String appHost,
    int appPort,
    String dbHost,
    int dbPort,
    String dbName,
    String dbUser,
    String dbPassword
) {
  public static final String DEFAULT_APP_HOST = "127.0.0.1";
  public static final int DEFAULT_APP_PORT = 8080;
  public static final String DEFAULT_DB_HOST = "127.0.0.1";
  public static final int DEFAULT_DB_PORT = 3306;
  public static final String DEFAULT_DB_NAME = "unimart";
  public static final String DEFAULT_DB_USER = "unimart_app";

  private static final Pattern SAFE_DB_NAME = Pattern.compile("^[A-Za-z0-9_]{1,64}$");

  public AppConfig {
    appHost = requireNonBlank(appHost, "APP_HOST");
    validatePort(appPort, "APP_PORT");
    dbHost = requireNonBlank(dbHost, "DB_HOST");
    validatePort(dbPort, "DB_PORT");
    dbName = requireNonBlank(dbName, "DB_NAME");
    if (!SAFE_DB_NAME.matcher(dbName).matches()) {
      throw new IllegalArgumentException(
          "Invalid DB_NAME: only alphanumeric characters and underscores are permitted (max 64 chars)");
    }
    dbUser = dbUser == null ? "" : dbUser.trim();
    dbPassword = dbPassword == null ? "" : dbPassword;
  }

  public static AppConfig load() {
    Path envFile = resolveDefaultEnvFile();
    return load(System.getenv(), envFile);
  }

  public static AppConfig load(Map<String, String> processEnv, Path dotEnvPath) {
    Map<String, String> merged = loadMergedEnv(processEnv, dotEnvPath);

    String appHost = valueOrDefault(merged.get("APP_HOST"), DEFAULT_APP_HOST);
    int appPort = parsePort(merged.get("APP_PORT"), DEFAULT_APP_PORT, "APP_PORT");
    String dbHost = valueOrDefault(merged.get("DB_HOST"), DEFAULT_DB_HOST);
    int dbPort = parsePort(merged.get("DB_PORT"), DEFAULT_DB_PORT, "DB_PORT");
    String dbName = valueOrDefault(merged.get("DB_NAME"), DEFAULT_DB_NAME);
    String dbUser = valueOrDefault(merged.get("DB_USER"), DEFAULT_DB_USER);
    String dbPassword = merged.getOrDefault("DB_PASSWORD", "");

    return new AppConfig(appHost, appPort, dbHost, dbPort, dbName, dbUser, dbPassword);
  }

  public static Map<String, String> loadMergedEnv(Map<String, String> processEnv, Path dotEnvPath) {
    Map<String, String> merged = new HashMap<>();
    if (dotEnvPath != null && Files.isRegularFile(dotEnvPath)) {
      merged.putAll(parseDotEnv(dotEnvPath));
    }
    if (processEnv != null) {
      processEnv.forEach((key, value) -> {
        if (key != null && value != null && !value.isBlank()) {
          merged.put(key, value);
        }
      });
    }
    return merged;
  }

  public static Path resolveDefaultEnvFilePath() {
    return resolveDefaultEnvFile();
  }

  public boolean hasDatabaseCredentials() {
    return !dbUser.isBlank() && !dbPassword.isBlank();
  }

  public void requireDatabaseCredentials() {
    if (dbUser.isBlank()) {
      throw new IllegalStateException("DB_USER is required before opening a database connection.");
    }
    if (dbPassword.isBlank()) {
      throw new IllegalStateException("DB_PASSWORD is required before opening a database connection.");
    }
  }

  static Path resolveDefaultEnvFile() {
    for (Path candidate : List.of(Path.of(".env"), Path.of("backend", ".env"))) {
      if (Files.isRegularFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  static Map<String, String> parseDotEnv(Path path) {
    Map<String, String> entries = new HashMap<>();
    try {
      List<String> lines = Files.readAllLines(path, StandardCharsets.UTF_8);
      for (String rawLine : lines) {
        String line = rawLine.trim();
        if (line.isEmpty() || line.startsWith("#")) {
          continue;
        }
        int eq = line.indexOf('=');
        if (eq <= 0) {
          continue;
        }
        String key = line.substring(0, eq).trim();
        String val = line.substring(eq + 1).trim();
        if (val.length() >= 2 &&
            ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'")))) {
          val = val.substring(1, val.length() - 1);
        }
        entries.put(key, val);
      }
    } catch (IOException ex) {
      throw new IllegalStateException("Failed to read configuration file cleanly", ex);
    }
    return entries;
  }

  private static String requireNonBlank(String value, String name) {
    if (value == null || value.isBlank()) {
      throw new IllegalArgumentException("Configuration value " + name + " cannot be blank.");
    }
    return value.trim();
  }

  private static String valueOrDefault(String value, String fallback) {
    return (value == null || value.isBlank()) ? fallback : value.trim();
  }

  private static int parsePort(String raw, int fallback, String name) {
    if (raw == null || raw.isBlank()) {
      return fallback;
    }
    try {
      int parsed = Integer.parseInt(raw.trim());
      validatePort(parsed, name);
      return parsed;
    } catch (NumberFormatException ex) {
      throw new IllegalArgumentException("Invalid integer for " + name + ": must be between 1 and 65535.", ex);
    }
  }

  private static void validatePort(int port, String name) {
    if (port < 1 || port > 65535) {
      throw new IllegalArgumentException("Invalid " + name + " (" + port + "): must be between 1 and 65535.");
    }
  }

  @Override
  public String toString() {
    String maskedPassword = (dbPassword == null || dbPassword.isEmpty()) ? "<unset>" : "****";
    return "AppConfig{" +
        "appHost='" + Objects.toString(appHost) + '\'' +
        ", appPort=" + appPort +
        ", dbHost='" + Objects.toString(dbHost) + '\'' +
        ", dbPort=" + dbPort +
        ", dbName='" + Objects.toString(dbName) + '\'' +
        ", dbUser='" + Objects.toString(dbUser) + '\'' +
        ", dbPassword='" + maskedPassword + '\'' +
        '}';
  }
}
