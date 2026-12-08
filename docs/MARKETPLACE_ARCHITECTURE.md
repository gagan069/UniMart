# UniMart — M4.1 Marketplace Database, Photo Storage & Listing APIs

This document covers the **M4.1 persistent marketplace foundation** added on top of M2/M3 authentication (`Java 21`, `com.sun.net.httpserver.HttpServer`, `JDBC`, `MySQL 8.0`).  
Frontend marketplace wiring (`M4.3`) and full administrative moderation (`M4.2`) remain intentionally decoupled so existing Demo Mode (`--mode demo`) and Backend Mode mutation boundaries stay clean.

---

## 1. Frontend Data-Contract Audit & Schema Alignment

| Frontend / `db.js` Field | Java DTO JSON Key | MySQL Column (`V003`) | Nullability / Constraint |
|---|---|---|---|
| `id` | `id` | `listings.id` | `BIGINT AUTO_INCREMENT PK` |
| `seller_id` | `seller_id` | `listings.seller_id` | `BIGINT NOT NULL` (`FK -> users.id ON DELETE RESTRICT`, derived strictly from validated session) |
| `seller`, `seller_name`, `seller_department` | `seller`, `seller_name`, `seller_department` | Joined from `users.name`, `users.department` | Public seller identity only (never exposes `seller_email`, `student_id`, or `password_hash`) |
| `title` | `title` | `listings.title` | `VARCHAR(120) NOT NULL` (`2..80` chars, `>= 2` alphanumeric, `>= 1` letter; allows `PS5`, `M2`, `3M`) |
| `description` | `description` | `listings.description` | `TEXT NOT NULL` (`20..1000` chars) |
| `category_id` / `category` | `category_id`, `category` | `listings.category_id` | `VARCHAR(64) NOT NULL` validated against `ListingCatalog` (10 canonical categories from `src/lib/categories.js`) |
| `subcategory_id` / `subcategory` | `subcategory_id`, `subcategory` | `listings.subcategory_id` | `VARCHAR(64) NULL` validated against selected parent category |
| `condition` / `item_condition` | `condition`, `item_condition` | `listings.item_condition` | `VARCHAR(40) NOT NULL` canonicalized (`Brand New`, `Like New`, `Good`, `Fair`, `For Parts / Not Working`) |
| `price` | `price` | `listings.price` | `DECIMAL(10,2) NOT NULL CHECK (price >= 1.00 AND price <= 100000.00)` |
| `origPrice` / `original_price` | `origPrice`, `original_price` | `listings.original_price` | `DECIMAL(10,2) NULL CHECK (original_price > price AND original_price <= 200000.00)` |
| `meetupSpot` / `meetup_spot` / `notes` | `meetupSpot`, `meetup_spot`, `notes` | `listings.meetup_spot` | `VARCHAR(100) NOT NULL` (`2..100` chars) |
| `hasNotes` / `has_notes` | `hasNotes`, `has_notes` | `listings.has_notes` | `TINYINT(1) NOT NULL DEFAULT 0` (`true` permitted only for `books-notes`) |
| `status` | `status` | `listings.status` | `ENUM('pending','approved','rejected','sold') NOT NULL DEFAULT 'pending'` |
| `version` *(new)* | `version` | `listings.version` | `INT NOT NULL DEFAULT 1 CHECK (version >= 1)` |
| `created_at` / `updated_at` | `created_at`, `updated_at` | `listings.created_at`, `updated_at` | Server `TIMESTAMP` serialized as ISO-8601 UTC |
| `deleted_at` *(soft delete)* | `deleted_at` *(private views only)* | `listings.deleted_at` | `TIMESTAMP NULL DEFAULT NULL` |
| `photos`, `photoMeta`, `image`, `thumb` | Same keys (relative API URLs) | `listing_photos` rows | `display_order` unique `0..3` per listing; JSON never contains base64 or filesystem paths |

