package com.unimart.auth;

import com.unimart.config.AuthSettings;
import com.unimart.dao.ChallengeDao;
import com.unimart.dao.SessionDao;
import com.unimart.dao.UserDao;
import com.unimart.http.ApiException;
import com.unimart.model.AuthSession;
import com.unimart.model.AuthUser;
import com.unimart.model.ChallengePurpose;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Objects;
import java.util.Optional;

/**
 * Core authentication service coordinating validation, PBKDF2 hashing,
 * opaque MySQL-backed sessions, HMAC-SHA256 verification/recovery challenges,
 * stale unverified reservation reclamation, and rate limiting.
 */
public class AuthService {
  public static final Duration CHALLENGE_TTL = Duration.ofMinutes(10);
  public static final Duration RESEND_COOLDOWN = Duration.ofSeconds(60);
  public static final Duration DEFAULT_UNVERIFIED_RECLAIM_WINDOW = Duration.ofMinutes(15);
  public static final int MAX_CHALLENGE_ATTEMPTS = 5;

  public record RegisterOutcome(
      AuthUser user,
      boolean verificationRequired,
      boolean verificationEmailSent,
      String deliveryStatus,
      String message
  ) {}

  public record LoginOutcome(
      AuthUser user,
      String rawSessionToken,
      Long cookieMaxAgeSeconds
  ) {}

  private final AuthSettings settings;
  private final UserDao userDao;
  private final SessionDao sessionDao;
  private final ChallengeDao challengeDao;
  private final PasswordHasher passwordHasher;
  private final EmailSender emailSender;
  private final GoogleTokenVerifier googleVerifier;
  private final RateLimiter rateLimiter;
  private final Clock clock;
  private final Duration unverifiedReclaimWindow;

  public AuthService(
      AuthSettings settings,
      UserDao userDao,
      SessionDao sessionDao,
      ChallengeDao challengeDao,
      PasswordHasher passwordHasher,
      EmailSender emailSender,
      GoogleTokenVerifier googleVerifier,
      RateLimiter rateLimiter,
      Clock clock
  ) {
    this(
        settings,
        userDao,
        sessionDao,
        challengeDao,
        passwordHasher,
        emailSender,
        googleVerifier,
        rateLimiter,
        clock,
        DEFAULT_UNVERIFIED_RECLAIM_WINDOW
    );
  }

  public AuthService(
      AuthSettings settings,
      UserDao userDao,
      SessionDao sessionDao,
      ChallengeDao challengeDao,
      PasswordHasher passwordHasher,
      EmailSender emailSender,
      GoogleTokenVerifier googleVerifier,
      RateLimiter rateLimiter,
      Clock clock,
      Duration unverifiedReclaimWindow
  ) {
    this.settings = Objects.requireNonNull(settings);
    this.userDao = Objects.requireNonNull(userDao);
    this.sessionDao = Objects.requireNonNull(sessionDao);
    this.challengeDao = Objects.requireNonNull(challengeDao);
    this.passwordHasher = Objects.requireNonNull(passwordHasher);
    this.emailSender = Objects.requireNonNull(emailSender);
    this.googleVerifier = Objects.requireNonNull(googleVerifier);
    this.rateLimiter = Objects.requireNonNull(rateLimiter);
    this.clock = Objects.requireNonNull(clock);
    this.unverifiedReclaimWindow = Objects.requireNonNull(unverifiedReclaimWindow);
  }

  public AuthSettings settings() {
    return settings;
  }

  public boolean isChallengeSecretConfigured() {
    return settings.hasChallengeSecret();
  }

  public boolean isEmailDeliveryConfigured() {
    return emailSender.isConfigured() && settings.hasChallengeSecret();
  }

  public boolean isGoogleAuthConfigured() {
    return googleVerifier.isConfigured();
  }

