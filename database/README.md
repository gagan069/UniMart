# UniMart Database Setup & Migration Guide (MySQL 8.0)

This folder contains the versioned MySQL 8.0 SQL migrations for UniMart's Java backend.

---

## 1. Safety First: Inspect Existing Databases Before Creating Anything

Before creating or migrating `unimart`, inspect whether your MySQL server already has an existing `unimart` schema from another project:

```sql
SHOW DATABASES;
SHOW TABLES FROM unimart;
```

- If `unimart` already exists and holds unrelated tables or data, **do not run migrations directly into it**. Either use another dedicated database name (`DB_NAME=unimart_v2`) or resolve table ownership first.
- Never run `DROP DATABASE` or destructive resets against shared databases.

---

## 2. Create Database and Least-Privilege Application Account

1. Review [init.sql](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/init.sql).
2. Create the main database (`unimart`) and isolated test database (`unimart_test`):
   ```powershell
   mysql -h 127.0.0.1 -P 3306 -u root -p -e "CREATE DATABASE IF NOT EXISTS unimart CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE DATABASE IF NOT EXISTS unimart_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
   ```
3. Grant least-privilege runtime DML (`SELECT, INSERT, UPDATE, DELETE`) to `unimart_app` (never run the Java HTTP backend as `root`):
   ```sql
   CREATE USER IF NOT EXISTS 'unimart_app'@'127.0.0.1' IDENTIFIED BY '<YOUR_STRONG_PASSWORD>';
   GRANT SELECT, INSERT, UPDATE, DELETE ON unimart.* TO 'unimart_app'@'127.0.0.1';
   GRANT SELECT, INSERT, UPDATE, DELETE ON unimart_test.* TO 'unimart_app'@'127.0.0.1';
   CREATE USER IF NOT EXISTS 'unimart_app'@'localhost' IDENTIFIED BY '<YOUR_STRONG_PASSWORD>';
   GRANT SELECT, INSERT, UPDATE, DELETE ON unimart.* TO 'unimart_app'@'localhost';
   GRANT SELECT, INSERT, UPDATE, DELETE ON unimart_test.* TO 'unimart_app'@'localhost';
   FLUSH PRIVILEGES;
   ```

---

## 3. Apply Migrations (`V001` + `V002`)

Because `unimart_app` is restricted to DML privileges (`SELECT, INSERT, UPDATE, DELETE`), schema migrations (`CREATE TABLE`) are applied using a privileged schema administrator account (e.g., `root` interactively).

### Fresh Databases (`V001` -> `V002`)
```powershell
Get-Content database/migrations/V001__foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V002__authentication.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart

Get-Content database/migrations/V001__foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
Get-Content database/migrations/V002__authentication.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
```

### Existing `V001` Databases Upgrading to `V002`
If `V001__foundation.sql` is already applied, preserve existing data and apply **only** [V002__authentication.sql](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/migrations/V002__authentication.sql):

```powershell
Get-Content database/migrations/V002__authentication.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V002__authentication.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
```

---

## 4. Schema Design Overview (`V001` & `V002`)

- **`users` (`V001`)**: `BIGINT AUTO_INCREMENT PRIMARY KEY`, normalized unique `email` (`@chitkara.edu.in`), unique `student_id`, salted PBKDF2-HMAC-SHA256 `password_hash`, authoritative `role ENUM('student','admin')`, `account_status ENUM('active','suspended')`, and `email_verified_at`.
- **`sessions` (`V002`)**: Opaque server-side sessions (`token_hash CHAR(64) UNIQUE`, never raw session cookies), foreign key `user_id -> users(id) ON DELETE CASCADE`, `remember_me` flag, `expires_at`, `revoked_at`, and lookup index `(user_id, revoked_at, expires_at)`.
- **`auth_challenges` (`V002`)**: Salted SHA-256 OTP challenges for `email_verification` and `password_reset` (`code_hash VARCHAR(128)`), brute-force `attempts` / `max_attempts`, `expires_at`, `consumed_at`, and `invalidated_at` locks.
- **`schema_migrations`**: Explicit version tracking checked by `GET /api/ready` (`version = 'V002'`).

---

## 5. Read-Only Schema Verification Queries

```sql
USE unimart;
SHOW TABLES;
SHOW CREATE TABLE users;
SHOW CREATE TABLE sessions;
SHOW CREATE TABLE auth_challenges;
SELECT version, description, applied_at FROM schema_migrations ORDER BY applied_at;
```
