package com.unimart.auth;

import com.unimart.config.AuthSettings;
import com.unimart.http.ApiException;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.Base64;
import java.util.Objects;

/**
 * Dependency-free JDK SMTP client supporting STARTTLS (587) and implicit SSL (465).
 */
public class SmtpEmailSender implements EmailSender {
  private final AuthSettings settings;

  public SmtpEmailSender(AuthSettings settings) {
    this.settings = Objects.requireNonNull(settings, "AuthSettings cannot be null");
  }

  @Override
  public boolean isConfigured() {
    if (!settings.hasSmtpConfiguration()) {
      return false;
    }
    boolean hasTls = settings.smtpPort() == 465 || settings.smtpStartTls();
    return hasTls || settings.smtpUsername().isEmpty();
  }

  @Override
  public void sendVerificationCode(String toEmail, String userName, String otpCode) {
    long expiryMinutes = Math.max(1L, AuthService.CHALLENGE_TTL.toMinutes());
    String subject = "UniMart Email Verification Code";
    String safeName = sanitizeInlineText(userName, "Student");
    String body = "Hi " + safeName + ",\r\n\r\n"
        + "Your UniMart verification code is: " + otpCode + "\r\n\r\n"
        + "This single-use code expires in " + expiryMinutes + " minutes. "
        + "If you did not register on UniMart, please ignore this email.\r\n\r\n"
        + "- UniMart Campus Marketplace";
    sendSmtpMail(toEmail, subject, body);
  }

  @Override
  public void sendPasswordResetCode(String toEmail, String userName, String otpCode) {
    long expiryMinutes = Math.max(1L, AuthService.CHALLENGE_TTL.toMinutes());
    String subject = "UniMart Password Reset Code";
    String safeName = sanitizeInlineText(userName, "Student");
    String body = "Hi " + safeName + ",\r\n\r\n"
        + "Your UniMart password reset verification code is: " + otpCode + "\r\n\r\n"
        + "This single-use code expires in " + expiryMinutes + " minutes. "
        + "If you did not request a password reset, please ignore this email.\r\n\r\n"
        + "- UniMart Campus Marketplace";
    sendSmtpMail(toEmail, subject, body);
  }

