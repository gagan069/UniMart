# UniMart Java Backend & Authentication Foundation (M2 + M3)

This directory contains the Java 21 HTTP backend, JDBC data access layer, cryptographic authentication core, and local admin provisioning CLI for UniMart.

---

## 1. Architecture & Components

- **HTTP Server (`com.sun.net.httpserver.HttpServer`)**: Lightweight embedded JDK HTTP server (`Main.java`) backed by a bounded `ThreadPoolExecutor` (`4..16` threads, queue `128`), strict `ApiRouter.java`, `ApiException.java`, and bounded JSON/cookie utilities (`JsonUtil.java`).
- **Database Readiness (`DatabaseManager.java`)**: Verifies MySQL 8.0 connectivity and validates both `V001` (`users`, `schema_migrations`) and `V002` (`sessions`, `auth_challenges`) schema metadata via JDBC `DatabaseMetaData` for `GET /api/ready`.
- **Cryptographic Auth (`com.unimart.auth`)**:
  - `PasswordHasher`: `PBKDF2WithHmacSHA256` (`600,000` iterations, 16-byte random salt, constant-time `MessageDigest.isEqual` check + dummy check on missing accounts).
  - `TokenCrypto`: 32-byte `SecureRandom` opaque session tokens stored strictly as SHA-256 hex digests in `sessions.token_hash`; salted per-challenge OTP hashes bound to `(userId, purpose)`.
  - `AuthValidator`: Enforces `@chitkara.edu.in` domain, numeric Student ID, reserved-name guards on registration, `8..128` char password strength, and 6-digit OTP format.
  - `CsrfGuard` & `RateLimiter`: Origin/Referer allowlist + `application/json` / `X-Requested-With` custom-header protection on unsafe methods, plus sliding fixed-window HTTP `429` throttling with `Retry-After`.
  - `EmailSender` & `GoogleTokenVerifier`: Explicit honest unconfigured behavior (`503 EMAIL_DELIVERY_UNCONFIGURED`, `501 GOOGLE_AUTH_UNCONFIGURED`) unless real SMTP / Google OAuth environment variables are configured.
- **JDBC DAOs (`com.unimart.dao`)**: Parameterized prepared statements (`UserDao`, `SessionDao`, `ChallengeDao`) using `try-with-resources`, `SQLIntegrityConstraintViolationException` conflict mapping (`409`), and `SELECT ... FOR UPDATE` transactions for atomic OTP consumption and multi-session revocation.
- **Endpoints (`AuthHandlers.java`, `HealthHandlers.java`)**:
  - `GET /api/health`, `GET /api/ready`
  - `GET /api/auth/config`, `GET /api/auth/session`, `GET /api/auth/me` (`401` unauthenticated)
  - `POST /api/auth/register`, `/api/auth/email/verify`, `/api/auth/email/resend`
  - `POST /api/auth/login`, `/api/auth/logout`
  - `POST /api/auth/password/forgot`, `/api/auth/password/reset`
  - `POST /api/auth/google`
  - `GET /api/admin/status` (`401` guest / `403` non-admin / `200` DB-verified admin)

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

## 3. Local Admin Provisioning CLI (`AdminProvisionCli`)

Never store admin credentials in migrations or source files. Provision or promote a verified Campus Admin interactively:

```powershell
cd backend
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --email admin@chitkara.edu.in --name "Campus Admin" --student-id ADMIN-001
```

When testing registration locally without SMTP credentials configured, you can locally verify a registered user's email:

```powershell
java -cp "target\classes;target\lib\*" com.unimart.cli.AdminProvisionCli --verify-email student@chitkara.edu.in
```
