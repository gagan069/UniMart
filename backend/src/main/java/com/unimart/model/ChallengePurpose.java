package com.unimart.model;

/**
 * Challenge categories stored in auth_challenges.purpose.
 */
public enum ChallengePurpose {
  EMAIL_VERIFICATION("email_verification"),
  PASSWORD_RESET("password_reset");

  private final String dbValue;

  ChallengePurpose(String dbValue) {
    this.dbValue = dbValue;
  }

  public String dbValue() {
    return dbValue;
  }
}
