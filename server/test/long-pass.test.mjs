import { createHash } from "node:crypto";
import { makeEnv } from "./d1shim.mjs";
// Local tests for the long-pass endpoints: the real worker code against an in-memory
// SQLite standing in for D1.   node --no-warnings test/long-pass.test.mjs
import { fileURLToPath } from "node:url";
import fs from "node:fs";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const worker = (await import("../src/index.js")).default;
// Stubs: a licensing bridge that just echoes the VIN it was asked about, and a GitHub
// contents call that serves the factory-code vehicle list.
const licensingAsked = [];
const env = makeEnv([ROOT + "schema.sql", ROOT + "migrate-long-pass.sql"], {
  STORE_BRIDGE_SECRET: "test-bridge", GITHUB_OWNER: "o", GITHUB_REPO: "r", GITHUB_TOKEN: "t",
  LICENSING: { fetch: async (req) => { const b = await req.json(); licensingAsked.push(b.vin); return new Response(JSON.stringify({ ok: true, code: "FC-" + b.vin })); } },
});
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes("/contents/data/install-methods.json"))
    return new Response(JSON.stringify({ sha: "x", content: Buffer.from(JSON.stringify({ factoryCodeVehicles: ["neta-v"] })).toString("base64") }));
  if (String(url).includes("/contents/data/apps.json"))
    return new Response(JSON.stringify({ sha: "x", content: Buffer.from(JSON.stringify({ apps: [
      { id: "public-app", name: "Public", releases: [] },   // nothing published: cannot be "sent" to a car
      { id: "hidden-app", name: "Hidden", private: true, code: "778899", searchCode: "5994", releases: [{ versionCode: 5, published: true, apkUrl: "https://example.invalid/h.apk", sha256: "a".repeat(64) }] },
      { id: "off-app", name: "Off", private: true, enabled: false, releases: [] },
    ] })).toString("base64") }));
  return realFetch(url, init);
};
const raw = env.DB._raw;
// Data left by the first deployment (passes, pass_apps, notices by pass) must survive
// the vehicles migration, so it is created BEFORE that migration runs.
raw.exec(`INSERT INTO pass_codes (id, code, days, vin, created_by, created_at, redeem_by, used_at) VALUES (900, '9000000001', 100, NULL, 'boss', 1, 1, 1);
  INSERT INTO passes (id, code_id, token_hash, vin, device, vehicle, days, created_by, created_at, expires_at, renew_count) VALUES (900, 900, '${"e".repeat(64)}', 'LEGACYVNX00000001', '', 'neta-v', 100, 'boss', 1, 4102444800, 0);
  INSERT INTO pass_apps (pass_id, app_id) VALUES (900, 'hidden-app');
  INSERT INTO notices (id, pass_id, title, body, created_by, created_at, expires_at) VALUES (900, 900, 'old personal', 'x', 'boss', 1, 4102444800);
  INSERT INTO notices (id, pass_id, title, body, created_by, created_at, expires_at) VALUES (901, NULL, 'old broadcast', 'x', 'boss', 1, 2);`);
raw.exec(fs.readFileSync(ROOT + "migrate-vehicles.sql", "utf8"));
raw.exec(fs.readFileSync(ROOT + "migrate-notice-lang.sql", "utf8"));
raw.exec(fs.readFileSync(ROOT + "migrate-notice-models.sql", "utf8"));
raw.exec(fs.readFileSync(ROOT + "migrate-settings.sql", "utf8"));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowS = () => Math.floor(Date.now() / 1000);
function session(username, role) {
  const token = "t-" + username, csrf = "csrf-" + username;
  raw.prepare("INSERT INTO sessions (id, username, role, csrf, created_at, expires_at) VALUES (?,?,?,?,?,?)").run(sha(token), username, role, csrf, nowS(), nowS() + 3600);
  return { token, csrf };
}
// A wrong code locks its address for a minute. Most checks here are about something else,
// so that lock is lifted before every request unless a check asks to keep it (keepLock).
async function call(path, { method = "GET", body, s, ip = "1.1.1.1", csrf = true, keepLock = false } = {}) {
  if (!keepLock) raw.exec("DELETE FROM pass_attempts WHERE win = -1");
  const h = { "cf-connecting-ip": ip };
  if (body) h["content-type"] = "application/json";
  if (s) { h.cookie = "tamsid=" + s.token; if (csrf && method !== "GET") h["x-csrf-token"] = s.csrf; }
  const r = await worker.fetch(new Request("https://x" + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: r.status, j: await r.json().catch(() => ({})) };
}
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => { cond ? pass++ : fail++; console.log((cond ? "PASS " : "FAIL ") + name + (cond ? "" : "  -> " + extra)); };
const VIN = "LUZBGAFB1NA156411", VIN2 = "LUZBGAFB1NA156499";
const admin = session("boss", "admin"), dist = session("dealer1", "uploader"), dist2 = session("dealer2", "uploader");

// --- permissions
let r = await call("/api/pass/create", { method: "POST", body: { days: 100 } });
ok("mint without session -> 401", r.status === 401, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin, csrf: false });
ok("mint without CSRF -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: dist });
ok("distributor without grant -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 365 }, s: admin });
ok("admin, unsupported duration 365 -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 100, vin: "SHORT" }, s: admin });
ok("bad VIN at mint -> 400", r.status === 400, JSON.stringify(r));
r = await call("/api/pass/grants", { method: "POST", body: { username: "dealer1", max_days: 100, quota: 2 }, s: dist });
ok("distributor cannot grant -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/grants", { method: "POST", body: { username: "dealer1", max_days: 100, quota: 2 }, s: admin });
ok("admin grants dealer1 (100d, quota 2)", r.status === 200 && r.j.ok, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 300 }, s: dist });
ok("dealer1 cannot mint 300d (max 100)", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: dist });
ok("dealer1 mints 100d code (6 digits)", r.status === 200 && /^[1-9]\d{5}$/.test(r.j.code), JSON.stringify(r));
const code1 = r.j.code, id1 = r.j.id;
r = await call("/api/pass/create", { method: "POST", body: { days: 100, vin: VIN2 }, s: dist });
ok("dealer1 mints 2nd code (VIN-locked)", r.status === 200, JSON.stringify(r));
const codeVinLocked = r.j.code;
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: dist });
ok("dealer1 quota exhausted -> 403", r.status === 403, JSON.stringify(r));

// --- old client endpoint must NOT burn a long code
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: code1, vin: VIN, vehicle: "neta-v" } });
ok("old /factory-pass/verify rejects long code", r.j.ok === false, JSON.stringify(r));
ok("...and long code still unused", raw.prepare("SELECT used_at FROM pass_codes WHERE id=?").get(id1).used_at === null);

// --- redeem
r = await call("/api/pass/redeem", { method: "POST", body: { code: "12345", vin: VIN } });
ok("redeem with 5 digits -> 400", r.status === 400, JSON.stringify(r));
r = await call("/api/pass/redeem", { method: "POST", body: { code: code1 } });
ok("redeem with no VIN/device -> 400", r.status === 400, JSON.stringify(r));
r = await call("/api/pass/redeem", { method: "POST", body: { code: codeVinLocked, vin: VIN, vehicle: "neta-v" }, ip: "2.2.2.2" });
ok("VIN-locked code on wrong VIN -> refused", r.j.ok === false, JSON.stringify(r));
ok("...and not burned", raw.prepare("SELECT used_at FROM pass_codes WHERE code=?").get(codeVinLocked).used_at === null);
r = await call("/api/pass/redeem", { method: "POST", body: { code: code1, vin: VIN, vehicle: "neta-v", device: "abcdef0123456789" } });
ok("redeem OK -> token", r.j.ok === true && /^[a-f0-9]{64}$/.test(r.j.token), JSON.stringify(r));
const token = r.j.token;
const win = r.j.valid_until - Date.now();
ok("redeem window is <= 24h (no long expiry sent)", win > 0 && win <= 24 * 3600 * 1000, String(win));
ok("response has no expiry/days fields", !("expires_at" in r.j) && !("days" in r.j) && !("expires_ms" in r.j), Object.keys(r.j).join());
ok("DB stores only token hash", raw.prepare("SELECT token_hash FROM passes WHERE id<>900").get().token_hash === sha(token) && !JSON.stringify(raw.prepare("SELECT * FROM passes").all()).includes(token));
const p = raw.prepare("SELECT * FROM passes WHERE id<>900").get();
ok("pass expires ~100 days out, bound to VIN", Math.abs(p.expires_at - nowS() - 100 * 86400) < 5 && p.vin === VIN, JSON.stringify(p));
r = await call("/api/pass/redeem", { method: "POST", body: { code: code1, vin: VIN2, vehicle: "neta-v" }, ip: "3.3.3.3" });
ok("code is single-use (2nd redeem refused)", r.j.ok === false, JSON.stringify(r));

// --- renew
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("renew OK, <=24h", r.j.ok === true && r.j.valid_until - Date.now() <= 24 * 3600 * 1000 && !("token" in r.j), JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN2, vehicle: "neta-v" } });
ok("renew from another VIN refused, token kept", r.j.ok === false && r.j.gone === false, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token, vehicle: "neta-v" } });
ok("renew with unreadable VIN refused, token kept", r.j.ok === false && r.j.gone === false, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token: "f".repeat(64), vin: VIN } });
ok("unknown token -> gone", r.j.ok === false && r.j.gone === true, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token: "' OR 1=1 --", vin: VIN } });
ok("malformed token -> gone", r.j.ok === false && r.j.gone === true, JSON.stringify(r));

