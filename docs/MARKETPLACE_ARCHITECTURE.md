# UniMart — M4.1 & M4.2 Marketplace Database, Photo Storage, Moderation & Listing APIs

This document covers the **M4.1 persistent marketplace foundation** and **M4.2 server-authoritative moderation & lifecycle backend** (`Java 21`, `com.sun.net.httpserver.HttpServer`, `JDBC`, `MySQL 8.0`).
Frontend React marketplace/admin integration (`M4.3`) remains intentionally decoupled so Demo Mode (`--mode demo`) and Backend Mode mutation boundaries stay intact.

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

### Validation Policy & M4.2 Whole-Rupee Alignment
- **Prices**: Aligned with the frontend UI rule, backend `ListingValidator.parseMoney` enforces whole-rupee numeric values (`scale() <= 0`, accepting `500` and `"500.00"`, rejecting fractional paise like `500.50` or `99.999`) in the range `₹1..₹1,00,000` (sell) and `> sell..₹2,00,000` (optional MRP) across creation, live price updates, resubmission, pending-edit validation, and approval.
- **Titles**: `ListingValidator.validateTitle` enforces `2..80` chars with `>= 2` alphanumeric chars and `>= 1` letter (`"PS5"`, `"M2"`, `"3M"` valid). Demo `src/hooks/useListingForm.js` still enforces `>= 5 chars / >= 3 letters` and will align in `M4.3`.

---

## 2. Database Migrations (`V003` + `V004`)

Upgrade existing `V003` databases using privileged schema credentials (preserving `V001`–`V003` unchanged):

```powershell
Get-Content database/migrations/V004__moderation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart
Get-Content database/migrations/V004__moderation.sql | mysql -h 127.0.0.1 -P 3306 -u root -p unimart_test
```

- **`DatabaseManager.checkReadiness()`**: Validates `V001`–`V004` in `schema_migrations` plus `DatabaseMetaData` columns for `users`, `sessions`, `auth_challenges`, `listings`, `listing_photos`, `listing_pending_edits`, `listing_pending_edit_photos`, and `notifications`.
- **Proposal Uniqueness & Referential Integrity**: `listing_pending_edits` uses generated virtual column `active_listing_id` (`CASE WHEN review_status = 'pending' THEN listing_id ELSE NULL END`) with `UNIQUE KEY uq_pending_edits_active_listing` so at most one active proposal exists per listing while retaining audit history (`approved`, `rejected`, `invalidated`).
- **Deterministic Lock Ordering**: Multi-row transactions in `ModerationDao` and `ListingDao` always lock `listings ... FOR UPDATE` first before locking `listing_pending_edits ... FOR UPDATE`.

---

## 3. Product Image Storage, Security Bounds & Orphan Cleanup

- **Coherent Request Limits (`MarketplaceSettings`)**: `maxPhotosPerListing = 4`, `maxPhotoBytes = 1,500,000`, `maxListingBodyBytes = 10 * 1024 * 1024` (`10,485,760` bytes) so 4 full-size Base64 JPEG/PNG uploads (~8.0 MB) plus JSON metadata always fit without false 413 rejections.
- **Pixel-Bomb & Signature Validation (`PhotoStorageService`)**:
  - Uses `ImageInputStream` + `ImageReader` to check `width, height <= 8000` and `(long) width * height <= 25,000,000` pixels **before** `reader.read(0)` allocates raster pixel memory.
  - Parses full RIFF chunk framing on `WebP` (`VP8 `, `VP8L`, `VP8X` + bitstream check) and caps direct WebP payloads without native OpenJDK thumbnail transcoding at `350,000` bytes (`JPEG`/`PNG` generate guaranteed `<= 600px` JPEG thumbnails).
- **Private Proposal Photos (`UPLOAD_DIR/pending/`)**:
  - Proposed new photos in `POST /api/listings/{id}/pending-edit` are stored under `pending/` and served ONLY at `/api/listings/{id}/pending-edit/photos/{editPhotoId}` (and `/api/admin/...`) to the owner or verified admin (`Cache-Control: private, no-store, Vary: Cookie`, returning `404` to buyers/guests).
  - Public `listings/` files are never deleted or overwritten before an approved edit commits; replaced or rejected `pending/` files are removed post-commit via `deleteUnreferencedKeysQuietly`.
