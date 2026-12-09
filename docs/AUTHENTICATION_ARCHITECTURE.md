# UNIMART — M3 / M3.1 Authentication & Shared Identity Architecture

This document explains UniMart's genuine Java + MySQL authentication architecture (**M3** + **M3.1 security hardening**), how it separates **Backend Mode** from **Demo Mode**, local development account provisioning, and remaining **M4–M6** boundaries.

---

## 1. Security Model & Core Guarantees

1. **Authoritative Server Identity (`BIGINT` MySQL IDs)**:
   - Public registration (`POST /api/auth/register`) always assigns `role = 'student'`, ignoring any client-supplied role.
   - Server generates authoritative `users.id` (`BIGINT AUTO_INCREMENT`).
   - Protected routes (`/api/auth/me`, `/api/admin/status`) look up live `users.role`, `users.account_status`, and `users.email_verified_at` in MySQL on every request.
2. **Password Hashing (`PasswordHasher.java`)**:
   - `PBKDF2WithHmacSHA256`, `600,000` iterations, `16`-byte `SecureRandom` per-user salt, `256`-bit output, encoded as `$pbkdf2-sha256$<iterations>$<b64salt>$<b64hash>`.
   - Constant-time comparison using `MessageDigest.isEqual`; unknown-email login attempts execute a dummy PBKDF2 verify (`performDummyVerify`) to equalize response timing.
   - Rate limiting executes **before** PBKDF2 hashing so throttled `429` requests short-circuit without triggering repeated expensive key derivations.
   - Local Windows/JDK 26 (`--release 21`) benchmark across 5 runs (after warmup) measured median **154 ms** for `hash()` and **157 ms** for `verify()`.
3. **Opaque Server-Side Sessions & Cookie Policy (`SessionDao.java`, `AuthSettings.java`, `JsonUtil.java`)**:
   - `32`-byte cryptographically random token sent strictly in an `HttpOnly; SameSite=Lax; Path=/` cookie (`AUTH_COOKIE_NAME=unimart_session`).
   - Production HTTPS (`https://...`) or non-loopback `AUTH_ALLOWED_ORIGINS` strictly require `AUTH_COOKIE_SECURE=true` (enforced at `AuthSettings` startup so `; Secure` is emitted); local loopback HTTP (`127.0.0.1` / `localhost`) allows `AUTH_COOKIE_SECURE=false` for local development launchers.
   - MySQL `sessions.token_hash` stores only the lowercase 64-char SHA-256 hex digest (`TokenCrypto.sha256Hex`).
   - `rememberMe=false`: browser session cookie (`Max-Age` omitted) backed by `24`-hour server DB expiry (`AUTH_DEFAULT_SESSION_HOURS`).
   - `rememberMe=true`: persistent cookie (`Max-Age=2592000`) backed by `30`-day server DB expiry (`AUTH_REMEMBER_SESSION_DAYS`).
   - Logout sets `Max-Age=0` and marks `sessions.revoked_at` in MySQL; replaying a revoked token returns `401 Unauthorized`.
4. **HMAC-SHA256 OTP Challenges (`TokenCrypto.java`, `ChallengeDao.java`)**:
   - 6-digit `SecureRandom` OTPs are protected using **HMAC-SHA256 (`HmacSHA256`)** keyed with `AUTH_CHALLENGE_SECRET` (Base64-encoded random key material, minimum `32` bytes / `256` bits).
   - Digests are stored in `auth_challenges.code_hash` as `$hmac-sha256$v1$<32-hex-nonce>$<64-hex-mac>`, binding the HMAC over `"unimart:otp:v1:" + nonceHex + ":" + userId + ":" + purpose + ":" + expiresAtEpochSeconds + ":" + rawCode` and verified using `MessageDigest.isEqual`.
   - Never falls back to unkeyed hashing when `AUTH_CHALLENGE_SECRET` is absent: missing secret safely disables challenge issuance/verification (`503 CHALLENGE_CONFIG_UNAVAILABLE`).
   - Legacy non-`$hmac-sha256$v1$` stored digests are strictly rejected by `TokenCrypto.verifyChallengeCode` and can be invalidated non-destructively using [invalidate_legacy_challenges.sql](../database/maintenance/invalidate_legacy_challenges.sql) without rewriting `V001`/`V002`.
   - Enforces `10`-minute expiration, `60`-second resend cooldown, max `5` failed attempts per challenge, automatic invalidation on resend, and transactional `SELECT ... FOR UPDATE` single-use consumption.
   - Password reset updates `users.password_hash` and revokes **all** active sessions for that account atomically.
5. **Unverified Registration Lifecycle (`UserDao.java`, `AuthService.java`)**:
   - Verified accounts (`email_verified_at IS NOT NULL`) are **never** overwritten (`409 Conflict`).
   - Unverified accounts cannot log in (`403 EMAIL_NOT_VERIFIED`).
   - Within the active `15`-minute verification window (or while an unexpired challenge is active), duplicate registration on the same email or `student_id` returns `409 Conflict`. Once stale (`>= 15` minutes old with no active challenge), re-registering safely reclaims the expired unverified reservation inside a `FOR UPDATE` transaction without requiring manual DB cleanup.