// --- list visibility
r = await call("/api/pass/list", { s: dist });
ok("dealer1 sees own 2 items; used code hidden", r.j.items.length === 2 && r.j.items.find((i) => i.id === id1).code === null && r.j.items.find((i) => i.id === id1).status === "active", JSON.stringify(r.j.items));
ok("dealer1 sees expiry on platform", r.j.items.find((i) => i.id === id1).expires_ms > Date.now(), "");
r = await call("/api/pass/list", { s: dist2 });
ok("dealer2 sees nothing", r.j.items.length === 0 && r.j.allow.days.length === 0, JSON.stringify(r.j));
r = await call("/api/pass/list", { s: admin });
ok("admin sees all", r.j.items.filter((i) => i.id !== 900).length === 2 && r.j.allow.left === null, JSON.stringify(r.j.allow));

// --- revoke
r = await call("/api/pass/revoke", { method: "POST", body: { id: id1 }, s: dist2 });
ok("dealer2 cannot revoke dealer1's pass", r.status === 404, JSON.stringify(r));
r = await call("/api/pass/revoke", { method: "POST", body: { id: id1 }, s: dist });
ok("dealer1 revokes own pass", r.j.ok === true, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("disabled pass: renew refused, token kept (not gone)", r.j.ok === false && r.j.gone === false && r.j.disabled === true, JSON.stringify(r));
r = await call("/api/pass/list", { s: dist });
ok("platform shows it as disabled", r.j.items.find((i) => i.id === id1).status === "disabled", JSON.stringify(r.j.items));
r = await call("/api/pass/enable", { method: "POST", body: { id: id1 }, s: dist2 });
ok("dealer2 cannot re-enable dealer1's pass", r.status === 404, JSON.stringify(r));
r = await call("/api/pass/enable", { method: "POST", body: { id: id1 }, s: dist });
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("re-enabled pass renews again with the same token", r.j.ok === true, JSON.stringify(r));
ok("a minted code can be typed for 30 days", Math.abs(raw.prepare("SELECT redeem_by - created_at AS w FROM pass_codes WHERE id=?").get(id1).w - 30 * 86400) < 2);

// --- the vehicles migration carried the old data over
{
  const lv = raw.prepare("SELECT * FROM vehicles WHERE vin='LEGACYVNX00000001'").get();
  ok("migration: an existing pass became a vehicle", !!lv && lv.owner === "boss");
  ok("migration: its assigned app moved with it", raw.prepare("SELECT COUNT(*) AS n FROM vehicle_apps WHERE vehicle_id=? AND app_id='hidden-app'").get(lv.id).n === 1);
  ok("migration: its personal notice points at the vehicle", raw.prepare("SELECT vehicle_id FROM notices WHERE id=900").get().vehicle_id === lv.id);
  const o = await call("/api/vehicle/sync", { method: "POST", body: { vin: "LEGACYVNX00000002" } });
  ok("migration: an old personal notice never turns into a broadcast", !o.j.notices.some((n) => n.id === 900), JSON.stringify(o.j.notices));
}

// --- apps assigned to one vehicle
const veh1 = raw.prepare("SELECT id FROM vehicles WHERE token_hash=?").get(sha(token))?.id;
ok("a redeemed long code has exactly one vehicle row", typeof veh1 === "number" && raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin=?").get(VIN).n === 1);
r = await call("/api/vehicle/apps", { method: "POST", body: { id: veh1, apps: ["hidden-app"] }, s: dist });
ok("distributor cannot assign apps -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/vehicle/apps", { method: "POST", body: { id: veh1, apps: ["../etc", "x"] }, s: admin });
ok("bad app ids rejected", r.status === 400, JSON.stringify(r));
r = await call("/api/vehicle/apps", { method: "POST", body: { id: veh1, apps: ["hidden-app", "off-app", "public-app"] }, s: admin });
ok("admin assigns apps to the vehicle", r.j.ok === true, JSON.stringify(r));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("vehicle receives its assigned apps (enabled ones only)", r.j.ok && r.j.apps.map((a) => a.id).sort().join() === "hidden-app,public-app", JSON.stringify(r.j));
ok("...with the codes stripped", !JSON.stringify(r.j.apps).includes("778899") && !JSON.stringify(r.j.apps).includes("5994"), JSON.stringify(r.j.apps));
ok("...and is told it has a pass to renew, never when it ends", r.j.entitled === true && r.j.known === true && !/expire|days|until/i.test(JSON.stringify(r.j)), JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN2, vehicle: "neta-v" } });
ok("same token from another VIN gets no assigned apps (but is not told to forget it)", r.j.ok && r.j.apps.length === 0 && r.j.known === true, JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN, vehicle: "neta-v" } });
ok("no token -> no assigned apps, even for the right VIN", r.j.ok && r.j.apps.length === 0, JSON.stringify(r.j));
r = await call("/api/vehicle/list", { s: admin });
{
  const it = r.j.items.find((i) => i.id === veh1);
  ok("platform lists the vehicle with its pass and apps", it && it.pass.status === "active" && it.apps.length === 3 && it.vin === VIN, JSON.stringify(it));
  ok("the platform never receives the vehicle token", !JSON.stringify(r.j).includes(sha(token)) && !JSON.stringify(r.j).includes("token"), "leak");
}
r = await call("/api/vehicle/list", { s: dist2 });
ok("another distributor does not see this vehicle", !r.j.items.some((i) => i.id === veh1), JSON.stringify(r.j.items));

// --- notices
r = await call("/api/notice/send", { method: "POST", body: { title: "Hi all", body: "Broadcast" }, s: dist });
ok("distributor cannot broadcast -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { title: "", body: "x" }, s: admin });
ok("empty title rejected", r.status === 400, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { title: "Service\u0007 notice", body: "All  vehicles:\u0000 update tonight.", days: 3 }, s: admin });
ok("admin broadcasts", r.j.ok === true, JSON.stringify(r)); const nAll = r.j.id;
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh1, title: "For you", body: "Only this car" }, s: dist });
ok("owner sends a notice to his vehicle", r.j.ok === true, JSON.stringify(r)); const nOne = r.j.id;
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh1, title: "x", body: "y" }, s: dist2 });
ok("dealer2 cannot message dealer1's vehicle", r.status === 404, JSON.stringify(r));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("the vehicle gets both notices", [nAll, nOne].every((id) => r.j.notices.some((n) => n.id === id)) && r.j.notices.find((n) => n.id === nOne).personal === true, JSON.stringify(r.j.notices));
ok("control characters were stripped from the text", r.j.notices.find((n) => n.id === nAll).title === "Service notice" && r.j.notices.find((n) => n.id === nAll).body === "All vehicles: update tonight.", JSON.stringify(r.j.notices));
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN2, vehicle: "neta-v" } });
ok("any other vehicle gets only the broadcast", r.j.notices.length === 1 && r.j.notices[0].id === nAll, JSON.stringify(r.j.notices));
r = await call("/api/vehicle/sync", { method: "POST", body: { token: "a".repeat(64), vin: VIN, vehicle: "neta-v" } });
ok("a made-up token can't read a vehicle's personal notices", r.j.notices.length === 1 && r.j.known === false, JSON.stringify(r.j));

// --- receipts: what was seen, and when
r = await call("/api/vehicle/sync", { method: "POST", body: { token: "a".repeat(64), vin: VIN, shown: [nOne], read: [nOne] } });
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN, shown: [nOne], read: [nOne] } });
ok("no receipt without the vehicle's own token", raw.prepare("SELECT COUNT(*) AS n FROM notice_receipts").get().n === 0);
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v", shown: [nOne, nAll, 900, 999999] } });
ok("shown receipts are stored only for notices addressed to this vehicle", raw.prepare("SELECT COUNT(*) AS n FROM notice_receipts WHERE vehicle_id=?").get(veh1).n === 2, JSON.stringify(raw.prepare("SELECT * FROM notice_receipts").all()));
r = await call("/api/notice/list", { s: dist });
ok("the sender sees 'shown, not read yet'", r.j.notices.find((n) => n.id === nOne).shown_n === 1 && r.j.notices.find((n) => n.id === nOne).read_n === 0, JSON.stringify(r.j.notices));
raw.prepare("UPDATE notice_receipts SET shown_at=1000 WHERE notice_id=?").run(nOne);
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v", shown: [nOne], read: [nOne] } });
r = await call("/api/notice/list", { s: admin });
{
  const one = r.j.notices.find((n) => n.id === nOne), all = r.j.notices.find((n) => n.id === nAll);
  ok("read receipt recorded, first 'shown' time kept", one.read_n === 1 && one.shown_ms === 1000 * 1000 && one.read_ms > 0 && one.vin === VIN, JSON.stringify(one));
  ok("broadcast shows how many vehicles saw it", all.all === true && all.shown_n === 1 && all.read_n === 0, JSON.stringify(all));
}

raw.prepare("UPDATE notices SET expires_at=? WHERE id=?").run(nowS() - 1, nAll);
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN2 } });
ok("expired notice is no longer delivered", r.j.notices.length === 0, JSON.stringify(r.j.notices));
r = await call("/api/notice/delete", { method: "POST", body: { id: nOne }, s: dist2 });
ok("dealer2 cannot delete dealer1's notice", r.status === 404, JSON.stringify(r));
r = await call("/api/notice/delete", { method: "POST", body: { id: nOne }, s: dist });
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("deleted notice is gone, with its receipts", r.j.notices.length === 0 && raw.prepare("SELECT COUNT(*) AS n FROM notice_receipts WHERE notice_id=?").get(nOne).n === 0, JSON.stringify(r.j.notices));

