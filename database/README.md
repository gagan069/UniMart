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

1. Review [init.sql](init.sql).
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

## 3. Apply Migrations (`V001` through `V008`)

Because `unimart_app` is restricted to DML privileges (`SELECT, INSERT, UPDATE, DELETE`), schema migrations (`CREATE TABLE`, `ALTER TABLE`) are applied using a privileged schema administrator account (e.g., `root` interactively).

### Fresh Databases (`V001` -> `V002` -> `V003` -> `V004` -> `V005` -> `V006` -> `V007` -> `V008`)
```powershell
Get-Content database/migrations/V001__foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V002__authentication.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V003__marketplace_foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V004__moderation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V005__wishlist.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V006__messaging.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart < database\migrations\V007__single_reaction_per_user.sql
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart < database\migrations\V008__messaging_f1.sql

Get-Content database/migrations/V001__foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
Get-Content database/migrations/V002__authentication.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
Get-Content database/migrations/V003__marketplace_foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
Get-Content database/migrations/V004__moderation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
Get-Content database/migrations/V005__wishlist.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
Get-Content database/migrations/V006__messaging.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart_test < database\migrations\V007__single_reaction_per_user.sql
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart_test < database\migrations\V008__messaging_f1.sql
```

### Existing `V008` Databases Upgrading to `V009` (F2)
If `V001`–`V008` are already applied, back up `unimart` first and apply **only** [V009__f2_marketplace_trust.sql](migrations/V009__f2_marketplace_trust.sql) using UTF-8 input redirection:

```cmd
mysqldump -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 --single-transaction unimart > unimart-backup.sql
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart_test < database\migrations\V009__f2_marketplace_trust.sql
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart < database\migrations\V009__f2_marketplace_trust.sql
```

---

## 4. Schema Design Overview (`V001`–`V009`, 21 Tables)

- **`users` (`V001`)**: `BIGINT AUTO_INCREMENT PRIMARY KEY`, normalized unique `email` (`@chitkara.edu.in`), unique `student_id`, salted PBKDF2-HMAC-SHA256 `password_hash`, authoritative `role ENUM('student','admin')`, `account_status ENUM('active','suspended')`, and `email_verified_at`.
- **`sessions` (`V002`)**: Opaque server-side sessions (`token_hash CHAR(64) UNIQUE`, never raw session cookies), foreign key `user_id -> users(id) ON DELETE CASCADE`, `remember_me` flag, `expires_at`, `revoked_at`, and lookup index `(user_id, revoked_at, expires_at)`.
- **`auth_challenges` (`V002`)**: Keyed HMAC-SHA256 OTP challenges for `email_verification` and `password_reset` (`code_hash VARCHAR(128)`), brute-force `attempts` / `max_attempts`, `expires_at`, `consumed_at`, and `invalidated_at` locks.
- **`listings` (`V003` + `V004`)**: Persistent campus marketplace listings (`seller_id -> users(id) ON DELETE RESTRICT`), normalized category/condition/meetup fields, exact `DECIMAL(10,2)` prices (`1.00..100000.00` sell, `<= 200000.00` MRP > price), `status ENUM('pending','approved','rejected','sold')`, integer `version` concurrency control (`>= 1`), `last_approved_at`, `last_moderated_by`, `rejection_reason`, `removal_reason`, and soft-delete timestamp `deleted_at`.
- **`listing_photos` (`V003`)**: Normalized image metadata (`listing_id -> listings(id) ON DELETE CASCADE`, unique `storage_key`, optional `thumbnail_storage_key`, `mime_type`, `file_size`, `width`/`height`, deterministic unique `(listing_id, display_order)` for `0..3`).
- **`listing_pending_edits` & `listing_pending_edit_photos` (`V004`)**: Normalized non-price proposed edits (`title`, `description`, `category_id`, `subcategory_id`, `item_condition`, `meetup_spot`, `has_notes`) with integer `proposal_version`, virtual-column active uniqueness constraint (`uq_pending_edits_active_listing`), and private `pending/` staged photo references (`existingPhotoId` reuse + new private uploads).
- **`notifications` (`V004`)**: Persistent seller moderation notifications (`listing_approved`, `listing_rejected`, `pending_edit_approved`, `pending_edit_rejected`, `listing_removed`) written atomically inside moderation transactions.
- **`wishlist` (`V005`)**: Account-scoped saved items (`PRIMARY KEY (user_id, listing_id)`, foreign keys `user_id -> users(id) ON DELETE CASCADE`, `listing_id -> listings(id) ON DELETE CASCADE`, ordered index `(user_id, created_at, listing_id)`).
- **`conversations`, `messages`, `message_reactions`, `conversation_participant_state`, `hidden_messages` (`V006` + `V007` + `V008` + `V009`)**: Native buyer-seller messaging tables (`UNIQUE (listing_id, buyer_id, seller_id)`, `CHECK (buyer_id <> seller_id)`, monotonic per-conversation `conversation_seq` with `UNIQUE (conversation_id, conversation_seq)`, idempotent `UNIQUE (conversation_id, sender_id, client_message_id)`, participant read cursors & unread counts, `utf8mb4_bin` emoji reactions enforcing `PRIMARY KEY (message_id, user_id)` in `V007`, `V008` F1 extensions, and `V009` `buyer_sent_count` / `seller_sent_count` for two-way review eligibility & distinct enquiry tracking).
- **`reports`, `website_feedback`, `seller_reviews`, `saved_searches`, `listing_daily_views`, `listing_view_dedup` (`V009`)**: Trust & safety reports (listing & seller), authenticated website feedback, two-way-interaction-gated seller reviews with server-maintained `users.seller_rating_*` aggregates, bounded saved searches (`uq_saved_searches_user_hash`), wishlist price-drop alerts (`listings.previous_public_price`, `users.price_drop_alerts_enabled`), and 6-hour deduplicated listing view analytics.
- **`schema_migrations`**: Explicit version tracking checked by `GET /api/ready` (`version = 'V009'`).

