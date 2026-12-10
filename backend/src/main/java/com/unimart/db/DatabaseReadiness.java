package com.unimart.db;

/**
 * Immutable summary returned by database connectivity & schema verification checks.
 */
public record DatabaseReadiness(
    boolean ready,
    String database,
    String schemaVersion,
    String message
) {
  public static DatabaseReadiness connected(String schemaVersion) {
    return new DatabaseReadiness(true, "connected", schemaVersion, "Database and foundation schema verified");
  }

  public static DatabaseReadiness unavailable(String safeMessage) {
    return new DatabaseReadiness(false, "unavailable", null, safeMessage);
  }
}