// --- send an app to one vehicle and see whether it was installed
r = await call("/api/vehicle/apps", { method: "POST", body: { id: veh1, apps: [] }, s: admin });
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh1, title: "App", body: "Install this", app_id: "hidden-app" }, s: dist });
ok("distributor cannot send an app -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { title: "App", body: "Install this", app_id: "hidden-app" }, s: admin });
ok("an app cannot be broadcast to every vehicle", r.status === 400, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh1, title: "App", body: "Install this", app_id: "no-such-app" }, s: admin });
ok("unknown app rejected", r.status === 400, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh1, title: "App", body: "Install this", app_id: "public-app" }, s: admin });
ok("an app with nothing published cannot be sent", r.status === 400 && /no published release/.test(r.j.error || ""), JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh1, title: "Your app", body: "Tap Install to add it.", app_id: "hidden-app" }, s: admin });
ok("admin sends an app to the vehicle", r.j.ok === true, JSON.stringify(r)); const nApp = r.j.id;
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("the car gets the notice with the app, and the app itself", r.j.notices.find((n) => n.id === nApp)?.app === "hidden-app" && r.j.apps.some((a) => a.id === "hidden-app"), JSON.stringify(r.j));
r = await call("/api/vehicle/list", { s: admin });
ok("platform: sent, not installed yet", r.j.items.find((i) => i.id === veh1).apps.find((a) => a.id === "hidden-app").installed_ver === null, JSON.stringify(r.j.items.find((i) => i.id === veh1)));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN2, installed: { "hidden-app": 12 } } });
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN, installed: { "hidden-app": 12 } } });
ok("install status can't be reported without the vehicle's token and VIN", raw.prepare("SELECT installed_ver FROM vehicle_apps WHERE vehicle_id=? AND app_id='hidden-app'").get(veh1).installed_ver === null);
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v", ver: 28, installed: { "hidden-app": 12, "public-app": 7, "../x": 1 } } });
r = await call("/api/vehicle/list", { s: admin });
{
  const it = r.j.items.find((i) => i.id === veh1), a = it.apps.find((x) => x.id === "hidden-app");
  ok("platform: installed, with version and time", a.installed_ver === 12 && a.installed_ms > 0 && a.checked_ms > 0 && it.apps.length === 1 && it.app_ver === 28, JSON.stringify(it));
}
r = await call("/api/notice/list", { s: admin });
ok("the notice row shows the app as installed", r.j.notices.find((n) => n.id === nApp).installed_ver === 12, JSON.stringify(r.j.notices.find((n) => n.id === nApp)));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v", installed: { "hidden-app": 0 } } });
ok("an uninstall is reflected too", raw.prepare("SELECT installed_ver, installed_at FROM vehicle_apps WHERE vehicle_id=? AND app_id='hidden-app'").get(veh1).installed_ver === null);

// --- a disabled vehicle keeps its messages, loses its apps, and only the admin undoes an admin's disable
await call("/api/vehicle/disable", { method: "POST", body: { id: veh1 }, s: admin });
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("a disabled vehicle gets no assigned apps and nothing to renew", r.j.apps.length === 0 && r.j.entitled === false && r.j.known === true, JSON.stringify(r.j));
ok("...but still receives its messages", r.j.notices.some((n) => n.id === nApp), JSON.stringify(r.j.notices));
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("...and stays locked", r.j.ok === false && r.j.disabled === true, JSON.stringify(r));
r = await call("/api/vehicle/enable", { method: "POST", body: { id: veh1 }, s: dist });
ok("distributor cannot undo the admin's disable -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/enable", { method: "POST", body: { id: id1 }, s: dist });
ok("...not through the older endpoint either", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("...the vehicle is still locked", r.j.ok === false && r.j.disabled === true, JSON.stringify(r));
r = await call("/api/vehicle/enable", { method: "POST", body: { id: veh1 }, s: admin });
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("the admin can enable it again", r.j.ok === true, JSON.stringify(r));
r = await call("/api/vehicle/forget", { method: "POST", body: { id: veh1 }, s: admin });
ok("a vehicle with a running pass cannot be forgotten", r.status === 400, JSON.stringify(r));
await call("/api/pass/revoke", { method: "POST", body: { id: id1 }, s: admin });

// --- expiry
r = await call("/api/pass/create", { method: "POST", body: { days: 300 }, s: admin });
const c3 = r.j.code;
r = await call("/api/pass/redeem", { method: "POST", body: { code: c3, device: "device-without-vin-01" }, ip: "4.4.4.4" });
ok("device-bound redeem (no VIN) OK", r.j.ok === true, JSON.stringify(r));
const tok3 = r.j.token;
r = await call("/api/pass/renew", { method: "POST", body: { token: tok3, device: "device-without-vin-01" } });
ok("device-bound renew OK", r.j.ok === true, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token: tok3, device: "another-device-0002" } });
ok("device-bound renew from other device refused", r.j.ok === false, JSON.stringify(r));
raw.prepare("UPDATE passes SET expires_at=? WHERE token_hash=?").run(nowS() + 3600, sha(tok3));
r = await call("/api/pass/renew", { method: "POST", body: { token: tok3, device: "device-without-vin-01" } });
ok("last day: window capped at the real expiry (1h)", r.j.ok && r.j.valid_until - Date.now() <= 3600 * 1000 + 2000, JSON.stringify(r));
raw.prepare("UPDATE passes SET expires_at=? WHERE token_hash=?").run(nowS() - 10, sha(tok3));
r = await call("/api/pass/renew", { method: "POST", body: { token: tok3, device: "device-without-vin-01" } });
ok("expired pass -> gone", r.j.ok === false && r.j.gone === true, JSON.stringify(r));

// --- redeem window + cancel
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin }); const c4 = r.j.code, id4 = r.j.id;
raw.prepare("UPDATE pass_codes SET redeem_by=? WHERE id=?").run(nowS() - 1, id4);
r = await call("/api/pass/redeem", { method: "POST", body: { code: c4, vin: VIN }, ip: "5.5.5.5" });
ok("code not typed within its window -> refused", r.j.ok === false, JSON.stringify(r));
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin }); const c5 = r.j.code, id5 = r.j.id;
await call("/api/pass/revoke", { method: "POST", body: { id: id5 }, s: admin });
r = await call("/api/pass/redeem", { method: "POST", body: { code: c5, vin: VIN }, ip: "5.5.5.6" });
ok("cancelled code -> refused", r.j.ok === false, JSON.stringify(r));

// --- brute force brake
let blockedAt = 0;
for (let i = 1; i <= 14; i++) {
  r = await call("/api/pass/redeem", { method: "POST", body: { code: String(1000000000 + i), vin: VIN }, ip: "9.9.9.9" });
  if (r.status === 429 && !blockedAt) blockedAt = i;
}
ok("guessing blocked after 10 failures / hour / IP", blockedAt === 11, "blockedAt=" + blockedAt);
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
const c6 = r.j.code;
r = await call("/api/pass/redeem", { method: "POST", body: { code: c6, vin: VIN }, ip: "9.9.9.9" });
ok("blocked IP can't redeem even a valid code", r.status === 429, JSON.stringify(r));
r = await call("/api/pass/redeem", { method: "POST", body: { code: c6, vin: VIN }, ip: "8.8.4.4" });
ok("other IP unaffected", r.j.ok === true, JSON.stringify(r));

// --- daily codes untouched
raw.prepare("INSERT INTO factory_codes (code, vin, created_by, created_at, expires_at, used_at) VALUES ('654321', NULL, 'dealer1', ?, ?, NULL)").run(nowS(), nowS() + 86400);
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "654321", vin: VIN, vehicle: "neta-v" } });
ok("daily 6-digit code still works on old endpoint", r.j.ok === true && r.j.valid_until > Date.now(), JSON.stringify(r));
const codes = new Set(); for (let i = 0; i < 300; i++) codes.add((await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin })).j.code);
ok("300 minted codes are all distinct 6-digit strings", codes.size === 300 && [...codes].every((c) => /^[1-9]\d{5}$/.test(c)));
// --- factory code is only ever derived for the VIN the pass is bound to
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
r = await call("/api/pass/redeem", { method: "POST", body: { code: r.j.code, vin: VIN, vehicle: "neta-v" }, ip: "6.6.6.1" });
ok("redeem returns the factory code for the bound VIN", r.j.ok && r.j.factory_code === "FC-" + VIN, JSON.stringify(r.j));
const tokV = r.j.token;
r = await call("/api/pass/renew", { method: "POST", body: { token: tokV, vin: VIN, vehicle: "neta-v" } });
ok("renew returns the factory code for the bound VIN", r.j.factory_code === "FC-" + VIN, JSON.stringify(r.j));
r = await call("/api/pass/renew", { method: "POST", body: { token: tokV, vin: VIN, vehicle: "byd-other" } });
ok("vehicle not on the factory-code list -> no code", r.j.ok && r.j.factory_code === null, JSON.stringify(r.j));
r = await call("/api/pass/create", { method: "POST", body: { days: 300 }, s: admin });
r = await call("/api/pass/redeem", { method: "POST", body: { code: r.j.code, vin: "", device: "attacker-device-001", vehicle: "neta-v" }, ip: "6.6.6.2" });
const tokD = r.j.token;
ok("device-bound redeem gets no factory code", r.j.ok && r.j.factory_code === null, JSON.stringify(r.j));
licensingAsked.length = 0;
r = await call("/api/pass/renew", { method: "POST", body: { token: tokD, vin: VIN2, device: "attacker-device-001", vehicle: "neta-v" } });
ok("device-bound pass can't fetch another VIN's factory code", r.j.ok && r.j.factory_code === null && licensingAsked.length === 0, JSON.stringify(r.j) + " asked=" + licensingAsked);