  private void sendSmtpMail(String toEmail, String subject, String body) {
    boolean implicitSsl = settings.smtpPort() == 465;
    if (!settings.smtpUsername().isEmpty() && !implicitSsl && !settings.smtpStartTls()) {
      throw ApiException.serviceUnavailable(
          "EMAIL_DELIVERY_INSECURE",
          "SMTP authentication requires TLS (STARTTLS or implicit SSL on port 465)."
      );
    }
    if (!isConfigured()) {
      throw ApiException.serviceUnavailable(
          "EMAIL_DELIVERY_UNCONFIGURED",
          "Email delivery is not configured on this server."
      );
    }

    String safeRecipient = validateHeaderAddr(toEmail);
    String safeSender = validateHeaderAddr(settings.smtpFrom());

    try {
      Socket socket;
      if (implicitSsl) {
        SSLSocket sslSocket = (SSLSocket) SSLSocketFactory.getDefault().createSocket();
        sslSocket.connect(new InetSocketAddress(settings.smtpHost(), settings.smtpPort()), 5000);
        sslSocket.setSoTimeout(8000);
        configureTlsHostnameVerification(sslSocket);
        sslSocket.startHandshake();
        socket = sslSocket;
      } else {
        socket = new Socket();
        socket.connect(new InetSocketAddress(settings.smtpHost(), settings.smtpPort()), 5000);
        socket.setSoTimeout(8000);
      }

      try (Socket active = socket) {
        BufferedReader reader = new BufferedReader(new InputStreamReader(active.getInputStream(), StandardCharsets.UTF_8));
        BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(active.getOutputStream(), StandardCharsets.UTF_8));
        expectCode(reader, 220);
        sendCommand(writer, reader, "EHLO unimart.local", 250);

        if (!implicitSsl && settings.smtpStartTls()) {
          sendCommand(writer, reader, "STARTTLS", 220);
          SSLSocket tlsSocket = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
              .createSocket(active, settings.smtpHost(), settings.smtpPort(), true);
          tlsSocket.setSoTimeout(8000);
          configureTlsHostnameVerification(tlsSocket);
          tlsSocket.startHandshake();
          try (SSLSocket tlsActive = tlsSocket) {
            BufferedReader tlsReader = new BufferedReader(new InputStreamReader(tlsActive.getInputStream(), StandardCharsets.UTF_8));
            BufferedWriter tlsWriter = new BufferedWriter(new OutputStreamWriter(tlsActive.getOutputStream(), StandardCharsets.UTF_8));
            sendCommand(tlsWriter, tlsReader, "EHLO unimart.local", 250);
            dispatchMessage(tlsReader, tlsWriter, safeSender, safeRecipient, subject, body, true);
          }
          return;
        }

        dispatchMessage(reader, writer, safeSender, safeRecipient, subject, body, implicitSsl);
      }
    } catch (ApiException ex) {
      throw ex;
    } catch (Exception ex) {
      System.err.println("[MAIL] SMTP delivery failed: " + ex.getClass().getSimpleName());
      throw ApiException.serviceUnavailable(
          "EMAIL_DELIVERY_FAILED",
          "Unable to send verification email right now. Please try again later."
      );
    }
  }

  private void dispatchMessage(
      BufferedReader reader,
      BufferedWriter writer,
      String safeSender,
      String safeRecipient,
      String subject,
      String body,
      boolean encryptedTransport
  ) throws IOException {
    if (!settings.smtpUsername().isEmpty()) {
      if (!encryptedTransport) {
        throw new IOException("Refusing SMTP authentication over an unencrypted connection.");
      }
      String creds = "\0" + settings.smtpUsername() + "\0" + settings.smtpPassword();
      String encoded = Base64.getEncoder().encodeToString(creds.getBytes(StandardCharsets.UTF_8));
      sendCommand(writer, reader, "AUTH PLAIN " + encoded, 235);
    }

    sendCommand(writer, reader, "MAIL FROM:<" + safeSender + ">", 250);
    sendCommand(writer, reader, "RCPT TO:<" + safeRecipient + ">", 250);
    sendCommand(writer, reader, "DATA", 354);

    String dateHeader = DateTimeFormatter.RFC_1123_DATE_TIME.format(ZonedDateTime.now(ZoneOffset.UTC));
    writer.write("From: UniMart <" + safeSender + ">\r\n");
    writer.write("To: <" + safeRecipient + ">\r\n");
    writer.write("Subject: " + sanitizeInlineText(subject, "UniMart Notification") + "\r\n");
    writer.write("Date: " + dateHeader + "\r\n");
    writer.write("MIME-Version: 1.0\r\n");
    writer.write("Content-Type: text/plain; charset=UTF-8\r\n");
    writer.write("\r\n");
    writer.write(dotStuffBody(body) + "\r\n.\r\n");
    writer.flush();
    expectCode(reader, 250);

    // Server already accepted DATA (250); ignore transient post-acceptance QUIT close/errors
    try {
      sendCommand(writer, reader, "QUIT", 221);
    } catch (IOException ignored) {
      // Delivery already committed on SMTP server
    }
  }

  private static void configureTlsHostnameVerification(SSLSocket tlsSocket) {
    SSLParameters params = tlsSocket.getSSLParameters();
    params.setEndpointIdentificationAlgorithm("HTTPS");
    tlsSocket.setSSLParameters(params);
  }

  private static void sendCommand(BufferedWriter writer, BufferedReader reader, String cmd, int expected)
      throws IOException {
    writer.write(cmd + "\r\n");
    writer.flush();
    expectCode(reader, expected);
  }

  private static void expectCode(BufferedReader reader, int expected) throws IOException {
    String line;
    int lastCode = -1;
    while ((line = reader.readLine()) != null) {
      if (line.length() >= 3
          && Character.isDigit(line.charAt(0))
          && Character.isDigit(line.charAt(1))
          && Character.isDigit(line.charAt(2))) {
        lastCode = Integer.parseInt(line.substring(0, 3));
      }
      if (line.length() < 4 || line.charAt(3) != '-') {
        break;
      }
    }
    if (lastCode != expected) {
      throw new IOException("Unexpected SMTP response code: " + lastCode);
    }
  }

  private static String validateHeaderAddr(String value) {
    if (value == null) {
      throw new IllegalArgumentException("Email address is required.");
    }
    String trimmed = value.trim();
    if (trimmed.isEmpty() || trimmed.indexOf('\r') >= 0 || trimmed.indexOf('\n') >= 0
        || trimmed.indexOf('<') >= 0 || trimmed.indexOf('>') >= 0) {
      throw new IllegalArgumentException("Invalid SMTP email header address.");
    }
    return trimmed;
  }

  private static String sanitizeInlineText(String value, String fallback) {
    if (value == null) {
      return fallback;
    }
    String cleaned = value.replaceAll("[\\r\\n]+", " ").trim();
    return cleaned.isEmpty() ? fallback : cleaned;
  }

  static String dotStuffBody(String body) {
    String normalized = (body == null ? "" : body)
        .replace("\r\n", "\n")
        .replace('\r', '\n')
        .replace("\n", "\r\n");
    return normalized.replaceAll("(?m)^\\.", "..");
  }
}
