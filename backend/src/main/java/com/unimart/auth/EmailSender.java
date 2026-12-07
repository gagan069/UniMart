package com.unimart.auth;

import com.unimart.config.AuthSettings;

/**
 * Outbound authentication email delivery port.
 */
public interface EmailSender {
  boolean isConfigured();

  void sendVerificationCode(String toEmail, String userName, String otpCode);

  void sendPasswordResetCode(String toEmail, String userName, String otpCode);

  static EmailSender fromSettings(AuthSettings settings) {
    if (settings != null && settings.hasSmtpConfiguration()) {
      return new SmtpEmailSender(settings);
    }
    return new UnavailableEmailSender();
  }
}
