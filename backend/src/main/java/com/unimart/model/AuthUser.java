package com.unimart.model;

import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Authoritative database user record. Password hashes are stored strictly in a separate
 * internal lookup object or excluded from all public map serializations.
 */
public record AuthUser(
    long id,
    String name,
    String email,
    String studentId,
    String department,
    String role,
    String accountStatus,
    Instant emailVerifiedAt,
    Instant createdAt,
    Instant updatedAt
) {
  public boolean isAdmin() {
    return "admin".equalsIgnoreCase(role);
  }

  public boolean isActive() {
    return "active".equalsIgnoreCase(accountStatus);
  }

  public boolean isEmailVerified() {
    return emailVerifiedAt != null;
  }

  public Map<String, Object> toPublicMap() {
    Map<String, Object> map = new LinkedHashMap<>();
    map.put("id", id);
    map.put("name", name);
    map.put("email", email);
    map.put("student_id", studentId);
    map.put("department", department);
    map.put("role", role);
    map.put("account_status", accountStatus);
    map.put("email_verified", isEmailVerified());
    map.put("email_verified_at", emailVerifiedAt == null ? null : emailVerifiedAt.toString());
    map.put("created_at", createdAt == null ? null : createdAt.toString());
    return map;
  }
}
