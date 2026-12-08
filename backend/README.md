# UniMart Java Backend Foundation (M2 + M3 + M4.1)

This directory contains the Java 21 HTTP backend, JDBC data access layer, cryptographic authentication core, persistent marketplace listing/photo foundation, and local admin provisioning CLI for UniMart.

---

## 1. Architecture & Components

- **HTTP Server (`com.sun.net.httpserver.HttpServer`)**: Lightweight embedded JDK HTTP server (`Main.java`) backed by a bounded `ThreadPoolExecutor` (`4..16` threads, queue `128`), exact/parameterized `ApiRouter.java`, `ApiException.java`, and bounded JSON/cookie utilities (`JsonUtil.java`).
- **Database Readiness (`DatabaseManager.java`)**: Verifies MySQL 8.0 connectivity and validates `V001` (`users`, `schema_migrations`), `V002` (`sessions`, `auth_challenges`), and `V003` (`listings`, `listing_photos`) schema metadata via JDBC `DatabaseMetaData` for `GET /api/ready`.
- **Cryptographic Auth (`com.unimart.auth`)**:
  - `PasswordHasher`: `PBKDF2WithHmacSHA256` (`600,000` iterations, 16-byte random salt, constant-time `MessageDigest.isEqual` check + dummy check on missing accounts).
  - `TokenCrypto`: 32-byte `SecureRandom` opaque session tokens stored strictly as SHA-256 hex digests in `sessions.token_hash`; keyed **HMAC-SHA256 (`AUTH_CHALLENGE_SECRET`, >= 32 bytes Base64)** OTP challenge digests bound to nonce, userId, purpose, and expiration (never falling back to unkeyed hashing).
  - `AuthValidator`: Enforces `@chitkara.edu.in` domain, numeric Student ID, reserved-name guards on registration, `8..128` char password strength, and 6-digit OTP format.
  - `CsrfGuard` & `RateLimiter`: Origin/Referer allowlist + `application/json` / `X-Requested-With` custom-header protection on unsafe methods, plus sliding fixed-window HTTP `429` throttling with `Retry-After`.
  - `EmailSender` & `GoogleTokenVerifier`: Explicit honest unconfigured behavior (`503 EMAIL_DELIVERY_UNCONFIGURED`, `501 GOOGLE_AUTH_UNCONFIGURED`) unless real SMTP / Google OAuth environment variables are configured.
- **Marketplace Domain & Storage (`com.unimart.marketplace`, `com.unimart.dao.ListingDao`)**:
  - `ListingCatalog` & `ListingValidator`: Canonical 10 categories/subcategories, 5 item conditions, `BigDecimal` monetary checks (`1.00..100000.00` sell, `<= 200000.00` MRP `>` price, `scale <= 2`), meaningful short title validation (`PS5`, `M2`, `3M` allowed; punctuation/digit-only rejected), and bounded search/sort parameters.
  - `PhotoStorageService`: Bounded base64 JSON transport decoding (`<= 4` photos, `<= 1.5 MB` decoded bytes each), binary signature inspection (`JPEG`/`PNG`/`WebP`), `ImageIO` / WebP frame geometry validation, `<= 600px` JPEG thumbnail generation, UUID-keyed `UPLOAD_DIR` storage, path-traversal prevention, and compensating file cleanup.
  - `ListingDao` & `ListingService`: Transactional `listings` + `listing_photos` persistence, single-batch photo hydration (no N+1 queries), session-derived `seller_id`, private `pending`/`rejected`/`sold` non-disclosure, integer `version` atomic conditional updates (`409` on stale revision), and soft deletion (`deleted_at`).
- **Endpoints (`HealthHandlers.java`, `AuthHandlers.java`, `ListingHandlers.java`)**:
  - `GET /api/health`, `GET /api/ready`
  - `GET /api/auth/config`, `GET /api/auth/session`, `GET /api/auth/me` (`401` unauthenticated)
  - `POST /api/auth/register`, `/api/auth/email/verify`, `/api/auth/email/resend`
  - `POST /api/auth/login`, `/api/auth/logout`
  - `POST /api/auth/password/forgot`, `/api/auth/password/reset`
  - `POST /api/auth/google`
  - `GET /api/admin/status` (`401` guest / `403` non-admin / `200` DB-verified admin)
  - `GET /api/listings`, `POST /api/listings`, `GET /api/listings/mine`, `GET /api/listings/{id}`, `PATCH /api/listings/{id}`, `DELETE /api/listings/{id}`, `GET /api/listings/{id}/photos/{photoId}`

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

Never store passwords in migrations or source files, and never pass `--password` on command-line arguments. Provision a verified Campus Admin or development student accounts interactively for M4/M5 testing:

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
