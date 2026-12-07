# UniMart Database Setup & Migration Guide (MySQL 8.0)

This folder contains the versioned MySQL 8.0 SQL migrations for UniMart's Java backend.

---

## 1. Safety First: Inspect Existing Databases Before Creating Anything

Before creating or migrating `unimart`, inspect whether your MySQL server already has an existing `unimart` schema from another project:

```sql
SHOW DATABASES;
SHOW TABLES FROM unimart;
```

- If `unimart` already exists and holds unrelated tables or data, **do not run `V001__foundation.sql` directly into it**. Either use another dedicated database name (`DB_NAME=unimart_v2`) or resolve table ownership first.
- Never run `DROP DATABASE` or destructive resets against shared databases.

---

## 2. Create Database and Least-Privilege Application Account

1. Review [init.sql](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/init.sql).
2. Create the main database (`unimart`) and an isolated test database (`unimart_test`):
   ```powershell
   mysql -h 127.0.0.1 -P 3306 -u root -p -e "CREATE DATABASE IF NOT EXISTS unimart CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE DATABASE IF NOT EXISTS unimart_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
   ```
3. Create a least-privilege application account (for both `127.0.0.1` TCP and `localhost`) instead of running the Java backend as `root`:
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

## 3. Apply Migrations

Apply [V001__foundation.sql](file:///c:/Users/thesa/Desktop/UNIMART/UniMart/database/migrations/V001__foundation.sql) to `unimart`:

```powershell
Get-Content database/migrations/V001__foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
```

For automated integration tests against `unimart_test`, apply the same migration once to `unimart_test`:

```powershell
Get-Content database/migrations/V001__foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
```

> **Why `IF NOT EXISTS` is intentionally omitted in `V001__foundation.sql`:** If a table named `users` or `schema_migrations` already exists with an incompatible structure, MySQL stops immediately rather than silently masking schema drift.

---

## 4. Schema Design Decisions (M2 Scope)

- **`utf8mb4` + `utf8mb4_unicode_ci`**: Full Unicode/emoji support for student names and campus content.
- **`BIGINT AUTO_INCREMENT` Primary Key (`users.id`)**: Authoritative server-generated relational IDs replacing browser-generated `Date.now()` strings in upcoming phases.
- **`email` Unique Normalized Key (`uq_users_email`)** & **`student_id` (`uq_users_student_id`)**: Prevent duplicate student registrations.
- **`password_hash VARCHAR(255)`**: Sized for real cryptographic password hashes (PBKDF2/bcrypt) starting in **M3**; M2 stores **zero** demo plaintext passwords in MySQL.
- **`role ENUM('student','admin')` & `account_status ENUM('active','suspended')`**: Server-enforced authorization attributes introduced cleanly ahead of M3.
- **`schema_migrations`**: Explicit version tracking queried by `GET /api/ready` to verify schema readiness (`version = 'V001'`).

---

## 5. Read-Only Schema Verification Queries

```sql
USE unimart;
SHOW TABLES;
SHOW CREATE TABLE users;
SELECT version, description, applied_at FROM schema_migrations;
```
