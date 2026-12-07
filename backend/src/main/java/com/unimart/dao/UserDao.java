package com.unimart.dao;

import com.unimart.db.DatabaseManager;
import com.unimart.http.ApiException;
import com.unimart.model.AuthUser;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.SQLIntegrityConstraintViolationException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.Locale;
import java.util.Objects;
import java.util.Optional;

/**
 * Parameterized JDBC data access object for the users table.
 */
public class UserDao {
  public record UserWithCredentials(AuthUser user, String passwordHash) {}

  private static final String USER_COLUMNS =
      "id, name, email, student_id, department, role, account_status, email_verified_at, created_at, updated_at";

  private final DatabaseManager dbManager;

  public UserDao(DatabaseManager dbManager) {
    this.dbManager = Objects.requireNonNull(dbManager, "DatabaseManager cannot be null");
  }

  public AuthUser insertStudent(
      String name,
      String email,
      String studentId,
      String department,
      String passwordHash
  ) {
    String sql = "INSERT INTO users (name, email, student_id, department, password_hash, role, account_status, email_verified_at) "
        + "VALUES (?, ?, ?, ?, ?, 'student', 'active', NULL)";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql, Statement.RETURN_GENERATED_KEYS)) {
      stmt.setString(1, name);
      stmt.setString(2, email);
      stmt.setString(3, studentId);
      stmt.setString(4, department);
      stmt.setString(5, passwordHash);
      stmt.executeUpdate();
      long id;
      try (ResultSet keys = stmt.getGeneratedKeys()) {
        if (!keys.next()) {
          throw new IllegalStateException("MySQL did not return generated user ID.");
        }
        id = keys.getLong(1);
      }
      return findById(conn, id).orElseThrow(() -> new IllegalStateException("Inserted user not found."));
    } catch (SQLIntegrityConstraintViolationException ex) {
      throw mapConflictException(ex);
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error creating student account", ex);
    }
  }

  public Optional<AuthUser> findByEmail(String email) {
    String sql = "SELECT " + USER_COLUMNS + " FROM users WHERE email = ? LIMIT 1";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setString(1, email);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapUser(rs)) : Optional.empty();
      }
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error querying user by email", ex);
    }
  }

  public Optional<AuthUser> findById(long id) {
    try (Connection conn = dbManager.openConnection()) {
      return findById(conn, id);
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error querying user by ID", ex);
    }
  }

  public Optional<UserWithCredentials> findWithCredentialsByEmail(String email) {
    String sql = "SELECT " + USER_COLUMNS + ", password_hash FROM users WHERE email = ? LIMIT 1";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setString(1, email);
      try (ResultSet rs = stmt.executeQuery()) {
        if (!rs.next()) {
          return Optional.empty();
        }
        return Optional.of(new UserWithCredentials(mapUser(rs), rs.getString("password_hash")));
      }
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error querying user credentials", ex);
    }
  }

  public void markEmailVerified(Connection conn, long userId, Instant verifiedAt) throws SQLException {
    String sql = "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setTimestamp(1, Timestamp.from(verifiedAt));
      stmt.setLong(2, userId);
      stmt.executeUpdate();
    }
  }

  public boolean markEmailVerifiedByEmail(String email, Instant verifiedAt) {
    String sql = "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE email = ?";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setTimestamp(1, Timestamp.from(verifiedAt));
      stmt.setString(2, email);
      return stmt.executeUpdate() == 1;
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error verifying user email", ex);
    }
  }

  public void updatePasswordHash(Connection conn, long userId, String passwordHash) throws SQLException {
    String sql = "UPDATE users SET password_hash = ? WHERE id = ?";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setString(1, passwordHash);
      stmt.setLong(2, userId);
      stmt.executeUpdate();
    }
  }

  public AuthUser upsertAdminAccount(
      String name,
      String email,
      String studentId,
      String department,
      String passwordHash,
      Instant now
  ) {
    Optional<AuthUser> existing = findByEmail(email);
    if (existing.isPresent()) {
      String updateSql = "UPDATE users SET name = ?, department = COALESCE(?, department), "
          + "password_hash = ?, role = 'admin', account_status = 'active', "
          + "email_verified_at = COALESCE(email_verified_at, ?) WHERE email = ?";
      try (Connection conn = dbManager.openConnection();
           PreparedStatement stmt = conn.prepareStatement(updateSql)) {
        stmt.setString(1, name);
        stmt.setString(2, department);
        stmt.setString(3, passwordHash);
        stmt.setTimestamp(4, Timestamp.from(now));
        stmt.setString(5, email);
        stmt.executeUpdate();
        return findByEmail(email).orElseThrow();
      } catch (SQLException ex) {
        throw new IllegalStateException("Database error updating admin account", ex);
      }
    }

    String insertSql = "INSERT INTO users (name, email, student_id, department, password_hash, role, account_status, email_verified_at) "
        + "VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?)";
    try (Connection conn = dbManager.openConnection();
         PreparedStatement stmt = conn.prepareStatement(insertSql, Statement.RETURN_GENERATED_KEYS)) {
      stmt.setString(1, name);
      stmt.setString(2, email);
      stmt.setString(3, studentId);
      stmt.setString(4, department);
      stmt.setString(5, passwordHash);
      stmt.setTimestamp(6, Timestamp.from(now));
      stmt.executeUpdate();
      long id;
      try (ResultSet keys = stmt.getGeneratedKeys()) {
        if (!keys.next()) {
          throw new IllegalStateException("MySQL did not return generated admin user ID.");
        }
        id = keys.getLong(1);
      }
      return findById(conn, id).orElseThrow();
    } catch (SQLIntegrityConstraintViolationException ex) {
      throw mapConflictException(ex);
    } catch (SQLException ex) {
      throw new IllegalStateException("Database error provisioning admin account", ex);
    }
  }

  private Optional<AuthUser> findById(Connection conn, long id) throws SQLException {
    String sql = "SELECT " + USER_COLUMNS + " FROM users WHERE id = ? LIMIT 1";
    try (PreparedStatement stmt = conn.prepareStatement(sql)) {
      stmt.setLong(1, id);
      try (ResultSet rs = stmt.executeQuery()) {
        return rs.next() ? Optional.of(mapUser(rs)) : Optional.empty();
      }
    }
  }

  public static AuthUser mapUser(ResultSet rs) throws SQLException {
    return mapUser(rs, "");
  }

  public static AuthUser mapUser(ResultSet rs, String prefix) throws SQLException {
    return new AuthUser(
        rs.getLong(prefix + "id"),
        rs.getString(prefix + "name"),
        rs.getString(prefix + "email"),
        rs.getString(prefix + "student_id"),
        rs.getString(prefix + "department"),
        rs.getString(prefix + "role"),
        rs.getString(prefix + "account_status"),
        toInstant(rs.getTimestamp(prefix + "email_verified_at")),
        toInstant(rs.getTimestamp(prefix + "created_at")),
        toInstant(rs.getTimestamp(prefix + "updated_at"))
    );
  }

  private static Instant toInstant(Timestamp ts) {
    return ts == null ? null : ts.toInstant();
  }

  private static ApiException mapConflictException(SQLIntegrityConstraintViolationException ex) {
    String msg = ex.getMessage() == null ? "" : ex.getMessage().toLowerCase(Locale.ROOT);
    if (msg.contains("uq_users_student_id") || msg.contains("student_id")) {
      return ApiException.conflict("DUPLICATE_STUDENT_ID", "An account with this Student ID already exists.");
    }
    return ApiException.conflict("DUPLICATE_EMAIL", "An account with this Chitkara email address already exists.");
  }
}
