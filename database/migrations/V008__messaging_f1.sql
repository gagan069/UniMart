-- UniMart V008: Phase F1 Messaging & Conversation Management (MySQL 8.0 + MariaDB compatible)
-- Additive migration preserving V001 through V007 untouched.

SET NAMES utf8mb4;

ALTER TABLE conversations
  ADD COLUMN last_mutation_rev BIGINT NOT NULL DEFAULT 0 AFTER last_message_at,
  ADD COLUMN last_message_deleted TINYINT(1) NOT NULL DEFAULT 0 AFTER last_mutation_rev;

ALTER TABLE messages
  ADD COLUMN edited_at TIMESTAMP(3) NULL DEFAULT NULL AFTER created_at,
  ADD COLUMN deleted_for_everyone TINYINT(1) NOT NULL DEFAULT 0 AFTER edited_at,
  ADD COLUMN deleted_at TIMESTAMP(3) NULL DEFAULT NULL AFTER deleted_for_everyone,
  ADD COLUMN reply_to_message_id BIGINT NULL DEFAULT NULL AFTER deleted_at,
  ADD COLUMN mutation_rev BIGINT NOT NULL DEFAULT 0 AFTER reply_to_message_id,
  ADD KEY idx_messages_conv_mutation_rev (conversation_id, mutation_rev, conversation_seq),
  ADD CONSTRAINT fk_messages_reply_to
    FOREIGN KEY (reply_to_message_id) REFERENCES messages (id)
    ON DELETE SET NULL;

CREATE TABLE conversation_participant_state (
  conversation_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  cleared_through_seq BIGINT NOT NULL DEFAULT 0,
  archived TINYINT(1) NOT NULL DEFAULT 0,
  archived_at TIMESTAMP(3) NULL DEFAULT NULL,
  updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (conversation_id, user_id),
  KEY idx_conv_participant_archived (user_id, archived, conversation_id),
  CONSTRAINT fk_conv_part_state_conv
    FOREIGN KEY (conversation_id) REFERENCES conversations (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_conv_part_state_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE hidden_messages (
  conversation_id BIGINT NOT NULL,
  user_id BIGINT NOT NULL,
  message_id BIGINT NOT NULL,
  conversation_seq BIGINT NOT NULL,
  hidden_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (conversation_id, user_id, message_id),
  KEY idx_hidden_messages_user_seq (conversation_id, user_id, conversation_seq),
  CONSTRAINT fk_hidden_messages_conv
    FOREIGN KEY (conversation_id) REFERENCES conversations (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_hidden_messages_user
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON DELETE CASCADE,
  CONSTRAINT fk_hidden_messages_msg
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO schema_migrations (version, description)
VALUES ('V008', 'F1 messaging: per-user hide, clear, archive, edit, delete for everyone, and reply quotes');
