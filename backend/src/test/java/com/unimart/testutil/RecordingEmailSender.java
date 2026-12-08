package com.unimart.testutil;

import com.unimart.auth.EmailSender;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Test-only in-memory EmailSender double for isolated JUnit & browser verification tests.
 * Never packaged into the production backend JAR.
 */
public class RecordingEmailSender implements EmailSender {
  public record CapturedEmail(String toEmail, String kind, String otpCode) {}

  private final boolean configured;
  private final CopyOnWriteArrayList<CapturedEmail> sent = new CopyOnWriteArrayList<>();
  private final Map<String, String> latestOtpByEmail = new ConcurrentHashMap<>();

  public RecordingEmailSender() {
    this(true);
  }

  public RecordingEmailSender(boolean configured) {
    this.configured = configured;
  }

  @Override
  public boolean isConfigured() {
    return configured;
  }

  @Override
  public void sendVerificationCode(String toEmail, String userName, String otpCode) {
    sent.add(new CapturedEmail(toEmail, "verification", otpCode));
    latestOtpByEmail.put(toEmail.toLowerCase() + ":verification", otpCode);
  }

  @Override
  public void sendPasswordResetCode(String toEmail, String userName, String otpCode) {
    sent.add(new CapturedEmail(toEmail, "reset", otpCode));
    latestOtpByEmail.put(toEmail.toLowerCase() + ":reset", otpCode);
  }

  public String latestOtp(String email, String kind) {
    return latestOtpByEmail.get(email.toLowerCase() + ":" + kind);
  }

  public int count() {
    return sent.size();
  }

  public void clear() {
    sent.clear();
    latestOtpByEmail.clear();
  }
}
