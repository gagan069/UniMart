package com.unimart.config;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class AppConfigTest {

  @Test
  void loadsSafeDefaultsAndMasksPasswordInToString(@TempDir Path tempDir) throws Exception {
    Path envFile = tempDir.resolve(".env");
    Files.writeString(envFile, """
        # Comment line
        APP_PORT=8090
        DB_NAME=unimart_dev
        DB_PASSWORD="secret-db-password"
        """);

    AppConfig config = AppConfig.load(
        Map.of("APP_PORT", "8085", "DB_USER", "custom_user"),
        envFile
    );

    assertEquals("127.0.0.1", config.appHost());
    assertEquals(8085, config.appPort(), "Process env should override .env value");
    assertEquals("unimart_dev", config.dbName());
    assertEquals("custom_user", config.dbUser());
    assertTrue(config.hasDatabaseCredentials());

    String diagnostic = config.toString();
    assertFalse(diagnostic.contains("secret-db-password"), "toString() must never leak DB password");
    assertTrue(diagnostic.contains("****"));
  }

  @Test
  void rejectsInvalidPortsAndUnsafeDatabaseNames() {
    assertThrows(IllegalArgumentException.class, () ->
        AppConfig.load(Map.of("APP_PORT", "70000"), null));

    assertThrows(IllegalArgumentException.class, () ->
        AppConfig.load(Map.of("DB_PORT", "not-a-number"), null));

    assertThrows(IllegalArgumentException.class, () ->
        AppConfig.load(Map.of("DB_NAME", "unimart;DROP TABLE users"), null));

    assertThrows(IllegalArgumentException.class, () ->
        new AppConfig("   ", 8080, "127.0.0.1", 3306, "unimart", "user", "pass"));
  }

  @Test
  void requiresDatabasePasswordBeforeOpeningConnections() {
    AppConfig config = AppConfig.load(Map.of("DB_USER", "unimart_app"), null);
    assertFalse(config.hasDatabaseCredentials());

    IllegalStateException ex = assertThrows(IllegalStateException.class, config::requireDatabaseCredentials);
    assertTrue(ex.getMessage().contains("DB_PASSWORD"));
  }

  @Test
  void loadsMarketplaceUploadDirFromEnvOrDotEnv(@TempDir Path tempDir) throws Exception {
    Path customDir = tempDir.resolve("custom-uploads");
    Path envFile = tempDir.resolve(".env");
    Files.writeString(envFile, "UPLOAD_DIR=" + customDir + "\n");

    MarketplaceSettings fromFile = MarketplaceSettings.load(Map.of(), envFile);
    assertEquals(customDir.toAbsolutePath().normalize(), fromFile.uploadDir());

    Path overrideDir = tempDir.resolve("override-uploads");
    MarketplaceSettings overridden = MarketplaceSettings.load(
        Map.of("UPLOAD_DIR", overrideDir.toString()),
        envFile
    );
    assertEquals(overrideDir.toAbsolutePath().normalize(), overridden.uploadDir());
    assertEquals(4, overridden.maxPhotosPerListing());
  }
}
