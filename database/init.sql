-- UniMart Database Bootstrap (run once as an administrator account; non-destructive)
-- Before running, verify whether an existing `unimart` database already holds unrelated data.
-- Replace REPLACE_WITH_STRONG_PASSWORD before executing the CREATE USER statement.

CREATE DATABASE IF NOT EXISTS unimart
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

-- Optional dedicated database for automated integration tests:
-- CREATE DATABASE IF NOT EXISTS unimart_test
--   CHARACTER SET utf8mb4
--   COLLATE utf8mb4_unicode_ci;

-- Recommended least-privilege application account (uncomment and supply a strong password):
-- CREATE USER IF NOT EXISTS 'unimart_app'@'127.0.0.1' IDENTIFIED BY 'REPLACE_WITH_STRONG_PASSWORD';
-- GRANT SELECT, INSERT, UPDATE, DELETE ON unimart.* TO 'unimart_app'@'127.0.0.1';
-- GRANT SELECT, INSERT, UPDATE, DELETE ON unimart_test.* TO 'unimart_app'@'127.0.0.1';
-- CREATE USER IF NOT EXISTS 'unimart_app'@'localhost' IDENTIFIED BY 'REPLACE_WITH_STRONG_PASSWORD';
-- GRANT SELECT, INSERT, UPDATE, DELETE ON unimart.* TO 'unimart_app'@'localhost';
-- GRANT SELECT, INSERT, UPDATE, DELETE ON unimart_test.* TO 'unimart_app'@'localhost';
-- FLUSH PRIVILEGES;