- **Manual Orphan Cleanup Procedure**: Because local filesystem operations and MySQL do not share two-phase commit, if an ungraceful process termination leaves unreferenced files in `UPLOAD_DIR/`:
  1. Export active keys from MySQL (`SELECT storage_key FROM listing_photos UNION SELECT thumbnail_storage_key FROM listing_photos ... UNION SELECT storage_key FROM listing_pending_edit_photos`).
  2. List files older than 24 hours inside `UPLOAD_DIR/staging/`, `pending/`, `listings/`, and `thumbs/` (`--dry-run` inspection first), excluding active DB keys, before deleting stale orphans.

---

## 4. HTTP API Contract (`ListingHandlers` & `ApiRouter`)

Route precedence ensures exact paths (`/api/listings/mine`) always resolve before parameterized paths (`/api/listings/{id}`).

| Method & Path | Auth & CSRF | Behavior & Status Codes |
|---|---|---|
| `GET /api/listings` | Public / Optional session | Returns `approved`, non-deleted listings with `pagination` (`pageSize` max `50`). Supports `q`/`search`, `category`, `condition`, `minPrice`, `maxPrice`, `meetupSpot`, allowlisted `sort`. |
| `GET /api/listings/mine` | Verified active session (`401`) | Returns caller's non-deleted listings (`pending`, `approved`, `rejected`, `sold`) including `pendingEdit` & `rejection_reason`. |
| `GET /api/listings/{id}` | Public (`approved`); Owner/Admin (`pending`/`rejected`/`sold`); `404` otherwise | Returns `{ listing }`. Excludes `deleted_at IS NOT NULL`. |
| `POST /api/listings` | Verified session (`401`) + CSRF (`403`) + RateLimiter (`429`) | Forces `seller_id` from session, `status='pending'`, `version=1`, stores validated photos, returns `201`. |
| `PATCH /api/listings/{id}` | Verified Owner (`403`) + CSRF + `version` | Updates `pending`/`rejected` content in place OR applies immediate whole-rupee **price-only** changes on `approved`/`sold` without overwriting pending edits. Blocks non-price content on approved items (`409 MODERATION_REQUIRED_FOR_EDIT`) and direct status strings (`403`). |
| `DELETE /api/listings/{id}` | Verified Owner (`403`) + CSRF + optional `version` | Owner soft-delete (`deleted_at = NOW(), version++`), invalidates active pending edit & staged `pending/` files. |
| `POST /api/listings/{id}/sold` | Verified Owner + CSRF + `expectedListingVersion` | Transitions `approved -> sold` (`409` on `pending`/`rejected`/stale). |
| `POST /api/listings/{id}/relist` | Verified Owner + CSRF + `expectedListingVersion` | Transitions `sold -> approved` ONLY if `last_approved_at IS NOT NULL` and not deleted/removed (`409` otherwise). |
| `POST /api/listings/{id}/resubmit` | Verified Owner + CSRF + `version` | Updates `rejected` listing content + optional replacement photos and returns it to `pending` (`version++`). |
| `POST /api/listings/{id}/pending-edit` | Verified Owner + CSRF + `expectedListingVersion` (`expectedProposalVersion` on repeat edit) | Creates/merges allowlisted non-price edits & optional photo slots (`existingPhotoId` / new `pending/` images) while keeping live listing & price untouched. Rejects price fields (`400 PRICE_EDIT_USES_PATCH`). |
| `GET /api/listings/{id}/photos/{photoId}` | Public (`approved`, `Cache-Control: public, max-age=60`); Owner/Admin (`private, no-store`); `404` non-disclosure | Serves live/private listing photos or `?variant=thumb`. |
| `GET /api/listings/{id}/pending-edit/photos/{editPhotoId}` | Owner/Admin ONLY (`private, no-store`, `Vary: Cookie`, `404` otherwise) | Serves private staged proposal photos (also aliased under `/api/admin/listings/{id}/pending-edit/photos/{editPhotoId}`). |
| `GET /api/admin/summary` | Verified Admin (`401`/`403`) | Genuine SQL counts (`totalListings`, `pendingListings`, `approvedListings`, `rejectedListings`, `soldListings`, `pendingEditsCount`, `needsReviewCount`, `approvedListingsValue`). |
| `GET /api/admin/listings` | Verified Admin (`401`/`403`) | Filterable (`status=all\|pending\|pending_queue\|approved\|rejected\|sold\|pending_edits`, `category`, `q`, `sort`, paginated `page`/`pageSize` max `50`). |
| `GET /api/admin/listings/{id}`, `/pending-edit` | Verified Admin (`401`/`403`) | Single listing inspector & active pending edit detail (`404` if missing). |
| `POST /api/admin/listings/{id}/approve` | Verified Admin + CSRF + `expectedListingVersion` | Approves `pending` listing (blocks self-approval `403`), sets `last_approved_at`, bumps `version`, inserts `listing_approved` notification atomically. `409 STALE_REVIEW_VERSION` on mismatch. |
| `POST /api/admin/listings/{id}/reject` | Verified Admin + CSRF + `expectedListingVersion` + `reason` (`5..500`) | Rejects `pending` listing with reason, bumps `version`, inserts `listing_rejected` notification atomically. |
| `POST /api/admin/listings/{id}/remove` | Verified Admin + CSRF + `expectedListingVersion` + `reason` (`5..500`) | Admin soft-removal (`deleted_at`, `removal_reason`), invalidates pending edits, inserts `listing_removed` notification atomically. |
| `POST /api/admin/listings/{id}/pending-edit/approve` | Verified Admin + CSRF + `expectedListingVersion` + `expectedProposalVersion` | Applies allowlisted fields + promotes staged photos while preserving live `price`/`origPrice` and `sold` status, bumps `version`, inserts `pending_edit_approved` notification atomically. |
| `POST /api/admin/listings/{id}/pending-edit/reject` | Verified Admin + CSRF + `expectedListingVersion` + `expectedProposalVersion` + `reason` | Marks proposal `rejected`, bumps listing `version`, keeps live listing untouched, deletes staged `pending/` files, inserts `pending_edit_rejected` notification atomically. |
| `GET /api/notifications`, `POST /api/notifications/{id}/read` | Verified User (`401`) + CSRF on POST | Returns caller's paginated notifications + `unreadCount`; marks read only when `recipient_user_id == actor.id()` (`404` otherwise). |

