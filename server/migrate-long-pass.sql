-- Long passes (100 / 300 days). Run once against D1 before deploying the worker that
-- serves /api/pass/*. Safe to re-run: everything is IF NOT EXISTS, nothing existing changes.
--   wrangler d1 execute tam-os-store-db --remote --file=./migrate-long-pass.sql

-- The code a distributor hands to the customer. Typed once in the car, then dead.
CREATE TABLE IF NOT EXISTS pass_codes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  code         TEXT NOT NULL UNIQUE,   -- 10 random digits
  days         INTEGER NOT NULL,       -- 100 | 300
  vin          TEXT,                   -- optional: only this vehicle may redeem it
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  redeem_by    INTEGER NOT NULL,       -- must be typed before this (30 days after minting)
  used_at      INTEGER,
  cancelled_at INTEGER                 -- cancelled on the platform before it was used
);
CREATE INDEX IF NOT EXISTS idx_pass_codes_by ON pass_codes(created_by);

-- The entitlement a redeemed code turns into. The car holds only the token; we hold
-- only its SHA-256. expires_at never leaves the server.
CREATE TABLE IF NOT EXISTS passes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id     INTEGER NOT NULL UNIQUE,
  token_hash  TEXT NOT NULL UNIQUE,
  vin         TEXT NOT NULL DEFAULT '',   -- bound vehicle ('' = unit exposes no VIN, bound to device)
  device      TEXT NOT NULL DEFAULT '',
  vehicle     TEXT,
  days        INTEGER NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  revoked_at  INTEGER,                    -- disabled on the platform (NULL again when re-enabled)
  revoked_by  TEXT,
  last_seen   INTEGER,
  renew_count INTEGER NOT NULL DEFAULT 0
);

-- Which distributors may mint long codes, and how many (admins always can).
CREATE TABLE IF NOT EXISTS pass_grants (
  username   TEXT PRIMARY KEY,
  max_days   INTEGER NOT NULL,
  quota      INTEGER NOT NULL,
  granted_by TEXT NOT NULL,
  granted_at INTEGER NOT NULL
);

-- Failed code guesses per IP per hour (brute-force brake).
CREATE TABLE IF NOT EXISTS pass_attempts (
  k   TEXT NOT NULL,
  win INTEGER NOT NULL,
  n   INTEGER NOT NULL,
  PRIMARY KEY (k, win)
);

-- Apps the admin shows to ONE vehicle on top of the public list.
CREATE TABLE IF NOT EXISTS pass_apps (
  pass_id INTEGER NOT NULL,
  app_id  TEXT NOT NULL,
  PRIMARY KEY (pass_id, app_id)
);

-- Notices shown inside the store app. pass_id NULL = every vehicle.
CREATE TABLE IF NOT EXISTS notices (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  pass_id    INTEGER,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notices_exp ON notices(expires_at);
