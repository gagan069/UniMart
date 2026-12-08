package com.unimart.auth;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;

/**
 * Cryptographic token and HMAC-SHA256 challenge digest utilities.
 * Raw session tokens and raw OTPs are never persisted in plaintext.
 */
public final class TokenCrypto {
  public static final String HMAC_ALGORITHM = "HmacSHA256";
  public static final String CHALLENGE_PREFIX = "$hmac-sha256$v1$";
  public static final int MIN_HMAC_KEY_BYTES = 32;

  private static final SecureRandom SECURE_RANDOM = new SecureRandom();
  private static final Base64.Encoder B64_URL = Base64.getUrlEncoder().withoutPadding();
  private static final HexFormat HEX = HexFormat.of();

  private TokenCrypto() {}

  public static String generateOpaqueSessionToken() {
    byte[] bytes = new byte[32];
    SECURE_RANDOM.nextBytes(bytes);
    return B64_URL.encodeToString(bytes);
  }

  public static String sha256Hex(String value) {
    if (value == null) {
      throw new IllegalArgumentException("Value cannot be null");
    }
    try {
      MessageDigest md = MessageDigest.getInstance("SHA-256");
      byte[] digest = md.digest(value.getBytes(StandardCharsets.UTF_8));
      return HEX.formatHex(digest);
    } catch (NoSuchAlgorithmException ex) {
      throw new IllegalStateException("SHA-256 unavailable in JVM", ex);
    }
  }

  public static String generateSixDigitOtp() {
    int code = 100_000 + SECURE_RANDOM.nextInt(900_000);
    return Integer.toString(code);
  }

  /**
   * Produces a keyed HMAC-SHA256 challenge digest bound to userId, purpose, expiry,
   * and a random 16-byte nonce: "$hmac-sha256$v1$<32-hex-nonce>$<64-hex-mac>".
   */
  public static String hashChallengeCode(
      byte[] hmacKey,
      long userId,
      String purpose,
      Instant expiresAt,
      String rawCode
  ) {
    validateKeyAndInputs(hmacKey, purpose, expiresAt, rawCode);
    byte[] nonce = new byte[16];
    SECURE_RANDOM.nextBytes(nonce);
    String nonceHex = HEX.formatHex(nonce);
    String canonical = canonicalChallengeInput(nonceHex, userId, purpose, expiresAt, rawCode);
    String macHex = computeHmacSha256Hex(hmacKey, canonical);
    return CHALLENGE_PREFIX + nonceHex + "$" + macHex;
  }

  /**
   * Verifies a stored keyed HMAC-SHA256 challenge digest using constant-time byte comparison.
   * Rejects any legacy unkeyed hash formats cleanly.
   */
  public static boolean verifyChallengeCode(
      byte[] hmacKey,
      long userId,
      String purpose,
      Instant expiresAt,
      String rawCode,
      String storedHash
  ) {
    if (hmacKey == null || hmacKey.length < MIN_HMAC_KEY_BYTES
        || rawCode == null || purpose == null || expiresAt == null || storedHash == null) {
      return false;
    }
    if (!storedHash.startsWith(CHALLENGE_PREFIX)) {
      return false;
    }
    String rest = storedHash.substring(CHALLENGE_PREFIX.length());
    int sep = rest.indexOf('$');
    if (sep != 32 || sep == rest.length() - 1) {
      return false;
    }
    String nonceHex = rest.substring(0, sep);
    String expectedHex = rest.substring(sep + 1);
    if (expectedHex.length() != 64) {
      return false;
    }
    String canonical = canonicalChallengeInput(nonceHex, userId, purpose, expiresAt, rawCode);
    String actualHex = computeHmacSha256Hex(hmacKey, canonical);
    return MessageDigest.isEqual(
        actualHex.getBytes(StandardCharsets.UTF_8),
        expectedHex.getBytes(StandardCharsets.UTF_8)
    );
  }

  private static void validateKeyAndInputs(byte[] hmacKey, String purpose, Instant expiresAt, String rawCode) {
    if (hmacKey == null || hmacKey.length < MIN_HMAC_KEY_BYTES) {
      throw new IllegalStateException("AUTH_CHALLENGE_SECRET must provide at least 32 bytes of key material.");
    }
    if (rawCode == null || purpose == null || expiresAt == null) {
      throw new IllegalArgumentException("Challenge code, purpose, and expiresAt are required.");
    }
  }

  private static String canonicalChallengeInput(
      String nonceHex,
      long userId,
      String purpose,
      Instant expiresAt,
      String rawCode
  ) {
    return "unimart:otp:v1:"
        + nonceHex + ":"
        + userId + ":"
        + purpose + ":"
        + expiresAt.getEpochSecond() + ":"
        + rawCode;
  }

  private static String computeHmacSha256Hex(byte[] hmacKey, String payload) {
    try {
      Mac mac = Mac.getInstance(HMAC_ALGORITHM);
      mac.init(new SecretKeySpec(hmacKey, HMAC_ALGORITHM));
      byte[] out = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
      return HEX.formatHex(out);
    } catch (NoSuchAlgorithmException | InvalidKeyException ex) {
      throw new IllegalStateException("HmacSHA256 initialization failed", ex);
    }
  }
}
