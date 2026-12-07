# UNIMART — M3 Authentication & Shared Identity Architecture

This document explains UniMart's genuine Java + MySQL authentication architecture introduced in **M3**, how it separates **Backend Mode** from **Demo Mode**, and where upcoming **M4–M6** boundaries begin.

---

## 1. Security Model & Core Guarantees

1. **Authoritative Server Identity (`BIGINT` MySQL IDs)**:
   - Public registration (`POST /api/auth/register`) always sets `role = 'student'`, ignoring any client-supplied role.
   - Server generates authoritative `users.id` (`BIGINT AUTO_INCREMENT`).
   - Protected routes (`/api/auth/me`, `/api/admin/status`) look up live `users.role`, `users.account_status`, and `users.email_verified_at` in MySQL on every request.
2. **Password Hashing (`PasswordHasher.java`)**:
   - `PBKDF2WithHmacSHA256`, `600,000` iterations, `16`-byte `SecureRandom` per-user salt, `256`-bit output, serialized as `$pbkdf2-sha256$<iterations>$<b64salt>$<b64hash>`.
   - Verified in constant time using `MessageDigest.isEqual`.
   - Unknown email lookups execute a dummy PBKDF2 verify to reduce login response timing differences.
3. **Opaque Server-Side Sessions (`SessionDao.java` & `JsonUtil.java`)**:
   - `32`-byte cryptographically random token sent strictly in an `HttpOnly; SameSite=Lax; Path=/` cookie (`AUTH_COOKIE_NAME=unimart_session`, with `; Secure` configurable via `AUTH_COOKIE_SECURE=true`).
   - MySQL `sessions.token_hash` stores only the lowercase 64-char SHA-256 hex digest (`TokenCrypto.sha256Hex`).
   - `rememberMe=false`: omits `Max-Age` (browser session cookie) and expires server-side after `24` hours (`AUTH_DEFAULT_SESSION_HOURS`).
   - `rememberMe=true`: sets `Max-Age=2592000` and expires server-side after `30` days (`AUTH_REMEMBER_SESSION_DAYS`).
4. **Email Verification & Password Recovery Challenges (`ChallengeDao.java`)**:
   - 6-digit `SecureRandom` OTPs stored in `auth_challenges` as salted SHA-256 digests (`saltHex:sha256Hex`) bound to `(userId, purpose)`.
   - `10`-minute expiration, `60`-second resend cooldown, max `5` failed verification attempts per challenge, automatic invalidation of prior challenges on resend, and transactional `SELECT ... FOR UPDATE` single-use consumption.
   - Password reset updates `users.password_hash` and revokes **all** active sessions for that account inside the same MySQL transaction.
5. **CSRF, Transport Hygiene & Rate Limiting (`CsrfGuard.java`, `RateLimiter.java`)**:
   - Unsafe methods (`POST`/`PUT`/`PATCH`/`DELETE`) check `Origin`/`Referer` against `AUTH_ALLOWED_ORIGINS` and require `Content-Type: application/json` or `X-Requested-With: UniMart`.
   - Bounded fixed-window IP and IP+account rate limiting returns HTTP `429` with `Retry-After`.
   - All `/api/auth/*` and `/api/admin/*` responses set `Cache-Control: no-store`, `Pragma: no-cache`, and `X-Content-Type-Options: nosniff`.

---

## 2. Backend Mode vs Demo Mode

| Aspect | Ordinary Build (`npm run build` / `npm run dev`) | Demo Mode (`npx vite build --mode demo` / `VITE_DEMO_MODE=true`) |
| :--- | :--- | :--- |
| **Authentication Source** | Java `/api/auth/*` + MySQL `users` & `sessions` | Simulated `mockUsers.js` + `localStorage` |
| **`?as=` & Demo Quick-Fill** | Disabled (`404`/ignored) | Enabled (`?as=admin\|satkar\|priya`) |
| **Seeded Password Fallback** | Completely disabled | Enabled for offline UI showcase |
| **Session Storage in Browser** | Zero tokens/roles in `localStorage` (`HttpOnly` cookie only) | Simulated `unimart_active_session_user_v1` |
| **Cross-Tab Sync** | `BroadcastChannel` + ping triggers server `/api/auth/session` check | `localStorage` storage listener |
| **Google OAuth & SMTP** | Honest unconfigured `501`/`503` until server env configured | Simulated demo OTP preview & client Google demo flow |

---

## 3. Configuration & Environment Status Honest Disclosure

- **Email Delivery (`SMTP_*`)**: By default (`SMTP_HOST` and `SMTP_FROM` unset), live outbound emails are not sent. `/api/auth/register` creates the MySQL account cleanly (`email_verified_at = NULL`, without auto-logging in or returning any fake OTP in HTTP responses), and `/api/auth/email/resend` / `/api/auth/password/forgot` return `503 EMAIL_DELIVERY_UNCONFIGURED`. Automated integration & browser suites test full OTP verification and password reset using an isolated test-only `RecordingEmailSender` (`backend/src/test/`). Configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, and `SMTP_FROM` in `backend/.env` to enable live SMTP delivery.
- **Google Sign-In (`GOOGLE_CLIENT_ID`)**: Disabled cleanly (`501 GOOGLE_AUTH_UNCONFIGURED`) unless `GOOGLE_CLIENT_ID` is configured on the Java backend so unverified client tokens can never forge backend sessions.

---

## 4. Remaining M4–M6 Integration Scope

- **M4 (Marketplace Persistence)**: Listings (`listings`, `listing_photos`, `listing_pending_edits`), wishlists, cart/meetup records, and `/admin` moderation actions still run on browser-local `localStorage` (`listingsApi.js`, `wishlistApi.js`). Backend-mode student IDs are prefixed (`backend_<id>`) so real MySQL students never inherit seeded demo listing ownership (`isUserListingOwner`).
- **M5–M6 (Messaging)**: `ChatContext.jsx` remains browser-local (`unimart_chat_conversations_v6_backend_<id>`) until persistent MySQL conversations/messages and polling are added.