### Validation Policy Discrepancy Documented for M4.3
- **Titles**: `src/hooks/useListingForm.js` still applies the older client-side `>= 5 chars` / `>= 3 letters` rule in Demo Mode; backend `ListingValidator.validateTitle` already allows valid short titles (`PS5`, `M2`, `3M`). `useListingForm.js` will synchronize in M4.3.
- **Prices**: `useListingForm.js` currently enforces whole-rupee integers in UI forms (`Number.isInteger`). Backend `ListingValidator.parseMoney` uses `BigDecimal` allowing `1.00..100000.00` (selling price) and `<= 200000.00` (MRP) with up to 2 decimal places (`scale <= 2`, rejecting `99.999` and sub-rupee `0.50`).

---

## 2. Database Migration (`V003__marketplace_foundation.sql`)

Upgrade existing `V002` databases using privileged schema credentials (preserving `V001` and `V002` unchanged):

```powershell
Get-Content database/migrations/V003__marketplace_foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V003__marketplace_foundation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
```

- `DatabaseManager.checkReadiness()` requires `V001`, `V002`, and `V003` in `schema_migrations`, plus `DatabaseMetaData` column checks across `users`, `sessions`, `auth_challenges`, `listings`, and `listing_photos`.
- `listings.seller_id` references `users(id)` with `ON DELETE RESTRICT` so historical seller attribution and soft-deleted records stay intact.

---

## 3. Product Image Storage, Thumbnails & Compensation Strategy

- **Configuration (`MarketplaceSettings`)**: Configurable `UPLOAD_DIR` (defaults to gitignored `uploads/` inside `backend/` or `backend/uploads/` from repo root; `maxPhotosPerListing = 4`, `maxPhotoBytes = 1,500,000`, `maxListingBodyBytes = 8,388,608`).
- **Transport**: `POST /api/listings` accepts bounded `application/json` with base64 photo payloads (`CsrfGuard` + `Content-Length` pre-check + streaming cap), matching browser-compressed data from `src/lib/imageCompressor.js`. Base64 is strictly a transport format and is never stored in MySQL.
- **Validation & Thumbnails (`PhotoStorageService`)**:
  - Checks actual binary magic bytes (`JPEG`, `PNG`, `WebP`) and rejects `<svg>`, `<html>`, scripts, disguised MIME types, and corrupt payloads.
  - Decodes JPEG/PNG via `ImageIO.read` (`<= 8000px` per side) and renders a `<= 600px` white-matted JPEG thumbnail via `BufferedImage`/`Graphics2D`/`ImageIO`.
  - Validates `WebP` containers (`RIFF....WEBP` + `VP8`/`VP8L`/`VP8X` dimensions); if the local JDK lacks a native WebP `ImageIO` decoder, thumbnail requests safely fall back to the validated WebP binary without crashing or making unsupported codec claims.
  - Files are written to `UPLOAD_DIR/staging/` using CSPRNG `UUID` keys, promoted to `UPLOAD_DIR/listings/` and `UPLOAD_DIR/thumbs/`, and read via `resolveSafeStoredPath` path-containment guards.
- **Transactional Integrity & Recovery (`ListingService.createListing` + `ListingDao.createListingWithPhotos`)**:
  - Stages image files first, opens a JDBC transaction (`setAutoCommit(false)`), inserts `listings` (`status = 'pending'`, `version = 1`), batch-inserts `listing_photos`, and commits.
  - On any SQL failure or mid-stage exception, rolls back the MySQL transaction and invokes `StagedPhotoBatch.cleanupAll()` compensating file deletion.
  - **Known Limitation**: Because local filesystems do not participate in two-phase commit with MySQL, an unexpected `SIGKILL`/power loss between file promotion and transaction commit/cleanup could leave an orphan file inside `UPLOAD_DIR/` (never linked in `listing_photos` or exposed via HTTP).

---

## 4. HTTP API Contract (`ListingHandlers` & `ApiRouter`)

Route precedence ensures exact paths (`/api/listings/mine`) always resolve before parameterized paths (`/api/listings/{id}`).

