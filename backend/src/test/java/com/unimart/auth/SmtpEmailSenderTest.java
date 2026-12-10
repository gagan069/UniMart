package com.unimart.auth;

import com.unimart.config.AuthSettings;
import com.unimart.http.ApiException;
import org.junit.jupiter.api.Test;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.CompletableFuture;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class SmtpEmailSenderTest {

  @Test
  void dotStuffsLeadingPeriodsAndNormalizesLineEndings() {
    String input = "Line1\n.LeadingDot\r\n..DoubleDot\rNormalEnd";
    String stuffed = SmtpEmailSender.dotStuffBody(input);
    assertEquals("Line1\r\n..LeadingDot\r\n...DoubleDot\r\nNormalEnd", stuffed);
  }

  @Test
  void refusesPlaintextAuthenticatedSmtpConfiguration() {
    AuthSettings insecure = AuthSettings.load(
        Map.of(
            "SMTP_HOST", "smtp.example.edu",
            "SMTP_PORT", "587",
            "SMTP_STARTTLS", "false",
            "SMTP_USERNAME", "unimart@example.edu",
            "SMTP_PASSWORD", "test-secret",
            "SMTP_FROM", "unimart@example.edu"
        ),
        null,
        null
    );
    SmtpEmailSender sender = new SmtpEmailSender(insecure);
    assertFalse(sender.isConfigured());
    ApiException ex = assertThrows(ApiException.class,
        () -> sender.sendVerificationCode("student@chitkara.edu.in", "Test", "123456"));
    assertEquals("EMAIL_DELIVERY_INSECURE", ex.code());
  }

  @Test
  void deliversMessageOverSmtpWireAndHandlesPostDataQuitClose() throws Exception {
    StringBuilder transcript = new StringBuilder();
    try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
      CompletableFuture<Void> serverDone = CompletableFuture.runAsync(() -> {
        try (Socket client = server.accept();
             BufferedReader in = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
             BufferedWriter out = new BufferedWriter(new OutputStreamWriter(client.getOutputStream(), StandardCharsets.UTF_8))) {
          out.write("220 localhost ESMTP Ready\r\n");
          out.flush();

          String line;
          while ((line = in.readLine()) != null) {
            transcript.append(line).append('\n');
            if (line.startsWith("EHLO")) {
              out.write("250-localhost\r\n250 SIZE 10485760\r\n");
              out.flush();
            } else if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) {
              out.write("250 OK\r\n");
              out.flush();
            } else if ("DATA".equals(line)) {
              out.write("354 End data with <CR><LF>.<CR><LF>\r\n");
              out.flush();
              String dataLine;
              while ((dataLine = in.readLine()) != null) {
                transcript.append(dataLine).append('\n');
                if (".".equals(dataLine)) {
                  break;
                }
              }
              out.write("250 2.0.0 OK queued\r\n");
              out.flush();
            } else if ("QUIT".equals(line)) {
              // Intentionally close immediately without 221 to verify post-250 acceptance resilience
              break;
            }
          }
        } catch (Exception ignored) {
          // Verified by transcript assertions below
        }
      });

      AuthSettings localRelay = AuthSettings.load(
          Map.of(
              "SMTP_HOST", "127.0.0.1",
              "SMTP_PORT", String.valueOf(server.getLocalPort()),
              "SMTP_STARTTLS", "false",
              "SMTP_FROM", "noreply@chitkara.edu.in"
          ),
          null,
          null
      );
      SmtpEmailSender sender = new SmtpEmailSender(localRelay);
      assertTrue(sender.isConfigured());
      sender.sendVerificationCode("student@chitkara.edu.in", ".DotName", "654321");
      serverDone.get();

      String wire = transcript.toString();
      assertTrue(wire.contains("MAIL FROM:<noreply@chitkara.edu.in>"));
      assertTrue(wire.contains("RCPT TO:<student@chitkara.edu.in>"));
      assertTrue(wire.contains("Subject: UniMart Email Verification Code"));
      assertTrue(wire.contains("654321"));
      assertTrue(wire.contains("10 minutes"));
    }
  }
}
