package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.model.AuthSession;
import com.unimart.model.AuthUser;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.Objects;
import java.util.Optional;

/**
 * Parameterized JDBC data access object for server-side opaque sessions.
 */
public class SessionDao {
  private final DatabaseManager dbManager;

  public SessionDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public void createSession(
      long userId,
      String tokenHash,
      boolean rememberMe,
      Instant createdAt,
      Instant expiresAt
  ) {
    String sql = "INSERT INTO sessions (user_id, token_hash, remember_me, expires_at, created_at, last_seen_at) "
        + "VALUES (?, ?, ?, ?, ?, ?)";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, userId);
      stmt.setString(2, tokenHash);
      stmt.setBoolean(3, rememberMe);
      stmt.setTimestamp(4, Timestamp.from(expiresAt));
      stmt.setTimestamp(5, Timestamp.from(createdAt));
      stmt.setTimestamp(6, Timestamp.from(createdAt));
      stmt.executeUpdate();
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error creating user session", ex);
    }
  }

  public Optional<AuthSession> findActiveSession(String tokenHash, Instant now) {
    String sql = "SELECT s.id AS s_id, s.remember_me AS s_remember_me, s.expires_at AS s_expires_at, s.created_at AS s_created_at, "
        + "u.id AS u_id, u.name AS u_name, u.email AS u_email, u.student_id AS u_student_id, "
        + "u.department AS u_department, u.role AS u_role, u.account_status AS u_account_status, "
        + "u.email_verified_at AS u_email_verified_at, u.created_at AS u_created_at, u.updated_at AS u_updated_at "
        + "FROM sessions s "
        + "INNER JOIN users u ON u.id = s.user_id "
        + "WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? "
        + "LIMIT 1";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setString(1, tokenHash);
      stmt.setTimestamp(2, Timestamp.from(now));
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        AuthUser user = UserDao.mapUser(rs, "u_");
        Timestamp exp = rs.getTimestamp("s_expires_at");
        Timestamp created = rs.getTimestamp("s_created_at");
        return Optional.of(new AuthSession(
            rs.getLong("s_id"),
            user,
            rs.getBoolean("s_remember_me"),
            exp == null ? now : exp.toInstant(),
            created == null ? now : created.toInstant()
        ));
      }
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error loading active session", ex);
    }
  }

  public boolean revokeSessionByTokenHash(String tokenHash, Instant revokedAt) {
    String sql = "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setTimestamp(1, Timestamp.from(revokedAt));
      stmt.setString(2, tokenHash);
      return stmt.executeUpdate() > 0;
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error revoking session", ex);
    }
  }

  public int revokeAllSessionsForUser(Connection conn, long userId, Instant revokedAt) throws SQLException {
    String sql = "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setTimestamp(1, Timestamp.from(revokedAt));
      stmt.setLong(2, userId);
      return stmt.executeUpdate();
    }
  }
}