  public RegisterOutcome registerStudent(
      String rawName,
      String rawEmail,
      String rawStudentId,
      String rawDepartment,
      String rawPassword,
      String clientIp
  ) {
    rateLimiter.checkAndConsume(
        "reg:ip:" + clientIp,
        10,
        Duration.ofMinutes(15),
        "Too many registration attempts from this address. Please wait before trying again."
    );

    String name = AuthValidator.validateFullName(rawName, true);
    String email = AuthValidator.normalizeEmail(rawEmail);
    String studentId = AuthValidator.validateStudentId(rawStudentId);
    String department = AuthValidator.normalizeOptionalDepartment(rawDepartment);
    String password = AuthValidator.validateNewPassword(rawPassword);

    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    String passwordHash = passwordHasher.hash(password);
    AuthUser created = userDao.insertStudentWithSafeUnverifiedPolicy(
        name,
        email,
        studentId,
        department,
        passwordHash,
        now,
        unverifiedReclaimWindow
    );

    if (!settings.hasChallengeSecret() || !emailSender.isConfigured()) {
      String reason = !settings.hasChallengeSecret()
          ? "challenge secret configuration (AUTH_CHALLENGE_SECRET) is missing"
          : "SMTP email delivery is not configured";
      return new RegisterOutcome(
          created,
          true,
          false,
          "unconfigured",
          "Account created, but verification code delivery is unavailable because " + reason + " on this server."
      );
    }

    byte[] hmacKey = settings.challengeHmacKeyCopy();
    String otp = TokenCrypto.generateSixDigitOtp();
    challengeDao.issueChallenge(
        created.id(),
        ChallengePurpose.EMAIL_VERIFICATION,
        otp,
        hmacKey,
        now,
        CHALLENGE_TTL,
        RESEND_COOLDOWN,
        MAX_CHALLENGE_ATTEMPTS
    );
    try {
      emailSender.sendVerificationCode(created.email(), created.name(), otp);
    } catch (ApiException ex) {
      return new RegisterOutcome(
          created,
          true,
          false,
          "failed",
          "Account registered, but the verification email could not be delivered right now. Please try Resend verification code."
      );
    }

    return new RegisterOutcome(
        created,
        true,
        true,
        "sent",
        "Account registered. Enter the 6-digit verification code sent to " + created.email() + " to activate login."
    );
  }

  public Optional<LoginOutcome> verifyEmail(String rawEmail, String rawOtp, boolean rememberMe, String clientIp) {
    byte[] hmacKey = requireChallengeSecretBytes();

    rateLimiter.checkAndConsume(
        "verify:ip:" + clientIp,
        20,
        Duration.ofMinutes(15),
        "Too many verification attempts. Please wait before retrying."
    );

    String email = AuthValidator.normalizeEmail(rawEmail);
    String otp = AuthValidator.validateOtp(rawOtp);

    rateLimiter.checkAndConsume(
        "verify:acct:" + clientIp + ":" + email,
        10,
        Duration.ofMinutes(15),
        "Too many verification attempts for this account. Please request a new code."
    );

    AuthUser existing = userDao.findByEmail(email)
        .orElseThrow(() -> ApiException.badRequest("INVALID_CHALLENGE", "Invalid or expired verification code."));

    if (!existing.isActive()) {
      throw ApiException.forbidden("ACCOUNT_SUSPENDED", "This account has been suspended. Contact Campus Admin.");
    }
    if (existing.isEmailVerified()) {
      return Optional.empty();
    }

    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    ChallengeDao.ConsumeResult result = challengeDao.verifyAndConsume(
        existing.id(),
        ChallengePurpose.EMAIL_VERIFICATION,
        otp,
        hmacKey,
        now,
        conn -> userDao.markEmailVerified(conn, existing.id(), now)
    );

    handleChallengeConsumeFailure(result, "verification");

    AuthUser verifiedUser = userDao.findById(existing.id()).orElse(existing);
    return Optional.of(issueSessionForUser(verifiedUser, rememberMe, now));
  }

