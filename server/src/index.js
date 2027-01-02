// TAM OS Store — Cloudflare Worker backend.
//
// Responsibilities:
//   * Username/password auth (PBKDF2-SHA256) with roles: 'admin' | 'uploader'.
//   * Admins manage users; uploaders + admins upload APKs and define vehicles.
//   * Uploading an APK: create/reuse a GitHub Release, upload the asset,
//     compute its SHA-256, and update data/apps.json + releases/release-index.json
//     in the public repo via the GitHub API.
//
// The GitHub token lives ONLY here, as the GITHUB_TOKEN secret. It is never
// sent to browsers and never embedded in the Android app.

const PBKDF2_ITER = 100000; // Cloudflare caps deriveBits iterations at 100000
const COOKIE = "tamsid";

// -------------------------------------------------------------------------
// small helpers
// -------------------------------------------------------------------------
const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomHex = (n) => toHex(crypto.getRandomValues(new Uint8Array(n)));

async function sha256hex(str) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(str)));
}
async function sha256hexBytes(bytes) {
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}
async function pbkdf2(password, saltBytes, iter) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations: iter, hash: "SHA-256" }, key, 256,
  );
  return toHex(bits);
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}
const now = () => Math.floor(Date.now() / 1000);

// ---- Factory Pass install gate: single-use codes minted per distributor --------
// A distributor mints a fresh random 6-digit code (stored in factory_codes); the
// app verifies it once (single-use), and installs are then allowed until the next
// China (UTC+8) midnight.
function fpValidUntil(ms = Date.now()) {
  const chinaMs = ms + 8 * 3600 * 1000;
  const nextDayChinaMs = (Math.floor(chinaMs / 86400000) + 1) * 86400000;
  return nextDayChinaMs - 8 * 3600 * 1000; // epoch millis of the next China midnight
}

// ---- Long passes: a code typed ONCE that keeps a vehicle unlocked for 100 / 300 days ----
// Security model (nothing secret or long-lived is ever trusted to the car):
//   * The typed code is 6 random digits (CSPRNG), like a daily code, single-use, and must be typed within
//     LONG_CODE_REDEEM_S (30 days) of being minted. Guessing is throttled per IP in D1 (codeGuard:
//     one wrong code locks the address for a minute, ten lock it for the hour), independently
//     of the optional RL binding.
//   * Redeeming it creates an entitlement row HERE, bound to the vehicle's VIN (or device
//     id when the unit exposes no VIN). The car only receives a random 256-bit token; we
//     store just its SHA-256, so a database leak can't be replayed.
//   * The app never learns when the pass ends. Every day it silently calls
//     /api/pass/renew and gets the normal <=24h window (+ that day's factory code), so
//     revoking a pass on the platform takes effect within a day and the car's clock can't
//     stretch it. No key, algorithm or future code ever leaves the server.
//   * Old app versions only know /api/factory-pass/verify, which never looks at long
//     codes, so an outdated unit can't burn one.
const LONG_PASS_DAYS = [100, 300];
const LONG_CODE_LEN = 6;                   // every typed code is 6 digits, daily or long
const LONG_CODE_LENS = [6, 10];            // 10 = long codes minted before they became 6 digits
const CODE_LOCK_S = 60;                    // after a wrong code: nothing is checked for this long
const LONG_CODE_REDEEM_S = 30 * 86400;     // a minted code may be typed any time within a month
const PASS_MAX_FAILS_PER_HOUR = 10;
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const APP_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NOTICE_MAX_DAYS = 90;
// Plain text only: drop control characters, collapse runs of blank space, cap the length.
const cleanText = (v, max) => String(v || "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/[ \t]+/g, " ").trim().slice(0, max);

function randomDigits(n) {
  let out = "";
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < 250 && out.length < n) out += String(b % 10);   // 250 = no modulo bias
    }
  }
  return out;
}

// Wrong-code guard per address, kept in D1 so it holds with or without env.RL (which lets
// requests through when it is missing). After a wrong code nothing is looked up for
// CODE_LOCK_S, and an address gets at most PASS_MAX_FAILS_PER_HOUR wrong codes an hour.
// Rows: ("ip:<addr>", <hour>) = wrong codes that hour; ("last:<addr>", -1) = time of the last one.
async function codeGuardWait(env, ip) {      // seconds this address must still wait; 0 = it may try
  const nowS = now(), win = Math.floor(nowS / 3600);
  const rows = (await env.DB.prepare("SELECT win, n FROM pass_attempts WHERE (k=? AND win=?) OR (k=? AND win=-1)")
    .bind("ip:" + ip, win, "last:" + ip).all()).results || [];
  let wait = 0;
  for (const r of rows) {
    if (r.win === -1) wait = Math.max(wait, r.n + CODE_LOCK_S - nowS);
    else if (r.n >= PASS_MAX_FAILS_PER_HOUR) wait = Math.max(wait, (win + 1) * 3600 - nowS);
  }
  return Math.max(0, wait);
}
async function codeGuardFail(env, ip) {
  const nowS = now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO pass_attempts (k, win, n) VALUES (?,?,1) ON CONFLICT(k, win) DO UPDATE SET n = n + 1").bind("ip:" + ip, Math.floor(nowS / 3600)),
    env.DB.prepare("INSERT INTO pass_attempts (k, win, n) VALUES (?,-1,?) ON CONFLICT(k, win) DO UPDATE SET n = excluded.n").bind("last:" + ip, nowS),
  ]);
}
const codeGuardSweep = (env) => env.DB.prepare("DELETE FROM pass_attempts WHERE (win >= 0 AND win < ?) OR (win = -1 AND n < ?)")
  .bind(Math.floor(now() / 3600) - 48, now() - 3600).run().catch(() => {});
const waitAnswer = (wait, H) => json({ ok: false, error: "wait", retry_after: wait }, 429, { ...H, "retry-after": String(wait) });
// A fresh 6-digit code that is not live as a daily code nor as a long code.
async function freshCode(env) {
  const nowS = now();
  for (let i = 0; i < 12; i++) {
    const c = randomDigits(6);
    if (c[0] === "0") continue;
    const live = await env.DB.prepare(
      "SELECT 1 AS x FROM factory_codes WHERE code=? AND used_at IS NULL AND expires_at>? " +
      "UNION ALL SELECT 1 FROM pass_codes WHERE code=? AND used_at IS NULL AND cancelled_at IS NULL AND redeem_by>?"
    ).bind(c, nowS, c, nowS).first();
    if (!live) return c;
  }
  return null;
}

// ---- Install methods: how each vehicle model installs, and which models need the
// head-unit factory code. Kept in D1 (settings, k = 'install-methods'), written from the
// platform by an admin - not in the repository, which is public. Until an admin has
// saved one, the old repository file is read so nothing changes on the day of the switch.
const INSTALL_DEFAULT = { installer: "session", installerPackage: "", reinstall: true, allowDowngrade: true, grantAll: true };
let installCache = null;                     // { at, cfg, source, by, when } - a few seconds, per isolate
async function installMethods(env, fresh = false) {
  if (!fresh && installCache && Date.now() - installCache.at < 20000) return installCache;
  let out = null;
  try {
    const r = await env.DB.prepare("SELECT v, updated_by, updated_at FROM settings WHERE k='install-methods'").first();
    if (r) out = { cfg: JSON.parse(r.v) || {}, source: "platform", by: r.updated_by || "", when: r.updated_at || 0 };
  } catch (_e) { /* table not there yet, or unreadable: fall through */ }
  if (!out) {
    try { out = { cfg: (await new GitHub(env).getFile("data/install-methods.json")).data || {}, source: "repo", by: "", when: 0 }; }
    catch (_e) { return { cfg: {}, source: "none", by: "", when: 0, at: 0 }; }    // unreadable: not cached, no factory codes
  }
  installCache = { ...out, at: Date.now() };
  return installCache;
}
const recipeFor = (cfg, model) => ({ ...INSTALL_DEFAULT, ...(cfg.default || {}), ...((cfg.vehicles && cfg.vehicles[model]) || {}) });
// What an admin saves: checked field by field, everything else dropped. Throws a sentence.
function cleanInstallMethods(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("the install methods must be a JSON object");
  const ARG = /^[^\u0000-\u001f\u007f]{1,300}$/;
  const steps = (v, what) => {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > 8) throw new Error(what + ": up to 8 steps, each a list of words");
    return v.map((st) => {
      if (!Array.isArray(st) || !st.length || st.length > 24 || st.some((a) => typeof a !== "string" || !ARG.test(a))) throw new Error(what + ": each step is a list of 1-24 plain words");
      return st.slice();
    });
  };
  const recipe = (r, what) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new Error(what + " must be an object");
    const o = {};
    if (r.installer !== undefined) { if (!["session", "steps"].includes(r.installer)) throw new Error(what + ': installer is "session" or "steps"'); o.installer = r.installer; }
    if (r.installerPackage !== undefined) { if (typeof r.installerPackage !== "string" || !/^[A-Za-z0-9._]{0,200}$/.test(r.installerPackage)) throw new Error(what + ": bad installerPackage"); o.installerPackage = r.installerPackage; }
    for (const k of ["reinstall", "allowDowngrade", "grantAll"]) if (r[k] !== undefined) { if (typeof r[k] !== "boolean") throw new Error(what + ": " + k + " is true or false"); o[k] = r[k]; }
    const st = steps(r.steps, what + " steps"), cl = steps(r.cleanup, what + " cleanup");
    if (st) o.steps = st;
    if (cl) o.cleanup = cl;
    if (r.expect !== undefined) { if (typeof r.expect !== "string" || r.expect.length > 60) throw new Error(what + ": bad expect"); o.expect = r.expect; }
    if (o.installer === "steps" && !(o.steps && o.steps.length)) throw new Error(what + ': installer "steps" needs at least one step');
    return o;
  };
  const models = (v, what) => {
    if (!Array.isArray(v) || v.length > 60 || v.some((m) => typeof m !== "string" || !MODEL_ID_RE.test(m))) throw new Error(what + " must be a list of model ids");
    return [...new Set(v)];
  };
  const out = { factoryCodeVehicles: models(input.factoryCodeVehicles || [], "factoryCodeVehicles"), serveOldStores: input.serveOldStores !== false,
    default: recipe(input.default || {}, "default"), vehicles: {} };
  const veh = input.vehicles || {};
  if (typeof veh !== "object" || Array.isArray(veh) || Object.keys(veh).length > 60) throw new Error("vehicles must be an object keyed by model id");
  for (const [id, r] of Object.entries(veh)) {
    if (!MODEL_ID_RE.test(id)) throw new Error("bad model id: " + id.slice(0, 40));
    out.vehicles[id] = recipe(r, id);
  }
  return out;
}
// May this car install right now? A long pass that is running and not disabled, or a code
// accepted since the last China midnight (the same window the store itself is given).
async function vehicleEntitled(env, v) {
  const nowS = now();
  const p = await env.DB.prepare("SELECT expires_at, revoked_at FROM passes WHERE token_hash=?").bind(v.token_hash).first();
  if (p && p.expires_at > nowS && !p.revoked_at) return true;
  if (!v.code_at || fpValidUntil(v.code_at * 1000) <= nowS * 1000) return false;
  return !(p && p.revoked_at && p.revoked_at >= v.code_at);      // disabled after that code: locked
}