// --- two vehicles typing the same code at the same instant: exactly one wins, one pass row
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin }); const cRace = r.j.code, idRace = r.j.id;
const both = await Promise.all([
  call("/api/pass/redeem", { method: "POST", body: { code: cRace, vin: VIN, vehicle: "neta-v" }, ip: "7.7.7.1" }),
  call("/api/pass/redeem", { method: "POST", body: { code: cRace, vin: VIN2, vehicle: "neta-v" }, ip: "7.7.7.2" }),
]);
ok("simultaneous redeem: exactly one succeeds", both.filter((x) => x.j.ok).length === 1, JSON.stringify(both.map((x) => x.j.ok)));
ok("...and exactly one pass row exists for that code", raw.prepare("SELECT COUNT(*) AS n FROM passes WHERE code_id=?").get(idRace).n === 1);
// --- a failed pass insert must not burn the code
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin }); const cKeep = r.j.code, idKeep = r.j.id;
raw.exec("CREATE TRIGGER boom BEFORE INSERT ON passes BEGIN SELECT RAISE(ABORT, 'simulated failure'); END");
r = await call("/api/pass/redeem", { method: "POST", body: { code: cKeep, vin: VIN, vehicle: "neta-v" }, ip: "7.7.7.3" });
raw.exec("DROP TRIGGER boom");
ok("failed pass insert -> not ok, code NOT burned", r.j.ok === false && raw.prepare("SELECT used_at FROM pass_codes WHERE id=?").get(idKeep).used_at === null, JSON.stringify(r.j));
r = await call("/api/pass/redeem", { method: "POST", body: { code: cKeep, vin: VIN, vehicle: "neta-v" }, ip: "7.7.7.4" });
ok("...and the same code still works afterwards", r.j.ok === true, JSON.stringify(r.j));

// =====================================================================================
// Vehicles that only ever use DAILY codes (store 4.1+, versionCode 28)
// =====================================================================================
const daily = (code, by = "dealer1") => raw.prepare("INSERT OR REPLACE INTO factory_codes (code, vin, created_by, created_at, expires_at, used_at) VALUES (?, NULL, ?, ?, ?, NULL)").run(code, by, nowS(), nowS() + 86400);
const VIN3 = "LDAYCAR0000000003", DEV3 = "dailydevice0003";
const keys = (o) => Object.keys(o).sort().join();

// --- old stores get exactly the answers they always got
daily("111111");
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "111111", vin: VIN3, vehicle: "neta-v" }, ip: "3.1.1.1" });
ok("3.5 / 4.0 daily verify: same fields as before, no token", r.j.ok === true && keys(r.j) === "factory_code,ok,valid_until", keys(r.j));
ok("...and no vehicle row is created for them", raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin=?").get(VIN3).n === 0);
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
r = await call("/api/pass/redeem", { method: "POST", body: { code: r.j.code, vin: "L4ZCLNT0000000040", vehicle: "neta-v", device: "device40device40" }, ip: "3.1.1.2" });
ok("4.0 redeem: the fields it knows, plus long", r.j.ok === true && keys(r.j) === "factory_code,long,ok,token,valid_until", keys(r.j));
const tok40 = r.j.token;
r = await call("/api/pass/renew", { method: "POST", body: { token: tok40, vin: "L4ZCLNT0000000040", vehicle: "neta-v", device: "device40device40" } });
ok("4.0 renew: same fields as before", r.j.ok === true && keys(r.j) === "factory_code,ok,valid_until", keys(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { token: tok40, vin: "L4ZCLNT0000000040", vehicle: "neta-v", device: "device40device40" } });
ok("4.0 sync still answers with notices and apps lists", r.j.ok === true && Array.isArray(r.j.notices) && Array.isArray(r.j.apps), JSON.stringify(r.j));
ok("a 4.0 long-pass car is a vehicle on the platform too", raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin='L4ZCLNT0000000040'").get().n === 1);
r = await call("/api/pass/renew", { method: "POST", body: { token: "b".repeat(64), vin: VIN3 } });
ok("4.0 renew with an unknown token: still 'gone'", r.j.ok === false && r.j.gone === true && keys(r.j) === "gone,ok", JSON.stringify(r.j));

// --- a 4.1 store gets a vehicle token the first time a daily code is accepted
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "000001", vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 }, ip: "3.1.1.3" });
ok("a wrong daily code gives no token and no vehicle", r.j.ok === false && !("token" in r.j) && raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin=?").get(VIN3).n === 0, JSON.stringify(r.j));
daily("222222");
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "222222", vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 }, ip: "3.1.1.3" });
ok("4.1 daily verify: code accepted and a vehicle token issued", r.j.ok === true && /^[a-f0-9]{64}$/.test(r.j.token || "") && r.j.factory_code === "FC-" + VIN3, JSON.stringify(r.j));
const dTok = r.j.token;
const veh3 = raw.prepare("SELECT * FROM vehicles WHERE vin=?").get(VIN3);
ok("the vehicle is recorded with its distributor, hash only", veh3 && veh3.owner === "dealer1" && veh3.token_hash === sha(dTok) && veh3.app_ver === 28 && !JSON.stringify(veh3).includes(dTok), JSON.stringify(veh3));
daily("333333", "dealer2");
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "333333", vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28, token: dTok }, ip: "3.1.1.3" });
ok("next day's code: same vehicle row, no new token", r.j.ok === true && !("token" in r.j) && raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin=?").get(VIN3).n === 1, JSON.stringify(r.j));
ok("...and it now belongs to the distributor who issued that code", raw.prepare("SELECT owner FROM vehicles WHERE id=?").get(veh3.id).owner === "dealer2");
daily("444444");
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "444444", vin: "LCLNEDCAR00000004", vehicle: "neta-v", device: "clonedevice0004", ver: 28, token: dTok }, ip: "3.1.1.4" });
ok("a copied token on another car: that car gets its own row and token", r.j.ok === true && /^[a-f0-9]{64}$/.test(r.j.token || "") && r.j.token !== dTok && raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin='LCLNEDCAR00000004'").get().n === 1, JSON.stringify(r.j));
daily("555555");
await call("/api/factory-pass/verify", { method: "POST", body: { code: "555555", vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28, token: dTok }, ip: "3.1.1.3" });   // back to dealer1

// --- the platform reaches a daily-code vehicle exactly like a long-pass one
r = await call("/api/vehicle/sync", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("daily vehicle sync: known, nothing to renew", r.j.known === true && r.j.entitled === false, JSON.stringify(r.j));
r = await call("/api/pass/renew", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("4.1 renew with no pass: not entitled, token kept", r.j.ok === false && r.j.gone === false && r.j.entitled === false, JSON.stringify(r.j));
r = await call("/api/vehicle/list", { s: dist });
ok("its distributor sees it as a daily-code vehicle", r.j.items.some((i) => i.id === veh3.id && i.pass === null && i.code_ms > 0), JSON.stringify(r.j.items));
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh3.id, title: "Daily car", body: "Hello" }, s: dist });
ok("notice to a daily-code vehicle", r.j.ok === true, JSON.stringify(r)); const nD = r.j.id;
r = await call("/api/notice/send", { method: "POST", body: { vehicle_id: veh3.id, title: "Try this", body: "Tap Install", app_id: "hidden-app" }, s: admin });
const nDA = r.j.id;
r = await call("/api/vehicle/sync", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28, shown: [nD], installed: { "hidden-app": 5 } } });
ok("daily vehicle receives its notice and its app", r.j.notices.some((n) => n.id === nD) && r.j.notices.find((n) => n.id === nDA)?.app === "hidden-app" && r.j.apps.some((a) => a.id === "hidden-app"), JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("claiming the VIN without the token gets none of it", !r.j.notices.some((n) => n.id === nD || n.id === nDA) && r.j.apps.length === 0, JSON.stringify(r.j));
r = await call("/api/vehicle/list", { s: admin });
ok("install confirmed for the daily vehicle", r.j.items.find((i) => i.id === veh3.id).apps.find((a) => a.id === "hidden-app").installed_ver === 5, JSON.stringify(r.j.items.find((i) => i.id === veh3.id)));
r = await call("/api/notice/list", { s: dist });
ok("receipt from the daily vehicle", r.j.notices.find((n) => n.id === nD).shown_n === 1, JSON.stringify(r.j.notices.find((n) => n.id === nD)));

// --- give a long pass from the platform, no code typed in the car
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 100 }, s: dist2 });
ok("another distributor cannot give this vehicle a pass", r.status === 404, JSON.stringify(r));
raw.prepare("DELETE FROM pass_grants").run();
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 100 }, s: dist });
ok("a distributor without a long-code grant cannot -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 0 }, s: admin });
ok("nonsense length rejected", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/grants", { method: "POST", body: { username: "dealer1", max_days: 100, quota: 1 }, s: admin });
const used0 = raw.prepare("SELECT COUNT(*) AS n FROM pass_codes WHERE created_by='dealer1' AND cancelled_at IS NULL").get().n;
raw.prepare("UPDATE pass_grants SET quota=? WHERE username='dealer1'").run(used0 + 1);
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 300 }, s: dist });
ok("distributor limited to his allowed length", r.status === 403, JSON.stringify(r));
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 100 }, s: dist });
ok("distributor with a grant gives his vehicle 100 days", r.j.ok === true && r.j.mode === "granted", JSON.stringify(r));
r = await call("/api/pass/list", { s: dist });
ok("...and it used up his quota", r.j.allow.left === 0, JSON.stringify(r.j.allow));
ok("a granted pass never shows a typeable code", !r.j.items.some((i) => i.code && /^g-/.test(i.code)), "leak");
r = await call("/api/vehicle/sync", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("the car learns it has a pass (no date)", r.j.entitled === true && !/expire|days|until/i.test(JSON.stringify(r.j)), JSON.stringify(r.j));
r = await call("/api/pass/renew", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("...and renews with the token it already had, one day at a time", r.j.ok === true && r.j.valid_until - Date.now() <= 24 * 3600 * 1000 && r.j.factory_code === "FC-" + VIN3, JSON.stringify(r.j));
r = await call("/api/pass/renew", { method: "POST", body: { token: dTok, vin: VIN2, vehicle: "neta-v", device: "x", ver: 28 } });
ok("the granted pass is tied to that vehicle", r.j.ok === false, JSON.stringify(r.j));
r = await call("/api/pass/redeem", { method: "POST", body: { code: raw.prepare("SELECT code FROM pass_codes WHERE code LIKE 'g-%'").get().code, vin: VIN2 }, ip: "3.1.1.9" });
ok("the internal grant code can't be typed anywhere", r.j.ok === false, JSON.stringify(r));

// --- extend
const exp0 = raw.prepare("SELECT expires_at FROM passes WHERE token_hash=?").get(sha(dTok)).expires_at;
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 30 }, s: dist });
ok("extending is the admin's call -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 30 }, s: admin });
ok("admin adds 30 days", r.j.ok && r.j.mode === "extended" && raw.prepare("SELECT expires_at FROM passes WHERE token_hash=?").get(sha(dTok)).expires_at === exp0 + 30 * 86400, JSON.stringify(r));
for (let i = 0; i < 4; i++) await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 400 }, s: admin });
ok("a pass can never end more than 800 days ahead", raw.prepare("SELECT expires_at FROM passes WHERE token_hash=?").get(sha(dTok)).expires_at <= nowS() + 800 * 86400 + 5);

