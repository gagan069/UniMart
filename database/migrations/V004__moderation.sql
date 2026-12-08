-- UniMart M4.2 Administrative Moderation & Listing Lifecycle Schema (MySQL 8.0)
-- Target databases: unimart (development) and unimart_test (isolated tests)
-- Preserves V001__foundation.sql, V002__authentication.sql, and V003__marketplace_foundation.sql untouched.

ALTER TABLE listings
  ADD COLUMN last_approved_at TIMESTAMP NULL DEFAULT NULL AFTER deleted_at,
  ADD COLUMN last_moderated_by BIGINT NULL DEFAULT NULL AFTER last_approved_at,
  ADD COLUMN last_moderated_at TIMESTAMP NULL DEFAULT NULL AFTER last_moderated_by,
  ADD COLUMN rejection_reason VARCHAR(500) NULL DEFAULT NULL AFTER last_moderated_at,
  ADD COLUMN removal_reason VARCHAR(500) NULL DEFAULT NULL AFTER rejection_reason,
  ADD CONSTRAINT fk_listings_moderated_by
    FOREIGN KEY (last_moderated_by) REFERENCES users (id)
    ON DELETE SET NULL;

CREATE TABLE listing_pending_edits (
  id BIGINT NOT NULL AUTO_INCREMENT,
  listing_id BIGINT NOT NULL,
  proposal_version INT NOT NULL DEFAULT 1,
  base_listing_version INT NOT NULL,
  title VARCHAR(120) NULL DEFAULT NULL,
  description TEXT NULL,
  category_id VARCHAR(64) NULL DEFAULT NULL,
  subcategory_id VARCHAR(64) NULL DEFAULT NULL,
  item_condition VARCHAR(40) NULL DEFAULT NULL,
  meetup_spot VARCHAR(100) NULL DEFAULT NULL,
  has_notes TINYINT(1) NULL DEFAULT NULL,
  photos_changed TINYINT(1) NOT NULL DEFAULT 0,
  review_status ENUM('pending', 'approved', 'rejected', 'invalidated') NOT NULL DEFAULT 'pending',
  review_reason VARCHAR(500) NULL DEFAULT NULL,
  reviewed_by BIGINT NULL DEFAULT NULL,
  reviewed_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  active_listing_id BIGINT GENERATED ALWAYS AS (
    CASE WHEN review_status = 'pending' THEN listing_id ELSE NULL END
  ) VIRTUAL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_pending_edits_active_listing (active_listing_id),
  KEY idx_pending_edits_listing_status (listing_id, review_status, updated_at),
  CONSTRAINT fk_pending_edits_listing
    FOREIGN KEY (listing_id) REFERENCES listings (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_pending_edits_reviewed_by
    FOREIGN KEY (reviewed_by) REFERENCES users (id)
    ON DELETE SET NULL,
  CONSTRAINT chk_pending_edits_version_positive
    CHECK (proposal_version >= 1 AND base_listing_version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE listing_pending_edit_photos (
  id BIGINT NOT NULL AUTO_INCREMENT,
  pending_edit_id BIGINT NOT NULL,
  source_photo_id BIGINT NULL DEFAULT NULL,
  storage_key VARCHAR(160) NOT NULL,
  thumbnail_storage_key VARCHAR(160) NULL DEFAULT NULL,
  mime_type VARCHAR(64) NOT NULL,
  file_size INT UNSIGNED NOT NULL,
  width INT UNSIGNED NULL DEFAULT NULL,
  height INT UNSIGNED NULL DEFAULT NULL,
  display_order INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_pending_edit_photos_order (pending_edit_id, display_order),
  KEY idx_pending_edit_photos_source (source_photo_id),
  CONSTRAINT fk_pending_edit_photos_edit
    FOREIGN KEY (pending_edit_id) REFERENCES listing_pending_edits (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_pending_edit_photos_source
    FOREIGN KEY (source_photo_id) REFERENCES listing_photos (id)
    ON DELETE SET NULL,
  CONSTRAINT chk_pending_edit_photos_order
    CHECK (display_order >= 0 AND display_order < 4),
  CONSTRAINT chk_pending_edit_photos_size
    CHECK (file_size > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE notifications (
  id BIGINT NOT NULL AUTO_INCREMENT,
  recipient_user_id BIGINT NOT NULL,
  listing_id BIGINT NULL DEFAULT NULL,
  type ENUM(
    'listing_approved',
    'listing_rejected',
    'pending_edit_approved',
    'pending_edit_rejected',
    'listing_removed'
  ) NOT NULL,
  title VARCHAR(160) NOT NULL,
  message VARCHAR(600) NOT NULL,
  metadata_json TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_notifications_recipient (recipient_user_id, read_at, created_at, id),
  KEY idx_notifications_listing (listing_id),
  CONSTRAINT fk_notifications_recipient
    FOREIGN KEY (recipient_user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_notifications_listing
    FOREIGN KEY (listing_id) REFERENCES listings (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version, description)
VALUES ('V004', 'Administrative moderation metadata, pending edit proposals/photos, and persistent seller notifications');