---

## 5. M4.3 React Integration Prerequisites & Viva Notes

- **M4.3 Frontend Wiring Checklist**:
  1. Wire `listingsApi.js` & `listingsSlice.js` in Backend Mode to `GET /api/listings`, `/api/listings/mine`, `/api/listings/{id}`, `POST /api/listings`, `PATCH /api/listings/{id}`, `/sold`, `/relist`, `/resubmit`, and `/pending-edit` passing integer `version` / `proposalVersion` tokens and handling HTTP `409` refresh prompts.
  2. Wire `AdminPage.jsx` (`AdminSummaryStrip`, inspector, diff viewer, confirm/reason modals) to `/api/admin/summary`, `/api/admin/listings`, `/approve`, `/reject`, `/remove`, `/pending-edit/approve`, and `/pending-edit/reject` with mandatory rejection/removal reasons.
  3. Wire `NotificationContext` / Navbar bell to `/api/notifications` and `/api/notifications/{id}/read`.
  4. Align `useListingForm.js` title validation (`>= 2` chars, allowing `PS5`, `M2`, `3M`) and enforce `role === 'admin'` moderation separation in sell UI.
- **Viva Reference Key Classes**: `ListingLifecyclePolicy` (explicit transition rules), `ModerationDao` + `NotificationDao` (single-connection ACID moderation + `FOR UPDATE` locking + atomic notifications), `PhotoStorageService` (`ImageReader` pre-decode pixel guard + RIFF WebP chunk validation + `pending/` -> `listings/` promotion & rollback), `AdminModerationHandlers`, and `NotificationHandlers`.