// --- when the pass ends the car is a daily-code vehicle again, same identity
raw.prepare("UPDATE passes SET expires_at=? WHERE token_hash=?").run(nowS() - 5, sha(dTok));
r = await call("/api/pass/renew", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("4.1: ended pass -> not entitled, keeps its token", r.j.ok === false && r.j.gone === false && r.j.entitled === false, JSON.stringify(r.j));
r = await call("/api/pass/renew", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3 } });
ok("4.0 shape: ended pass -> gone, as before", r.j.gone === true, JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("still known, still gets its notices", r.j.known === true && r.j.entitled === false && r.j.notices.some((n) => n.id === nD), JSON.stringify(r.j));
r = await call("/api/vehicle/pass", { method: "POST", body: { id: veh3.id, days: 50 }, s: admin });
ok("a new pass can be given after the old one ended", r.j.ok && r.j.mode === "granted", JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("...and the same token renews it", r.j.ok === true, JSON.stringify(r.j));

// --- typing a long code on a car that already has a vehicle token keeps ONE row
r = await call("/api/pass/create", { method: "POST", body: { days: 300 }, s: admin });
r = await call("/api/pass/redeem", { method: "POST", body: { code: r.j.code, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28, token: dTok }, ip: "3.1.1.3" });
const dTok2 = r.j.token;
ok("long code on a known car: new token, same vehicle row", r.j.ok && dTok2 !== dTok && raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin=?").get(VIN3).n === 1 && raw.prepare("SELECT token_hash FROM vehicles WHERE id=?").get(veh3.id).token_hash === sha(dTok2), JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { token: dTok2, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("...its notices and apps followed it", r.j.entitled === true && r.j.notices.some((n) => n.id === nD) && r.j.apps.some((a) => a.id === "hidden-app"), JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { token: dTok, vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28 } });
ok("the old token no longer reaches the vehicle's notices", !r.j.notices.some((n) => n.id === nD), JSON.stringify(r.j));

// --- forget a stale row
r = await call("/api/vehicle/forget", { method: "POST", body: { id: veh3.id }, s: dist });
ok("only the admin forgets vehicles", r.status === 403, JSON.stringify(r));
const cloneId = raw.prepare("SELECT id FROM vehicles WHERE vin='LCLNEDCAR00000004'").get().id;
r = await call("/api/vehicle/forget", { method: "POST", body: { id: cloneId }, s: admin });
ok("admin forgets a stale vehicle row", r.j.ok === true && raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE id=?").get(cloneId).n === 0, JSON.stringify(r));

// --- the vehicles tables missing must never break a valid code (deploy-order safety)
raw.exec("ALTER TABLE vehicles RENAME TO vehicles_gone");
daily("666666");
r = await call("/api/factory-pass/verify", { method: "POST", body: { code: "666666", vin: VIN3, vehicle: "neta-v", device: DEV3, ver: 28, token: dTok2 }, ip: "3.1.1.3" });
ok("daily code still accepted if vehicle bookkeeping fails", r.j.ok === true, JSON.stringify(r.j));
r = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
r = await call("/api/pass/redeem", { method: "POST", body: { code: r.j.code, vin: "LNBKKEEPNG0000001", vehicle: "neta-v", ver: 28 }, ip: "3.1.1.8" });
ok("long code still accepted if vehicle bookkeeping fails", r.j.ok === true && !!r.j.token, JSON.stringify(r.j));
raw.exec("ALTER TABLE vehicles_gone RENAME TO vehicles");

// --- "known: false" makes a 4.1 car drop its identity, so it must never be a false alarm
{
  daily("777001");
  const KV = "LNBKN0WN000000001", KD = "known-dev-0001";
  let k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777001", vin: KV, vehicle: "neta-v", device: KD, ver: 28 }, ip: "3.2.1.1" });
  const kTok = k.j.token;
  ok("known-check car got a token", k.j.ok === true && /^[a-f0-9]{64}$/.test(kTok || ""), JSON.stringify(k.j));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: kTok, vin: KV, device: KD, ver: 28 }, ip: "3.2.1.1" });
  ok("sync with the right VIN: known", k.j.ok === true && k.j.known === true, JSON.stringify(k.j));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: kTok, vin: "", device: KD, ver: 28 }, ip: "3.2.1.1" });
  ok("sync before the VIN is readable: still known (token is kept)", k.j.ok === true && k.j.known === true, JSON.stringify(k.j));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: kTok, vin: "LNBKN0WN000000009", device: "other-dev-0009", ver: 28 }, ip: "3.2.1.2" });
  ok("sync from another car with a copied token: known, but gets nothing personal", k.j.known === true && k.j.entitled === false && (k.j.apps || []).length === 0, JSON.stringify(k.j));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: "ab".repeat(32), vin: KV, device: KD, ver: 28 }, ip: "3.2.1.1" });
  ok("a token the platform never issued: known false", k.j.ok === true && k.j.known === false, JSON.stringify(k.j));
  raw.exec("ALTER TABLE vehicles RENAME TO vehicles_gone");
  let threw = false, ans = null;
  try { ans = await call("/api/vehicle/sync", { method: "POST", body: { token: kTok, vin: KV, device: KD, ver: 28 }, ip: "3.2.1.1" }); } catch (_e) { threw = true; }
  ok("a database error during sync never says known:false", threw || (ans.status >= 500) || (ans.j && ans.j.ok !== true) || (ans.j && ans.j.known !== false), JSON.stringify(ans && ans.j));
  raw.exec("ALTER TABLE vehicles_gone RENAME TO vehicles");
  k = await call("/api/pass/renew", { method: "POST", body: { token: kTok, vin: KV, device: KD, ver: 28 }, ip: "3.2.1.1" });
  ok("renew on a daily-code car: not entitled, token not declared gone", k.j.ok === false && k.j.gone === false && k.j.entitled === false, JSON.stringify(k.j));
}


