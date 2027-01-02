-- Platform settings kept in the database instead of the (public) repository.
-- Safe to run more than once. Run it BEFORE deploying the worker that reads it:
--   npx wrangler d1 execute tam-os-store-db --remote --file=./migrate-settings.sql
-- k = 'install-methods': how each vehicle model installs apps and which models need the
-- head-unit factory code. The values are written from the platform (admin only) and are
-- never stored in this repository.
CREATE TABLE IF NOT EXISTS settings (
  k          TEXT PRIMARY KEY,
  v          TEXT NOT NULL,
  updated_by TEXT,
  updated_at INTEGER
);
