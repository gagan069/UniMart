-- UniMart M5 Native Persistent Buyer-Seller Messaging Schema (MySQL 8.0)
-- Target databases: unimart (development) and unimart_test (isolated tests)
-- Preserves V001__foundation.sql through V005__wishlist.sql untouched.

SET NAMES utf8mb4;

CREATE TABLE conversations (
  id BIGINT NOT NULL AUTO_INCREMENT,
  listing_id BIGINT NOT NULL,
  buyer_id BIGINT NOT NULL,
  seller_id BIGINT NOT NULL,
  next_message_seq BIGINT NOT NULL DEFAULT 0,
  last_message_id BIGINT NULL DEFAULT NULL,
  last_message_seq BIGINT NOT NULL DEFAULT 0,
  last_message_sender_id BIGINT NULL DEFAULT NULL,
  last_message_preview VARCHAR(160) NULL DEFAULT NULL,
  last_message_at TIMESTAMP(3) NULL DEFAULT NULL,
  last_activity_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  buyer_last_read_seq BIGINT NOT NULL DEFAULT 0,
  buyer_last_read_at TIMESTAMP(3) NULL DEFAULT NULL,
  buyer_unread_count INT NOT NULL DEFAULT 0,
  seller_last_read_seq BIGINT NOT NULL DEFAULT 0,
  seller_last_read_at TIMESTAMP(3) NULL DEFAULT NULL,
  seller_unread_count INT NOT NULL DEFAULT 0,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_conversations_listing_buyer_seller (listing_id, buyer_id, seller_id),
  KEY idx_conversations_buyer_activity (buyer_id, last_activity_at, id),
  KEY idx_conversations_seller_activity (seller_id, last_activity_at, id),
  KEY idx_conversations_listing (listing_id),
  CONSTRAINT fk_conversations_listing
    FOREIGN KEY (listing_id) REFERENCES listings (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_conversations_buyer
    FOREIGN KEY (buyer_id) REFERENCES users (id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_conversations_seller
    FOREIGN KEY (seller_id) REFERENCES users (id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_conversations_distinct_participants
    CHECK (buyer_id <> seller_id),
  CONSTRAINT chk_conversations_nonneg_counters
    CHECK (
      next_message_seq >= 0
      AND last_message_seq >= 0
      AND buyer_last_read_seq >= 0
      AND seller_last_read_seq >= 0
      AND buyer_unread_count >= 0
      AND seller_unread_count >= 0
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE messages (
  id BIGINT NOT NULL AUTO_INCREMENT,
  conversation_id BIGINT NOT NULL,
  sender_id BIGINT NOT NULL,
  conversation_seq BIGINT NOT NULL,
  client_message_id VARCHAR(64) NOT NULL,
  body VARCHAR(1000) NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_messages_conv_seq (conversation_id, conversation_seq),
  UNIQUE KEY uq_messages_idempotency (conversation_id, sender_id, client_message_id),
  KEY idx_messages_sender (sender_id),
  CONSTRAINT fk_messages_conversation
    FOREIGN KEY (conversation_id) REFERENCES conversations (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_messages_sender
    FOREIGN KEY (sender_id) REFERENCES users (id)
    ON DELETE RESTRICT,
  CONSTRAINT chk_messages_seq_positive
    CHECK (conversation_seq >= 1),
  CONSTRAINT chk_messages_body_bounds
    CHECK (CHAR_LENGTH(TRIM(body)) >= 1 AND CHAR_LENGTH(body) <= 1000),
  CONSTRAINT chk_messages_client_id_nonempty
    CHECK (CHAR_LENGTH(TRIM(client_message_id)) >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE message_reactions (
  message_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  emoji VARCHAR(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (message_id, user_id, emoji),
  KEY idx_message_reactions_msg (message_id, created_at),
  CONSTRAINT fk_message_reactions_message
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_message_reactions_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT chk_message_reactions_emoji
    CHECK (emoji IN ('❤️', '👍', '😊', '👏', '🔥'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version, description)
VALUES ('V006', 'Native persistent buyer-seller conversations, sequenced idempotent messages, and message reactions');