// --- notices in three languages
{
  daily("888001");
  const LV = "LNBKLANG000000001", LD = "lang-dev-00001";
  let k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "888001", vin: LV, vehicle: "neta-v", device: LD, ver: 29 }, ip: "3.3.1.1" });
  const lTok = k.j.token;
  const TX = { en: { title: "New apps", body: "New apps are in the store." }, ar: { title: "تطبيقات جديدة", body: "توجد تطبيقات جديدة في المتجر." }, ru: { title: "Новые приложения", body: "В магазине новые приложения." } };
  k = await call("/api/notice/send", { method: "POST", body: { texts: TX, days: 3 }, s: admin });
  ok("broadcast in three languages accepted", k.j.ok === true, JSON.stringify(k.j));
  const nid = k.j.id;
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: lTok, vin: LV, device: LD, ver: 29 }, ip: "3.3.1.1" });
  let n = (k.j.notices || []).find((x) => x.id === nid);
  ok("car gets the default text (English) plus all three languages", !!n && n.title === "New apps" && n.i18n && n.i18n.ar.title === "تطبيقات جديدة" && n.i18n.ru.body === "В магазине новые приложения." && n.i18n.en.body === "New apps are in the store.", JSON.stringify(n));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: "", vin: LV, device: LD }, ip: "3.3.1.2" });
  n = (k.j.notices || []).find((x) => x.id === nid);
  ok("an old store still gets a plain title and body", !!n && n.title === "New apps" && n.body === "New apps are in the store.", JSON.stringify(n));
  k = await call("/api/notice/send", { method: "POST", body: { texts: { ar: { title: "مرحبا", body: "رسالة بالعربية فقط" } }, days: 1 }, s: admin });
  const nid2 = k.j.id;
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: lTok, vin: LV, device: LD, ver: 29 }, ip: "3.3.1.1" });
  n = (k.j.notices || []).find((x) => x.id === nid2);
  ok("one language only: it is the default text too", !!n && n.title === "مرحبا" && Object.keys(n.i18n).join() === "ar", JSON.stringify(n));
  k = await call("/api/notice/send", { method: "POST", body: { texts: { en: { title: "Half", body: "" } }, days: 1 }, s: admin });
  ok("a language with a title but no message is refused", k.status === 400, JSON.stringify(k.j));
  k = await call("/api/notice/send", { method: "POST", body: { texts: { de: { title: "Hallo", body: "Welt" } }, days: 1 }, s: admin });
  ok("an unknown language alone is not a message", k.status === 400, JSON.stringify(k.j));
  k = await call("/api/notice/send", { method: "POST", body: { title: "Plain", body: "Old style still works", days: 1 }, s: admin });
  ok("plain title + message still accepted", k.j.ok === true, JSON.stringify(k.j));
  const nid3 = k.j.id;
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: lTok, vin: LV, device: LD, ver: 29 }, ip: "3.3.1.1" });
  n = (k.j.notices || []).find((x) => x.id === nid3);
  ok("a plain notice carries no language table", !!n && n.title === "Plain" && n.i18n === undefined, JSON.stringify(n));
  k = await call("/api/notice/list", { s: admin });
  const row = (k.j.notices || []).find((x) => x.id === nid);
  ok("platform list shows which languages a notice has", !!row && Object.keys(row.texts).join() === "en,ar,ru" && row.i18n === undefined, JSON.stringify(row));
  raw.prepare("UPDATE notices SET i18n='{broken' WHERE id=?").run(nid2);
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: lTok, vin: LV, device: LD, ver: 29 }, ip: "3.3.1.1" });
  n = (k.j.notices || []).find((x) => x.id === nid2);
  ok("a damaged language table never breaks sync", k.j.ok === true && !!n && n.title === "مرحبا", JSON.stringify(n));
  for (const id of [nid, nid2, nid3]) await call("/api/notice/delete", { method: "POST", body: { id }, s: admin });
}

// --- notices for chosen models only
{
  daily("888002"); daily("888003");
  const XV = "LNBKMDLX000000001", XD = "model-dev-x0001", VV = "LNBKMDLV000000001", VD = "model-dev-v0001";
  let k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "888002", vin: XV, vehicle: "neta-x", device: XD, ver: 29 }, ip: "3.4.1.1" });
  const xTok = k.j.token;
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "888003", vin: VV, vehicle: "neta-v", device: VD, ver: 29 }, ip: "3.4.1.2" });
  const vTok = k.j.token;
  const count = () => raw.prepare("SELECT COUNT(*) AS n FROM notices").get().n;
  const sync = async (body, ip = "3.4.1.9") => (await call("/api/vehicle/sync", { method: "POST", body, ip })).j;
  const has = (j, id) => (j.notices || []).some((x) => x.id === id);
  const T = { title: "For NETA X and S", body: "Only these two models.", days: 2 };
  const before = count();
  k = await call("/api/notice/send", { method: "POST", body: { ...T, models: ["neta-x"] }, s: dist });
  ok("a distributor cannot message a model -> 403", k.status === 403, JSON.stringify(k));
  k = await call("/api/notice/send", { method: "POST", body: { ...T, models: [] }, s: admin });
  ok("an empty model list is refused, never sent to everyone", k.status === 400, JSON.stringify(k));
  k = await call("/api/notice/send", { method: "POST", body: { ...T, models: "neta-x" }, s: admin });
  ok("a model list that is not a list is refused", k.status === 400, JSON.stringify(k));
  k = await call("/api/notice/send", { method: "POST", body: { ...T, models: ["neta-x", "neta-v,neta-s"] }, s: admin });
  ok("a model id with a comma is refused", k.status === 400, JSON.stringify(k));
  k = await call("/api/notice/send", { method: "POST", body: { ...T, models: ["neta x"] }, s: admin });
  ok("a malformed model id is refused", k.status === 400, JSON.stringify(k));
  const vehX = raw.prepare("SELECT id FROM vehicles WHERE vin=?").get(XV).id;
  k = await call("/api/notice/send", { method: "POST", body: { ...T, vehicle_id: vehX, models: ["neta-x"] }, s: admin });
  ok("one vehicle and a model list together are refused", k.status === 400, JSON.stringify(k));
  ok("none of the refused requests stored a notice", count() === before, String(count() - before));

  k = await call("/api/notice/send", { method: "POST", body: { ...T, models: ["neta-x", "NETA-S", "neta-x"] }, s: admin });
  ok("admin sends to two models", k.j.ok === true, JSON.stringify(k));
  const mid = k.j.id;
  ok("the models are stored once each, lower case, between commas", raw.prepare("SELECT models FROM notices WHERE id=?").get(mid).models === ",neta-x,neta-s,", "");
  ok("a known car of that model gets it", has(await sync({ token: xTok, vin: XV, device: XD, vehicle: "neta-x", ver: 29 }, "3.4.1.1"), mid));
  ok("a car of that model with no token gets it", has(await sync({ vin: "LNBKMDLS000000001", vehicle: "neta-s" }), mid));
  ok("upper-case model id still matches", has(await sync({ vehicle: "NETA-X" }), mid));
  ok("a known car that sends no model is matched on the one it reported before", has(await sync({ token: xTok, vin: XV, device: XD, ver: 29 }, "3.4.1.1"), mid));
  ok("a known car of another model does not get it", !has(await sync({ token: vTok, vin: VV, device: VD, vehicle: "neta-v", ver: 29 }, "3.4.1.2"), mid));
  ok("another model with no token does not get it", !has(await sync({ vehicle: "neta-v" }), mid));
  ok("a car that picked no model does not get it", !has(await sync({ vin: "LNBKMDLN000000001" }), mid));
  ok("part of a model id does not match", !has(await sync({ vehicle: "neta" }), mid) && !has(await sync({ vehicle: "x" }), mid) && !has(await sync({ vehicle: "neta-x-pro" }), mid));
  ok("a made-up model string with commas does not match", !has(await sync({ vehicle: "neta-v,neta-x" }), mid) && !has(await sync({ vehicle: "," }), mid));

  k = await call("/api/notice/send", { method: "POST", body: { title: "Large 2022", body: "One long id.", models: ["neta-u-large-2022"] }, s: admin });
  const mid2 = k.j.id;
  ok("a shorter id is not matched inside a longer one", !has(await sync({ vehicle: "neta-u" }), mid2) && !has(await sync({ vehicle: "neta-u-large-2023" }), mid2) && has(await sync({ vehicle: "neta-u-large-2022" }), mid2));
  k = await call("/api/notice/send", { method: "POST", body: { title: "Everyone", body: "No model chosen." }, s: admin });
  const mid3 = k.j.id;
  ok("a notice with no models still reaches every car", has(await sync({ vehicle: "neta-v" }), mid3) && has(await sync({}), mid3) && has(await sync({ token: xTok, vin: XV, device: XD, vehicle: "neta-x", ver: 29 }, "3.4.1.1"), mid3));

  // receipts count only for cars of the chosen models
  await sync({ token: vTok, vin: VV, device: VD, vehicle: "neta-v", ver: 29, shown: [mid], read: [mid] }, "3.4.1.2");
  ok("a receipt from a car of another model is ignored", raw.prepare("SELECT COUNT(*) AS n FROM notice_receipts WHERE notice_id=?").get(mid).n === 0, "");
  await sync({ token: xTok, vin: XV, device: XD, vehicle: "neta-x", ver: 29, shown: [mid], read: [mid] }, "3.4.1.1");
  k = await call("/api/notice/list", { s: admin });
  const row = (k.j.notices || []).find((x) => x.id === mid), rowAll = (k.j.notices || []).find((x) => x.id === mid3);
  ok("platform list names the models and counts the receipt", !!row && row.all === true && row.models.join() === "neta-x,neta-s" && row.shown_n === 1 && row.read_n === 1, JSON.stringify(row));
  ok("a notice for everyone lists no models", !!rowAll && rowAll.all === true && rowAll.models.length === 0, JSON.stringify(rowAll));
  const au = raw.prepare("SELECT detail FROM audit_log WHERE action='notice_send' AND target=?").get(String(mid));
  ok("the audit log says which models", !!au && String(au.detail).includes("models neta-x,neta-s"), JSON.stringify(au));
  for (const id of [mid, mid2, mid3]) await call("/api/notice/delete", { method: "POST", body: { id }, s: admin });
}

