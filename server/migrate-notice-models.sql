-- Notices for chosen vehicle models only.
-- Run ONCE, after migrate-notice-lang.sql, and BEFORE deploying the worker that reads it
-- (ALTER TABLE cannot be repeated):
--   npx wrangler d1 execute tam-os-store-db --remote --file=./migrate-notice-models.sql
-- NULL = every model. Otherwise the model ids with a comma on both ends: ",neta-x,neta-s,"
ALTER TABLE notices ADD COLUMN models TEXT;
