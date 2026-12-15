package com.unimart.db;

import com.unimart.config.AppConfig;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Isolated integration checks.
 * Always verifies safe failure behavior without credentials.
 * Live MySQL verification runs only when -Dunimart.test.db.enabled=true is passed explicitly,
 * preserving owner data by targeting DB_NAME (recommended: unimart_test).
 */
class DatabaseIntegrationTest {

  @Test
  void readinessReportsUnavailableCleanlyWhenCredentialsAreMissing() {
    AppConfig config = new AppConfig("127.0.0.1", 8080, "127.0.0.1", 3306, "unimart_test", "unimart_app", "");
    DatabaseManager manager = new DatabaseManager(config);

    DatabaseReadiness readiness = manager.checkReadiness();
    assertFalse(readiness.ready());
    assertEquals("unavailable", readiness.database());
  }

  @Test
  void readinessReportsUnavailableCleanlyWhenDatabaseServerIsUnreachable() {
    AppConfig config = AppConfig.load(
        Map.of("DB_HOST", "127.0.0.1", "DB_PORT", "33999", "DB_NAME", "unimart_test", "DB_USER", "nobody", "DB_PASSWORD", "invalid"),
        null
    );
    DatabaseManager manager = new DatabaseManager(config);

    DatabaseReadiness readiness = manager.checkReadiness();
    assertFalse(readiness.ready());
    assertEquals("unavailable", readiness.database());
    assertFalse(readiness.message().contains("invalid"));
  }

  @Test
  @EnabledIfSystemProperty(named = "unimart.test.db.enabled", matches = "true")
  void liveDatabaseReadinessAndFoundationSchemaAreVerified() throws Exception {
    AppConfig base = AppConfig.load();
    String testDb = System.getProperty("unimart.test.db.name",
        "unimart".equalsIgnoreCase(base.dbName()) ? "unimart_test" : base.dbName());

    AppConfig testConfig = new AppConfig(
        base.appHost(),
        base.appPort(),
        base.dbHost(),
        base.dbPort(),
        testDb,
        base.dbUser(),
        base.dbPassword()
    );
    DatabaseManager manager = new DatabaseManager(testConfig);

    DatabaseReadiness readiness = manager.checkReadiness();
    assertTrue(readiness.ready(), "Expected V009 F2 schema in " + testDb + ": " + readiness.message());
    assertEquals("connected", readiness.database());
    assertEquals("V009", readiness.schemaVersion());

    for (String tableName : java.util.List.of(
        "users", "listings", "listing_photos", "listing_pending_edits",
        "listing_pending_edit_photos", "notifications", "wishlist",
        "conversations", "messages", "message_reactions",
        "conversation_participant_state", "hidden_messages",
        "reports", "website_feedback", "seller_reviews",
        "saved_searches", "listing_daily_views", "listing_view_dedup"
    )) {
      try (Connection conn = manager.openConnection();
           PreparedStatement stmt = conn.prepareStatement(
               "SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS " +
               "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?")) {
        stmt.setString(1, testDb);
        stmt.setString(2, tableName);
        try (ResultSet rs = stmt.executeQuery()) {
          assertTrue(rs.next(), tableName + " table should enforce database constraints");
        }
      }
    }

    try (Connection conn = manager.openConnection();
         PreparedStatement pkStmt = conn.prepareStatement(
             "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE " +
             "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'message_reactions' AND CONSTRAINT_NAME = 'PRIMARY' " +
             "ORDER BY ORDINAL_POSITION ASC")) {
      pkStmt.setString(1, testDb);
      List<String> pkCols = new ArrayList<>();
      try (ResultSet rs = pkStmt.executeQuery()) {
        while (rs.next()) {
          pkCols.add(rs.getString("COLUMN_NAME").toLowerCase(Locale.ROOT));
        }
      }
      assertEquals(List.of("message_id", "user_id"), pkCols,
          "message_reactions PRIMARY KEY must enforce max one reaction per user per message");
    }
  }
}
