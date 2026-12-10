package com.unimart.auth;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.unimart.config.AuthSettings;
import com.unimart.http.ApiException;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;

/**
 * Server-side Google ID token verifier.
 * Remains explicitly disabled (501/503) unless GOOGLE_CLIENT_ID is configured on the server.
 */
public interface GoogleTokenVerifier {
  record VerifiedGoogleProfile(String subject, String email, String name) {}

  boolean isConfigured();

  VerifiedGoogleProfile verifyIdToken(String idToken);

  static GoogleTokenVerifier fromSettings(AuthSettings settings) {
    if (settings != null && settings.hasGoogleClientId()) {
      return new HttpGoogleTokenVerifier(settings.googleClientId());
    }
    return new UnconfiguredGoogleTokenVerifier();
  }

  final class UnconfiguredGoogleTokenVerifier implements GoogleTokenVerifier {
    @Override
    public boolean isConfigured() {
      return false;
    }

    @Override
    public VerifiedGoogleProfile verifyIdToken(String idToken) {
      throw ApiException.notImplemented(
          "GOOGLE_AUTH_UNCONFIGURED",
          "Google Sign-In is disabled on this server until GOOGLE_CLIENT_ID and backend verification are configured."
      );
    }
  }

  final class HttpGoogleTokenVerifier implements GoogleTokenVerifier {
    private final String expectedClientId;
    private final HttpClient httpClient;

    public HttpGoogleTokenVerifier(String expectedClientId) {
      this.expectedClientId = expectedClientId;
      this.httpClient = HttpClient.newBuilder()
          .connectTimeout(Duration.ofSeconds(4))
          .build();
    }

    @Override
    public boolean isConfigured() {
      return expectedClientId != null && !expectedClientId.isBlank();
    }

    @Override
    public VerifiedGoogleProfile verifyIdToken(String idToken) {
      if (idToken == null || idToken.isBlank()) {
        throw ApiException.badRequest("MISSING_GOOGLE_TOKEN", "Google ID token credential is required.");
      }
      try {
        String url = "https://oauth2.googleapis.com/tokeninfo?id_token="
            + URLEncoder.encode(idToken.trim(), StandardCharsets.UTF_8);
        HttpRequest req = HttpRequest.newBuilder(URI.create(url))
            .timeout(Duration.ofSeconds(5))
            .GET()
            .build();
        HttpResponse<String> resp = httpClient.send(req, HttpResponse.BodyHandlers.ofString());
        if (resp.statusCode() != 200) {
          throw ApiException.unauthorized("INVALID_GOOGLE_TOKEN", "Google credential could not be verified.");
        }
        JsonObject json = JsonParser.parseString(resp.body()).getAsJsonObject();
        String aud = json.has("aud") ? json.get("aud").getAsString() : "";
        String iss = json.has("iss") ? json.get("iss").getAsString() : "";
        String expStr = json.has("exp") ? json.get("exp").getAsString() : "";
        String email = json.has("email") ? json.get("email").getAsString() : "";
        String emailVerified = json.has("email_verified") ? json.get("email_verified").getAsString() : "false";
        String sub = json.has("sub") ? json.get("sub").getAsString() : "";
        String name = json.has("name") ? json.get("name").getAsString() : "";

        boolean validIssuer = "https://accounts.google.com".equals(iss) || "accounts.google.com".equals(iss);
        long expEpoch = 0L;
        if (!expStr.isBlank()) {
          try {
            expEpoch = Long.parseLong(expStr);
          } catch (NumberFormatException ignored) {
            expEpoch = 0L;
          }
        }
        boolean notExpired = expEpoch > java.time.Instant.now().getEpochSecond();

        if (!expectedClientId.equals(aud)
            || !validIssuer
            || !notExpired
            || !"true".equalsIgnoreCase(emailVerified)
            || sub.isBlank()) {
          throw ApiException.unauthorized("INVALID_GOOGLE_TOKEN", "Google token audience, issuer, expiry, or verification claim is invalid.");
        }
        String normEmail = AuthValidator.normalizeEmail(email);
        return new VerifiedGoogleProfile(sub, normEmail, name);
      } catch (ApiException ex) {
        throw ex;
      } catch (Exception ex) {
        throw ApiException.serviceUnavailable(
            "GOOGLE_VERIFICATION_UNAVAILABLE",
            "Unable to verify Google credential right now."
        );
      }
    }
  }
}