| Method & Path | Auth & CSRF | Behavior & Status Codes |
|---|---|---|
| `GET /api/listings` | Public / Optional session | Returns `approved`, non-deleted listings with `pagination` (`pageSize` max `50`). Supports `q`/`search`, `category`, `condition`, `minPrice`, `maxPrice`, `meetupSpot`, allowlisted `sort` (`default`, `newest`, `price-asc`, `price-desc`, `savings-desc`). Returns `200`; `400` on invalid sort/range/filter/page. |
| `GET /api/listings/mine` | Verified active session (`401`) | Returns caller's non-deleted listings (`pending`, `approved`, `rejected`, `sold`) with `Cache-Control: no-store`. `DELETE`/`PATCH` returns `405 Allow: GET`. |
| `GET /api/listings/{id}` | Public for `approved`; Owner/Admin for private (`404` non-disclosure otherwise) | Returns single `{ listing }`. Excludes `deleted_at IS NOT NULL`. Returns `400` on non-numeric ID, `404` on missing/unauthorized private listing. |
| `POST /api/listings` | Verified active session (`401`) + `CsrfGuard.verifyJsonMutation` (`403`) + `RateLimiter` (`429`) | Derives `seller_id` from session (ignores spoofed seller/status), forces `status='pending'`, `version=1`, stores validated photos, returns `201 { listing, message }`. |
| `PATCH /api/listings/{id}` | Verified active session (`401`) + `CsrfGuard.verifyJsonMutation` (`403`) + Owner only (`403`) | Requires positive integer `version`. Rejects explicit `status` field (`403 STATUS_TRANSITION_FORBIDDEN`). Allows safe edits on own `pending`/`rejected` listings using atomic `WHERE id=? AND seller_id=? AND version=?`, incrementing `version`. Returns `409 STALE_LISTING_VERSION` on mismatch and `409 MODERATION_REQUIRED_FOR_EDIT` if `approved`/`sold`. |
| `DELETE /api/listings/{id}` | Verified active session (`401`) + `CsrfGuard.verifyActionMutation` (`403`) + Owner or Admin (`403`) | Soft-deletes (`deleted_at = CURRENT_TIMESTAMP`, `version = version + 1`) while preserving historical rows & photos for future messaging. Supports optional `?version=` / JSON `{ version }` concurrency check (`409`). |
| `GET /api/listings/{id}/photos/{photoId}` | Public (`approved`, `Cache-Control: public, max-age=300`); Owner/Admin (`private, no-store`, `Vary: Cookie`); `404` non-disclosure | Validates `(listing_id, photo_id)` ownership in MySQL, serves `?variant=thumb` when requested, returns `X-Content-Type-Options: nosniff`. |

---

## 5. Deferred Scope & M4.2 Moderation Readiness

- **M4.2 (Admin Moderation & Proposed Edits)** will build directly on `listings.version` and `status`:
  - Admin approval/rejection will use `WHERE id = ? AND version = ?` (`409` on stale review) to resolve **#17** (`Administrator approves changed content`).
  - Staged `listing_pending_edits` will record pending non-price changes, allow repeat proposal editing (**#12**), apply live price changes to pending snapshots (**#11**), preserve `sold` status on pending-edit approval (**#13**), cascade cleanup on deletion (**#53**), and emit moderation notifications (**#30**).
- **Search Difference vs Demo Frontend**: Demo `listingUtils.js` performs in-memory word-prefix matching (`token.startsWith(term)`), whereas M4.1 SQL uses parameterized multi-term `LOWER(CONCAT_WS(...)) LIKE '%term%' ESCAPE '\\'` (never searching `status`), returning paginated DB slices deterministically (`ORDER BY ..., id`).
- **Viva Reference Key Classes**: `ListingHandlers` (HTTP) -> `ListingService` (rules + failure rollback orchestration) -> `PhotoStorageService` (magic bytes, `ImageIO` thumbnailing, path safety) & `ListingDao` (`PreparedStatement`, JDBC transactions, batched `IN` photo loading avoiding N+1 queries).
