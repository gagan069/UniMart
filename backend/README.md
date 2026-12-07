# UniMart Java Backend & MySQL Foundation (M2)

This directory holds the lightweight Java HTTP backend and MySQL JDBC foundation for UniMart.

---

## 1. Architecture & Rationale (Java / DBMS Viva Notes)

- **HTTP Server (`com.sun.net.httpserver.HttpServer`)**: Built directly into the JDK (`Main.java`). Eliminates framework overhead while supporting explicit routing (`ApiRouter.java`), clean JSON error mapping (`400`/`404`/`405`/`413`/`500`/`503`), UTF-8 responses, and a bounded `Executors.newFixedThreadPool(16)` executor.
- **Compilation Target (`--release 21`)**: Targets Java 21 LTS bytecode via `maven-compiler-plugin` while running cleanly on the locally installed JDK 26.
- **Build & Dependency Management (Maven Wrapper)**: `mvnw` and `mvnw.cmd` (`only-script`, Apache Maven `3.9.9`) manage three minimal dependencies (`pom.xml`):
  - `com.mysql:mysql-connector-j` (`8.4.0`) — official MySQL 8.0 JDBC driver.
  - `com.google.code.gson:gson` (`2.11.0`) — compact JSON serializer/deserializer.
  - `org.junit.jupiter:junit-jupiter` (`5.10.2`) — JUnit 5 test suite.
- **Configuration (`AppConfig.java`)**: Reads `APP_HOST`, `APP_PORT`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD` from process environment variables first, with optional fallback to a gitignored `backend/.env` file (`backend/.env.example` provides placeholders). `toString()` always masks passwords (`****`).
- **JDBC Strategy (`DatabaseManager.java`)**: Builds validated MySQL 8.0 URLs (`serverTimezone=UTC`, `connectTimeout=3000`, `socketTimeout=5000`), opens fresh connections per operation inside `try-with-resources` (never sharing a single global `Connection` across threads), and checks `schema_migrations` (`V001`) + `users` metadata cleanly.
- **Liveness vs Readiness (`HealthHandlers.java`)**:
  - `GET /api/health` returns HTTP `200` whenever the Java HTTP server accepts requests.
  - `GET /api/ready` checks MySQL connectivity and schema `V001` via JDBC, returning HTTP `200` when ready or `503` without exposing credentials or SQL errors.

---

## 2. Build, Test, and Run Commands

Ensure `JAVA_HOME` points to your JDK (for example `C:\Program Files\Java\jdk-26.0.1` on Windows) before running `mvnw.cmd`:

```powershell
cd backend
$env:JAVA_HOME = "C:\Program Files\Java\jdk-26.0.1"

# Run unit tests
.\mvnw.cmd test

# Package JAR + copy runtime libs into target/lib/
.\mvnw.cmd package

# Start backend on http://127.0.0.1:8080
java -jar target\unimart-backend-0.1.0-SNAPSHOT.jar
```

Optional isolated live-database verification (against a migrated `unimart_test` schema):

```powershell
.\mvnw.cmd test -Dunimart.test.db.enabled=true -Dunimart.test.db.name=unimart_test
```

---

## 3. Road Ahead (M3+ Preparation)

- **M3 Authentication:** Replace local `authApi.js` simulation with server-verified password hashing (PBKDF2/bcrypt), opaque random session tokens stored in HTTP-only cookies, CSRF guards, server-enforced `users.role` authorization, and restriction of the frontend `?as=` demo shortcut to development builds only.
- **M4 Marketplace & M5–M6 Messaging:** Move listings/moderation (`listings`, `listing_photos`, `listing_pending_edits`, soft delete) and listing-specific conversations/messages (`conversations`, `messages` with `client_msg_id` idempotency + adaptive REST polling) onto this Java `HttpServer` + JDBC layer.