// --- one wrong code locks the address for a minute (daily and long codes alike)
{
  const IP = "7.7.1.1", GV = "LNBKGRD0000000001", GD = "guard-dev-00001";
  const body = (code, extra = {}) => ({ code, vin: GV, vehicle: "neta-v", device: GD, ver: 29, ...extra });
  const fails = () => (raw.prepare("SELECT n FROM pass_attempts WHERE k=? AND win>=0").get("ip:" + IP) || { n: 0 }).n;
  daily("777001");
  let k = await call("/api/factory-pass/verify", { method: "POST", body: body("111111"), ip: IP });
  ok("a wrong daily code is refused and counted", k.status === 200 && k.j.ok === false && fails() === 1, JSON.stringify(k));
  k = await call("/api/factory-pass/verify", { method: "POST", body: body("777001"), ip: IP, keepLock: true });
  ok("inside the minute even the right code is not looked at", k.status === 429 && k.j.error === "wait" && k.j.retry_after > 0 && k.j.retry_after <= 60, JSON.stringify(k));
  ok("...the code is not burned and the try is not counted", raw.prepare("SELECT used_at FROM factory_codes WHERE code='777001'").get().used_at === null && fails() === 1);
  k = await call("/api/pass/redeem", { method: "POST", body: body("222222"), ip: IP, keepLock: true });
  ok("the lock covers the long-code endpoint too", k.status === 429 && k.j.error === "wait", JSON.stringify(k));
  k = await call("/api/factory-pass/verify", { method: "POST", body: body("777001"), ip: "7.7.1.2", keepLock: true });
  ok("another address is not locked", k.j.ok === true, JSON.stringify(k));
  daily("777002");
  raw.prepare("UPDATE pass_attempts SET n = n - 61 WHERE k=? AND win=-1").run("last:" + IP);
  k = await call("/api/factory-pass/verify", { method: "POST", body: body("777002"), ip: IP, keepLock: true });
  ok("after a minute the right code works", k.j.ok === true, JSON.stringify(k));
  // ten wrong codes in an hour lock the address for the rest of the hour, whichever endpoint
  for (let i = 0; i < 9; i++) await call("/api/factory-pass/verify", { method: "POST", body: body(String(300000 + i)), ip: IP });
  daily("777003");
  k = await call("/api/factory-pass/verify", { method: "POST", body: body("777003"), ip: IP });
  ok("ten wrong daily codes lock the address for the hour", k.status === 429 && k.j.retry_after > 60 === (3600 - (nowS() % 3600) > 60), JSON.stringify(k));
  raw.exec("DELETE FROM pass_attempts");
}

