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
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;

/**
 * Lightweight JDBC connection provider and schema readiness verifier.
 * Uses straightforward connection-per-operation semantics; never shares a global Connection across threads.
 */
public class DatabaseManager {
  public static final String EXPECTED_SCHEMA_VERSION = "V009";
  private static final List<String> REQUIRED_USERS_COLUMNS = List.of(
      "id",
      "name",
      "email",
      "student_id",
      "password_hash",
      "role",
      "account_status",
      "email_verified_at",
      "created_at",
      "updated_at"
  );
  private static final List<String> REQUIRED_SESSIONS_COLUMNS = List.of(
      "id",
      "user_id",
      "token_hash",
      "remember_me",
      "expires_at",
      "revoked_at",
      "created_at",
      "last_seen_at"
  );
  private static final List<String> REQUIRED_AUTH_CHALLENGES_COLUMNS = List.of(
      "id",
      "user_id",
      "purpose",
      "code_hash",
      "attempts",
      "max_attempts",
      "expires_at",
      "consumed_at",
      "invalidated_at",
      "created_at"
  );
  private static final List<String> REQUIRED_LISTINGS_COLUMNS = List.of(
      "id",
      "seller_id",
      "title",
      "description",
      "category_id",
      "subcategory_id",
      "item_condition",
      "price",
      "original_price",
      "meetup_spot",
      "has_notes",
      "status",
      "version",
      "created_at",
      "updated_at",
      "deleted_at",
      "last_approved_at",
      "last_moderated_by",
      "last_moderated_at",
      "rejection_reason",
      "removal_reason"
  );
  private static final List<String> REQUIRED_LISTING_PHOTOS_COLUMNS = List.of(
      "id",
      "listing_id",
      "storage_key",
      "thumbnail_storage_key",
      "mime_type",
      "file_size",
      "width",
      "height",
      "display_order",
      "created_at"
  );
  private static final List<String> REQUIRED_PENDING_EDITS_COLUMNS = List.of(
      "id",
      "listing_id",
      "proposal_version",
      "base_listing_version",
      "title",
      "description",
      "category_id",
      "subcategory_id",
      "item_condition",
      "meetup_spot",
      "has_notes",
      "photos_changed",
      "review_status",
      "review_reason",
      "reviewed_by",
      "reviewed_at",
      "created_at",
      "updated_at",
      "active_listing_id"
  );
  private static final List<String> REQUIRED_PENDING_EDIT_PHOTOS_COLUMNS = List.of(
      "id",
      "pending_edit_id",
      "source_photo_id",
      "storage_key",
      "thumbnail_storage_key",
      "mime_type",
      "file_size",
      "width",
      "height",
      "display_order",
      "created_at"
  );
  private static final List<String> REQUIRED_NOTIFICATIONS_COLUMNS = List.of(
      "id",
      "recipient_user_id",
      "listing_id",
      "type",
      "title",
      "message",
      "metadata_json",
      "created_at",
      "read_at"
  );
  private static final List<String> REQUIRED_WISHLIST_COLUMNS = List.of(
      "user_id",
      "listing_id",
      "created_at"
  );
  private static final List<String> REQUIRED_CONVERSATIONS_COLUMNS = List.of(
      "id",
      "listing_id",
      "buyer_id",
      "seller_id",
      "next_message_seq",
      "last_message_id",
      "last_message_seq",
      "last_message_sender_id",
      "last_message_preview",
      "last_message_at",
      "last_activity_at",
      "buyer_last_read_seq",
      "buyer_last_read_at",
      "buyer_unread_count",
      "seller_last_read_seq",
      "seller_last_read_at",
      "seller_unread_count",
      "created_at",
      "updated_at"
  );
  private static final List<String> REQUIRED_MESSAGES_COLUMNS = List.of(
      "id",
      "conversation_id",
      "sender_id",
      "conversation_seq",
      "client_message_id",
      "body",
      "created_at"
  );
  private static final List<String> REQUIRED_MESSAGE_REACTIONS_COLUMNS = List.of(
      "message_id",
      "user_id",
      "emoji",
      "created_at"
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

      if (!hasExpectedMigration(conn, "V001")) {
        return DatabaseReadiness.unavailable("Required foundation migration V001 is missing");
      }

      if (!hasExpectedMigration(conn, "V002")) {
        return DatabaseReadiness.unavailable("Required authentication migration V002 is missing");
      }

      if (!hasExpectedMigration(conn, "V003")) {
        return DatabaseReadiness.unavailable("Required marketplace migration V003 is missing");
      }

      if (!hasExpectedMigration(conn, "V004")) {
        return DatabaseReadiness.unavailable("Required moderation migration V004 is missing");
      }

      if (!hasExpectedMigration(conn, "V005")) {
        return DatabaseReadiness.unavailable("Required wishlist migration V005 is missing");
      }

      if (!hasExpectedMigration(conn, "V006")) {
        return DatabaseReadiness.unavailable("Required messaging migration V006 is missing");
      }

      if (!hasExpectedMigration(conn, EXPECTED_SCHEMA_VERSION)) {
        return DatabaseReadiness.unavailable("Required F1 messaging migration " + EXPECTED_SCHEMA_VERSION + " is missing");
      }

      if (!hasRequiredTableColumns(conn, "users", REQUIRED_USERS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required users table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "sessions", REQUIRED_SESSIONS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required sessions table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "auth_challenges", REQUIRED_AUTH_CHALLENGES_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required auth_challenges table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "listings", REQUIRED_LISTINGS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required listings table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "listing_photos", REQUIRED_LISTING_PHOTOS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required listing_photos table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "listing_pending_edits", REQUIRED_PENDING_EDITS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required listing_pending_edits table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "listing_pending_edit_photos", REQUIRED_PENDING_EDIT_PHOTOS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required listing_pending_edit_photos table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "notifications", REQUIRED_NOTIFICATIONS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required notifications table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "wishlist", REQUIRED_WISHLIST_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required wishlist table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "conversations", REQUIRED_CONVERSATIONS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required conversations table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "messages", REQUIRED_MESSAGES_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required messages table columns are missing");
      }

      if (!hasRequiredTableColumns(conn, "message_reactions", REQUIRED_MESSAGE_REACTIONS_COLUMNS)) {
        return DatabaseReadiness.unavailable("Required message_reactions table columns are missing");
      }

      if (!hasExpectedPrimaryKey(conn, "message_reactions", List.of("message_id", "user_id"))) {
        return DatabaseReadiness.unavailable("message_reactions primary key does not enforce single reaction per user");
      }

      for (String v9Table : List.of(
          "reports",
          "website_feedback",
          "seller_reviews",
          "saved_searches",
          "listing_daily_views",
          "listing_view_dedup"
      )) {
        if (!hasRequiredTableColumns(conn, v9Table, List.of())) {
          return DatabaseReadiness.unavailable("Required V009 table " + v9Table + " is missing");
        }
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

  private boolean hasExpectedMigration(Connection conn, String version) throws SQLException {
    DatabaseMetaData meta = conn.getMetaData();
    try (ResultSet tables = meta.getTables(conn.getCatalog(), null, "schema_migrations", new String[]{"TABLE"})) {
      if (!tables.next()) {
        return false;
      }
    }
    try (PreparedStatement stmt = conn.prepareStatement("SELECT version FROM schema_migrations WHERE version = ?")) {
      stmt.setString(1, version);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next();
      }
    }
  }

  private boolean hasRequiredTableColumns(Connection conn, String tableName, List<String> requiredColumns) throws SQLException {
    DatabaseMetaData meta = conn.getMetaData();
    try (ResultSet tables = meta.getTables(conn.getCatalog(), null, tableName, new String[]{"TABLE"})) {
      if (!tables.next()) {
        return false;
      }
    }
    Set<String> foundColumns = new HashSet<>();
    try (ResultSet cols = meta.getColumns(conn.getCatalog(), null, tableName, null)) {
      while (cols.next()) {
        String colName = cols.getString("COLUMN_NAME");
        if (colName != null) {
          foundColumns.add(colName.toLowerCase());
        }
      }
    }
    for (String required : requiredColumns) {
      if (!foundColumns.contains(required)) {
        return false;
      }
    }
    return true;
  }

  private boolean hasExpectedPrimaryKey(Connection conn, String tableName, List<String> expectedColumns) throws SQLException {
    DatabaseMetaData meta = conn.getMetaData();
    Map<Short, String> pkCols = new TreeMap<>();
    try (ResultSet rs = meta.getPrimaryKeys(conn.getCatalog(), null, tableName)) {
      while (rs.next()) {
        String colName = rs.getString("COLUMN_NAME");
        short seq = rs.getShort("KEY_SEQ");
        if (colName != null) {
          pkCols.put(seq, colName.toLowerCase(Locale.ROOT));
        }
      }
    }
    return List.copyOf(pkCols.values()).equals(expectedColumns);
  }
}
