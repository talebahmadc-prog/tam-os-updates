-- Vehicles: one row per car that has had a code accepted (daily or long), plus notice
-- receipts, apps sent to one vehicle with their install status, and notices that carry
-- an app.
--
-- Run ONCE, after migrate-long-pass.sql (ALTER TABLE cannot be repeated):
--   wrangler d1 execute tam-os-store-db --remote --file=./migrate-vehicles.sql

-- The token is the car's identity. It is random, stored here only as a hash, and is
-- handed out only at the moment a code is accepted - never for a VIN a client claims.
-- A vehicle's long pass (if it has one) is the passes row with the same token_hash.
CREATE TABLE IF NOT EXISTS vehicles (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  vin        TEXT NOT NULL DEFAULT '',   -- '' = the unit exposes no VIN (bound to its device id)
  device     TEXT NOT NULL DEFAULT '',
  vehicle    TEXT,                       -- model id picked in the store
  owner      TEXT,                       -- who issued the last code it accepted
  app_ver    INTEGER,                    -- store versionCode it last reported
  first_seen INTEGER NOT NULL,
  last_seen  INTEGER,
  code_at    INTEGER                     -- last time a code was accepted
);
CREATE INDEX IF NOT EXISTS idx_vehicles_owner ON vehicles(owner);

-- Apps shown to ONE vehicle on top of the public list, and whether the car says it has
-- them installed (self-reported by the store app on every sync).
CREATE TABLE IF NOT EXISTS vehicle_apps (
  vehicle_id    INTEGER NOT NULL,
  app_id        TEXT NOT NULL,
  assigned_by   TEXT,
  assigned_at   INTEGER,
  installed_ver INTEGER,                 -- NULL = not installed
  installed_at  INTEGER,
  checked_at    INTEGER,                 -- last time the car reported on it
  PRIMARY KEY (vehicle_id, app_id)
);

-- First time a notice appeared on a vehicle's screen / was acknowledged there.
CREATE TABLE IF NOT EXISTS notice_receipts (
  notice_id  INTEGER NOT NULL,
  vehicle_id INTEGER NOT NULL,
  shown_at   INTEGER,
  read_at    INTEGER,
  PRIMARY KEY (notice_id, vehicle_id)
);

-- Notices are now addressed to a vehicle (NULL = every vehicle) and may carry an app.
ALTER TABLE notices ADD COLUMN vehicle_id INTEGER;
ALTER TABLE notices ADD COLUMN app_id TEXT;

-- Carry over what exists: every long pass becomes a vehicle, with its apps and notices.
INSERT INTO vehicles (token_hash, vin, device, vehicle, owner, first_seen, last_seen, code_at)
  SELECT p.token_hash, p.vin, p.device, p.vehicle, p.created_by, p.created_at, p.last_seen, p.created_at
  FROM passes p WHERE NOT EXISTS (SELECT 1 FROM vehicles v WHERE v.token_hash = p.token_hash);
INSERT OR IGNORE INTO vehicle_apps (vehicle_id, app_id, assigned_at)
  SELECT v.id, a.app_id, CAST(strftime('%s','now') AS INTEGER)
  FROM pass_apps a JOIN passes p ON p.id = a.pass_id JOIN vehicles v ON v.token_hash = p.token_hash;
UPDATE notices SET vehicle_id = (
  SELECT v.id FROM passes p JOIN vehicles v ON v.token_hash = p.token_hash WHERE p.id = notices.pass_id
) WHERE pass_id IS NOT NULL AND vehicle_id IS NULL;
