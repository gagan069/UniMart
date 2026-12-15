package com.unimart.auth;

import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;

/**
 * Cryptographic password hashing using PBKDF2-HMAC-SHA256 with unique random salts,
 * high work factor (>= 600,000 iterations), and constant-time comparison.
 */
public final class PasswordHasher {
  public static final String ALGORITHM = "PBKDF2WithHmacSHA256";
  public static final String FORMAT_PREFIX = "pbkdf2-sha256";
  public static final int DEFAULT_ITERATIONS = 600_000;
  public static final int MIN_ACCEPTED_ITERATIONS = 100_000;
  public static final int SALT_BYTES = 16;
  public static final int HASH_BITS = 256;

  private static final SecureRandom SECURE_RANDOM = new SecureRandom();
  private static final Base64.Encoder B64_ENCODER = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder B64_DECODER = Base64.getUrlDecoder();

  // Precomputed dummy hash used during unknown-email login attempts to equalize CPU timing.
  private static final String DUMMY_HASH = new PasswordHasher().hash("UniMart#DummyTimingGuard!2026");

  private final int iterations;

  public PasswordHasher() {
    this(DEFAULT_ITERATIONS);
  }

  public PasswordHasher(int iterations) {
    if (iterations < MIN_ACCEPTED_ITERATIONS) {
      throw new IllegalArgumentException(
          "PBKDF2 iterations must be at least " + MIN_ACCEPTED_ITERATIONS);
    }
    this.iterations = iterations;
  }

  public int iterations() {
    return iterations;
  }

  public String hash(String rawPassword) {
    if (rawPassword == null) {
      throw new IllegalArgumentException("Password cannot be null.");
    }
    byte[] salt = new byte[SALT_BYTES];
    SECURE_RANDOM.nextBytes(salt);
    char[] chars = rawPassword.toCharArray();
    try {
      byte[] derived = pbkdf2(chars, salt, iterations);
      return "$" + FORMAT_PREFIX
          + "$" + iterations
          + "$" + B64_ENCODER.encodeToString(salt)
          + "$" + B64_ENCODER.encodeToString(derived);
    } finally {
      Arrays.fill(chars, '\0');
    }
  }

  public boolean verify(String rawPassword, String encodedHash) {
    if (rawPassword == null || encodedHash == null || encodedHash.isBlank()) {
      return false;
    }
    String[] parts = encodedHash.split("\\$", -1);
    // Expected: ["", "pbkdf2-sha256", "<iterations>", "<salt>", "<hash>"]
    if (parts.length != 5 || !FORMAT_PREFIX.equals(parts[1])) {
      return false;
    }
    int parsedIterations;
    byte[] salt;
    byte[] expectedDigest;
    try {
      parsedIterations = Integer.parseInt(parts[2]);
      if (parsedIterations < MIN_ACCEPTED_ITERATIONS || parsedIterations > 5_000_000) {
        return false;
      }
      salt = B64_DECODER.decode(parts[3]);
      expectedDigest = B64_DECODER.decode(parts[4]);
    } catch (IllegalArgumentException ex) {
      return false;
    }
    if (salt.length < 8 || expectedDigest.length != HASH_BITS / 8) {
      return false;
    }

    char[] chars = rawPassword.toCharArray();
    try {
      byte[] actualDigest = pbkdf2(chars, salt, parsedIterations);
      return MessageDigest.isEqual(actualDigest, expectedDigest);
    } finally {
      Arrays.fill(chars, '\0');
    }
  }

  public void performDummyVerify(String candidatePassword) {
    String input = candidatePassword == null ? "dummy" : candidatePassword;
    verify(input, DUMMY_HASH);
  }

  private static byte[] pbkdf2(char[] password, byte[] salt, int iterations) {
    PBEKeySpec spec = new PBEKeySpec(password, salt, iterations, HASH_BITS);
    try {
      SecretKeyFactory skf = SecretKeyFactory.getInstance(ALGORITHM);
      return skf.generateSecret(spec).getEncoded();
    } catch (GeneralSecurityException ex) {
      throw new IllegalStateException("PBKDF2 algorithm unavailable in JVM", ex);
    } finally {
      spec.clearPassword();
    }
  }
}
