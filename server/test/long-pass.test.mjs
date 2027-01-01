import { createHash } from "node:crypto";
import { makeEnv } from "./d1shim.mjs";
// Local tests for the long-pass endpoints: the real worker code against an in-memory
// SQLite standing in for D1.   node --no-warnings test/long-pass.test.mjs
import { fileURLToPath } from "node:url";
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
      { id: "public-app", name: "Public", releases: [] },
      { id: "hidden-app", name: "Hidden", private: true, code: "778899", searchCode: "5994", releases: [] },
      { id: "off-app", name: "Off", private: true, enabled: false, releases: [] },
    ] })).toString("base64") }));
  return realFetch(url, init);
};
const raw = env.DB._raw;
const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowS = () => Math.floor(Date.now() / 1000);
function session(username, role) {
  const token = "t-" + username, csrf = "csrf-" + username;
  raw.prepare("INSERT INTO sessions (id, username, role, csrf, created_at, expires_at) VALUES (?,?,?,?,?,?)").run(sha(token), username, role, csrf, nowS(), nowS() + 3600);
  return { token, csrf };
}
async function call(path, { method = "GET", body, s, ip = "1.1.1.1", csrf = true } = {}) {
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
ok("dealer1 mints 100d code", r.status === 200 && /^\d{10}$/.test(r.j.code), JSON.stringify(r));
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
r = await call("/api/pass/redeem", { method: "POST", body: { code: "123456", vin: VIN } });
ok("redeem with 6 digits -> 400", r.status === 400, JSON.stringify(r));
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
ok("DB stores only token hash", raw.prepare("SELECT token_hash FROM passes").get().token_hash === sha(token) && !JSON.stringify(raw.prepare("SELECT * FROM passes").all()).includes(token));
const p = raw.prepare("SELECT * FROM passes").get();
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
ok("admin sees all", r.j.items.length === 2 && r.j.allow.left === null, JSON.stringify(r.j.allow));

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

// --- apps assigned to one vehicle
r = await call("/api/pass/apps", { method: "POST", body: { id: id1, apps: ["hidden-app"] }, s: dist });
ok("distributor cannot assign apps -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/apps", { method: "POST", body: { id: id1, apps: ["../etc", "x"] }, s: admin });
ok("bad app ids rejected", r.status === 400, JSON.stringify(r));
r = await call("/api/pass/apps", { method: "POST", body: { id: id1, apps: ["hidden-app", "off-app", "public-app"] }, s: admin });
ok("admin assigns apps to the vehicle", r.j.ok === true, JSON.stringify(r));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("vehicle receives its assigned apps (enabled ones only)", r.j.ok && r.j.apps.map((a) => a.id).sort().join() === "hidden-app,public-app", JSON.stringify(r.j));
ok("...with the codes stripped", !JSON.stringify(r.j.apps).includes("778899") && !JSON.stringify(r.j.apps).includes("5994"), JSON.stringify(r.j.apps));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN2, vehicle: "neta-v" } });
ok("same token from another VIN gets no assigned apps", r.j.ok && r.j.apps.length === 0, JSON.stringify(r.j));
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN, vehicle: "neta-v" } });
ok("no token -> no assigned apps", r.j.ok && r.j.apps.length === 0, JSON.stringify(r.j));
r = await call("/api/pass/list", { s: admin });
ok("platform list shows the assigned apps", r.j.items.find((i) => i.id === id1).apps.length === 3 && r.j.redeem_days === 30, JSON.stringify(r.j.items.find((i) => i.id === id1)));

// --- notices
r = await call("/api/notice/send", { method: "POST", body: { title: "Hi all", body: "Broadcast" }, s: dist });
ok("distributor cannot broadcast -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { title: "", body: "x" }, s: admin });
ok("empty title rejected", r.status === 400, JSON.stringify(r));
r = await call("/api/notice/send", { method: "POST", body: { title: "Service\u0007 notice", body: "All  vehicles:\u0000 update tonight.", days: 3 }, s: admin });
ok("admin broadcasts", r.j.ok === true, JSON.stringify(r)); const nAll = r.j.id;
r = await call("/api/notice/send", { method: "POST", body: { id: id1, title: "For you", body: "Only this car" }, s: dist });
ok("owner sends a notice to his vehicle", r.j.ok === true, JSON.stringify(r)); const nOne = r.j.id;
r = await call("/api/notice/send", { method: "POST", body: { id: id1, title: "x", body: "y" }, s: dist2 });
ok("dealer2 cannot message dealer1's vehicle", r.status === 404, JSON.stringify(r));
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("the vehicle gets both notices", r.j.notices.map((n) => n.id).sort().join() === [nAll, nOne].sort().join() && r.j.notices.find((n) => n.id === nOne).personal === true, JSON.stringify(r.j.notices));
ok("control characters were stripped from the text", r.j.notices.find((n) => n.id === nAll).title === "Service notice" && r.j.notices.find((n) => n.id === nAll).body === "All vehicles: update tonight.", JSON.stringify(r.j.notices));
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN2, vehicle: "neta-v" } });
ok("any other vehicle gets only the broadcast", r.j.notices.length === 1 && r.j.notices[0].id === nAll, JSON.stringify(r.j.notices));
r = await call("/api/vehicle/sync", { method: "POST", body: { token: "a".repeat(64), vin: VIN, vehicle: "neta-v" } });
ok("a made-up token can't read a vehicle's personal notices", r.j.notices.length === 1, JSON.stringify(r.j.notices));
raw.prepare("UPDATE notices SET expires_at=? WHERE id=?").run(nowS() - 1, nAll);
r = await call("/api/vehicle/sync", { method: "POST", body: { vin: VIN2 } });
ok("expired notice is no longer delivered", r.j.notices.length === 0, JSON.stringify(r.j.notices));
r = await call("/api/notice/delete", { method: "POST", body: { id: nOne }, s: dist2 });
ok("dealer2 cannot delete dealer1's notice", r.status === 404, JSON.stringify(r));
r = await call("/api/notice/delete", { method: "POST", body: { id: nOne }, s: dist });
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("deleted notice is gone", r.j.notices.length === 0, JSON.stringify(r.j.notices));
await call("/api/pass/revoke", { method: "POST", body: { id: id1 }, s: admin });
r = await call("/api/vehicle/sync", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("a disabled vehicle gets no assigned apps", r.j.apps.length === 0, JSON.stringify(r.j));
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("...and stays locked", r.j.ok === false && r.j.disabled === true, JSON.stringify(r));
r = await call("/api/pass/enable", { method: "POST", body: { id: id1 }, s: dist });
ok("distributor cannot undo the admin's disable -> 403", r.status === 403, JSON.stringify(r));
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("...the vehicle is still locked", r.j.ok === false && r.j.disabled === true, JSON.stringify(r));
r = await call("/api/pass/enable", { method: "POST", body: { id: id1 }, s: admin });
r = await call("/api/pass/renew", { method: "POST", body: { token, vin: VIN, vehicle: "neta-v" } });
ok("the admin can enable it again", r.j.ok === true, JSON.stringify(r));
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
ok("code not typed within 72h -> refused", r.j.ok === false, JSON.stringify(r));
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
ok("300 minted codes are all distinct 10-digit strings", codes.size === 300 && [...codes].every((c) => /^\d{10}$/.test(c)));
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
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
