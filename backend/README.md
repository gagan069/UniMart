# UniMart Java Backend Foundation (M2 – M7)

This directory contains the Java 21 HTTP backend, JDBC data access layer, cryptographic authentication core, persistent marketplace listing/photo/wishlist foundation, administrative moderation engine, native persistent buyer-seller messaging APIs, and local admin provisioning CLI for UniMart.

---

## 1. Architecture & Components

- **HTTP Server (`com.sun.net.httpserver.HttpServer`)**: Lightweight embedded JDK HTTP server (`Main.java`) backed by a bounded `ThreadPoolExecutor` (`4..16` threads, queue `128`), exact/parameterized `ApiRouter.java`, `ApiException.java`, and bounded JSON/cookie utilities (`JsonUtil.java`).
- **Database Readiness (`DatabaseManager.java`)**: Verifies MySQL 8.0 connectivity and validates `V001` (`users`, `schema_migrations`), `V002` (`sessions`, `auth_challenges`), `V003` (`listings`, `listing_photos`), `V004` (`listing_pending_edits`, `listing_pending_edit_photos`, `notifications`), `V005` (`wishlist`), `V006` (`conversations`, `messages`, `message_reactions`), and `V007` (`message_reactions` `PRIMARY KEY (message_id, user_id)`) schema metadata via JDBC `DatabaseMetaData` for `GET /api/ready`.
- **Cryptographic Auth (`com.unimart.auth`)**:
  - `PasswordHasher`: `PBKDF2WithHmacSHA256` (`600,000` iterations, 16-byte random salt, constant-time `MessageDigest.isEqual` check + dummy check on missing accounts).
  - `TokenCrypto`: 32-byte `SecureRandom` opaque session tokens stored strictly as SHA-256 hex digests in `sessions.token_hash`; keyed **HMAC-SHA256 (`AUTH_CHALLENGE_SECRET`, >= 32 bytes Base64)** OTP challenge digests bound to nonce, userId, purpose, and expiration (never falling back to unkeyed hashing).
  - `AuthValidator`: Enforces `@chitkara.edu.in` domain, numeric Student ID, reserved-name guards on registration, `8..128` char password strength, and 6-digit OTP format.
  - `CsrfGuard` & `RateLimiter`: Origin/Referer allowlist + `application/json` / `X-Requested-With` custom-header protection on unsafe methods, plus sliding fixed-window HTTP `429` throttling with `Retry-After`.
  - `EmailSender` (`SmtpEmailSender`, `UnavailableEmailSender`) & `GoogleTokenVerifier`: Explicit honest unconfigured behavior (`503 EMAIL_DELIVERY_UNCONFIGURED`, `501 GOOGLE_AUTH_UNCONFIGURED`) unless real SMTP / Google OAuth environment variables are configured. `SmtpEmailSender` enforces `HTTPS` endpoint TLS hostname verification on STARTTLS (`587`) and implicit SSL (`465`), refuses plaintext `AUTH PLAIN`, dot-stuffs message bodies, and isolates post-`250` `QUIT` closes cleanly; `GoogleTokenVerifier` verifies `aud`, `iss`, `exp`, `email_verified=true`, and `@chitkara.edu.in`.
- **Marketplace & Moderation (`com.unimart.marketplace`, `com.unimart.dao`)**:
  - `ListingCatalog`, `ListingValidator`, `ListingLifecyclePolicy`: Canonical 10 categories/subcategories, 5 item conditions (`condition`/`conditions` query aliases normalized uniformly before `COUNT(*)`/`LIMIT`/`OFFSET`), whole-rupee `BigDecimal` checks (`1..100000` sell, `<= 200000` MRP `>` price), meaningful short title validation (`PS5`, `M2`, `3M` allowed; punctuation/digit-only rejected), and explicit moderation/sold/relist transition rules (no admin self-approval).
  - `PhotoStorageService`: Coherent `10 MB` bounded JSON/Base64 transport (`<= 4` photos, `<= 1.5 MB` decoded JPEG/PNG; `<= 350 KB` WebP boundary), header-first `ImageReader` pixel-bomb guard (`<= 8000px`, `<= 25 MP`), RIFF chunk-walk WebP validation, `<= 600px` JPEG thumbnailing, UUID-keyed `UPLOAD_DIR` storage (`listings/`, `thumbs/`, private `pending/`), and compensating file cleanup.
  - `ListingDao`, `ModerationDao`, `NotificationDao`, `WishlistDao`: Transactional JDBC persistence with deterministic `listings -> listing_pending_edits` `FOR UPDATE` locking, stale `409 STALE_REVIEW_VERSION` enforcement, independent live price preservation, `sold` status preservation on proposal approval, soft deletion (`deleted_at`), atomic seller notifications, and persistent saved items (`wishlist`) that mask non-public/removed items from non-owners.
