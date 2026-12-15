package com.unimart.auth;

import com.unimart.http.ApiException;

import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Authoritative server-side input validation and normalization for UniMart authentication.
 */
public final class AuthValidator {
  public static final int MIN_PASSWORD_LENGTH = 8;
  public static final int MAX_PASSWORD_LENGTH = 128;

  private static final Pattern CHITKARA_EMAIL =
      Pattern.compile("^[a-z0-9][a-z0-9._+-]*@chitkara\\.edu\\.in$");
  private static final Pattern STUDENT_ID = Pattern.compile("^\\d{4,15}$");
  private static final Pattern SIX_DIGIT_OTP = Pattern.compile("^\\d{6}$");
  private static final Set<String> RESERVED_NAMES = Set.of(
      "admin",
      "campus admin",
      "administrator",
      "system admin",
      "unimart admin"
  );

  private AuthValidator() {}

  public static String normalizeEmail(String rawEmail) {
    if (rawEmail == null) {
      throw ApiException.badRequest("INVALID_EMAIL", "College email address is required.");
    }
    String normalized = rawEmail.trim().toLowerCase(Locale.ROOT);
    if (normalized.isEmpty() || normalized.length() > 190 || !CHITKARA_EMAIL.matcher(normalized).matches()) {
      throw ApiException.badRequest(
          "INVALID_EMAIL",
          "Enter a valid Chitkara email address ending in @chitkara.edu.in."
      );
    }
    return normalized;
  }

  public static String validateFullName(String rawName, boolean enforceReservedStudentNames) {
    if (rawName == null) {
      throw ApiException.badRequest("INVALID_NAME", "Full name is required.");
    }
    String trimmed = rawName.trim().replaceAll("\\s+", " ");
    if (trimmed.length() < 2 || trimmed.length() > 60) {
      throw ApiException.badRequest("INVALID_NAME", "Full name must be between 2 and 60 characters.");
    }
    if (enforceReservedStudentNames && RESERVED_NAMES.contains(trimmed.toLowerCase(Locale.ROOT))) {
      throw ApiException.badRequest("RESERVED_NAME", "That display name is reserved for campus administrators.");
    }
    return trimmed;
  }

  public static String validateStudentId(String rawStudentId) {
    if (rawStudentId == null) {
      throw ApiException.badRequest("INVALID_STUDENT_ID", "Student ID is required.");
    }
    String trimmed = rawStudentId.trim();
    if (!STUDENT_ID.matcher(trimmed).matches()) {
      throw ApiException.badRequest(
          "INVALID_STUDENT_ID",
          "Student ID must be 4 to 15 digits (numbers only)."
      );
    }
    return trimmed;
  }

  public static String normalizeOptionalDepartment(String rawDepartment) {
    if (rawDepartment == null || rawDepartment.isBlank()) {
      return null;
    }
    String trimmed = rawDepartment.trim().replaceAll("\\s+", " ");
    if (trimmed.length() > 120) {
      throw ApiException.badRequest("INVALID_DEPARTMENT", "Department cannot exceed 120 characters.");
    }
    return trimmed;
  }

  public static String validateNewPassword(String rawPassword) {
    if (rawPassword == null || rawPassword.trim().length() < MIN_PASSWORD_LENGTH) {
      throw ApiException.badRequest(
          "WEAK_PASSWORD",
          "Password must contain at least " + MIN_PASSWORD_LENGTH + " non-space characters."
      );
    }
    if (rawPassword.length() > MAX_PASSWORD_LENGTH) {
      throw ApiException.badRequest(
          "PASSWORD_TOO_LONG",
          "Password cannot exceed " + MAX_PASSWORD_LENGTH + " characters."
      );
    }
    return rawPassword;
  }

  public static String validateLoginPassword(String rawPassword) {
    if (rawPassword == null || rawPassword.isEmpty()) {
      throw ApiException.badRequest("MISSING_PASSWORD", "Password is required.");
    }
    if (rawPassword.length() > MAX_PASSWORD_LENGTH) {
      throw ApiException.badRequest("INVALID_CREDENTIALS", "Invalid email or password.");
    }
    return rawPassword;
  }

  public static String validateOtp(String rawOtp) {
    if (rawOtp == null) {
      throw ApiException.badRequest("INVALID_OTP", "Enter the 6-digit verification code.");
    }
    String trimmed = rawOtp.trim();
    if (!SIX_DIGIT_OTP.matcher(trimmed).matches()) {
      throw ApiException.badRequest("INVALID_OTP", "Verification code must be 6 digits.");
    }
    return trimmed;
  }
}
