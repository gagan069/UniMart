package com.unimart.auth;

import com.unimart.http.ApiException;

/**
 * Explicit unconfigured email delivery adapter. Never fabricates sent emails or leaks OTPs.
 */
public class UnavailableEmailSender implements EmailSender {
  @Override
  public boolean isConfigured() {
    return false;
  }

  @Override
  public void sendVerificationCode(String toEmail, String userName, String otpCode) {
    throw ApiException.serviceUnavailable(
        "EMAIL_DELIVERY_UNCONFIGURED",
        "Email delivery is not configured on this server (SMTP settings missing)."
    );
  }

  @Override
  public void sendPasswordResetCode(String toEmail, String userName, String otpCode) {
    throw ApiException.serviceUnavailable(
        "EMAIL_DELIVERY_UNCONFIGURED",
        "Email delivery is not configured on this server (SMTP settings missing)."
    );
  }
}
