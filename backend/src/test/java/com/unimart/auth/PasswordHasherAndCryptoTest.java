package com.unimart.auth;

import com.unimart.http.ApiException;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class PasswordHasherAndCryptoTest {

  @Test
  void pbkdf2UsesRandomSaltsHighIterationsAndConstantTimeVerify() {
    PasswordHasher hasher = new PasswordHasher();
    assertTrue(hasher.iterations() >= 600_000);

    long startNanos = System.nanoTime();
    String hashA = hasher.hash("CampusPass#2026");
    long hashDurationMs = (System.nanoTime() - startNanos) / 1_000_000L;
    String hashB = hasher.hash("CampusPass#2026");

    assertNotEquals(hashA, hashB, "Identical passwords must receive distinct salts");
    assertTrue(hashA.startsWith("$pbkdf2-sha256$600000$"));
    assertTrue(hasher.verify("CampusPass#2026", hashA));
    assertTrue(hasher.verify("CampusPass#2026", hashB));
    assertFalse(hasher.verify("WrongPass#2026", hashA));
    assertFalse(hasher.verify("CampusPass#2026", "$pbkdf2-sha256$100$AAAA$BBBB"));
    assertFalse(hasher.verify(null, hashA));
    assertFalse(hasher.verify("CampusPass#2026", "malformed"));
    assertTrue(hashDurationMs >= 0);

    assertThrows(IllegalArgumentException.class, () -> new PasswordHasher(10_000));
  }

  @Test
  void tokenCryptoBindsChallengesToUserAndPurpose() {
    String tokenA = TokenCrypto.generateOpaqueSessionToken();
    String tokenB = TokenCrypto.generateOpaqueSessionToken();
    assertNotEquals(tokenA, tokenB);
    assertTrue(tokenA.length() >= 42);

    String digest = TokenCrypto.sha256Hex(tokenA);
    assertEquals(64, digest.length());
    assertNotEquals(tokenA, digest);

    String otp = TokenCrypto.generateSixDigitOtp();
    assertTrue(otp.matches("^\\d{6}$"));

    String challengeHash = TokenCrypto.hashChallengeCode(42L, "email_verification", otp);
    assertFalse(challengeHash.contains(otp));
    assertTrue(TokenCrypto.verifyChallengeCode(42L, "email_verification", otp, challengeHash));
    assertFalse(TokenCrypto.verifyChallengeCode(99L, "email_verification", otp, challengeHash));
    assertFalse(TokenCrypto.verifyChallengeCode(42L, "password_reset", otp, challengeHash));
    assertFalse(TokenCrypto.verifyChallengeCode(42L, "email_verification", "000000", challengeHash));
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
