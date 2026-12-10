package com.unimart.dao;

import com.unimart.auth.TokenCrypto;
import com.unimart.db.DatabaseManager;
import com.unimart.model.ChallengePurpose;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Objects;

/**
 * Transactional JDBC DAO for auth_challenges (email verification & password reset OTPs).
 * Stores HMAC-SHA256 digests bound to user, purpose, unique challenge expiry, and random nonce.
 */
public class ChallengeDao {
  @FunctionalInterface
  public interface ConnectionAction {
    void apply(Connection conn) throws SQLException;
  }

  public enum IssueStatus {
    ISSUED,
    COOLDOWN_ACTIVE
  }

  public record IssueResult(IssueStatus status, long challengeId, long cooldownRemainingSeconds) {}

  public enum ConsumeStatus {
    CONSUMED,
    NOT_FOUND,
    EXPIRED,
    TOO_MANY_ATTEMPTS,
    INVALID_CODE
  }

  public record ConsumeResult(ConsumeStatus status, int remainingAttempts) {}

  private final DatabaseManager dbManager;

  public ChallengeDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public IssueResult issueChallenge(
      long userId,
      ChallengePurpose purpose,
      String rawOtp,
      byte[] hmacKey,
      Instant rawNow,
      Duration ttl,
      Duration cooldown,
      int maxAttempts
  ) {
    // Truncate to seconds so JDBC Timestamp precision matches MySQL TIMESTAMP storage 1:1
    Instant now = rawNow.truncatedTo(ChronoUnit.SECONDS);
    Instant expiresAt = now.plus(ttl).truncatedTo(ChronoUnit.SECONDS);
    String codeHash = TokenCrypto.hashChallengeCode(hmacKey, userId, purpose.dbValue(), expiresAt, rawOtp);

    try (Connection conn = dbManager.openConnection()) {
      boolean prevAutoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        String latestSql = "SELECT created_at FROM auth_challenges "
            + "WHERE user_id = ? AND purpose = ? "
            + "ORDER BY id DESC LIMIT 1 FOR UPDATE";
        try (PreparedStatement latestStmt = conn.prepareStatement(latestSql)) {
          latestStmt.setLong(1, userId);
          latestStmt.setString(2, purpose.dbValue());
          try (ResultSet rs = latestStmt.executeQuery()) {
            if (rs.next()) {
              Timestamp ts = rs.getTimestamp("created_at");
              if (ts != null) {
                Instant nextAllowed = ts.toInstant().plus(cooldown);
                if (now.isBefore(nextAllowed)) {
                  long waitSec = Math.max(1L, Duration.between(now, nextAllowed).toSeconds());
                  conn.rollback();
                  return new IssueResult(IssueStatus.COOLDOWN_ACTIVE, 0L, waitSec);
                }
              }
            }
          }
        }

        String invalidateSql = "UPDATE auth_challenges SET invalidated_at = ? "
            + "WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND invalidated_at IS NULL";
        try (PreparedStatement invStmt = conn.prepareStatement(invalidateSql)) {
          invStmt.setTimestamp(1, Timestamp.from(now));
          invStmt.setLong(2, userId);
          invStmt.setString(3, purpose.dbValue());
          invStmt.executeUpdate();
        }

        String insertSql = "INSERT INTO auth_challenges (user_id, purpose, code_hash, attempts, max_attempts, expires_at, created_at) "
            + "VALUES (?, ?, ?, 0, ?, ?, ?)";
        long newId;
        try (PreparedStatement insStmt = conn.prepareStatement(insertSql, Statement.RETURN_GENERATED_KEYS)) {
          insStmt.setLong(1, userId);
          insStmt.setString(2, purpose.dbValue());
          insStmt.setString(3, codeHash);
          insStmt.setInt(4, maxAttempts);
          insStmt.setTimestamp(5, Timestamp.from(expiresAt));
          insStmt.setTimestamp(6, Timestamp.from(now));
          insStmt.executeUpdate();
          try (ResultSet keys = insStmt.getGeneratedKeys()) {
            if (!keys.next()) {
              throw new IllegalStateException("MySQL did not return generated challenge ID.");
            }
            newId = keys.getLong(1);
          }
        }

        conn.commit();
        return new IssueResult(IssueStatus.ISSUED, newId, 0L);
      } catch (SQLException | RuntimeException ex) {
        try {
          conn.rollback();
        } catch (SQLException ignored) {
          // ignore rollback error
        }
        throw ex;
      } finally {
        try {
          conn.setAutoCommit(prevAutoCommit);
        } catch (SQLException ignored) {
          // ignore cleanup failure
        }
      }
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error issuing authentication challenge", ex);
    }
  }

  public ConsumeResult verifyAndConsume(
      long userId,
      ChallengePurpose purpose,
      String rawCode,
      byte[] hmacKey,
      Instant rawNow,
      ConnectionAction onConsumed
  ) {
    Instant now = rawNow.truncatedTo(ChronoUnit.SECONDS);
    try (Connection conn = dbManager.openConnection()) {
      boolean prevAutoCommit = conn.getAutoCommit();
      conn.setAutoCommit(false);
      try {
        String selectSql = "SELECT id, code_hash, attempts, max_attempts, expires_at "
            + "FROM auth_challenges "
            + "WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL AND invalidated_at IS NULL "
            + "ORDER BY id DESC LIMIT 1 FOR UPDATE";

        long challengeId;
        String storedHash;
        int attempts;
        int maxAttempts;
        Instant expiresAt;

        try (PreparedStatement stmt = conn.prepareStatement(selectSql)) {
          stmt.setLong(1, userId);
          stmt.setString(2, purpose.dbValue());
          try (ResultSet rs = stmt.executeQuery()) {
            if (!rs.next()) {
              conn.rollback();
              return new ConsumeResult(ConsumeStatus.NOT_FOUND, 0);
            }
            challengeId = rs.getLong("id");
            storedHash = rs.getString("code_hash");
            attempts = rs.getInt("attempts");
            maxAttempts = rs.getInt("max_attempts");
            expiresAt = rs.getTimestamp("expires_at").toInstant();
          }
        }

        if (!expiresAt.isAfter(now)) {
          invalidateChallenge(conn, challengeId, now);
          conn.commit();
          return new ConsumeResult(ConsumeStatus.EXPIRED, 0);
        }

        if (attempts >= maxAttempts) {
          invalidateChallenge(conn, challengeId, now);
          conn.commit();
          return new ConsumeResult(ConsumeStatus.TOO_MANY_ATTEMPTS, 0);
        }

        boolean matches = TokenCrypto.verifyChallengeCode(
            hmacKey,
            userId,
            purpose.dbValue(),
            expiresAt,
            rawCode,
            storedHash
        );
        if (!matches) {
          int nextAttempts = attempts + 1;
          boolean lockNow = nextAttempts >= maxAttempts;
          String failSql = "UPDATE auth_challenges SET attempts = ?, invalidated_at = ? WHERE id = ?";
          try (PreparedStatement failStmt = conn.prepareStatement(failSql)) {
            failStmt.setInt(1, nextAttempts);
            if (lockNow) {
              failStmt.setTimestamp(2, Timestamp.from(now));
            } else {
              failStmt.setNull(2, java.sql.Types.TIMESTAMP);
            }
            failStmt.setLong(3, challengeId);
            failStmt.executeUpdate();
          }
          conn.commit();
          return new ConsumeResult(
              lockNow ? ConsumeStatus.TOO_MANY_ATTEMPTS : ConsumeStatus.INVALID_CODE,
              Math.max(0, maxAttempts - nextAttempts)
          );
        }

        String consumeSql = "UPDATE auth_challenges SET consumed_at = ? "
            + "WHERE id = ? AND consumed_at IS NULL AND invalidated_at IS NULL";
        int updated;
        try (PreparedStatement consumeStmt = conn.prepareStatement(consumeSql)) {
          consumeStmt.setTimestamp(1, Timestamp.from(now));
          consumeStmt.setLong(2, challengeId);
          updated = consumeStmt.executeUpdate();
        }
        if (updated != 1) {
          conn.rollback();
          return new ConsumeResult(ConsumeStatus.NOT_FOUND, 0);
        }

        if (onConsumed != null) {
          onConsumed.apply(conn);
        }
        conn.commit();
        return new ConsumeResult(ConsumeStatus.CONSUMED, Math.max(0, maxAttempts - attempts));
      } catch (SQLException | RuntimeException ex) {
        try {
          conn.rollback();
        } catch (SQLException ignored) {
          // ignore
        }
        throw ex;
      } finally {
        try {
          conn.setAutoCommit(prevAutoCommit);
        } catch (SQLException ignored) {
          // ignore
        }
      }
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error verifying authentication challenge", ex);
    }
  }

  private static void invalidateChallenge(Connection conn, long challengeId, Instant now) throws SQLException {
    String sql = "UPDATE auth_challenges SET invalidated_at = ? WHERE id = ? AND invalidated_at IS NULL";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setTimestamp(1, Timestamp.from(now));
      stmt.setLong(2, challengeId);
      stmt.executeUpdate();
    }
  }
}
