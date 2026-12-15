-- UniMart V009: Phase F2 Marketplace Trust, Notifications, Reviews, Reports, Feedback, Saved Searches & Analytics
-- MySQL 8.0 and MariaDB compatible additive migration. Preserves V001 through V008 untouched.

SET NAMES utf8mb4;

ALTER TABLE users
  ADD COLUMN price_drop_alerts_enabled TINYINT(1) NOT NULL DEFAULT 1 AFTER account_status,
  ADD COLUMN seller_rating_sum INT NOT NULL DEFAULT 0 AFTER price_drop_alerts_enabled,
  ADD COLUMN seller_rating_count INT NOT NULL DEFAULT 0 AFTER seller_rating_sum,
  ADD COLUMN seller_rating_avg DECIMAL(3,2) NOT NULL DEFAULT 0.00 AFTER seller_rating_count;

ALTER TABLE listings
  ADD COLUMN previous_public_price DECIMAL(10,2) NULL DEFAULT NULL AFTER original_price,
  ADD COLUMN price_dropped_at TIMESTAMP(3) NULL DEFAULT NULL AFTER previous_public_price,
  ADD COLUMN price_revision INT NOT NULL DEFAULT 0 AFTER price_dropped_at,
  ADD COLUMN view_count INT NOT NULL DEFAULT 0 AFTER version,
  ADD COLUMN wishlist_count INT NOT NULL DEFAULT 0 AFTER view_count,
  ADD COLUMN enquiry_count INT NOT NULL DEFAULT 0 AFTER wishlist_count;

ALTER TABLE notifications
  MODIFY COLUMN type VARCHAR(64) NOT NULL,
  ADD COLUMN category VARCHAR(40) NOT NULL DEFAULT 'moderation' AFTER type,
  ADD COLUMN event_id VARCHAR(160) NULL DEFAULT NULL AFTER category,
  ADD COLUMN report_id BIGINT NULL DEFAULT NULL AFTER listing_id,
  ADD COLUMN feedback_id BIGINT NULL DEFAULT NULL AFTER report_id,
  ADD COLUMN link_to VARCHAR(255) NULL DEFAULT NULL AFTER metadata_json,
  ADD COLUMN workspace_mode_required VARCHAR(20) NULL DEFAULT NULL AFTER link_to,
  ADD UNIQUE KEY uq_notifications_recipient_event (recipient_user_id, event_id);

ALTER TABLE wishlist
  ADD COLUMN saved_price DECIMAL(10,2) NULL DEFAULT NULL AFTER listing_id;

ALTER TABLE conversations
  ADD COLUMN buyer_sent_count INT NOT NULL DEFAULT 0 AFTER seller_unread_count,
  ADD COLUMN seller_sent_count INT NOT NULL DEFAULT 0 AFTER buyer_sent_count;

