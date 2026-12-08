package com.unimart.auth;

import com.unimart.config.AuthSettings;
import com.unimart.http.ApiException;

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
    return settings.hasSmtpConfiguration();
  }

  @Override
  public void sendVerificationCode(String toEmail, String userName, String otpCode) {
    String subject = "UniMart Email Verification Code";
    String safeName = (userName == null || userName.isBlank()) ? "Student" : userName;
    String body = "Hi " + safeName + ",\r\n\r\n"
        + "Your UniMart verification code is: " + otpCode + "\r\n\r\n"
        + "This code expires in 10 minutes. If you did not register on UniMart, please ignore this email.\r\n\r\n"
        + "- UniMart Campus Marketplace";
    sendSmtpMail(toEmail, subject, body);
  }

  @Override
  public void sendPasswordResetCode(String toEmail, String userName, String otpCode) {
    String subject = "UniMart Password Reset Code";
    String safeName = (userName == null || userName.isBlank()) ? "Student" : userName;
    String body = "Hi " + safeName + ",\r\n\r\n"
        + "Your UniMart password reset verification code is: " + otpCode + "\r\n\r\n"
        + "This code expires in 10 minutes and works only once. If you did not request a reset, ignore this message.\r\n\r\n"
        + "- UniMart Campus Marketplace";
    sendSmtpMail(toEmail, subject, body);
  }

  private void sendSmtpMail(String toEmail, String subject, String body) {
    if (!isConfigured()) {
      throw ApiException.serviceUnavailable(
          "EMAIL_DELIVERY_UNCONFIGURED",
          "Email delivery is not configured on this server."
      );
    }

    try {
      boolean implicitSsl = settings.smtpPort() == 465;
      Socket socket;
      if (implicitSsl) {
        socket = SSLSocketFactory.getDefault().createSocket();
        socket.connect(new InetSocketAddress(settings.smtpHost(), settings.smtpPort()), 5000);
      } else {
        socket = new Socket();
        socket.connect(new InetSocketAddress(settings.smtpHost(), settings.smtpPort()), 5000);
      }
      socket.setSoTimeout(8000);

      try (Socket active = socket) {
        BufferedReader reader = new BufferedReader(new InputStreamReader(active.getInputStream(), StandardCharsets.UTF_8));
        BufferedWriter writer = new BufferedWriter(new OutputStreamWriter(active.getOutputStream(), StandardCharsets.UTF_8));
        expectCode(reader, 220);
        sendCommand(writer, reader, "EHLO unimart.local", 250);

        if (!implicitSsl && settings.smtpStartTls()) {
          sendCommand(writer, reader, "STARTTLS", 220);
          SSLSocket tlsSocket = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
              .createSocket(active, settings.smtpHost(), settings.smtpPort(), true);
          tlsSocket.startHandshake();
          reader = new BufferedReader(new InputStreamReader(tlsSocket.getInputStream(), StandardCharsets.UTF_8));
          writer = new BufferedWriter(new OutputStreamWriter(tlsSocket.getOutputStream(), StandardCharsets.UTF_8));
          sendCommand(writer, reader, "EHLO unimart.local", 250);
          dispatchMessage(reader, writer, toEmail, subject, body);
          return;
        }

        dispatchMessage(reader, writer, toEmail, subject, body);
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
      String toEmail,
      String subject,
      String body
  ) throws IOException {
    if (!settings.smtpUsername().isEmpty()) {
      String creds = "\0" + settings.smtpUsername() + "\0" + settings.smtpPassword();
      String encoded = Base64.getEncoder().encodeToString(creds.getBytes(StandardCharsets.UTF_8));
      sendCommand(writer, reader, "AUTH PLAIN " + encoded, 235);
    }

    sendCommand(writer, reader, "MAIL FROM:<" + sanitizeHeaderAddr(settings.smtpFrom()) + ">", 250);
    sendCommand(writer, reader, "RCPT TO:<" + sanitizeHeaderAddr(toEmail) + ">", 250);
    sendCommand(writer, reader, "DATA", 354);

    writer.write("From: UniMart <" + sanitizeHeaderAddr(settings.smtpFrom()) + ">\r\n");
    writer.write("To: <" + sanitizeHeaderAddr(toEmail) + ">\r\n");
    writer.write("Subject: " + subject.replaceAll("[\\r\\n]+", " ") + "\r\n");
    writer.write("Content-Type: text/plain; charset=UTF-8\r\n");
    writer.write("\r\n");
    writer.write(body + "\r\n.\r\n");
    writer.flush();
    expectCode(reader, 250);
    sendCommand(writer, reader, "QUIT", 221);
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
      if (line.length() >= 3 && Character.isDigit(line.charAt(0))) {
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

  private static String sanitizeHeaderAddr(String value) {
    return value == null ? "" : value.replaceAll("[\\r\\n<>]", "").trim();
  }
}