  public void resendVerification(String rawEmail, String clientIp) {
    byte[] hmacKey = requireChallengeSecretBytes();
    if (!emailSender.isConfigured()) {
      throw ApiException.serviceUnavailable(
          "EMAIL_DELIVERY_UNCONFIGURED",
          "Verification email delivery is not configured on this server (SMTP settings missing)."
      );
    }

    rateLimiter.checkAndConsume(
        "resend:ip:" + clientIp,
        10,
        Duration.ofMinutes(15),
        "Too many verification code requests. Please wait before retrying."
    );

    String email = AuthValidator.normalizeEmail(rawEmail);
    rateLimiter.checkAndConsume(
        "resend:email:" + email,
        5,
        Duration.ofMinutes(30),
        "Too many verification codes requested for this email. Please wait before retrying."
    );

    Optional<AuthUser> maybeUser = userDao.findByEmail(email);
    if (maybeUser.isEmpty()) {
      return;
    }
    AuthUser user = maybeUser.get();
    if (!user.isActive() || user.isEmailVerified()) {
      return;
    }

    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    String otp = TokenCrypto.generateSixDigitOtp();
    ChallengeDao.IssueResult issue = challengeDao.issueChallenge(
        user.id(),
        ChallengePurpose.EMAIL_VERIFICATION,
        otp,
        hmacKey,
        now,
        CHALLENGE_TTL,
        RESEND_COOLDOWN,
        MAX_CHALLENGE_ATTEMPTS
    );
    if (issue.status() == ChallengeDao.IssueStatus.COOLDOWN_ACTIVE) {
      throw ApiException.tooManyRequests(
          "Please wait " + issue.cooldownRemainingSeconds() + " seconds before requesting another verification code.",
          issue.cooldownRemainingSeconds()
      );
    }

    emailSender.sendVerificationCode(user.email(), user.name(), otp);
  }

  public LoginOutcome login(String rawEmail, String rawPassword, boolean rememberMe, String clientIp) {
    Duration loginWindow = Duration.ofMinutes(5);
    // Generous request-volume ceiling per shared campus IP; separate from failed-attempt tracking
    rateLimiter.checkAndConsume(
        "login:ip:req:" + clientIp,
        120,
        loginWindow,
        "Too many sign-in requests from this network address. Please wait before trying again."
    );

    String ipFailKey = "login:ip:fail:" + clientIp;
    rateLimiter.checkNotExceeded(
        ipFailKey,
        25,
        loginWindow,
        "Too many failed login attempts from this network address. Please wait before trying again."
    );

    String email = AuthValidator.normalizeEmail(rawEmail);
    String password = AuthValidator.validateLoginPassword(rawPassword);

    String accountKey = "login:acct:" + clientIp + ":" + email;
    rateLimiter.checkNotExceeded(
        accountKey,
        8,
        loginWindow,
        "Too many failed sign-in attempts for this account. Please wait a few minutes and try again."
    );

    Optional<UserDao.UserWithCredentials> maybeRecord = userDao.findWithCredentialsByEmail(email);
    if (maybeRecord.isEmpty()) {
      passwordHasher.performDummyVerify(password);
      rateLimiter.recordAttempt(ipFailKey, loginWindow);
      rateLimiter.recordAttempt(accountKey, loginWindow);
      throw ApiException.unauthorized("INVALID_CREDENTIALS", "Invalid email or password.");
    }

    UserDao.UserWithCredentials record = maybeRecord.get();
    if (record.passwordHash() == null || !passwordHasher.verify(password, record.passwordHash())) {
      rateLimiter.recordAttempt(ipFailKey, loginWindow);
      rateLimiter.recordAttempt(accountKey, loginWindow);
      throw ApiException.unauthorized("INVALID_CREDENTIALS", "Invalid email or password.");
    }

    AuthUser user = record.user();
    if (!user.isActive()) {
      throw ApiException.forbidden(
          "ACCOUNT_SUSPENDED",
          "This account has been suspended. Please contact Campus Admin."
      );
    }
    if (!user.isEmailVerified()) {
      throw ApiException.forbidden(
          "EMAIL_NOT_VERIFIED",
          "Verify your Chitkara email address before signing in."
      );
    }

    // Reset only this account's failed-attempt counter; do not clear IP-wide failure history
    rateLimiter.reset(accountKey);
    return issueSessionForUser(user, rememberMe, clock.instant());
  }

