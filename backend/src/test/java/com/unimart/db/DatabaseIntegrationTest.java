package com.unimart.db;

import com.unimart.config.AppConfig;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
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
    assertTrue(readiness.ready(), "Expected V003 marketplace schema in " + testDb + ": " + readiness.message());
    assertEquals("connected", readiness.database());
    assertEquals("V003", readiness.schemaVersion());

    try (Connection conn = manager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(
             "SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS " +
             "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND CONSTRAINT_TYPE = 'UNIQUE'")) {
      stmt.setString(1, testDb);
      try (ResultSet uniqueRs = stmt.executeQuery()) {
        assertTrue(uniqueRs.next(), "users table should enforce unique email constraint");
      }
    }

    try (Connection conn = manager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(
             "SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS " +
             "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'listings' AND CONSTRAINT_TYPE = 'FOREIGN KEY'")) {
      stmt.setString(1, testDb);
      try (ResultSet fkRs = stmt.executeQuery()) {
        assertTrue(fkRs.next(), "listings table should enforce seller foreign key constraint");
      }
    }

    try (Connection conn = manager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(
             "SELECT CONSTRAINT_NAME FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS " +
             "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'listing_photos' AND CONSTRAINT_TYPE = 'UNIQUE'")) {
      stmt.setString(1, testDb);
      try (ResultSet photoUniqueRs = stmt.executeQuery()) {
        assertTrue(photoUniqueRs.next(), "listing_photos table should enforce unique constraints");
      }
    }
  }
}
