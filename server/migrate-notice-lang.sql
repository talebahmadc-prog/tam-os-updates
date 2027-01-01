-- A notice can carry its text in more than one language (English / Arabic / Russian).
-- Each car shows the text that matches the language its store is set to.
-- Run ONCE, after migrate-vehicles.sql:
--   npx wrangler d1 execute tam-os-store-db --remote --file=./migrate-notice-lang.sql
-- notices.title / notices.body stay as the default text (older stores show only that).
ALTER TABLE notices ADD COLUMN i18n TEXT;   -- JSON: {"en":{"title","body"},"ar":{…},"ru":{…}} or NULL