---

## 5. Read-Only Schema Verification Queries

```sql
USE unimart;
SHOW TABLES;
SHOW CREATE TABLE listings;
SHOW CREATE TABLE listing_photos;
SHOW CREATE TABLE listing_pending_edits;
SHOW CREATE TABLE listing_pending_edit_photos;
SHOW CREATE TABLE notifications;
SHOW CREATE TABLE wishlist;
SHOW CREATE TABLE conversations;
SHOW CREATE TABLE messages;
SHOW CREATE TABLE message_reactions;
SHOW CREATE TABLE conversation_participant_state;
SHOW CREATE TABLE hidden_messages;
SELECT version, description, applied_at FROM schema_migrations ORDER BY applied_at;
```

---

## 6. Safe Backup & Restore Procedure (Evaluation Protection)

Before destructive resets or evaluation sessions, back up the owner's primary `unimart` schema cleanly using `mysqldump` (`--single-transaction --routines --triggers`, UTF-8 `utf8mb4`) alongside the configured `UPLOAD_DIR` photo folder:

```cmd
mysqldump -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 --single-transaction unimart > unimart-backup.sql
```

To restore onto a clean or recovered `unimart` database without mixing `unimart_test` data:

```cmd
mysql -h 127.0.0.1 -P 3306 -u root -p --default-character-set=utf8mb4 unimart < unimart-backup.sql
```

- Always keep automated JUnit and browser integration tests pointed exclusively at disposable `*_test` schemas (`unimart_test`) and temporary upload folders.
- Soft-deleted listings retain their `listings.id` row (`deleted_at IS NOT NULL`) so historical `conversations` and `messages` foreign keys remain valid while hiding private content.
- Keep `backend/.env` out of Git and verify runtime `unimart_app` holds strictly DML privileges (`SELECT, INSERT, UPDATE, DELETE` — zero `DROP`/`ALTER`/`CREATE`/`SUPER`).