// Today's real head-unit factory code for a vehicle, or null. Same rules as the daily
// gate: only vehicles on data/install-methods.json -> factoryCodeVehicles, only a real
// 17-char VIN, and any failure means "no code" (the gate itself still opens).
// ---- Vehicles ----
// One row per car that has had a code accepted (daily or long). The row's token is the
// car's identity: random, stored only as a hash, and handed out only at the moment a
// code is accepted - never for a VIN that a client merely claims. Everything addressed
// to one vehicle (notices, apps, a long pass granted from the platform) goes to the
// holder of that token, and only while it still reports the VIN / device it is bound to.
// A vehicle's long pass, if it has one, is the passes row with the same token_hash.
const NOTICE_LANGS = ["en", "ar", "ru"];
// A notice for every vehicle may be narrowed to some models. They are kept as the model
// ids with a comma on both ends (",neta-x,neta-s,") so one id can never match inside a
// longer one; NULL = every model.
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const noticeModels = (raw) => String(raw || "").split(",").filter(Boolean);
const FOR_MODEL = "(models IS NULL OR instr(models, ?) > 0)";
const modelKey = (m) => "," + (MODEL_ID_RE.test(m) ? m : "") + ",";   // no model: only notices for every model
// Stored notice translations -> a clean { lang: { title, body } } object ({} when none / unreadable).
function noticeTexts(raw) {
  const out = {};
  if (!raw) return out;
  try {
    const o = JSON.parse(raw);
    for (const l of NOTICE_LANGS) if (o && o[l] && typeof o[l].title === "string" && typeof o[l].body === "string") out[l] = { title: o[l].title, body: o[l].body };
  } catch (_e) { /* ignore */ }
  return out;
}
const VEHICLE_CLIENT = 28;               // first store versionCode that keeps a vehicle token
const ONE_BOX_CLIENT = 30;               // first store that types a long code in the daily-code box
const PASS_MAX_AHEAD_S = 800 * 86400;    // a pass can never end further away than this
const vehicleBound = (v, vin, device) => (v.vin ? v.vin === vin : (!!v.device && v.device === device));
async function vehicleByToken(env, token) {
  if (!TOKEN_RE.test(String(token || ""))) return null;
  const th = await sha256hex(token);
  let v = await env.DB.prepare("SELECT * FROM vehicles WHERE token_hash=?").bind(th).first();
  if (!v) {
    // A long pass with no vehicle row yet (redeemed before vehicles existed): adopt it.
    const p = await env.DB.prepare("SELECT vin, device, vehicle, created_by, created_at, last_seen FROM passes WHERE token_hash=?").bind(th).first();
    if (!p) return null;
    await env.DB.prepare(
      "INSERT OR IGNORE INTO vehicles (token_hash, vin, device, vehicle, owner, first_seen, last_seen, code_at) VALUES (?,?,?,?,?,?,?,?)"
    ).bind(th, p.vin, p.device, p.vehicle, p.created_by, p.created_at, p.last_seen, p.created_at).run();
    v = await env.DB.prepare("SELECT * FROM vehicles WHERE token_hash=?").bind(th).first();
  }
  return v;
}
// A code was just accepted for this car. Refresh its row, or make one. `newToken` is set
// when the caller already issued a token (long-code redeem). Returns the token the car
// must keep from now on, or null when it keeps the one it has.
async function vehicleAfterCode(env, { oldToken, newToken, vin, device, vehicle, owner, ver }) {
  if (!vin && !device) return null;
  const nowS = now();
  const old = await vehicleByToken(env, oldToken);
  if (old && vehicleBound(old, vin, device)) {
    await env.DB.prepare(
      "UPDATE vehicles SET token_hash=COALESCE(?, token_hash), vin=CASE WHEN vin='' THEN ? ELSE vin END, " +
      "device=CASE WHEN ?<>'' THEN ? ELSE device END, vehicle=?, owner=?, app_ver=COALESCE(?, app_ver), last_seen=?, code_at=? WHERE id=?"
    ).bind(newToken ? await sha256hex(newToken) : null, vin, device, device, vehicle, owner, ver || null, nowS, nowS, old.id).run();
    return newToken || null;
  }
  // No row, or the token belongs to another car (a copied app): this car gets its own.
  const token = newToken || randomHex(32);
  await env.DB.prepare(
    "INSERT INTO vehicles (token_hash, vin, device, vehicle, owner, app_ver, first_seen, last_seen, code_at) VALUES (?,?,?,?,?,?,?,?,?)"
  ).bind(await sha256hex(token), vin, device, vehicle, owner, ver || null, nowS, nowS, nowS).run();
  return token;
}
// A long-pass code was typed (through either endpoint). Claims it and starts the pass.
async function redeemLong(env, b, ip, H, code) {
  const vinIn = String(b.vin || "").trim().toUpperCase();
  const vin = VIN_RE.test(vinIn) ? vinIn : "";
  const device = DEVICE_RE.test(String(b.device || "")) ? String(b.device) : "";
  const vehicle = String(b.vehicle || "").trim().slice(0, 64);
  const bad = async () => { await codeGuardFail(env, ip); return json({ ok: false }, 200, H); };
  const nowS = now();
  const row = await env.DB.prepare(
    "SELECT id, days, vin, created_by, redeem_by, used_at, cancelled_at FROM pass_codes WHERE code=?"
  ).bind(code).first();
  if (!row || row.used_at || row.cancelled_at || row.redeem_by <= nowS) return bad();
  if (!vin && !device) return json({ ok: false, error: "vehicle id required" }, 400, H);
  if (row.vin && row.vin !== vin) return bad();           // minted for another vehicle: not claimed
  // Claim the code and create the pass in ONE transaction: the pass row is only written
  // if the code is still unused, and a failure can never burn a code without a pass.
  const token = randomHex(32);
  const expires = nowS + row.days * 86400;
  let claimed = false;
  try {
    const res = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO passes (code_id, token_hash, vin, device, vehicle, days, created_by, created_at, expires_at, last_seen, renew_count) " +
        "SELECT id, ?, ?, ?, ?, days, created_by, ?, ?, ?, 0 FROM pass_codes WHERE id=? AND used_at IS NULL AND cancelled_at IS NULL"
      ).bind(await sha256hex(token), vin, device, vehicle, nowS, expires, nowS, row.id),
      env.DB.prepare("UPDATE pass_codes SET used_at=? WHERE id=? AND used_at IS NULL AND cancelled_at IS NULL").bind(nowS, row.id),
    ]);
    claimed = !!(res && res[0] && res[0].meta && res[0].meta.changes === 1);
  } catch (_e) { claimed = false; }
  if (!claimed) return bad();
  try {
    await vehicleAfterCode(env, { oldToken: b.token, newToken: token, vin, device, vehicle, owner: row.created_by, ver: parseInt(b.ver, 10) || 0 });
  } catch (_e) { /* the pass itself is already valid */ }
  await audit(env, "vehicle", "long_pass_redeem", String(row.id), { vin: vin || "device", days: row.days });
  return json({
    ok: true, long: true, token,
    valid_until: Math.min(fpValidUntil(), expires * 1000),   // one day at a time - never the real end date
    factory_code: await factoryCodeFor(env, vin, vehicle),
  }, 200, H);
}
async function factoryCodeFor(env, vin, vehicle) {
  if (!env.STORE_BRIDGE_SECRET || !env.LICENSING || !VIN_RE.test(vin)) return null;
  try {
    const { cfg } = await installMethods(env);
    if (!Array.isArray(cfg.factoryCodeVehicles) || !cfg.factoryCodeVehicles.includes(vehicle)) return null;
    const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-factory", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Store-Bridge": env.STORE_BRIDGE_SECRET },
      body: JSON.stringify({ vin }),
    }));
    const d = await resp.json().catch(() => ({}));
    return d && d.ok && d.code ? d.code : null;
  } catch (_e) { return null; }
}

// What a signed-in user may mint: admins everything; a distributor only what an admin
// granted (longest duration + how many codes in total).
async function longPassAllowance(env, user) {
  if (user.role === "admin") return { days: LONG_PASS_DAYS, left: null };
  const g = await env.DB.prepare("SELECT max_days, quota FROM pass_grants WHERE username=?").bind(user.username).first();
  if (!g) return { days: [], left: 0 };
  const used = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM pass_codes WHERE created_by=? AND cancelled_at IS NULL"
  ).bind(user.username).first();
  return { days: LONG_PASS_DAYS.filter((d) => d <= g.max_days), left: Math.max(0, g.quota - ((used && used.n) || 0)) };
}