- **Native Messaging (`com.unimart.messaging`, `ConversationDao`, `MessageDao`, `MessagingHandlers`)**:
  - `ConversationDao` & `MessageDao`: Transactional JDBC persistence with deterministic `listings -> conversations` (`FOR UPDATE OF c` row-scoped locking so `markAsRead` does not acquire `listings` locks), `UNIQUE (listing_id, buyer_id, seller_id)` deduplication, monotonic per-conversation `conversation_seq` polling cursors, `(conversation_id, sender_id, client_message_id)` idempotency (`200` replay vs `409` conflict), monotonic participant read-state cursors, server-derived unread totals, and `V007` single-reaction-per-user-per-message atomic upsert (`set`/`add`) & scoped removal (`remove`).
  - `MessagingValidator` & `MessagingService`: Strict `1..1000` char plain-text message bounds, participant-only `404` non-disclosure (including blocking admins from private chats), and listing lifecycle rules (approved, sold meetup coordination, removed read-only history, suspended participant blocking).
- **Endpoints (`HealthHandlers`, `AuthHandlers`, `ListingHandlers`, `AdminModerationHandlers`, `NotificationHandlers`, `WishlistHandlers`, `MessagingHandlers`)**:
  - `GET /api/health`, `GET /api/ready`
  - `GET /api/auth/config`, `GET /api/auth/session`, `GET /api/auth/me` (`401` unauthenticated)
  - `POST /api/auth/register`, `/api/auth/email/verify`, `/api/auth/email/resend`, `/api/auth/login`, `/api/auth/logout`, `/api/auth/password/forgot`, `/api/auth/password/reset`, `/api/auth/google`
  - `GET /api/admin/status`, `/api/admin/summary`, `/api/admin/listings`, `/api/admin/listings/{id}`, `/api/admin/listings/{id}/pending-edit`, `/api/admin/listings/{id}/pending-edit/photos/{editPhotoId}`
  - `POST /api/admin/listings/{id}/approve`, `/api/admin/listings/{id}/reject`, `/api/admin/listings/{id}/remove`, `/api/admin/listings/{id}/pending-edit/approve`, `/api/admin/listings/{id}/pending-edit/reject`
  - `GET /api/listings`, `POST /api/listings`, `GET /api/listings/mine`, `GET /api/listings/{id}`, `PATCH /api/listings/{id}`, `DELETE /api/listings/{id}`, `POST /api/listings/{id}/sold`, `POST /api/listings/{id}/relist`, `POST /api/listings/{id}/resubmit`, `POST /api/listings/{id}/pending-edit`, `GET /api/listings/{id}/photos/{photoId}`, `GET /api/listings/{id}/pending-edit/photos/{editPhotoId}`
  - `GET /api/notifications`, `POST /api/notifications/{id}/read`, `POST /api/notifications/read-all`
  - `GET /api/wishlist`, `PUT /api/wishlist/{id}`, `DELETE /api/wishlist/{id}`
  - `GET /api/conversations/unread-count`, `GET /api/conversations`, `POST /api/conversations`, `GET /api/conversations/{id}`, `GET /api/conversations/{id}/messages`, `POST /api/conversations/{id}/messages`, `POST /api/conversations/{id}/read`, `POST /api/conversations/{id}/messages/{messageId}/reactions`

---

## 2. Build, Test, and Run Commands

Ensure `JAVA_HOME` points to JDK 21+ (for example `C:\Program Files\Java\jdk-26.0.1` on Windows):

```powershell
cd backend
$env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"

# Unit tests (no MySQL required)
.\mvnw.cmd test

# Package JAR + copy runtime dependencies to target/lib/
.\mvnw.cmd package

# Full isolated live MySQL verification (targets unimart_test only)
.\mvnw.cmd test "-Dunimart.test.db.enabled=true" "-Dunimart.test.db.name=unimart_test"

# Run HTTP server (reads process env with fallback to backend/.env)
java -jar target\unimart-backend-0.1.0-SNAPSHOT.jar
```

---

## 3. Local Development Account Provisioning CLI (`AdminProvisionCli`)

Never store passwords in migrations or source files, and never pass `--password` on command-line arguments. Existing verified accounts are protected unless `--force-update` is passed explicitly. Provision a verified Campus Admin or development student accounts interactively for evaluation and M4–M7 testing:

```powershell
cd backend
$env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"

# Development Administrator
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role admin --email dev.admin@chitkara.edu.in --name "Dev Campus Admin" --student-id ADMIN-001

# Development Students (for M4 marketplace & M5 messaging testing)
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role student --email dev.student1@chitkara.edu.in --name "Dev Student One" --student-id 2110999001
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --role student --email dev.student2@chitkara.edu.in --name "Dev Student Two" --student-id 2110999002
```

When testing registration locally without SMTP credentials configured, you can locally mark a registered user verified:

```powershell
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --verify-email student@chitkara.edu.in
```