// --- long codes are 6 digits and go through the same endpoint as daily codes
{
  const IP = "7.7.2.1", UV = "LNBKUNF0000000001", UD = "unified-dev-0001";
  let k = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
  const lc = k.j.code, lid = k.j.id;
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: lc, vin: UV, vehicle: "neta-v", device: UD, ver: 27 }, ip: IP });
  ok("a store too old to hold a pass cannot burn a long code", k.j.ok === false && raw.prepare("SELECT used_at FROM pass_codes WHERE id=?").get(lid).used_at === null, JSON.stringify(k));
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: lc, vin: UV, vehicle: "neta-v", device: UD, ver: 30 }, ip: IP });
  ok("a long code typed like a daily one starts the pass", k.j.ok === true && k.j.long === true && /^[a-f0-9]{64}$/.test(k.j.token || "") && k.j.valid_until - Date.now() <= 24 * 3600 * 1000 + 5000 && k.j.factory_code === "FC-" + UV, JSON.stringify(k.j));
  const uTok = k.j.token;
  const p = raw.prepare("SELECT days, vin FROM passes WHERE code_id=?").get(lid);
  ok("...a 100-day pass bound to that VIN", !!p && p.days === 100 && p.vin === UV, JSON.stringify(p));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: uTok, vin: UV, device: UD, vehicle: "neta-v", ver: 30 }, ip: IP });
  ok("...and the car is known and entitled", k.j.known === true && k.j.entitled === true, JSON.stringify(k.j));
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: lc, vin: "LNBKUNF0000000002", vehicle: "neta-v", device: "unified-dev-0002", ver: 30 }, ip: "7.7.2.2" });
  ok("the same long code cannot be used twice", k.j.ok === false, JSON.stringify(k.j));
  // the same digits can be an old, used daily code: the long code still works
  k = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
  raw.prepare("INSERT OR REPLACE INTO factory_codes (code, vin, created_by, created_at, expires_at, used_at) VALUES (?, NULL, 'dealer1', 1, 2, 1)").run(k.j.code);
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: k.j.code, vin: "LNBKUNF0000000003", vehicle: "neta-v", device: "unified-dev-0003", ver: 30 }, ip: "7.7.2.3" });
  ok("digits of a used daily code still work as a live long code", k.j.ok === true && k.j.long === true, JSON.stringify(k.j));
  // a store older than 4.3 tells the two kinds apart by length: for it these digits stay a wrong code
  k = await call("/api/pass/create", { method: "POST", body: { days: 100 }, s: admin });
  const oldLc = k.j.code;
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: oldLc, vin: "LNBKUNF0000000004", vehicle: "neta-v", device: "unified-dev-0004", ver: 29 }, ip: "7.7.2.4" });
  ok("store 4.2: a long code in the daily box is refused", k.j.ok === false && !k.j.token, JSON.stringify(k.j));
  ok("store 4.2: and the long code is left unused", raw.prepare("SELECT used_at FROM pass_codes WHERE code = ?").get(oldLc).used_at === null);
  // a daily code needs the unit's VIN: without one it is left unused and no wrong try is counted
  daily("777301");
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777301", vin: "", vehicle: "neta-v", device: "", ver: 30 }, ip: "7.7.2.5" });
  ok("a daily code with no VIN and no device id answers 'vin'", k.status === 200 && k.j.ok === false && k.j.error === "vin", JSON.stringify(k.j));
  ok("and stays unused", raw.prepare("SELECT used_at FROM factory_codes WHERE code = '777301'").get().used_at === null);
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777301", vin: "LNBKUNF0000000005", vehicle: "neta-v", device: "unified-dev-0005", ver: 30 }, ip: "7.7.2.5", keepLock: true });
  ok("and is not locked out for it: the same code works once the VIN is sent", k.j.ok === true && !k.j.long, JSON.stringify(k.j));
  // a head unit that exposes no VIN is known by its Android device id
  daily("777302");
  const ND = "novin-device-0001";
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777302", vin: "", vehicle: "neta-x", device: ND, ver: 30 }, ip: "7.7.2.6" });
  ok("no VIN: a daily code is accepted on the device id", k.j.ok === true && !k.j.long && /^[a-f0-9]{64}$/.test(k.j.token || "") && k.j.factory_code === null, JSON.stringify(k.j));
  const nTok = k.j.token;
  const nRow = raw.prepare("SELECT vin, device, vehicle FROM vehicles WHERE device = ?").get(ND);
  ok("no VIN: the vehicle is recorded with its device id and no VIN", !!nRow && nRow.vin === "" && nRow.vehicle === "neta-x", JSON.stringify(nRow));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: nTok, vin: "", device: ND, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.6" });
  ok("no VIN: the platform knows it on sync", k.j.known === true && k.j.entitled === false, JSON.stringify(k.j));
  k = await call("/api/install-method", { method: "POST", body: { token: nTok, vin: "", device: ND, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.6" });
  ok("no VIN: it gets its install method while the code is valid", k.status === 200 && k.j.ok === true && !!k.j.recipe, JSON.stringify(k.j));
  k = await call("/api/install-method", { method: "POST", body: { token: nTok, vin: "", device: "novin-device-0002", vehicle: "neta-x", ver: 30 }, ip: "7.7.2.7" });
  ok("no VIN: the same token on another device gets nothing", k.status === 403, JSON.stringify(k.j));
  k = await call("/api/vehicle/list", { s: admin });
  const nItem = (k.j.items || []).find((x) => x.device === ND);
  ok("no VIN: the platform list shows the device id for it", !!nItem && nItem.vin === "", JSON.stringify(nItem || null));
  ok("a vehicle with a VIN does not expose its device id", (k.j.items || []).filter((x) => x.vin).every((x) => x.device === ""));
  // two head units with no VIN never share a row, and a second code reuses the unit's own row
  daily("777303");
  const ND2 = "novin-device-0009";
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777303", vin: "", vehicle: "neta-x", device: ND2, ver: 30 }, ip: "7.7.2.8" });
  const nTok2 = k.j.token;
  ok("no VIN: a second unit gets its own token", k.j.ok === true && /^[a-f0-9]{64}$/.test(nTok2 || "") && nTok2 !== nTok, JSON.stringify(k.j));
  ok("no VIN: two units are two rows", raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE vin = '' AND device IN (?, ?)").get(ND, ND2).n === 2);
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: nTok, vin: "", device: ND, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.6" });
  ok("no VIN: the first unit's token still works", k.j.known === true, JSON.stringify(k.j));
  k = await call("/api/install-method", { method: "POST", body: { token: nTok, vin: "", device: ND2, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.8" });
  ok("no VIN: one unit's token is refused on the other unit", k.status === 403, JSON.stringify(k.j));
  daily("777304");
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777304", vin: "", vehicle: "neta-x", device: ND, ver: 30, token: nTok }, ip: "7.7.2.6" });
  ok("no VIN: another code on the same unit is accepted", k.j.ok === true, JSON.stringify(k.j));
  ok("no VIN: and reuses the unit's row", raw.prepare("SELECT COUNT(*) AS n FROM vehicles WHERE device = ?").get(ND).n === 1);
  // the platform gives that unit a long pass, and it renews on the device id alone
  k = await call("/api/vehicle/pass", { method: "POST", body: { id: nItem.id, days: 100 }, s: admin });
  ok("no VIN: the platform can give it a long pass", k.status === 200 && k.j.ok === true, JSON.stringify(k.j));
  k = await call("/api/vehicle/sync", { method: "POST", body: { token: nTok, vin: "", device: ND, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.6" });
  ok("no VIN: the unit learns of its pass on sync", k.j.known === true && k.j.entitled === true, JSON.stringify(k.j));
  k = await call("/api/pass/renew", { method: "POST", body: { token: nTok, vin: "", device: ND, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.6" });
  ok("no VIN: the pass renews on the device id alone", k.j.ok === true && !!k.j.valid_until, JSON.stringify(k.j));
  k = await call("/api/pass/renew", { method: "POST", body: { token: nTok, vin: "", device: ND2, vehicle: "neta-x", ver: 30 }, ip: "7.7.2.8" });
  ok("no VIN: and not from another unit", k.j.ok !== true, JSON.stringify(k.j));
  // a new code never equals one that is live in the other table
  const live = new Set(raw.prepare("SELECT code FROM pass_codes WHERE used_at IS NULL AND cancelled_at IS NULL").all().map((x) => x.code));
  let clash = 0;
  for (let i = 0; i < 40; i++) { k = await call("/api/factory-pass/create", { method: "POST", body: {}, s: dist }); if (live.has(k.j.code)) clash++; }
  ok("daily codes are 6 digits and never equal a live long code", clash === 0 && /^[1-9]\d{5}$/.test(k.j.code), String(clash));
  raw.exec("DELETE FROM pass_attempts");
}

// --- install methods: in the database, given only to a car that may install right now
{
  const IP = "7.7.3.1", MV = "LNBKNST0000000001", MD = "install-dev-0001";
  const im = (body, ip = IP) => call("/api/install-method", { method: "POST", body, ip });
  // before an admin saves anything, the old repository file still answers (no change on the day of the switch)
  let k = await call("/api/install-methods", { s: admin });
  ok("nothing saved yet: the repository file is what the platform uses", k.j.source === "repo" && k.j.config.factoryCodeVehicles.join() === "neta-v", JSON.stringify(k.j));
  k = await call("/api/install-methods", { s: dist });
  ok("a distributor cannot read the install methods", k.status === 403, JSON.stringify(k));
  const CFG = { factoryCodeVehicles: ["neta-v", "neta-aya"], default: { installer: "session", grantAll: true },
    vehicles: { "test-steps": { installer: "steps", steps: [["echo", "{apk}"], ["echo", "{name}"]], cleanup: [["echo", "done"]], expect: "ok", grantAll: false },
                "test-ident": { installer: "session", installerPackage: "com.example.installer", grantAll: false } } };
  k = await call("/api/install-methods", { method: "POST", body: { config: CFG }, s: dist });
  ok("a distributor cannot save them", k.status === 403, JSON.stringify(k));
  for (const [name, bad] of Object.entries({
    "steps that are not lists": { vehicles: { x: { installer: "steps", steps: ["echo hi"] } } },
    "installer steps with no steps": { vehicles: { x: { installer: "steps" } } },
    "an unknown installer": { default: { installer: "magic" } },
    "a bad model id": { vehicles: { "bad id": {} } },
    "a control character in a step": { vehicles: { x: { installer: "steps", steps: [["echo", "a\nb"]] } } },
    "too many steps": { vehicles: { x: { installer: "steps", steps: Array(9).fill(["echo"]) } } },
  })) {
    k = await call("/api/install-methods", { method: "POST", body: { config: bad }, s: admin });
    ok("refused: " + name, k.status === 400, JSON.stringify(k));
  }
  ok("nothing was stored by the refused saves", raw.prepare("SELECT COUNT(*) AS n FROM settings").get().n === 0);
  k = await call("/api/install-methods", { method: "POST", body: { config: { ...CFG, junk: 1 } }, s: admin });
  ok("admin saves the install methods", k.j.ok === true && k.j.config.junk === undefined && k.j.config.serveOldStores === true, JSON.stringify(k.j));
  k = await call("/api/install-methods", { s: admin });
  ok("...and the platform now reads them from the database", k.j.source === "platform" && k.j.updated_by === "boss" && k.j.config.vehicles["test-steps"].steps.length === 2, JSON.stringify(k.j));
  const au = raw.prepare("SELECT detail FROM audit_log WHERE action='install_methods_save' ORDER BY id DESC").get();
  ok("the audit log names the models, never the commands", !!au && au.detail.includes("test-steps") && !au.detail.includes("echo"), JSON.stringify(au));

  // who gets a method
  k = await im({ vin: MV, device: MD, vehicle: "test-steps" });
  ok("no token: no method", k.status === 403 && k.j.recipe === undefined, JSON.stringify(k));
  k = await im({ token: "a".repeat(64), vin: MV, device: MD, vehicle: "test-steps" });
  ok("a made-up token: no method", k.status === 403, JSON.stringify(k));
  daily("777101");
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777101", vin: MV, vehicle: "test-steps", device: MD, ver: 30 }, ip: IP });
  const mTok = k.j.token;
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-steps" });
  ok("a car with today's code gets its model's steps", k.j.ok === true && k.j.recipe.installer === "steps" && k.j.recipe.steps[0].join(" ") === "echo {apk}" && k.j.recipe.cleanup.length === 1 && k.j.recipe.grantAll === false && k.j.recipe.reinstall === true, JSON.stringify(k.j));
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-ident" });
  ok("...or another model's settings when the store is set to it", k.j.recipe.installer === "session" && k.j.recipe.installerPackage === "com.example.installer", JSON.stringify(k.j));
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "neta-v" });
  ok("a model with nothing special gets the defaults", k.j.ok === true && k.j.recipe.installer === "session" && k.j.recipe.installerPackage === "" && k.j.recipe.steps === undefined, JSON.stringify(k.j));
  k = await im({ token: mTok, vin: "LNBKNST0000000009", device: MD, vehicle: "test-steps" });
  ok("the token on another VIN: no method", k.status === 403, JSON.stringify(k));
  raw.prepare("UPDATE vehicles SET code_at = code_at - 2*86400 WHERE vin=?").run(MV);
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-steps" });
  ok("the code was two days ago: no method", k.status === 403 && k.j.error === "locked", JSON.stringify(k));
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-steps", for: "self" });
  ok("...but a known car may still update the store itself, and learns nothing about its model", k.j.ok === true && k.j.recipe.installer === "session" && k.j.recipe.installerPackage === "" && k.j.recipe.steps === undefined && k.j.recipe.cleanup === undefined && k.j.recipe.expect === undefined, JSON.stringify(k.j));
  raw.prepare("UPDATE vehicles SET code_at = code_at + 2*86400 WHERE vin=?").run(MV);
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-steps", for: "self" });
  ok("with a valid code the store update gets the model's own method", k.j.ok === true && k.j.recipe.installer === "steps", JSON.stringify(k.j));
  raw.prepare("UPDATE vehicles SET code_at = code_at - 2*86400 WHERE vin=?").run(MV);
  k = await im({ vin: MV, device: MD, vehicle: "test-steps", for: "self" });
  ok("an unknown car gets nothing, even for a store update", k.status === 403, JSON.stringify(k));
  const vehM = raw.prepare("SELECT id FROM vehicles WHERE vin=?").get(MV).id;
  k = await call("/api/vehicle/pass", { method: "POST", body: { id: vehM, days: 100 }, s: admin });
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-steps" });
  ok("a running long pass: method given", k.j.ok === true, JSON.stringify(k.j));
  await call("/api/vehicle/disable", { method: "POST", body: { id: vehM }, s: admin });
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-steps" });
  ok("a disabled vehicle: no method", k.status === 403, JSON.stringify(k));
  await call("/api/vehicle/enable", { method: "POST", body: { id: vehM }, s: admin });

  // stores before 4.3 (no proof of anything): never the steps
  k = await call("/api/install-method?vehicle=test-steps");
  ok("old stores never get a step-by-step method", k.j.ok === true && k.j.recipe.installer === "session" && k.j.recipe.steps === undefined && k.j.recipe.cleanup === undefined && !JSON.stringify(k.j).includes("echo"), JSON.stringify(k.j));
  k = await call("/api/install-method?vehicle=test-ident");
  ok("old stores still get an old-style model setting while that is switched on", k.j.recipe.installerPackage === "com.example.installer", JSON.stringify(k.j));
  await call("/api/install-methods", { method: "POST", body: { config: { ...CFG, serveOldStores: false } }, s: admin });
  k = await call("/api/install-method?vehicle=test-ident");
  ok("...and only the defaults once it is switched off", k.j.ok === true && k.j.recipe.installerPackage === "" && k.j.recipe.installer === "session", JSON.stringify(k.j));
  k = await im({ token: mTok, vin: MV, device: MD, vehicle: "test-ident" });
  ok("a 4.3 store with a pass is not affected by that switch", k.j.recipe.installerPackage === "com.example.installer", JSON.stringify(k.j));

  // the list of models that need the factory code now comes from the database too
  daily("777102");
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777102", vin: "LNBKNST0000000002", vehicle: "neta-aya", device: "install-dev-0002", ver: 30 }, ip: "7.7.3.2" });
  ok("a model added to the factory-code list in the database gets the code", k.j.ok === true && k.j.factory_code === "FC-LNBKNST0000000002", JSON.stringify(k.j));
  daily("777103");
  k = await call("/api/factory-pass/verify", { method: "POST", body: { code: "777103", vin: "LNBKNST0000000003", vehicle: "test-steps", device: "install-dev-0003", ver: 30 }, ip: "7.7.3.3" });
  ok("a model not on that list gets none", k.j.ok === true && k.j.factory_code === null, JSON.stringify(k.j));
  raw.exec("DELETE FROM settings"); raw.exec("DELETE FROM pass_attempts");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