// base64 <-> utf8 text (for GitHub Contents API)
function b64encodeUtf8(str) {
  const bytes = enc.encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// -------------------------------------------------------------------------
// auth / sessions
// -------------------------------------------------------------------------
function parseCookie(req, name) {
  const h = req.headers.get("cookie") || "";
  for (const part of h.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

async function currentUser(req, env) {
  const token = parseCookie(req, COOKIE);
  if (!token) return null;
  const sid = await sha256hex(token);
  const row = await env.DB.prepare(
    `SELECT id, username, role, csrf, expires_at FROM sessions WHERE id = ?`
  ).bind(sid).first();
  if (!row) return null;
  if (row.expires_at < now()) {
    await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(sid).run();
    return null;
  }
  return { sid, csrf: row.csrf, username: row.username, role: row.role };
}

// Create a session row (self-contained: holds username + role, so it works for
// both local accounts and delegated distributor logins). Returns cookie material.
async function createSession(env, username, role) {
  const token = randomHex(32);
  const sid = await sha256hex(token);
  const csrf = randomHex(16);
  const ttl = parseInt(env.SESSION_TTL_SECONDS || "43200", 10);
  await env.DB.prepare(
    `INSERT INTO sessions (id, username, role, csrf, created_at, expires_at) VALUES (?,?,?,?,?,?)`
  ).bind(sid, username, role, csrf, now(), now() + ttl).run();
  return { token, csrf, ttl };
}

function cookieHeader(token, ttl) {
  const attrs = `Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${ttl}`;
  return `${COOKIE}=${token}; ${attrs}`;
}

async function audit(env, actor, action, target, detail) {
  await env.DB.prepare(
    `INSERT INTO audit_log (actor, action, target, detail, created_at) VALUES (?,?,?,?,?)`
  ).bind(actor, action, target || null, detail ? JSON.stringify(detail) : null, now()).run();
}

// -------------------------------------------------------------------------
// GitHub API
// -------------------------------------------------------------------------
class GitHub {
  constructor(env) {
    this.owner = env.GITHUB_OWNER;
    this.repo = env.GITHUB_REPO;
    this.branch = env.GITHUB_BRANCH || "main";
    this.token = env.GITHUB_TOKEN;
    this.base = `https://api.github.com/repos/${this.owner}/${this.repo}`;
  }
  headers(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "tam-os-store",
      "X-GitHub-Api-Version": "2022-11-28",
      ...extra,
    };
  }
  async getFile(path) {
    const r = await fetch(`${this.base}/contents/${path}?ref=${this.branch}`, { headers: this.headers() });
    if (r.status === 404) return { sha: null, data: null };
    if (!r.ok) throw new Error(`GitHub getFile ${path}: ${r.status} ${await r.text()}`);
    const j = await r.json();
    return { sha: j.sha, data: JSON.parse(b64decodeUtf8(j.content)) };
  }
  async putFile(path, obj, sha, message) {
    const body = {
      message, branch: this.branch,
      content: b64encodeUtf8(JSON.stringify(obj, null, 2) + "\n"),
    };
    if (sha) body.sha = sha;
    const r = await fetch(`${this.base}/contents/${path}`, {
      method: "PUT", headers: this.headers(), body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`GitHub putFile ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  }
  async ensureRelease(tag, name) {
    let r = await fetch(`${this.base}/releases/tags/${encodeURIComponent(tag)}`, { headers: this.headers() });
    if (r.ok) return r.json();
    if (r.status !== 404) throw new Error(`GitHub release lookup: ${r.status} ${await r.text()}`);
    r = await fetch(`${this.base}/releases`, {
      method: "POST", headers: this.headers(),
      body: JSON.stringify({ tag_name: tag, name: name || tag, target_commitish: this.branch }),
    });
    if (!r.ok) throw new Error(`GitHub create release: ${r.status} ${await r.text()}`);
    return r.json();
  }
  async uploadAsset(release, fileName, bytes, contentType) {
    // remove an existing asset with the same name (idempotent re-upload)
    const existing = (release.assets || []).find((a) => a.name === fileName);
    if (existing) {
      await fetch(`${this.base}/releases/assets/${existing.id}`, { method: "DELETE", headers: this.headers() });
    }
    const url = `https://uploads.github.com/repos/${this.owner}/${this.repo}/releases/${release.id}/assets?name=${encodeURIComponent(fileName)}`;
    const r = await fetch(url, {
      method: "POST",
      headers: this.headers({ "Content-Type": contentType || "application/vnd.android.package-archive" }),
      body: bytes,
    });
    if (!r.ok) throw new Error(`GitHub upload asset: ${r.status} ${await r.text()}`);
    return r.json(); // has browser_download_url
  }
}

// -------------------------------------------------------------------------
// data mutations (apps.json / vehicles.json / release-index.json)
// -------------------------------------------------------------------------
function upsertAppRelease(appsDoc, meta, release) {
  appsDoc.apps ||= [];
  let app = appsDoc.apps.find((a) => a.id === meta.appId);
  if (!app) {
    app = {
      id: meta.appId, name: meta.name || meta.appId,
      packageName: meta.packageName || "", category: meta.category || "tools",
      tags: meta.tags || [], enabled: true,
      private: !!meta.private, code: meta.code || "",
      compatibility: meta.compatibility || { allVehicles: false, vehicles: [], require: {} },
      releases: [],
    };
    appsDoc.apps.push(app);
  } else {
    if (meta.name) app.name = meta.name;
    if (meta.packageName) app.packageName = meta.packageName;
    if (meta.category) app.category = meta.category;
    if (meta.compatibility) app.compatibility = meta.compatibility;
    if (meta.private !== undefined) app.private = !!meta.private;
    if (meta.code !== undefined && meta.code !== "") app.code = meta.code;
  }
  app.releases = (app.releases || []).filter((r) => r.variant !== release.variant);
  app.releases.push(release);
  appsDoc.updatedAt = new Date().toISOString().slice(0, 10);
  return app;
}

function upsertReleaseIndex(idxDoc, tag, asset) {
  idxDoc.releases ||= [];
  let rel = idxDoc.releases.find((r) => r.tag === tag);
  if (!rel) { rel = { tag, name: tag, vehicles: [], assets: [] }; idxDoc.releases.push(rel); }
  rel.assets = (rel.assets || []).filter((a) => !(a.appId === asset.appId && a.fileName === asset.fileName));
  rel.assets.push(asset);
  idxDoc.updatedAt = new Date().toISOString().slice(0, 10);
}

// -------------------------------------------------------------------------
// router
// -------------------------------------------------------------------------
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (!path.startsWith("/api/")) return env.ASSETS.fetch(req); // static (login UI, SPA)
      return await api(req, env, path);
    } catch (e) {
      console.log("api error", path, String(e && e.message || e));
      return json({ error: "internal error" }, 500);   // don't leak upstream/GitHub detail
    }
  },
};

// Per-isolate short cache for apps.json so brute-force on /api/private-app does not
// hammer the shared GitHub token (5000 req/hr) and DoS the rest of the store.
let _appsCache = { at: 0, apps: null };
async function cachedApps(env) {
  const t = Date.now();
  if (_appsCache.apps && t - _appsCache.at < 30000) return _appsCache.apps;
  const apps = (await new GitHub(env).getFile("data/apps.json")).data?.apps || [];
  _appsCache = { at: t, apps };
  return apps;
}
const clientIp = (req) => req.headers.get("cf-connecting-ip") || "0";
// Rate-limit helper: true = allowed, false = over limit. No-op when binding absent.
async function rl(env, key) {
  if (!env.RL) return true;
  try { return (await env.RL.limit({ key })).success; } catch (_e) { return true; }
}

async function api(req, env, path) {
  const method = req.method;

  // ---- login ----
  // The store has NO separate accounts: every login (distributor AND admin) is a
  // Neta licensing account (https://neta-licensing.netau.workers.dev). A reseller
  // signs in as a distributor ("uploader"); a licensing admin signs in as the store
  // admin. The store only asks the licensing Worker to verify — it never keeps its
  // own user table.
  if (path === "/api/login" && method === "POST") {
    const { username, password } = await req.json().catch(() => ({}));
    if (!username || !password) return json({ error: "username and password required" }, 400);
    const bad = () => json({ error: "invalid credentials" }, 401);

    // distributor (reseller) login — delegated to the licensing Worker through a
    // service binding (same account; a plain fetch to its workers.dev URL is
    // blocked with Cloudflare error 1042). The store calls only the licensing
    // HTTP endpoint; it has no access to the licensing database.
    if (env.LICENSING) {
      try {
        const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/login", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        }));
        if (resp.ok) {
          const s = await createSession(env, username, "uploader");
          await audit(env, username, "login_distributor", username);
          return json({ ok: true, username, role: "uploader", csrf: s.csrf },
            200, { "Set-Cookie": cookieHeader(s.token, s.ttl) });
        }
      } catch (_e) { /* fall through */ }

      // licensing ADMIN -> store ADMIN (same account as neta-licensing /admin).
      try {
        const resp = await env.LICENSING.fetch(new Request("https://licensing/api/admin/login", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        }));
        if (resp.ok) {
          const d = await resp.json().catch(() => ({}));
          if (d && d.token) {
            const s = await createSession(env, username, "admin");
            await audit(env, username, "login_admin_licensing", username);
            return json({ ok: true, username, role: "admin", csrf: s.csrf },
              200, { "Set-Cookie": cookieHeader(s.token, s.ttl) });
          }
        }
      } catch (_e) { /* fall through to invalid credentials */ }
    }
    return bad();
  }

  // ---- activate (app first-use): validate a distributor's credentials online ----
  // No session is created — the app just needs a yes/no. Delegates to the
  // licensing system (same reseller accounts) via the service binding.
  if (path === "/api/activate" && method === "POST") {
    const { code, username, password, device_id } = await req.json().catch(() => ({}));
    if (!device_id) return json({ ok: false, error: "device id required" }, 400);
    const byCode = !!code;
    if (!byCode && (!username || !password)) return json({ ok: false, error: "username and password required" }, 400);
    if (env.LICENSING) {
      try {
        // charges the 'tam-store' product (2 tokens) once per device. Either a
        // one-time distributor code, or the distributor's own credentials.
        const payload = byCode ? { code, device_id } : { username, password, device_id };
        const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-activate", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }));
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data.ok) {
          await audit(env, byCode ? "code" : username, "activate_store", device_id, { via: data.via, tokens_left: data.tokens_left, reused: !!data.reused });
          return json({ ok: true, username: username || null, via: data.via, tokens_left: data.tokens_left, distributor: data.distributor || null });
        }
        return json({ ok: false, error: data.error || "activation failed" }, resp.status || 401);
      } catch (_e) { /* fall through */ }
    }
    return json({ ok: false, error: "invalid credentials" }, 401);
  }

  // ---- PUBLIC catalog + self-update version, fresh from GitHub (no CDN cache) ----
  // The app reads these instead of raw.githubusercontent so new apps/updates and
  // store self-updates appear instantly instead of after GitHub's ~5-min CDN TTL.
  if (path === "/api/catalog" && method === "GET") {
    try {
      const g = new GitHub(env);
      const [apps, vehicles, categories] = await Promise.all([
        g.getFile("data/apps.json"), g.getFile("data/vehicles.json"), g.getFile("data/categories.json"),
      ]);
      return json({
        apps: (apps.data?.apps || []).filter((a) => !a.private),   // private apps are code-only
        vehicles: vehicles.data?.vehicles || [],
        categories: categories.data?.categories || [],
      }, 200, { "cache-control": "no-store", "access-control-allow-origin": "*" });
    } catch (_e) { return json({ error: "catalog unavailable" }, 502, { "access-control-allow-origin": "*" }); }
  }

  // ---- private app by 6-digit code ("Private apps" button in the app) ----
  if (path === "/api/private-app" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (!(await rl(env, "pa:" + clientIp(req)))) return json({ error: "too many attempts, slow down" }, 429, H);
    const { code } = await req.json().catch(() => ({}));
    const c = String(code || "").replace(/\D/g, "");
    if (c.length < 6) return json({ error: "bad code" }, 400, H);
    try {
      const apps = await cachedApps(env);   // cached so brute force can't exhaust the GitHub token
      const app = apps.find((a) => a.private && String(a.code || "") === c && a.enabled !== false);
      if (!app) return json({ error: "invalid code" }, 404, H);
      return json({ ok: true, app }, 200, H);
    } catch (_e) { return json({ error: "unavailable" }, 502, H); }
  }
  if (path === "/api/store-version" && method === "GET") {
    try {
      const g = new GitHub(env);
      const f = await g.getFile("releases/tam-store.json");
      return json(f.data || {}, 200, { "cache-control": "no-store", "access-control-allow-origin": "*" });
    } catch (_e) { return json({ error: "version unavailable" }, 502, { "access-control-allow-origin": "*" }); }
  }

  // ---- how this vehicle installs (store 4.3+): asked for at the moment of an install ----
  // Only for a car the platform knows (its vehicle token, still on the VIN / device the
  // token is bound to) that may install right now. for = "self" is the store updating
  // itself: a known car may always do that, with or without a code.
  if (path === "/api/install-method" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (!(await rl(env, "im:" + clientIp(req)))) return json({ ok: false, error: "rate limited" }, 429, H);
    const b = await req.json().catch(() => ({}));
    const vinIn = String(b.vin || "").trim().toUpperCase();
    const vin = VIN_RE.test(vinIn) ? vinIn : "";
    const device = DEVICE_RE.test(String(b.device || "")) ? String(b.device) : "";
    const locked = () => json({ ok: false, error: "locked" }, 403, H);
    let v = null;
    try { v = await vehicleByToken(env, b.token); } catch (_e) { return json({ ok: false, error: "unavailable" }, 502, H); }
    if (!v || !vehicleBound(v, vin, device)) return locked();
    const entitled = await vehicleEntitled(env, v);
    if (b.for !== "self" && !entitled) return locked();
    // A known car with no valid code may still update the store itself, but it is told
    // nothing about its model: only the plain defaults (the system installer).
    if (!entitled) return json({ ok: true, recipe: { ...INSTALL_DEFAULT } }, 200, H);
    const im = await installMethods(env);
    if (im.source === "none") return json({ ok: false, error: "unavailable" }, 502, H);
    const asked = String(b.vehicle || "").trim().toLowerCase();
    const model = MODEL_ID_RE.test(asked) ? asked : String(v.vehicle || "");
    return json({ ok: true, recipe: recipeFor(im.cfg, model) }, 200, H);
  }
  // ---- stores before 4.3 ask without proving anything ----
  // They get the plain defaults, plus a model's own settings only while "serveOldStores"
  // is on and that model installs the old way. A step-by-step method is never given here.
  if (path === "/api/install-method" && method === "GET") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    try {
      const vehicle = new URL(req.url).searchParams.get("vehicle") || "";
      const { cfg } = await installMethods(env);
      const full = recipeFor(cfg, vehicle);
      const plain = { ...INSTALL_DEFAULT, ...(cfg.default || {}) };
      const recipe = cfg.serveOldStores !== false && full.installer !== "steps" ? full : plain;
      const { steps: _s, cleanup: _c, expect: _e2, ...old } = { ...recipe, installer: "session" };
      return json({ ok: true, vehicle, recipe: old }, 200, H);
    } catch (_e) { return json({ error: "unavailable" }, 502, H); }
  }

  // ---- distributor contact (name + phone) by username, for the app's Factory Pass screen ----
  if (path === "/api/distributor" && method === "GET") {
    const username = new URL(req.url).searchParams.get("username") || "";
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (!(await rl(env, "dist:" + clientIp(req)))) return json({ ok: false, error: "rate limited" }, 429, H);
    if (!username) return json({ ok: false, error: "bad request" }, 400, H);
    if (!env.STORE_BRIDGE_SECRET || !env.LICENSING) return json({ ok: false }, 200, H);
    try {
      const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-distributor", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Store-Bridge": env.STORE_BRIDGE_SECRET },
        body: JSON.stringify({ username }),
      }));
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.ok) return json({ ok: true, name: data.name, phone: data.phone }, 200, H);
      return json({ ok: false }, 200, H);
    } catch (_e) { return json({ ok: false }, 200, H); }
  }

  // ---- online license re-check: the app calls this on launch to stay activated ----
  // Makes the platform authoritative: a device is "active" only if the licensing
  // system still has a tam-store activation for it (by device_id OR VIN) and the
  // distributor account is active. Editing local prefs cannot fake this.
  if (path === "/api/check" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    const { device_id, vin } = await req.json().catch(() => ({}));
    if (!device_id) return json({ active: false, error: "bad request" }, 400, H);
    if (!env.STORE_BRIDGE_SECRET || !env.LICENSING) return json({ active: false, error: "unavailable" }, 200, H);
    try {
      const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-check", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Store-Bridge": env.STORE_BRIDGE_SECRET },
        body: JSON.stringify({ device_id, vin: vin || "" }),
      }));
      const data = await resp.json().catch(() => ({}));
      return json({ active: !!data.active, distributor: data.distributor || null }, 200, H);
    } catch (_e) { return json({ active: false, error: "unreachable" }, 200, H); }
  }

  // ---- APP sends a typed code: a daily code (single-use, 24h) or a long-pass code ----
  // Both kinds are 6 digits, so only the platform can tell which one it is. A wrong code
  // locks that address for CODE_LOCK_S; while locked nothing is looked up or counted.
  if (path === "/api/factory-pass/verify" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    const ip = clientIp(req);
    if (!(await rl(env, "fp:" + ip))) return json({ ok: false, error: "rate limited" }, 429, H);
    const wait = await codeGuardWait(env, ip);
    if (wait > 0) return waitAnswer(wait, H);
    const b = await req.json().catch(() => ({}));
    const vin = String(b.vin || "").trim().toUpperCase();
    const code = String(b.code || "").replace(/\D/g, "");
    const vehicle = String(b.vehicle || "").trim();
    if (code.length < 4) return json({ ok: false, error: "bad input" }, 400, H);
    const ver = parseInt(b.ver, 10) || 0;
    const nowS = now();
    const bad = async () => { await codeGuardFail(env, ip); return json({ ok: false }, 200, H); };
    const row = await env.DB.prepare("SELECT vin, created_by, expires_at, used_at FROM factory_codes WHERE code=?").bind(code).first();
    if (!row || row.used_at || row.expires_at <= nowS) {
      // Not a live daily code. A store that keeps a vehicle token (4.1+) may have typed a
      // long-pass code; older stores cannot hold a pass, so they must not burn one.
      if (ver >= ONE_BOX_CLIENT && LONG_CODE_LENS.includes(code.length)) return redeemLong(env, b, ip, H, code);
      return bad();
    }
    // NOTE: we intentionally do NOT reject on a VIN mismatch. The code's VIN (if any)
    // is informational only — "one vehicle only" is guaranteed by single-use + 24h,
    // not by matching the head-unit's VIN (which often differs by a char from what the
    // distributor typed, and the distributor shouldn't be forced to type it at all).
    // A car is told apart by its VIN, or, on a head unit that exposes none, by its Android
    // device id (the same rule as long passes). With neither the code is left unused and
    // nothing is counted: the store explains it.
    if (!vin && !DEVICE_RE.test(String(b.device || ""))) return json({ ok: false, error: "vin" }, 200, H);
    // single-use: claim atomically
    const claim = await env.DB.prepare("UPDATE factory_codes SET used_at=? WHERE code=? AND used_at IS NULL").bind(nowS, code).run();
    if (!claim.meta || claim.meta.changes !== 1) return bad();
    // The code was valid & claimed. Hand the app today's head-unit factory code for this
    // VIN, when its model is one that needs it (see factoryCodeFor: the key stays with the
    // licensing worker; any failure means "no code" and the gate itself still opens).
    const factory_code = await factoryCodeFor(env, vin, vehicle);
    // Stores that keep a vehicle token (4.1+) get one the first time a code is accepted,
    // so the platform can reach this car later. Older stores get exactly the old answer.
    let vehicleToken = null;
    if (ver >= VEHICLE_CLIENT) {
      try {
        vehicleToken = await vehicleAfterCode(env, {
          oldToken: b.token, vin: VIN_RE.test(vin) ? vin : "",
          device: DEVICE_RE.test(String(b.device || "")) ? String(b.device) : "",
          vehicle: vehicle.slice(0, 64), owner: row.created_by, ver,
        });
      } catch (_e) { /* never let bookkeeping reject a valid code */ }
    }
    return json({ ok: true, valid_until: fpValidUntil(), factory_code, ...(vehicleToken ? { token: vehicleToken } : {}) }, 200, H);
  }

  // ---- APP redeems a LONG pass code (typed once; see "Long passes" above) ----
  if (path === "/api/pass/redeem" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    const ip = clientIp(req);
    if (!(await rl(env, "pr:" + ip))) return json({ ok: false, error: "rate limited" }, 429, H);
    const wait = await codeGuardWait(env, ip);
    if (wait > 0) return waitAnswer(wait, H);
    const b = await req.json().catch(() => ({}));
    const code = String(b.code || "").replace(/\D/g, "");
    if (!LONG_CODE_LENS.includes(code.length)) return json({ ok: false, error: "bad input" }, 400, H);
    const vinOk = VIN_RE.test(String(b.vin || "").trim().toUpperCase()), devOk = DEVICE_RE.test(String(b.device || ""));
    if (!vinOk && !devOk) return json({ ok: false, error: "vehicle id required" }, 400, H);
    return redeemLong(env, b, ip, H, code);
  }

  // ---- APP renews its long pass for one more day (silent, daily) ----
  if (path === "/api/pass/renew" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (!(await rl(env, "pn:" + clientIp(req)))) return json({ ok: false, error: "rate limited" }, 429, H);
    const b = await req.json().catch(() => ({}));
    const token = String(b.token || "");
    if (!TOKEN_RE.test(token)) return json({ ok: false, gone: true }, 200, H);
    const vinIn = String(b.vin || "").trim().toUpperCase();
    const vin = VIN_RE.test(vinIn) ? vinIn : "";
    const device = DEVICE_RE.test(String(b.device || "")) ? String(b.device) : "";
    const vehicle = String(b.vehicle || "").trim().slice(0, 64);
    const nowS = now();
    const th = await sha256hex(token);
    const p = await env.DB.prepare(
      "SELECT id, vin, device, expires_at, revoked_at FROM passes WHERE token_hash=?"
    ).bind(th).first();
    if (!p || p.expires_at <= nowS) {
      // A 4.1+ store keeps its token as the car's identity even with no long pass on it:
      // tell it there is nothing to renew, without telling it to forget the token.
      if ((parseInt(b.ver, 10) || 0) >= VEHICLE_CLIENT) {
        const v = await env.DB.prepare("SELECT id FROM vehicles WHERE token_hash=?").bind(th).first().catch(() => null);
        if (v) return json({ ok: false, gone: false, entitled: false }, 200, H);
      }
      // gone = this token will never work again, the app should forget it.
      return json({ ok: false, gone: true }, 200, H);
    }
    // Disabled on the platform: locked, but the car keeps its token so the pass comes
    // back by itself if it is enabled again.
    if (p.revoked_at) return json({ ok: false, gone: false, disabled: true }, 200, H);
    // Wrong vehicle (a copied token, or the unit couldn't read its VIN this time): refuse,
    // but don't tell the app to forget the token.
    if (p.vin ? p.vin !== vin : (!p.device || p.device !== device)) return json({ ok: false, gone: false }, 200, H);
    await env.DB.prepare("UPDATE passes SET last_seen=?, renew_count=renew_count+1, vehicle=? WHERE id=?")
      .bind(nowS, vehicle, p.id).run();
    return json({
      ok: true,
      valid_until: Math.min(fpValidUntil(), p.expires_at * 1000),
      // Only ever for the VIN this pass is bound to - never a VIN taken from the request,
      // and never for a device-bound pass (p.vin = ''), or a pass would become a way to
      // ask for any vehicle's factory code.
      factory_code: await factoryCodeFor(env, p.vin, vehicle),
    }, 200, H);
  }

  // ---- APP sync: notices for this vehicle + apps sent to it; the car reports back ----
  // Anyone gets the broadcast notices. A car that proves itself with its vehicle token
  // (and still reports the VIN / device that token is bound to) also gets the notices
  // addressed to it and the apps sent to it, and may report which notices were seen and
  // which of those apps are installed. Codes are stripped from what is returned, and the
  // answer never says when a pass ends - only whether there is one to renew.
  if (path === "/api/vehicle/sync" && method === "POST") {
    const H = { "cache-control": "no-store", "access-control-allow-origin": "*" };
    if (!(await rl(env, "vs:" + clientIp(req)))) return json({ ok: false, error: "rate limited" }, 429, H);
    const b = await req.json().catch(() => ({}));
    const vinIn = String(b.vin || "").trim().toUpperCase();
    const vin = VIN_RE.test(vinIn) ? vinIn : "";
    const device = DEVICE_RE.test(String(b.device || "")) ? String(b.device) : "";
    const model = String(b.vehicle || "").trim().slice(0, 64);
    const ver = parseInt(b.ver, 10) || 0;
    let mKey = modelKey(model.toLowerCase());                    // which model's notices this car gets
    const nowS = now();
    let v = null, pass = null, known = false;
    if (TOKEN_RE.test(String(b.token || ""))) {
      v = await vehicleByToken(env, b.token);
      known = !!v;
      if (v && !vehicleBound(v, vin, device)) v = null;       // a copied token, or the VIN wasn't readable this time
      if (v) pass = await env.DB.prepare("SELECT id, expires_at, revoked_at FROM passes WHERE token_hash=?").bind(v.token_hash).first();
      if (v && !model) mKey = modelKey(String(v.vehicle || "").toLowerCase());   // not sent this time: the model it last reported
    }
    const livePass = !!(pass && pass.expires_at > nowS);
    const disabled = livePass && !!pass.revoked_at;

    if (v) {
      // --- what the car reports ---
      const idList = (a) => [...new Set((Array.isArray(a) ? a : []).map((x) => parseInt(x, 10)).filter((x) => x > 0))].slice(0, 40);
      const read = idList(b.read), shown = [...new Set([...idList(b.shown), ...read])];
      const stmts = [];
      if (shown.length) {
        const mine = ((await env.DB.prepare(
          `SELECT id FROM notices WHERE id IN (${shown.map(() => "?").join(",")}) AND (vehicle_id = ? OR (vehicle_id IS NULL AND pass_id IS NULL AND ${FOR_MODEL}))`
        ).bind(...shown, v.id, mKey).all()).results || []).map((r) => r.id);
        for (const id of mine) {
          stmts.push(env.DB.prepare(                               // the first time counts; later reports change nothing
            "INSERT INTO notice_receipts (notice_id, vehicle_id, shown_at, read_at) VALUES (?,?,?,?) " +
            "ON CONFLICT(notice_id, vehicle_id) DO UPDATE SET shown_at = COALESCE(shown_at, excluded.shown_at), read_at = COALESCE(read_at, excluded.read_at)"
          ).bind(id, v.id, nowS, read.includes(id) ? nowS : null));
        }
      }
      if (b.installed && typeof b.installed === "object" && !Array.isArray(b.installed)) {
        for (const [appId, val] of Object.entries(b.installed).slice(0, 100)) {
          if (!APP_ID_RE.test(appId)) continue;
          const vc = Math.max(0, parseInt(val, 10) || 0);        // 0 = not installed
          stmts.push(env.DB.prepare(
            "UPDATE vehicle_apps SET installed_ver=?, installed_at=CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(installed_at, ?) END, checked_at=? WHERE vehicle_id=? AND app_id=?"
          ).bind(vc || null, vc || null, nowS, nowS, v.id, appId));
        }
      }
      if (!v.last_seen || nowS - v.last_seen > 600 || (ver && ver !== v.app_ver) || (model && model !== v.vehicle)) {
        stmts.push(env.DB.prepare("UPDATE vehicles SET last_seen=?, app_ver=COALESCE(?, app_ver), vehicle=CASE WHEN ?<>'' THEN ? ELSE vehicle END WHERE id=?")
          .bind(nowS, ver || null, model, model, v.id));
      }
      if (stmts.length) await env.DB.batch(stmts);
    }

    const ALL = `(vehicle_id IS NULL AND pass_id IS NULL AND ${FOR_MODEL})`;   // addressed to every vehicle, or to this car's model
    const rows = v
      ? await env.DB.prepare(
          `SELECT id, vehicle_id, app_id, title, body, i18n, created_at FROM notices WHERE expires_at > ? AND (vehicle_id = ? OR ${ALL}) ORDER BY id DESC LIMIT 20`
        ).bind(nowS, v.id, mKey).all()
      : await env.DB.prepare(
          `SELECT id, vehicle_id, app_id, title, body, i18n, created_at FROM notices WHERE expires_at > ? AND ${ALL} ORDER BY id DESC LIMIT 20`
        ).bind(nowS, mKey).all();
    const notices = (rows.results || []).map((n) => ({
      id: n.id, title: n.title, body: n.body, ts: n.created_at * 1000, personal: n.vehicle_id !== null,
      ...(n.app_id ? { app: n.app_id } : {}),
      ...(n.i18n ? { i18n: noticeTexts(n.i18n) } : {}),          // stores from v4.2 pick their own language
    }));
    let apps = [];
    if (v && !disabled) {                                          // a disabled vehicle keeps its messages, not its apps
      const ids = ((await env.DB.prepare("SELECT app_id FROM vehicle_apps WHERE vehicle_id=?").bind(v.id).all()).results || []).map((r) => r.app_id);
      if (ids.length) {
        try {
          const all = await cachedApps(env);
          apps = all.filter((a) => ids.includes(a.id) && a.enabled !== false)
            .map(({ code: _c, searchCode: _s, ...rest }) => rest);          // never hand out the codes
        } catch (_e) { apps = null; }                                       // unknown right now: the app keeps what it had
      }
    }
    return json({ ok: true, notices, apps, known, entitled: livePass && !disabled }, 200, H);
  }

  // ---- distributor mints a NEW single-use factory code (fresh each time, valid 24h) ----
  if (path === "/api/factory-pass/create" && method === "POST") {
    const u = await currentUser(req, env);
    if (!u) return json({ error: "unauthorized" }, 401);
    const b = await req.json().catch(() => ({}));
    const vin = String(b.vin || "").trim().toUpperCase() || null;   // optional: bind to one vehicle
    const nowS = now();
    const expires = nowS + 24 * 3600;
    const code = await freshCode(env);          // 6 digits, not live as a daily nor as a long code
    if (!code) return json({ error: "try again" }, 503);
    await codeGuardSweep(env);
    await env.DB.prepare("INSERT OR REPLACE INTO factory_codes (code, vin, created_by, created_at, expires_at, used_at) VALUES (?,?,?,?,?,NULL)")
      .bind(code, vin, u.username, nowS, expires).run();
    await audit(env, u.username, "factory_code_create", code, { vin: vin || "any" });
    return json({ ok: true, code, vin: vin || "", scope: vin ? "vin" : "any", expires_at: expires * 1000 });
  }

  // ---- a distributor's own codes (factory + activation) with live status ----
  if (path === "/api/my-codes" && method === "GET") {
    const u = await currentUser(req, env);
    if (!u) return json({ error: "unauthorized" }, 401);
    const fc = await env.DB.prepare(
      "SELECT code, vin, created_at*1000 AS created_ms, expires_at*1000 AS expires_ms, " +
      "CASE WHEN used_at IS NULL THEN NULL ELSE used_at*1000 END AS used_ms " +
      "FROM factory_codes WHERE created_by=? ORDER BY created_at DESC LIMIT 300"
    ).bind(u.username).all();
    const factory = (fc.results || []).map((r) => ({ ...r, type: "factory" }));
    let activation = [];
    if (env.STORE_BRIDGE_SECRET && env.LICENSING) {
      try {
        const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-codes-list", {
          method: "POST",
          headers: { "content-type": "application/json", "X-Store-Bridge": env.STORE_BRIDGE_SECRET },
          body: JSON.stringify({ username: u.username }),
        }));
        const d = await resp.json().catch(() => ({}));
        activation = (d.codes || []).map((r) => ({ ...r, type: "activation" }));
      } catch (_e) { /* licensing unreachable */ }
    }
    return json({ ok: true, factory, activation });
  }

  // ---- distributor mints a one-time activation code (24h, single use) ----
  // Needs a logged-in distributor session (an uploader = a reseller account).
  // The charge happens later, in /api/activate, when the code is used.
  if (path === "/api/store-code/create" && method === "POST") {
    const u = await currentUser(req, env);
    if (!u) return json({ error: "unauthorized" }, 401);
    if (u.role !== "uploader") return json({ error: "only distributor accounts can create activation codes" }, 403);
    if (!env.STORE_BRIDGE_SECRET) return json({ error: "server not configured for codes" }, 500);
    if (!env.LICENSING) return json({ error: "licensing unavailable" }, 500);
    const b = await req.json().catch(() => ({}));
    const vin = typeof b.vin === "string" ? b.vin : "";
    const products = Array.isArray(b.products) ? b.products : [];
    try {
      const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-code-create", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Store-Bridge": env.STORE_BRIDGE_SECRET },
        body: JSON.stringify({ username: u.username, vin, products }),
      }));
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.ok) {
        await audit(env, u.username, "store_code_create", data.code, { vin: data.vin, services: (data.services || []).map((s) => s.key), total: data.total });
        return json({ ok: true, code: data.code, expires_at: data.expires_at, vin: data.vin, services: data.services, total: data.total });
      }
      return json({ error: data.error || "could not create code" }, resp.status || 400);
    } catch (_e) { return json({ error: "licensing unavailable" }, 502); }
  }

  // ---- services (licensing products) a distributor can put on a code ----
  if (path === "/api/store-products" && method === "GET") {
    const u = await currentUser(req, env);
    if (!u) return json({ error: "unauthorized" }, 401);
    if (u.role !== "uploader") return json({ ok: true, products: [] });
    if (!env.STORE_BRIDGE_SECRET || !env.LICENSING) return json({ ok: true, products: [] });
    try {
      const resp = await env.LICENSING.fetch(new Request("https://licensing/api/reseller/store-products", {
        method: "POST",
        headers: { "content-type": "application/json", "X-Store-Bridge": env.STORE_BRIDGE_SECRET },
        body: JSON.stringify({ username: u.username }),
      }));
      const data = await resp.json().catch(() => ({}));
      if (resp.ok && data.ok) return json({ ok: true, products: data.products || [] });
      return json({ ok: true, products: [] });
    } catch (_e) { return json({ ok: true, products: [] }); }
  }

  // everything below needs a session
  const user = await currentUser(req, env);
  if (path === "/api/me") {
    if (!user) return json({ authenticated: false }, 200);
    return json({ authenticated: true, username: user.username, role: user.role, csrf: user.csrf });
  }
  if (!user) return json({ error: "unauthorized" }, 401);

  // CSRF for mutating requests
  if (method !== "GET") {
    const tok = req.headers.get("x-csrf-token");
    if (!tok || !timingSafeEqual(tok, user.csrf)) return json({ error: "bad csrf" }, 403);
  }
  const isAdmin = user.role === "admin";
  const needAdmin = () => json({ error: "admin only" }, 403);

  // ---- logout ----
  if (path === "/api/logout" && method === "POST") {
    await env.DB.prepare(`DELETE FROM sessions WHERE id = ?`).bind(user.sid).run();
    return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  }

  // ---- read current data (from GitHub) ----
  const gh = new GitHub(env);
  if (path === "/api/data" && method === "GET") {
    const [apps, vehicles, categories] = await Promise.all([
      gh.getFile("data/apps.json"), gh.getFile("data/vehicles.json"), gh.getFile("data/categories.json"),
    ]);
    let appsDoc = apps.data || { apps: [] };
    // Non-admins (distributors) must NOT see private apps or their install codes.
    if (!isAdmin) {
      appsDoc = { ...appsDoc, apps: (appsDoc.apps || []).filter((a) => !a.private).map(({ code, ...rest }) => rest) };
    }
    return json({
      apps: appsDoc,
      vehicles: vehicles.data || { vehicles: [] },
      categories: categories.data || { categories: [] },
    });
  }

  // ---- upsert a vehicle ----
  if (path === "/api/vehicles" && method === "POST") {
    const v = await req.json();
    if (v && v.id) v.id = slugId(v.id);
    if (!v.id || !v.name) return json({ error: "vehicle id and name required" }, 400);
    const f = await gh.getFile("data/vehicles.json");
    const doc = f.data || { schemaVersion: 1, vehicles: [] };
    doc.vehicles = (doc.vehicles || []).filter((x) => x.id !== v.id);
    doc.vehicles.push(v);
    doc.updatedAt = new Date().toISOString().slice(0, 10);
    await gh.putFile("data/vehicles.json", doc, f.sha, `admin: upsert vehicle ${v.id} (${user.username})`);
    await audit(env, user.username, "edit_vehicle", v.id, { name: v.name });
    return json({ ok: true });
  }
  if (path.startsWith("/api/vehicles/") && method === "DELETE") {
    if (!isAdmin) return needAdmin();
    const id = decodeURIComponent(path.split("/").pop());
    const f = await gh.getFile("data/vehicles.json");
    const doc = f.data || { vehicles: [] };
    doc.vehicles = (doc.vehicles || []).filter((x) => x.id !== id);
    await gh.putFile("data/vehicles.json", doc, f.sha, `admin: delete vehicle ${id} (${user.username})`);
    await audit(env, user.username, "delete_vehicle", id);
    return json({ ok: true });
  }

  // ---- upsert app metadata / compatibility (no file) ----
  if (path === "/api/apps" && method === "POST") {
    const body = await req.json();
    if (body && body.id) body.id = slugId(body.id);
    if (!body.id) return json({ error: "app id required" }, 400);
    const f = await gh.getFile("data/apps.json");
    const doc = f.data || { schemaVersion: 1, apps: [] };
    let app = (doc.apps ||= []).find((a) => a.id === body.id);
    if (!app) {
      app = { id: body.id, name: body.name || body.id, packageName: body.packageName || "",
        category: body.category || "tools", tags: body.tags || [], enabled: body.enabled ?? true,
        compatibility: body.compatibility || { allVehicles: false, vehicles: [], require: {} }, releases: [] };
      doc.apps.push(app);
    } else {
      for (const k of ["name", "packageName", "category", "tags", "enabled", "compatibility", "description", "private", "code"]) {
        if (body[k] !== undefined) app[k] = body[k];
      }
    }
    doc.updatedAt = new Date().toISOString().slice(0, 10);
    await gh.putFile("data/apps.json", doc, f.sha, `admin: edit app ${body.id} (${user.username})`);
    await audit(env, user.username, "edit_app", body.id);
    return json({ ok: true });
  }
  if (path.startsWith("/api/apps/") && method === "DELETE") {
    if (!isAdmin) return needAdmin();
    const id = decodeURIComponent(path.split("/").pop());
    const f = await gh.getFile("data/apps.json");
    const doc = f.data || { apps: [] };
    doc.apps = (doc.apps || []).filter((a) => a.id !== id);
    await gh.putFile("data/apps.json", doc, f.sha, `admin: delete app ${id} (${user.username})`);
    await audit(env, user.username, "delete_app", id);
    return json({ ok: true });
  }

  // ---- upload an APK -> GitHub Release + apps.json + release-index.json ----
  if (path === "/api/upload" && method === "POST") {
    const form = await req.formData();
    const file = form.get("apk");
    const appId = slugId(form.get("appId") || "");
    if (!file || typeof file === "string") return json({ error: "apk file required" }, 400);
    if (!appId) return json({ error: "appId required" }, 400);
    const variant = form.get("variant") || "universal";
    const versionName = form.get("versionName") || "0.0.0";
    const versionCode = parseInt(form.get("versionCode") || "1", 10);
    const releaseTag = form.get("releaseTag") || `${variant}-${new Date().toISOString().slice(0, 7)}`;
    const minAndroidVersion = form.get("minAndroidVersion") ? parseInt(form.get("minAndroidVersion"), 10) : undefined;
    const changelog = form.get("changelog") || "";
    const relCompat = safeJson(form.get("compatibility"));
    const appMeta = {
      appId,
      name: form.get("name") || undefined,
      packageName: form.get("packageName") || undefined,
      category: form.get("category") || undefined,
      compatibility: safeJson(form.get("appCompatibility")) || undefined,
      private: form.get("private") === "true",
      code: (form.get("code") || "").trim(),
    };

    const bytes = new Uint8Array(await file.arrayBuffer());
    const sha256 = await sha256hexBytes(bytes);
    const fileName = file.name || `${appId}-${versionName}.apk`;

    const release = await gh.ensureRelease(releaseTag, releaseTag);
    const asset = await gh.uploadAsset(release, fileName, bytes, "application/vnd.android.package-archive");

    const relEntry = {
      variant, versionCode, versionName, releaseTag,
      apkFileName: fileName, apkUrl: asset.browser_download_url,
      published: true, sha256, sizeBytes: bytes.length,
      ...(minAndroidVersion ? { minAndroidVersion } : {}),
      ...(relCompat ? { compatibility: relCompat } : {}),
      changelog, updatedAt: new Date().toISOString().slice(0, 10),
    };

    const appsF = await gh.getFile("data/apps.json");
    const appsDoc = appsF.data || { schemaVersion: 1, apps: [] };
    upsertAppRelease(appsDoc, appMeta, relEntry);
    await gh.putFile("data/apps.json", appsDoc, appsF.sha, `upload: ${appId} ${versionName} (${user.username})`);

    const idxF = await gh.getFile("releases/release-index.json");
    const idxDoc = idxF.data || { schemaVersion: 1, releases: [] };
    upsertReleaseIndex(idxDoc, releaseTag, {
      appId, fileName, versionName, versionCode, published: true, sha256,
      sizeBytes: bytes.length, url: asset.browser_download_url,
    });
    await gh.putFile("releases/release-index.json", idxDoc, idxF.sha, `upload index: ${appId} ${versionName} (${user.username})`);

    await audit(env, user.username, "upload_apk", appId, { versionName, versionCode, releaseTag, sha256, sizeBytes: bytes.length });
    return json({ ok: true, apkUrl: asset.browser_download_url, sha256, sizeBytes: bytes.length });
  }

  // ---- LONG PASSES (platform): mint / list / revoke / who-may-mint ----
  if (path === "/api/pass/list" && method === "GET") {
    const allow = await longPassAllowance(env, user);
    const q =
      "SELECT c.id, c.code, c.days, c.vin AS code_vin, c.created_by, c.created_at, c.redeem_by, c.used_at, c.cancelled_at, " +
      "p.id AS pass_id, p.vin AS pass_vin, p.device, p.vehicle, p.expires_at, p.revoked_at, p.last_seen, p.renew_count " +
      "FROM pass_codes c LEFT JOIN passes p ON p.code_id = c.id ";
    const rows = isAdmin
      ? await env.DB.prepare(q + "ORDER BY c.id DESC LIMIT 500").all()
      : await env.DB.prepare(q + "WHERE c.created_by=? ORDER BY c.id DESC LIMIT 500").bind(user.username).all();
    const nowS = now();
    const items = (rows.results || []).map((r) => {
      let status = "pending";
      if (r.cancelled_at) status = "cancelled";
      else if (!r.used_at) status = r.redeem_by <= nowS ? "unused" : "pending";
      else if (r.expires_at <= nowS) status = "expired";
      else status = r.revoked_at ? "disabled" : "active";
      return {
        id: r.id, status, days: r.days, created_by: r.created_by,
        code: status === "pending" && !String(r.code).startsWith("g-") ? r.code : null,          // a used code is never shown again
        vin: r.pass_vin || r.code_vin || "", vehicle: r.vehicle || "",
        on_device_id: !!(r.used_at && !r.pass_vin),
        created_ms: r.created_at * 1000,
        redeem_by_ms: r.redeem_by * 1000,
        used_ms: r.used_at ? r.used_at * 1000 : null,
        expires_ms: r.expires_at ? r.expires_at * 1000 : null,
        last_seen_ms: r.last_seen ? r.last_seen * 1000 : null,
        renews: r.renew_count || 0,
        granted: String(r.code || "").startsWith("g-"),   // given from the platform, never typed
      };
    });
    return json({ ok: true, allow, items, redeem_days: LONG_CODE_REDEEM_S / 86400 });
  }
  if (path === "/api/pass/create" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const days = parseInt(b.days, 10);
    const vinIn = String(b.vin || "").trim().toUpperCase();
    if (vinIn && !VIN_RE.test(vinIn)) return json({ error: "VIN must be 17 characters (or leave it empty)" }, 400);
    const allow = await longPassAllowance(env, user);
    if (!allow.days.includes(days)) return json({ error: "you are not allowed to create a code of this length" }, 403);
    if (allow.left !== null && allow.left <= 0) return json({ error: "your long-code quota is used up" }, 403);
    const nowS = now();
    let id = null, code = null;
    for (let i = 0; i < 5 && id === null; i++) {
      const c = await freshCode(env);             // 6 digits, not live as a daily nor as a long code
      if (!c) break;
      try {
        const r = await env.DB.prepare(
          "INSERT INTO pass_codes (code, days, vin, created_by, created_at, redeem_by) VALUES (?,?,?,?,?,?)"
        ).bind(c, days, vinIn || null, user.username, nowS, nowS + LONG_CODE_REDEEM_S).run();
        id = r.meta.last_row_id; code = c;
      } catch (_e) { /* collision with an existing code: draw again */ }
    }
    if (id === null) return json({ error: "try again" }, 503);
    await codeGuardSweep(env);
    await audit(env, user.username, "long_pass_create", String(id), { days, vin: vinIn || "first vehicle" });
    return json({ ok: true, id, code, days, vin: vinIn, redeem_by_ms: (nowS + LONG_CODE_REDEEM_S) * 1000 });
  }
  if (path === "/api/pass/revoke" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const id = parseInt(b.id, 10);
    const c = await env.DB.prepare("SELECT id, created_by, used_at FROM pass_codes WHERE id=?").bind(id).first();
    if (!c || (!isAdmin && c.created_by !== user.username)) return json({ error: "not found" }, 404);
    const nowS = now();
    if (c.used_at) {
      await env.DB.prepare("UPDATE passes SET revoked_at=?, revoked_by=? WHERE code_id=? AND revoked_at IS NULL")
        .bind(nowS, user.username, id).run();
    } else {
      await env.DB.prepare("UPDATE pass_codes SET cancelled_at=? WHERE id=? AND used_at IS NULL").bind(nowS, id).run();
    }
    await audit(env, user.username, c.used_at ? "long_pass_disable" : "long_pass_cancel", String(id));
    return json({ ok: true });
  }
  // Re-enable a vehicle that was disabled (its token was kept, so it unlocks by itself).
  if (path === "/api/pass/enable" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const id = parseInt(b.id, 10);
    const c = await env.DB.prepare("SELECT id, created_by FROM pass_codes WHERE id=?").bind(id).first();
    if (!c || (!isAdmin && c.created_by !== user.username)) return json({ error: "not found" }, 404);
    // A distributor may only undo his own disable, never one made by an admin.
    const p = await env.DB.prepare("SELECT revoked_at, revoked_by FROM passes WHERE code_id=?").bind(id).first();
    if (!p) return json({ error: "this code has not been used on a vehicle yet" }, 400);
    if (!isAdmin && p.revoked_at && p.revoked_by !== user.username) return json({ error: "disabled by the admin - only the admin can enable it" }, 403);
    await env.DB.prepare("UPDATE passes SET revoked_at=NULL, revoked_by=NULL WHERE code_id=?").bind(id).run();
    await audit(env, user.username, "long_pass_enable", String(id));
    return json({ ok: true });
  }
  // ---- VEHICLES: every car that has had a code accepted, whatever kind of code ----
  // An admin sees all of them; a distributor sees the ones whose last code, or whose
  // long pass, is his.
  const VEHICLE_Q =
    "SELECT v.id, v.token_hash, v.vin, v.device, v.vehicle, v.owner, v.app_ver, v.first_seen, v.last_seen, v.code_at, " +
    "p.id AS pass_id, p.code_id, p.days AS pass_days, p.expires_at, p.revoked_at, p.revoked_by, p.created_by AS pass_by, p.renew_count " +
    "FROM vehicles v LEFT JOIN passes p ON p.token_hash = v.token_hash ";
  const vehicleFor = async (id) => {
    const v = await env.DB.prepare(VEHICLE_Q + "WHERE v.id=?").bind(parseInt(id, 10) || 0).first();
    if (!v || (!isAdmin && v.owner !== user.username && v.pass_by !== user.username)) return null;
    return v;
  };
  if (path === "/api/vehicle/list" && method === "GET") {
    const rows = isAdmin
      ? await env.DB.prepare(VEHICLE_Q + "ORDER BY COALESCE(v.last_seen, v.first_seen) DESC LIMIT 1000").all()
      : await env.DB.prepare(VEHICLE_Q + "WHERE v.owner=? OR p.created_by=? ORDER BY COALESCE(v.last_seen, v.first_seen) DESC LIMIT 1000")
          .bind(user.username, user.username).all();
    const list = rows.results || [];
    const sent = {};
    for (const a of ((await env.DB.prepare("SELECT vehicle_id, app_id, assigned_at, installed_ver, installed_at, checked_at FROM vehicle_apps").all()).results || [])) {
      (sent[a.vehicle_id] ||= []).push({
        id: a.app_id, sent_ms: a.assigned_at ? a.assigned_at * 1000 : null, installed_ver: a.installed_ver || null,
        installed_ms: a.installed_at ? a.installed_at * 1000 : null, checked_ms: a.checked_at ? a.checked_at * 1000 : null,
      });
    }
    const vinCount = {};
    for (const r of list) if (r.vin) vinCount[r.vin] = (vinCount[r.vin] || 0) + 1;
    const nowS = now();
    const items = list.map((r) => ({
      id: r.id, vin: r.vin, model: r.vehicle || "", owner: r.owner || "", app_ver: r.app_ver || null,
      device: r.vin ? "" : (r.device || ""),          // shown only for a unit with no VIN, to tell it apart
      same_vin: r.vin ? vinCount[r.vin] > 1 : false,
      first_seen_ms: r.first_seen * 1000, last_seen_ms: r.last_seen ? r.last_seen * 1000 : null,
      code_ms: r.code_at ? r.code_at * 1000 : null,
      pass: r.pass_id ? {
        status: r.expires_at <= nowS ? "expired" : (r.revoked_at ? "disabled" : "active"),
        days: r.pass_days, expires_ms: r.expires_at * 1000, by: r.pass_by, disabled_by: r.revoked_by || null, renews: r.renew_count || 0,
      } : null,
      apps: sent[r.id] || [],
    }));
    return json({ ok: true, items, allow: await longPassAllowance(env, user) });
  }
  // Apps ONE vehicle sees on top of the public list (admin only: this is how a hidden
  // app reaches a single car without giving anyone its code). Apps that stay keep their
  // install status.
  if (path === "/api/vehicle/apps" && method === "POST") {
    if (!isAdmin) return needAdmin();
    const b = await req.json().catch(() => ({}));
    const apps = [...new Set(Array.isArray(b.apps) ? b.apps.map(String) : [])];
    if (apps.length > 100 || apps.some((a) => !APP_ID_RE.test(a))) return json({ error: "bad app list" }, 400);
    const v = await vehicleFor(b.id);
    if (!v) return json({ error: "not found" }, 404);
    const nowS = now();
    await env.DB.batch([
      apps.length
        ? env.DB.prepare(`DELETE FROM vehicle_apps WHERE vehicle_id=? AND app_id NOT IN (${apps.map(() => "?").join(",")})`).bind(v.id, ...apps)
        : env.DB.prepare("DELETE FROM vehicle_apps WHERE vehicle_id=?").bind(v.id),
      ...apps.map((a) => env.DB.prepare("INSERT OR IGNORE INTO vehicle_apps (vehicle_id, app_id, assigned_by, assigned_at) VALUES (?,?,?,?)").bind(v.id, a, user.username, nowS)),
    ]);
    await audit(env, user.username, "vehicle_apps", String(v.id), { vin: v.vin || "device", apps });
    return json({ ok: true, apps });
  }
  // Give a vehicle a long pass straight from the platform (nothing to type in the car),
  // or add days to the one it has. The car picks it up by itself: the pass is tied to
  // the vehicle token the car already holds.
  if (path === "/api/vehicle/pass" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const days = parseInt(b.days, 10);
    const v = await vehicleFor(b.id);
    if (!v) return json({ error: "not found" }, 404);
    const nowS = now();
    if (v.pass_id && v.expires_at > nowS) {
      // ---- extend ----
      if (!isAdmin) return needAdmin();
      if (!(days >= 1 && days <= 400)) return json({ error: "days must be between 1 and 400" }, 400);
      const to = Math.min(v.expires_at + days * 86400, nowS + PASS_MAX_AHEAD_S);
      await env.DB.prepare("UPDATE passes SET expires_at=?, days=days+? WHERE id=?").bind(to, days, v.pass_id).run();
      await audit(env, user.username, "long_pass_extend", String(v.code_id), { vin: v.vin || "device", days });
      return json({ ok: true, mode: "extended", expires_ms: to * 1000 });
    }
    // ---- grant: same rules as minting a code (who may, how long, how many) ----
    const allow = await longPassAllowance(env, user);
    if (isAdmin ? !(days >= 1 && days <= 400) : !allow.days.includes(days)) return json({ error: "you are not allowed to give a pass of this length" }, 403);
    if (allow.left !== null && allow.left <= 0) return json({ error: "your long-code quota is used up" }, 403);
    if (!v.vin && !v.device) return json({ error: "this vehicle has no VIN or device id to tie a pass to" }, 400);
    const code = "g-" + randomHex(10);                            // never typeable: redeem only accepts 10 digits
    const expires = nowS + days * 86400;
    await env.DB.batch([
      // an older, ended pass of this car lets go of the token so the new one can hold it
      env.DB.prepare("UPDATE passes SET token_hash = 'ended:' || id || ':' || token_hash WHERE token_hash=?").bind(v.token_hash),
      env.DB.prepare("INSERT INTO pass_codes (code, days, vin, created_by, created_at, redeem_by, used_at) VALUES (?,?,?,?,?,?,?)")
        .bind(code, days, v.vin || null, user.username, nowS, nowS, nowS),
      env.DB.prepare(
        "INSERT INTO passes (code_id, token_hash, vin, device, vehicle, days, created_by, created_at, expires_at, last_seen, renew_count) " +
        "SELECT id, ?, ?, ?, ?, days, created_by, ?, ?, NULL, 0 FROM pass_codes WHERE code=?"
      ).bind(v.token_hash, v.vin, v.device, v.vehicle, nowS, expires, code),
    ]);
    await audit(env, user.username, "long_pass_grant", String(v.id), { vin: v.vin || "device", days });
    return json({ ok: true, mode: "granted", expires_ms: expires * 1000 });
  }
  if ((path === "/api/vehicle/disable" || path === "/api/vehicle/enable") && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const v = await vehicleFor(b.id);
    if (!v || (!isAdmin && v.pass_by !== user.username)) return json({ error: "not found" }, 404);
    const nowS = now();
    if (!v.pass_id || v.expires_at <= nowS) return json({ error: "this vehicle has no long pass" }, 400);
    if (path.endsWith("/disable")) {
      await env.DB.prepare("UPDATE passes SET revoked_at=?, revoked_by=? WHERE id=? AND revoked_at IS NULL").bind(nowS, user.username, v.pass_id).run();
      await audit(env, user.username, "long_pass_disable", String(v.code_id));
    } else {
      // A distributor may only undo his own disable, never one made by an admin.
      if (!isAdmin && v.revoked_at && v.revoked_by !== user.username) return json({ error: "disabled by the admin - only the admin can enable it" }, 403);
      await env.DB.prepare("UPDATE passes SET revoked_at=NULL, revoked_by=NULL WHERE id=?").bind(v.pass_id).run();
      await audit(env, user.username, "long_pass_enable", String(v.code_id));
    }
    return json({ ok: true });
  }
  // Remove a stale row (a replaced head unit, a test). A car with a running long pass
  // is not forgotten - disable it instead.
  if (path === "/api/vehicle/forget" && method === "POST") {
    if (!isAdmin) return needAdmin();
    const b = await req.json().catch(() => ({}));
    const v = await vehicleFor(b.id);
    if (!v) return json({ error: "not found" }, 404);
    if (v.pass_id && v.expires_at > now()) return json({ error: "this vehicle has a long pass - disable it instead" }, 400);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM notice_receipts WHERE vehicle_id=? OR notice_id IN (SELECT id FROM notices WHERE vehicle_id=?)").bind(v.id, v.id),
      env.DB.prepare("DELETE FROM notices WHERE vehicle_id=?").bind(v.id),
      env.DB.prepare("DELETE FROM vehicle_apps WHERE vehicle_id=?").bind(v.id),
      env.DB.prepare("DELETE FROM vehicles WHERE id=?").bind(v.id),
    ]);
    await audit(env, user.username, "vehicle_forget", String(v.id), { vin: v.vin || "device" });
    return json({ ok: true });
  }
  // ---- INSTALL METHODS (admin): how each model installs + which models need the factory code ----
  if (path === "/api/install-methods" && method === "GET") {
    if (!isAdmin) return needAdmin();
    const im = await installMethods(env, true);
    return json({ ok: true, source: im.source, updated_by: im.by, updated_ms: im.when ? im.when * 1000 : null, config: im.cfg });
  }
  if (path === "/api/install-methods" && method === "POST") {
    if (!isAdmin) return needAdmin();
    const b = await req.json().catch(() => ({}));
    let cfg;
    try { cfg = cleanInstallMethods(b.config); } catch (e) { return json({ error: e.message }, 400); }
    await env.DB.prepare(
      "INSERT INTO settings (k, v, updated_by, updated_at) VALUES ('install-methods',?,?,?) " +
      "ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_by=excluded.updated_by, updated_at=excluded.updated_at"
    ).bind(JSON.stringify(cfg), user.username, now()).run();
    installCache = null;
    // The log says which models changed hands, never the commands themselves.
    await audit(env, user.username, "install_methods_save", "", { models: Object.keys(cfg.vehicles).join(",") || "none", factory: cfg.factoryCodeVehicles.length });
    return json({ ok: true, config: cfg });
  }
  // ---- NOTICES: a short plain-text message for one vehicle, or for every vehicle ----
  // A notice to one vehicle may carry an app: the car shows it with an Install button and
  // reports back when it is installed. Sending an app also makes it visible to that car.
  if (path === "/api/notice/send" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    // The text may come in several languages; each car shows the one its store is set to.
    const texts = {};
    if (b.texts && typeof b.texts === "object" && !Array.isArray(b.texts)) {
      for (const l of NOTICE_LANGS) {
        const t = b.texts[l];
        if (!t || typeof t !== "object") continue;
        const ti = cleanText(t.title, 80), bo = cleanText(t.body, 600);
        if (ti && bo) texts[l] = { title: ti, body: bo };
        else if (ti || bo) return json({ error: `${l.toUpperCase()}: write both a title and a message, or leave both empty` }, 400);
      }
    }
    // Default text: what stores older than v4.2 show, and any language left empty.
    const firstLang = NOTICE_LANGS.find((l) => texts[l]);
    const title = cleanText(b.title, 80) || (firstLang ? texts[firstLang].title : "");
    const body = cleanText(b.body, 600) || (firstLang ? texts[firstLang].body : "");
    const i18n = Object.keys(texts).length ? JSON.stringify(texts) : null;
    const days = Math.min(NOTICE_MAX_DAYS, Math.max(1, parseInt(b.days, 10) || 7));
    if (!title || !body) return json({ error: "title and message are required" }, 400);
    let vehicleId = null, appId = null;
    if (b.vehicle_id !== undefined && b.vehicle_id !== null && b.vehicle_id !== "") {
      const v = await vehicleFor(b.vehicle_id);
      if (!v) return json({ error: "not found" }, 404);
      vehicleId = v.id;
    } else if (!isAdmin) return needAdmin();                       // only an admin may message every vehicle
    // Some models only. Anything wrong with the list is an error: a bad or empty list
    // must never turn into a message for every vehicle.
    let models = null;
    if (b.models !== undefined && b.models !== null) {
      if (vehicleId !== null) return json({ error: "choose one vehicle or some models, not both" }, 400);
      const list = Array.isArray(b.models) ? [...new Set(b.models.map((m) => String(m).trim().toLowerCase()))] : [];
      if (!list.length) return json({ error: "pick at least one model" }, 400);
      if (list.length > 40 || list.some((m) => !MODEL_ID_RE.test(m))) return json({ error: "bad model list" }, 400);
      models = "," + list.join(",") + ",";
    }
    if (b.app_id !== undefined && b.app_id !== null && b.app_id !== "") {
      if (!isAdmin) return needAdmin();                            // hidden apps stay the admin's to hand out
      if (vehicleId === null) return json({ error: "an app can only be sent to one vehicle" }, 400);
      appId = String(b.app_id);
      let all;
      try { all = await cachedApps(env); } catch (_e) { return json({ error: "the app list is unavailable right now - try again" }, 503); }
      const chosen = APP_ID_RE.test(appId) ? all.find((a) => a.id === appId && a.enabled !== false) : null;
      if (!chosen) return json({ error: "unknown app" }, 400);
      if (!(chosen.releases || []).some((r) => r && r.published !== false && r.apkUrl)) return json({ error: "this app has no published release to install" }, 400);
    }
    const nowS = now();
    const r = await env.DB.prepare(
      "INSERT INTO notices (pass_id, vehicle_id, app_id, title, body, i18n, models, created_by, created_at, expires_at) VALUES (NULL,?,?,?,?,?,?,?,?,?)"
    ).bind(vehicleId, appId, title, body, i18n, models, user.username, nowS, nowS + days * 86400).run();
    if (appId) {
      await env.DB.prepare("INSERT OR IGNORE INTO vehicle_apps (vehicle_id, app_id, assigned_by, assigned_at) VALUES (?,?,?,?)")
        .bind(vehicleId, appId, user.username, nowS).run();
    }
    await audit(env, user.username, "notice_send", String(r.meta.last_row_id), { to: vehicleId !== null ? "vehicle " + vehicleId : models ? "models " + noticeModels(models).join(",") : "all", title, app: appId || undefined, langs: Object.keys(texts).join(",") || undefined });
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if (path === "/api/notice/list" && method === "GET") {
    const q =
      "SELECT n.id, n.vehicle_id, n.pass_id, n.app_id, n.title, n.body, n.i18n, n.models, n.created_by, n.created_at*1000 AS created_ms, n.expires_at*1000 AS expires_ms, " +
      "v.vin, v.vehicle AS model, " +
      "(SELECT COUNT(*) FROM notice_receipts r WHERE r.notice_id = n.id AND r.shown_at IS NOT NULL) AS shown_n, " +
      "(SELECT COUNT(*) FROM notice_receipts r WHERE r.notice_id = n.id AND r.read_at IS NOT NULL) AS read_n, " +
      "(SELECT MIN(r.shown_at) FROM notice_receipts r WHERE r.notice_id = n.id)*1000 AS shown_ms, " +
      "(SELECT MIN(r.read_at) FROM notice_receipts r WHERE r.notice_id = n.id)*1000 AS read_ms, " +
      "(SELECT a.installed_ver FROM vehicle_apps a WHERE a.vehicle_id = n.vehicle_id AND a.app_id = n.app_id) AS installed_ver " +
      "FROM notices n LEFT JOIN vehicles v ON v.id = n.vehicle_id ";
    const rows = isAdmin
      ? await env.DB.prepare(q + "ORDER BY n.id DESC LIMIT 100").all()
      : await env.DB.prepare(q + "WHERE n.created_by=? ORDER BY n.id DESC LIMIT 100").bind(user.username).all();
    const notices = (rows.results || []).map(({ pass_id, i18n, models, ...n }) => ({ ...n, all: n.vehicle_id === null && pass_id === null, models: noticeModels(models), texts: noticeTexts(i18n) }));
    return json({ ok: true, notices });
  }
  if (path === "/api/notice/delete" && method === "POST") {
    const b = await req.json().catch(() => ({}));
    const id = parseInt(b.id, 10);
    const n = await env.DB.prepare("SELECT created_by FROM notices WHERE id=?").bind(id).first();
    if (!n || (!isAdmin && n.created_by !== user.username)) return json({ error: "not found" }, 404);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM notice_receipts WHERE notice_id=?").bind(id),
      env.DB.prepare("DELETE FROM notices WHERE id=?").bind(id),
    ]);
    await audit(env, user.username, "notice_delete", String(id));
    return json({ ok: true });
  }
  if (path === "/api/pass/grants" && method === "GET") {
    if (!isAdmin) return needAdmin();
    const { results } = await env.DB.prepare(
      "SELECT g.username, g.max_days, g.quota, g.granted_by, g.granted_at*1000 AS granted_ms, " +
      "(SELECT COUNT(*) FROM pass_codes c WHERE c.created_by = g.username AND c.cancelled_at IS NULL) AS used " +
      "FROM pass_grants g ORDER BY g.username"
    ).all();
    return json({ ok: true, days: LONG_PASS_DAYS, grants: results || [] });
  }
  if (path === "/api/pass/grants" && method === "POST") {
    if (!isAdmin) return needAdmin();
    const b = await req.json().catch(() => ({}));
    const username = String(b.username || "").trim();
    const quota = parseInt(b.quota, 10) || 0;
    const maxDays = parseInt(b.max_days, 10);
    if (!username || username.length > 64) return json({ error: "distributor username required" }, 400);
    if (quota <= 0) {
      await env.DB.prepare("DELETE FROM pass_grants WHERE username=?").bind(username).run();
      await audit(env, user.username, "long_pass_grant_remove", username);
      return json({ ok: true, removed: true });
    }
    if (!LONG_PASS_DAYS.includes(maxDays)) return json({ error: "max_days must be one of " + LONG_PASS_DAYS.join(", ") }, 400);
    if (quota > 10000) return json({ error: "quota too large" }, 400);
    await env.DB.prepare(
      "INSERT INTO pass_grants (username, max_days, quota, granted_by, granted_at) VALUES (?,?,?,?,?) " +
      "ON CONFLICT(username) DO UPDATE SET max_days=excluded.max_days, quota=excluded.quota, granted_by=excluded.granted_by, granted_at=excluded.granted_at"
    ).bind(username, maxDays, quota, user.username, now()).run();
    await audit(env, user.username, "long_pass_grant", username, { max_days: maxDays, quota });
    return json({ ok: true });
  }

  // ---- user management (admin only) ----
  if (path === "/api/users" && method === "GET") {
    if (!isAdmin) return needAdmin();
    const { results } = await env.DB.prepare(
      `SELECT id, username, role, active, created_at, last_login FROM users ORDER BY id`
    ).all();
    return json({ users: results });
  }
  if (path === "/api/users" && method === "POST") {
    if (!isAdmin) return needAdmin();
    const { username, password, role } = await req.json();
    if (!username || !password) return json({ error: "username and password required" }, 400);
    if (password.length < 8) return json({ error: "password must be >= 8 chars" }, 400);
    if (!["admin", "uploader"].includes(role)) return json({ error: "role must be admin or uploader" }, 400);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await pbkdf2(password, salt, PBKDF2_ITER);
    try {
      await env.DB.prepare(
        `INSERT INTO users (username, pass_hash, pass_salt, pass_iter, role, created_at) VALUES (?,?,?,?,?,?)`
      ).bind(username, hash, toHex(salt), PBKDF2_ITER, role, now()).run();
    } catch (e) {
      return json({ error: "username already exists" }, 409);
    }
    await audit(env, user.username, "user_create", username, { role });
    return json({ ok: true });
  }
  if (path.startsWith("/api/users/") && method === "POST") {
    if (!isAdmin) return needAdmin();
    const id = parseInt(path.split("/").pop(), 10);
    const body = await req.json();
    if (body.password) {
      if (body.password.length < 8) return json({ error: "password must be >= 8 chars" }, 400);
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const hash = await pbkdf2(body.password, salt, PBKDF2_ITER);
      await env.DB.prepare(`UPDATE users SET pass_hash=?, pass_salt=?, pass_iter=?, failed_tries=0, locked_until=0 WHERE id=?`)
        .bind(hash, toHex(salt), PBKDF2_ITER, id).run();
    }
    if (body.role && ["admin", "uploader"].includes(body.role))
      await env.DB.prepare(`UPDATE users SET role=? WHERE id=?`).bind(body.role, id).run();
    if (body.active !== undefined)
      await env.DB.prepare(`UPDATE users SET active=? WHERE id=?`).bind(body.active ? 1 : 0, id).run();
    await audit(env, user.username, "user_update", String(id), { role: body.role, active: body.active, passwordReset: !!body.password });
    return json({ ok: true });
  }
  if (path.startsWith("/api/users/") && method === "DELETE") {
    if (!isAdmin) return needAdmin();
    const id = parseInt(path.split("/").pop(), 10);
    const target = await env.DB.prepare(`SELECT username FROM users WHERE id = ?`).bind(id).first();
    if (target && target.username === user.username) return json({ error: "cannot delete yourself" }, 400);
    if (target) await env.DB.prepare(`DELETE FROM sessions WHERE username = ?`).bind(target.username).run();
    await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(id).run();
    await audit(env, user.username, "user_delete", String(id));
    return json({ ok: true });
  }

  // ---- audit log (admin) ----
  if (path === "/api/audit" && method === "GET") {
    if (!isAdmin) return needAdmin();
    const { results } = await env.DB.prepare(
      `SELECT actor, action, target, detail, created_at FROM audit_log ORDER BY id DESC LIMIT 200`
    ).all();
    return json({ audit: results });
  }

  return json({ error: "not found" }, 404);
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function safeJson(s) { if (!s) return null; try { return JSON.parse(s); } catch { return null; } }
function slugId(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-+/g, "-"); }
