package com.unimart.auth;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;

/**
 * Cryptographic token and challenge digest utilities.
 * Raw session tokens and raw OTPs are never persisted in plaintext.
 */
public final class TokenCrypto {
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
   * Produces a salted SHA-256 challenge hash bound to userId and purpose: "<32-hex-salt>:<64-hex-digest>".
   */
  public static String hashChallengeCode(long userId, String purpose, String rawCode) {
    if (rawCode == null || purpose == null) {
      throw new IllegalArgumentException("Challenge code and purpose are required.");
    }
    byte[] salt = new byte[16];
    SECURE_RANDOM.nextBytes(salt);
    String saltHex = HEX.formatHex(salt);
    String digestHex = sha256Hex(saltHex + ":" + userId + ":" + purpose + ":" + rawCode);
    return saltHex + ":" + digestHex;
  }

  public static boolean verifyChallengeCode(long userId, String purpose, String rawCode, String storedHash) {
    if (rawCode == null || purpose == null || storedHash == null) {
      return false;
    }
    int sep = storedHash.indexOf(':');
    if (sep <= 0 || sep == storedHash.length() - 1) {
      return false;
    }
    String saltHex = storedHash.substring(0, sep);
    String expectedHex = storedHash.substring(sep + 1);
    String actualHex = sha256Hex(saltHex + ":" + userId + ":" + purpose + ":" + rawCode);
    return MessageDigest.isEqual(
        actualHex.getBytes(StandardCharsets.UTF_8),
        expectedHex.getBytes(StandardCharsets.UTF_8)
    );
  }
}