  public Optional<AuthSession> resolveActiveSession(String rawSessionToken) {
    if (rawSessionToken == null || rawSessionToken.isBlank()) {
      return Optional.empty();
    }
    String tokenHash = TokenCrypto.sha256Hex(rawSessionToken.trim());
    Instant now = clock.instant();
    Optional<AuthSession> active = sessionDao.findActiveSession(tokenHash, now);
    if (active.isEmpty()) {
      return Optional.empty();
    }
    AuthUser user = active.get().user();
    if (!user.isActive() || !user.isEmailVerified()) {
      sessionDao.revokeSessionByTokenHash(tokenHash, now);
      return Optional.empty();
    }
    return active;
  }

  public void logout(String rawSessionToken) {
    if (rawSessionToken == null || rawSessionToken.isBlank()) {
      return;
    }
    String tokenHash = TokenCrypto.sha256Hex(rawSessionToken.trim());
    sessionDao.revokeSessionByTokenHash(tokenHash, clock.instant());
  }

  public void requestPasswordReset(String rawEmail, String clientIp) {
    byte[] hmacKey = requireChallengeSecretBytes();
    if (!emailSender.isConfigured()) {
      throw ApiException.serviceUnavailable(
          "EMAIL_DELIVERY_UNCONFIGURED",
          "Password recovery email delivery is not configured on this server (SMTP settings missing)."
      );
    }

    rateLimiter.checkAndConsume(
        "forgot:ip:" + clientIp,
        10,
        Duration.ofMinutes(15),
        "Too many password reset requests. Please wait before trying again."
    );

    String email = AuthValidator.normalizeEmail(rawEmail);
    rateLimiter.checkAndConsume(
        "forgot:email:" + email,
        5,
        Duration.ofMinutes(15),
        "Too many password reset requests for this email. Please wait before trying again."
    );

    Optional<AuthUser> maybeUser = userDao.findByEmail(email);
    if (maybeUser.isEmpty()) {
      return;
    }
    AuthUser user = maybeUser.get();
    if (!user.isActive() || !user.isEmailVerified()) {
      return;
    }

    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    String otp = TokenCrypto.generateSixDigitOtp();
    ChallengeDao.IssueResult issue = challengeDao.issueChallenge(
        user.id(),
        ChallengePurpose.PASSWORD_RESET,
        otp,
        hmacKey,
        now,
        CHALLENGE_TTL,
        RESEND_COOLDOWN,
        MAX_CHALLENGE_ATTEMPTS
    );
    if (issue.status() == ChallengeDao.IssueStatus.COOLDOWN_ACTIVE) {
      throw ApiException.tooManyRequests(
          "Please wait " + issue.cooldownRemainingSeconds() + " seconds before requesting another reset code.",
          issue.cooldownRemainingSeconds()
      );
    }

    emailSender.sendPasswordResetCode(user.email(), user.name(), otp);
  }

  public void resetPassword(String rawEmail, String rawOtp, String rawNewPassword, String clientIp) {
    byte[] hmacKey = requireChallengeSecretBytes();

    rateLimiter.checkAndConsume(
        "reset:ip:" + clientIp,
        15,
        Duration.ofMinutes(15),
        "Too many password reset attempts. Please wait before trying again."
    );

    String email = AuthValidator.normalizeEmail(rawEmail);
    String otp = AuthValidator.validateOtp(rawOtp);
    String newPassword = AuthValidator.validateNewPassword(rawNewPassword);

    rateLimiter.checkAndConsume(
        "reset:acct:" + clientIp + ":" + email,
        10,
        Duration.ofMinutes(15),
        "Too many password reset attempts for this account. Please request a new code."
    );

    AuthUser user = userDao.findByEmail(email)
        .orElseThrow(() -> ApiException.badRequest("INVALID_CHALLENGE", "Invalid or expired password reset code."));

    if (!user.isActive() || !user.isEmailVerified()) {
      throw ApiException.badRequest("INVALID_CHALLENGE", "Invalid or expired password reset code.");
    }

    String newPasswordHash = passwordHasher.hash(newPassword);
    Instant now = clock.instant().truncatedTo(ChronoUnit.SECONDS);
    ChallengeDao.ConsumeResult result = challengeDao.verifyAndConsume(
        user.id(),
        ChallengePurpose.PASSWORD_RESET,
        otp,
        hmacKey,
        now,
        conn -> {
          userDao.updatePasswordHash(conn, user.id(), newPasswordHash);
          sessionDao.revokeAllSessionsForUser(conn, user.id(), now);
        }
    );

    handleChallengeConsumeFailure(result, "password reset");
  }

