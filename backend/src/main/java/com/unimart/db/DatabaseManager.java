package com.unimart.db;

import com.unimart.config.AppConfig;

import java.sql.Connection;
import java.sql.DatabaseMetaData;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

/**
 * Lightweight JDBC connection provider and schema readiness verifier.
 * Uses straightforward connection-per-operation semantics; never shares a global Connection across threads.
 */
public class DatabaseManager {
  private static final String EXPECTED_SCHEMA_VERSION = "V001";
  private static final List<String> REQUIRED_USERS_COLUMNS = List.of(
      "id",
      "name",
      "email",
      "student_id",
      "password_hash",
      "role",
      "account_status",
      "created_at",
      "updated_at"
  );

  private final AppConfig config;
  private final String jdbcUrl;

  public DatabaseManager(AppConfig config) {
    this.config = Objects.requireNonNull(config, "AppConfig cannot be null");
    this.jdbcUrl = buildJdbcUrl(config);
  }

  public static String buildJdbcUrl(AppConfig config) {
    return "jdbc:mysql://" + config.dbHost() + ":" + config.dbPort() + "/" + config.dbName()
        + "?useSSL=false"
        + "&allowPublicKeyRetrieval=true"
        + "&serverTimezone=UTC"
        + "&connectTimeout=3000"
        + "&socketTimeout=5000"
        + "&characterEncoding=UTF-8";
  }

  public String safeJdbcTarget() {
    return "jdbc:mysql://" + config.dbHost() + ":" + config.dbPort() + "/" + config.dbName();
  }

  /**
   * Opens a fresh JDBC connection using configured credentials.
   * Callers must wrap the returned Connection in try-with-resources.
   */
  public Connection openConnection() throws SQLException {
    config.requireDatabaseCredentials();
    return DriverManager.getConnection(jdbcUrl, config.dbUser(), config.dbPassword());
  }

  /**
   * Executes a safe, read-only connectivity and schema metadata check.
   */
  public DatabaseReadiness checkReadiness() {
    if (!config.hasDatabaseCredentials()) {
      return DatabaseReadiness.unavailable("Database credentials are not configured");
    }

    try (Connection conn = openConnection()) {
      try (PreparedStatement ping = conn.prepareStatement("SELECT 1");
           ResultSet rs = ping.executeQuery()) {
        if (!rs.next()) {
          return DatabaseReadiness.unavailable("Database ping returned no result");
        }
      }

      if (!hasExpectedMigration(conn)) {
        return DatabaseReadiness.unavailable("Required foundation migration V001 is missing");
      }

      if (!hasRequiredUsersColumns(conn)) {
        return DatabaseReadiness.unavailable("Required users table columns are missing");
      }

      return DatabaseReadiness.connected(EXPECTED_SCHEMA_VERSION);
    } catch (SQLException ex) {
      System.err.println("[DB] Readiness check failed (" + safeJdbcTarget() + "): SQLState=" + ex.getSQLState());
      return DatabaseReadiness.unavailable("Database connection or required schema is unavailable");
    } catch (RuntimeException ex) {
      System.err.println("[DB] Readiness check error: " + ex.getMessage());
      return DatabaseReadiness.unavailable("Database connection or required schema is unavailable");
    }
  }

  private boolean hasExpectedMigration(Connection conn) throws SQLException {
    DatabaseMetaData meta = conn.getMetaData();
    try (ResultSet tables = meta.getTables(conn.getCatalog(), null, "schema_migrations", new String[]{"TABLE"})) {
      if (!tables.next()) {
        return false;
      }
    }
    try (PreparedStatement stmt = conn.prepareStatement("SELECT version FROM schema_migrations WHERE version = ?")) {
      stmt.setString(1, EXPECTED_SCHEMA_VERSION);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next();
      }
    }
  }

  private boolean hasRequiredUsersColumns(Connection conn) throws SQLException {
    Set<String> foundColumns = new HashSet<>();
    DatabaseMetaData meta = conn.getMetaData();
    try (ResultSet cols = meta.getColumns(conn.getCatalog(), null, "users", null)) {
      while (cols.next()) {
        String colName = cols.getString("COLUMN_NAME");
        if (colName != null) {
          foundColumns.add(colName.toLowerCase());
        }
      }
    }
    for (String required : REQUIRED_USERS_COLUMNS) {
      if (!foundColumns.contains(required)) {
        return false;
      }
    }
    return true;
  }
}