6. **CSRF & Request Hygiene Policy (`CsrfGuard.java`)**:
   - Reusable via `CsrfGuard.verifyJsonMutation` / `CsrfGuard.verifyActionMutation` for M3, M4, and M5+ handlers.
   - If `Origin` is present: rejects `"null"` and any origin absent from `AUTH_ALLOWED_ORIGINS` (`403 CSRF_ORIGIN_REJECTED`).
   - Else if `Referer` is present: extracts `scheme://host[:port]` and rejects unauthorized origins (`403 CSRF_REFERER_REJECTED`).
   - All unsafe methods (`POST`/`PUT`/`PATCH`/`DELETE`) enforce `X-Requested-With: UniMart` (`403 CSRF_HEADER_REQUIRED`), preventing cross-site HTML `<form>` or simple CORS submissions even when privacy settings omit `Origin`/`Referer`.
   - JSON mutation endpoints require `Content-Type: application/json` (`415`), valid JSON (`400`), and bounded payloads (`16 KB` / `413`).

---

## 2. Backend Mode vs Demo Mode

| Aspect | Ordinary Build (`npm run build` / `npm run dev`) | Demo Mode (`npx vite build --mode demo` / `VITE_DEMO_MODE=true`) |
| :--- | :--- | :--- |
| **Authentication Source** | Java `/api/auth/*` + MySQL `users` & `sessions` | Simulated `mockUsers.js` + `localStorage` |
| **`?as=` & Demo Quick-Fill** | Disabled (`404`/ignored) | Enabled (`?as=admin\|satkar\|priya`) |
| **Session Storage in Browser** | Zero tokens/roles in `localStorage` (`HttpOnly` cookie only) | Simulated `unimart_active_session_user_v1` |
| **Listing, Moderation & Messaging** | Live on Java/MySQL (`V006`) across `/api/listings/*`, `/api/admin/*`, `/api/wishlist/*`, `/api/notifications/*`, and `/api/conversations*` | Full local `localStorage` Sell, Edit, Approve/Reject, Cart, Wishlist & Chat flows |
| **SMTP & Google OAuth** | Honest unconfigured `503`/`501` until server env configured | Simulated demo OTP preview & client Google demo flow |

---

## 3. Optional SMTP & Google Configuration Guide

All variables belong only in gitignored local `backend/.env` or process environment variables (see [backend/.env.example](../backend/.env.example)):

- **Challenge HMAC Secret (Required for OTP verification & password reset):**
  - `AUTH_CHALLENGE_SECRET` = Base64 encoding of `>= 32` cryptographically random bytes.
- **Live Outbound SMTP (Optional — currently unconfigured; endpoints return `503`):**
  - `SMTP_HOST`, `SMTP_PORT` (default `587`), `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_STARTTLS` (`true`/`false`).
- **Server-Verified Google OAuth (Optional — currently unconfigured; `/api/auth/google` returns `501`):**
  - `GOOGLE_CLIENT_ID` (verified server-side against Google `tokeninfo` `aud`, `email_verified=true`, and `@chitkara.edu.in`).

---

## 4. Local Development Account Provisioning (`AdminProvisionCli`)

Use interactive CLI provisioning inside `backend/` so passwords never appear in files, SQL, or shell history (`--password` CLI flags are explicitly rejected):

```powershell
cd backend
$env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"

# 1. Development Administrator
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role admin --email dev.admin@chitkara.edu.in --name "Dev Campus Admin" --student-id ADMIN-001

# 2. Development Student 1 (Seller/Buyer)
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role student --email dev.student1@chitkara.edu.in --name "Dev Student One" --student-id 2110999001

# 3. Development Student 2 (Buyer/Seller)
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role student --email dev.student2@chitkara.edu.in --name "Dev Student Two" --student-id 2110999002
```

Locally provisioned accounts are tagged clearly in CLI output as local development accounts (`local-dev-cli`), distinct from externally SMTP-verified university registrations.

---

## 5. Remaining Limitations Ahead of M5–M6

- **SMTP & Google OAuth**: Remain explicitly configuration-blocked (`503` / `501`) until server credentials are provided.
- **In-Memory Rate Limiter**: `RateLimiter` is bounded in-memory per JVM process (appropriate for single-instance college deployment; resets on server restart).
- **Messaging Persistence (`M5–M7`)**: Marketplace listings, moderation, wishlist, cart reconciliation (`M4.3`, `V005`), and native persistent buyer-seller messaging (`M5–M7`, `V006` — `ChatContext.jsx`, `chatHelpers.js`, `ChatModal.jsx`, `/api/conversations*`) are integrated in Backend Mode using the same `HttpOnly` session cookies and `CsrfGuard` header checks (`SessionService.resolveValidSession`).
