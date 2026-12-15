-- UniMart V007: Enforce Maximum One Emoji Reaction Per User Per Message (MySQL 8.0)
-- Target databases: unimart (development) and unimart_test (isolated tests)
-- Preserves V001__foundation.sql through V006__messaging.sql untouched.

SET NAMES utf8mb4;

-- If any user previously added multiple different reactions on the same message under V006,
-- retain only their most recent reaction using (created_at DESC, emoji DESC) as a deterministic
-- total-order tie-breaker (emoji uses utf8mb4_bin collation).
DELETE mr
FROM message_reactions mr
INNER JOIN (
  SELECT message_id,
         user_id,
         emoji,
         ROW_NUMBER() OVER (
           PARTITION BY message_id, user_id
           ORDER BY created_at DESC, emoji DESC
         ) AS rn
  FROM message_reactions
) ranked
  ON ranked.message_id = mr.message_id
 AND ranked.user_id = mr.user_id
 AND ranked.emoji = mr.emoji
WHERE ranked.rn > 1;

-- Replace (message_id, user_id, emoji) primary key with (message_id, user_id)
-- so MySQL atomically enforces at most one reaction per user per message.
ALTER TABLE message_reactions
  DROP PRIMARY KEY,
  ADD PRIMARY KEY (message_id, user_id);

INSERT INTO schema_migrations (version, description)
VALUES ('V007', 'Enforce one emoji reaction per user per message');