  public LoginOutcome authenticateWithGoogle(String idToken, boolean rememberMe, String clientIp) {
    if (!googleVerifier.isConfigured()) {
      throw ApiException.notImplemented(
          "GOOGLE_AUTH_UNCONFIGURED",
          "Google Sign-In is disabled on this server until GOOGLE_CLIENT_ID and backend token verification are configured."
      );
    }
    rateLimiter.checkAndConsume(
        "google:ip:" + clientIp,
        15,
        Duration.ofMinutes(15),
        "Too many Google Sign-In attempts. Please wait before trying again."
    );
    GoogleTokenVerifier.VerifiedGoogleProfile profile = googleVerifier.verifyIdToken(idToken);
    AuthUser user = userDao.findByEmail(profile.email())
        .orElseThrow(() -> ApiException.forbidden(
            "ACCOUNT_NOT_REGISTERED",
            "Register a UniMart student account with your Chitkara email before using Google Sign-In."
        ));
    if (!user.isActive()) {
      throw ApiException.forbidden("ACCOUNT_SUSPENDED", "This account has been suspended.");
    }
    Instant now = clock.instant();
    if (!user.isEmailVerified()) {
      userDao.markEmailVerifiedByEmail(user.email(), now);
      user = userDao.findById(user.id()).orElse(user);
    }
    return issueSessionForUser(user, rememberMe, now);
  }

  private byte[] requireChallengeSecretBytes() {
    if (!settings.hasChallengeSecret()) {
      throw ApiException.serviceUnavailable(
          "CHALLENGE_CONFIG_UNAVAILABLE",
          "Verification challenges are disabled because AUTH_CHALLENGE_SECRET is not configured on this server."
      );
    }
    return settings.challengeHmacKeyCopy();
  }

  private LoginOutcome issueSessionForUser(AuthUser user, boolean rememberMe, Instant now) {
    String rawToken = TokenCrypto.generateOpaqueSessionToken();
    String tokenHash = TokenCrypto.sha256Hex(rawToken);
    Duration ttl = rememberMe ? settings.rememberSessionTtl() : settings.defaultSessionTtl();
    Instant expiresAt = now.plus(ttl);
    sessionDao.createSession(user.id(), tokenHash, rememberMe, now, expiresAt);
    Long cookieMaxAge = rememberMe ? ttl.toSeconds() : null;
    return new LoginOutcome(user, rawToken, cookieMaxAge);
  }

  private static void handleChallengeConsumeFailure(ChallengeDao.ConsumeResult result, String label) {
    switch (result.status()) {
      case CONSUMED -> {}
      case NOT_FOUND -> throw ApiException.badRequest(
          "CHALLENGE_NOT_FOUND",
          "No active " + label + " code was found. Please request a new code."
      );
      case EXPIRED -> throw ApiException.badRequest(
          "CHALLENGE_EXPIRED",
          "This " + label + " code has expired. Please request a new code."
      );
      case TOO_MANY_ATTEMPTS -> throw ApiException.tooManyRequests(
          "Maximum attempts exceeded for this " + label + " code. Please request a new code.",
          60
      );
      case INVALID_CODE -> throw ApiException.badRequest(
          "INVALID_OTP",
          "Incorrect code. " + result.remainingAttempts() + " attempt(s) remaining."
      );
    }
  }
}