CREATE TABLE reports (
  id BIGINT NOT NULL AUTO_INCREMENT,
  type VARCHAR(20) NOT NULL,
  reporter_user_id BIGINT NOT NULL,
  target_listing_id BIGINT NULL DEFAULT NULL,
  target_seller_id BIGINT NOT NULL,
  conversation_id BIGINT NULL DEFAULT NULL,
  reason_category VARCHAR(48) NOT NULL,
  explanation VARCHAR(1000) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'open',
  version INT NOT NULL DEFAULT 1,
  resolution_note VARCHAR(1000) NULL DEFAULT NULL,
  resolved_by_user_id BIGINT NULL DEFAULT NULL,
  resolved_at TIMESTAMP(3) NULL DEFAULT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_reports_status_created (status, created_at),
  KEY idx_reports_reporter_created (reporter_user_id, created_at),
  KEY idx_reports_target_seller (target_seller_id, type, status),
  CONSTRAINT fk_reports_reporter
    FOREIGN KEY (reporter_user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_reports_listing
    FOREIGN KEY (target_listing_id) REFERENCES listings (id)
    ON DELETE SET NULL,
  CONSTRAINT fk_reports_seller
    FOREIGN KEY (target_seller_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_reports_resolved_by
    FOREIGN KEY (resolved_by_user_id) REFERENCES users (id)
    ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE website_feedback (
  id BIGINT NOT NULL AUTO_INCREMENT,
  submitter_user_id BIGINT NOT NULL,
  category VARCHAR(48) NOT NULL,
  subject VARCHAR(120) NULL DEFAULT NULL,
  body VARCHAR(2000) NOT NULL,
  context_json TEXT NULL DEFAULT NULL,
  client_request_id VARCHAR(64) NULL DEFAULT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'new',
  version INT NOT NULL DEFAULT 1,
  admin_note VARCHAR(1000) NULL DEFAULT NULL,
  reviewed_by_user_id BIGINT NULL DEFAULT NULL,
  reviewed_at TIMESTAMP(3) NULL DEFAULT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_feedback_submitter_req (submitter_user_id, client_request_id),
  KEY idx_feedback_status_created (status, created_at),
  KEY idx_feedback_submitter_created (submitter_user_id, created_at),
  CONSTRAINT fk_feedback_submitter
    FOREIGN KEY (submitter_user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_feedback_reviewed_by
    FOREIGN KEY (reviewed_by_user_id) REFERENCES users (id)
    ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE seller_reviews (
  id BIGINT NOT NULL AUTO_INCREMENT,
  seller_user_id BIGINT NOT NULL,
  reviewer_user_id BIGINT NOT NULL,
  conversation_id BIGINT NULL DEFAULT NULL,
  rating TINYINT NOT NULL,
  comment VARCHAR(1000) NOT NULL DEFAULT '',
  hidden TINYINT(1) NOT NULL DEFAULT 0,
  moderation_reason VARCHAR(500) NULL DEFAULT NULL,
  moderated_by_user_id BIGINT NULL DEFAULT NULL,
  moderated_at TIMESTAMP(3) NULL DEFAULT NULL,
  deleted_at TIMESTAMP(3) NULL DEFAULT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_seller_reviewer (seller_user_id, reviewer_user_id),
  KEY idx_seller_reviews_public (seller_user_id, hidden, deleted_at, created_at),
  CONSTRAINT fk_seller_reviews_seller
    FOREIGN KEY (seller_user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_seller_reviews_reviewer
    FOREIGN KEY (reviewer_user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT chk_seller_reviews_rating
    CHECK (rating >= 1 AND rating <= 5),
  CONSTRAINT chk_seller_reviews_not_self
    CHECK (seller_user_id <> reviewer_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE saved_searches (
  id BIGINT NOT NULL AUTO_INCREMENT,
  user_id BIGINT NOT NULL,
  name VARCHAR(80) NOT NULL,
  filters_json TEXT NOT NULL,
  filter_hash VARCHAR(64) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_saved_searches_user_hash (user_id, filter_hash),
  KEY idx_saved_searches_user_created (user_id, created_at),
  CONSTRAINT fk_saved_searches_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE listing_daily_views (
  listing_id BIGINT NOT NULL,
  view_date DATE NOT NULL,
  view_count INT NOT NULL DEFAULT 0,
  PRIMARY KEY (listing_id, view_date),
  CONSTRAINT fk_daily_views_listing
    FOREIGN KEY (listing_id) REFERENCES listings (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE listing_view_dedup (
  listing_id BIGINT NOT NULL,
  viewer_key VARCHAR(80) NOT NULL,
  last_viewed_at TIMESTAMP(3) NOT NULL,
  PRIMARY KEY (listing_id, viewer_key),
  CONSTRAINT fk_view_dedup_listing
    FOREIGN KEY (listing_id) REFERENCES listings (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version, description)
VALUES ('V009', 'F2 admin alerts, reports, website feedback, seller reviews, price drops, saved searches, and seller analytics');
