-- UniMart M4.1 Marketplace Foundation Schema (MySQL 8.0)
-- Target databases: unimart (development) and unimart_test (isolated tests)
-- Preserves V001__foundation.sql and V002__authentication.sql untouched.

CREATE TABLE listings (
  id BIGINT NOT NULL AUTO_INCREMENT,
  seller_id BIGINT NOT NULL,
  title VARCHAR(120) NOT NULL,
  description TEXT NOT NULL,
  category_id VARCHAR(64) NOT NULL,
  subcategory_id VARCHAR(64) NULL DEFAULT NULL,
  item_condition VARCHAR(40) NOT NULL,
  price DECIMAL(10, 2) NOT NULL,
  original_price DECIMAL(10, 2) NULL DEFAULT NULL,
  meetup_spot VARCHAR(100) NOT NULL,
  has_notes TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('pending', 'approved', 'rejected', 'sold') NOT NULL DEFAULT 'pending',
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP NULL DEFAULT NULL,
  PRIMARY KEY (id),
  KEY idx_listings_public_browse (status, deleted_at, category_id, created_at, id),
  KEY idx_listings_seller (seller_id, deleted_at, created_at, id),
  KEY idx_listings_price (status, deleted_at, price, id),
  CONSTRAINT fk_listings_seller
    FOREIGN KEY (seller_id) REFERENCES users (id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_listings_price_range
    CHECK (price >= 1.00 AND price <= 100000.00),
  CONSTRAINT chk_listings_original_price_range
    CHECK (original_price IS NULL OR (original_price > price AND original_price <= 200000.00)),
  CONSTRAINT chk_listings_version_positive
    CHECK (version >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE listing_photos (
  id BIGINT NOT NULL AUTO_INCREMENT,
  listing_id BIGINT NOT NULL,
  storage_key VARCHAR(160) NOT NULL,
  thumbnail_storage_key VARCHAR(160) NULL DEFAULT NULL,
  mime_type VARCHAR(64) NOT NULL,
  file_size INT UNSIGNED NOT NULL,
  width INT UNSIGNED NULL DEFAULT NULL,
  height INT UNSIGNED NULL DEFAULT NULL,
  display_order INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_listing_photos_storage_key (storage_key),
  UNIQUE KEY uq_listing_photos_order (listing_id, display_order),
  CONSTRAINT fk_listing_photos_listing
    FOREIGN KEY (listing_id) REFERENCES listings (id)
    ON DELETE CASCADE,
  CONSTRAINT chk_listing_photos_order
    CHECK (display_order >= 0 AND display_order < 4),
  CONSTRAINT chk_listing_photos_size
    CHECK (file_size > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version, description)
VALUES ('V003', 'Marketplace listings and listing_photos foundation tables');
