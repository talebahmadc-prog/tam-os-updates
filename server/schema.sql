-- D1 schema for the TAM OS Store admin backend.

CREATE TABLE IF NOT EXISTS users (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  username     TEXT NOT NULL UNIQUE,
  pass_hash    TEXT NOT NULL,          -- PBKDF2-SHA256 derived key (hex)
  pass_salt    TEXT NOT NULL,          -- 16-byte salt (hex)
  pass_iter    INTEGER NOT NULL,       -- iteration count used
  role         TEXT NOT NULL DEFAULT 'uploader',  -- 'admin' | 'uploader'
  active       INTEGER NOT NULL DEFAULT 1,
  failed_tries INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_login   INTEGER
);

-- Self-contained sessions: hold username + role so they work for both local
-- store accounts and delegated distributor (reseller) logins.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,         -- SHA-256(hex) of the cookie token
  username   TEXT NOT NULL,
  role       TEXT NOT NULL,            -- 'admin' | 'uploader'
  csrf       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(username);

-- Audit trail: who uploaded/changed what.
CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor      TEXT NOT NULL,            -- username
  action     TEXT NOT NULL,           -- 'upload_apk' | 'edit_app' | 'edit_vehicle' | 'user_*' ...
  target     TEXT,                    -- app id / vehicle id / username
  detail     TEXT,                    -- free-form JSON
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at);

-- Daily Factory Pass codes (6 digits, single-use, 24h). This table was created by hand
-- in the live D1 and was missing from this file; IF NOT EXISTS makes it a no-op there.
CREATE TABLE IF NOT EXISTS factory_codes (
  code       TEXT PRIMARY KEY,
  vin        TEXT,
  created_by TEXT,
  created_at INTEGER,
  expires_at INTEGER,
  used_at    INTEGER
);

-- Long passes (100 / 300 days) live in their own tables: see migrate-long-pass.sql.
-- ...then run migrate-vehicles.sql once (vehicles, notice receipts, apps sent to one vehicle).
-- Notices in several languages: run migrate-notice-lang.sql once (after migrate-vehicles.sql).
-- Notices for chosen models only: run migrate-notice-models.sql once (after migrate-notice-lang.sql).
-- Platform settings (install methods): run migrate-settings.sql once.
