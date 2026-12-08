package com.unimart.auth;

import com.unimart.http.ApiException;
import org.junit.jupiter.api.Test;

import java.security.SecureRandom;
import java.time.Instant;
import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PasswordHasherAndCryptoTest {

  @Test
  void pbkdf2UsesRandomSaltsHighIterationsConstantTimeVerifyAndBenchmark() {
    PasswordHasher hasher = new PasswordHasher();
    assertTrue(hasher.iterations() >= 600_000);

    // Warmup
    String warmupHash = hasher.hash("WarmupPass#2026");
    assertTrue(hasher.verify("WarmupPass#2026", warmupHash));

    long[] hashTimesMs = new long[5];
    long[] verifyTimesMs = new long[5];
    String sampleHash = null;
    for (int i = 0; i < 5; i++) {
      long t0 = System.nanoTime();
      String h = hasher.hash("CampusPass#2026");
      long t1 = System.nanoTime();
      assertTrue(hasher.verify("CampusPass#2026", h));
      long t2 = System.nanoTime();
      hashTimesMs[i] = (t1 - t0) / 1_000_000L;
      verifyTimesMs[i] = (t2 - t1) / 1_000_000L;
      sampleHash = h;
    }
    long[] sortedHash = Arrays.copyOf(hashTimesMs, hashTimesMs.length);
    long[] sortedVerify = Arrays.copyOf(verifyTimesMs, verifyTimesMs.length);
    Arrays.sort(sortedHash);
    Arrays.sort(sortedVerify);
    System.out.println("[BENCHMARK] PBKDF2WithHmacSHA256 iterations=" + hasher.iterations()
        + " hash_median_ms=" + sortedHash[2] + " verify_median_ms=" + sortedVerify[2]);

    String hashB = hasher.hash("CampusPass#2026");
    assertNotEquals(sampleHash, hashB, "Identical passwords must receive distinct salts");
    assertTrue(sampleHash.startsWith("$pbkdf2-sha256$600000$"));
    assertFalse(hasher.verify("WrongPass#2026", sampleHash));
    assertFalse(hasher.verify("CampusPass#2026", "$pbkdf2-sha256$100$AAAA$BBBB"));
    assertFalse(hasher.verify(null, sampleHash));
    assertFalse(hasher.verify("CampusPass#2026", "malformed"));
    assertThrows(IllegalArgumentException.class, () -> new PasswordHasher(10_000));
  }

  @Test
  void tokenCryptoEnforcesHmacSecretAndContextBinding() {
    String tokenA = TokenCrypto.generateOpaqueSessionToken();
    String tokenB = TokenCrypto.generateOpaqueSessionToken();
    assertNotEquals(tokenA, tokenB);
    assertTrue(tokenA.length() >= 42);

    String digest = TokenCrypto.sha256Hex(tokenA);
    assertEquals(64, digest.length());
    assertNotEquals(tokenA, digest);

    String otp = TokenCrypto.generateSixDigitOtp();
    assertTrue(otp.matches("^\\d{6}$"));

    byte[] key = new byte[32];
    new SecureRandom().nextBytes(key);
    byte[] wrongKey = new byte[32];
    new SecureRandom().nextBytes(wrongKey);
    Instant expiresAt = Instant.parse("2026-12-08T12:10:00Z");

    assertThrows(IllegalStateException.class, () ->
        TokenCrypto.hashChallengeCode(null, 42L, "email_verification", expiresAt, otp));
    assertThrows(IllegalStateException.class, () ->
        TokenCrypto.hashChallengeCode(new byte[16], 42L, "email_verification", expiresAt, otp));

    String challengeMac = TokenCrypto.hashChallengeCode(key, 42L, "email_verification", expiresAt, otp);
    assertTrue(challengeMac.startsWith("$hmac-sha256$v1$"));
    assertFalse(challengeMac.contains(otp));

    assertTrue(TokenCrypto.verifyChallengeCode(key, 42L, "email_verification", expiresAt, otp, challengeMac));
    assertFalse(TokenCrypto.verifyChallengeCode(wrongKey, 42L, "email_verification", expiresAt, otp, challengeMac));
    assertFalse(TokenCrypto.verifyChallengeCode(key, 99L, "email_verification", expiresAt, otp, challengeMac));
    assertFalse(TokenCrypto.verifyChallengeCode(key, 42L, "password_reset", expiresAt, otp, challengeMac));
    assertFalse(TokenCrypto.verifyChallengeCode(key, 42L, "email_verification", expiresAt.plusSeconds(1), otp, challengeMac));
    assertFalse(TokenCrypto.verifyChallengeCode(key, 42L, "email_verification", expiresAt, "000000", challengeMac));

    // Legacy unkeyed salt:sha256 formats must be strictly rejected
    assertFalse(TokenCrypto.verifyChallengeCode(key, 42L, "email_verification", expiresAt, otp, "abcdef123456:0123456789abcdef"));
  }

  @Test
  void authValidatorEnforcesCampusRulesStrictly() {
    assertEquals("satkar.cs@chitkara.edu.in", AuthValidator.normalizeEmail("  Satkar.CS@Chitkara.EDU.IN "));
    assertThrows(ApiException.class, () -> AuthValidator.normalizeEmail("student@gmail.com"));
    assertThrows(ApiException.class, () -> AuthValidator.normalizeEmail(""));

    assertEquals("Aarav Sharma", AuthValidator.validateFullName("  Aarav   Sharma ", true));
    assertThrows(ApiException.class, () -> AuthValidator.validateFullName("Campus Admin", true));
    assertThrows(ApiException.class, () -> AuthValidator.validateFullName("admin", true));

    assertEquals("2110990696", AuthValidator.validateStudentId(" 2110990696 "));
    assertThrows(ApiException.class, () -> AuthValidator.validateStudentId("CS-101"));
    assertThrows(ApiException.class, () -> AuthValidator.validateStudentId("123"));

    assertThrows(ApiException.class, () -> AuthValidator.validateNewPassword("   short "));
    assertThrows(ApiException.class, () -> AuthValidator.validateNewPassword("        "));
    assertEquals("StrongPass123", AuthValidator.validateNewPassword("StrongPass123"));

    assertEquals("654321", AuthValidator.validateOtp(" 654321 "));
    assertThrows(ApiException.class, () -> AuthValidator.validateOtp("12345"));
    assertThrows(ApiException.class, () -> AuthValidator.validateOtp("12345a"));
  }
}
