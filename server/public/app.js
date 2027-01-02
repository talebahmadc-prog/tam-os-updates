// TAM OS Store platform — page logic. Plain script, no build step, no dependencies.
"use strict";
const $ = (s) => document.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const el = (t, p = {}) => Object.assign(document.createElement(t), p);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));

let ME = null;         // { username, role, csrf }
let DATA = { apps: { apps: [] }, vehicles: { vehicles: [] }, categories: { categories: [] } };
let PANE = "codes";
const isAdmin = () => !!ME && ME.role === "admin";

// ---- API helper ----
async function api(path, { method = "GET", body, form } = {}) {
  const headers = {};
  if (ME && method !== "GET") headers["x-csrf-token"] = ME.csrf;
  let payload;
  if (form) { payload = form; }
  else if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
  let r;
  try { r = await fetch(path, { method, headers, body: payload, credentials: "same-origin" }); }
  catch { throw new Error("No connection to the platform. Check the internet and try again."); }
  const text = await r.text();
  let j; try { j = text ? JSON.parse(text) : {}; } catch { j = { error: text }; }
  if (r.status === 401 && ME && path !== "/api/login") { showLogin("Your session has ended. Sign in again."); throw new Error("Your session has ended. Sign in again."); }
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// ---- feedback: toasts, a confirm window, list states ----
function flash(message, kind = "ok") {
  const t = el("div", { className: "toast " + kind, textContent: message });
  t.setAttribute("role", kind === "err" ? "alert" : "status");
  const kill = () => t.remove();
  t.onclick = kill; setTimeout(kill, kind === "err" ? 9000 : 5000);
  $("#toasts").appendChild(t);
}
// Asked only before something that cannot simply be undone.
function ask(title, text, okLabel = "Confirm", danger = false, backLabel = "Cancel") {
  const d = $("#ask");
  if (!d || !d.showModal) return Promise.resolve(confirm(title + (text ? "\n\n" + text : "")));
  $("#ask-title").textContent = title; $("#ask-text").textContent = text || "";
  const ok = $("#ask-ok"); ok.textContent = okLabel; ok.className = danger ? "danger solid" : "primary";
  $("#ask-cancel").textContent = backLabel;
  return new Promise((res) => {
    d.returnValue = "";
    d.onclose = () => res(d.returnValue === "ok");
    d.showModal();
    (danger ? $("#ask-cancel") : ok).focus();
  });
}
function loading(box, what = "Loading…") { box.innerHTML = `<div class="state"><span class="spin"></span>${esc(what)}</div>`; }
function empty(box, title, hint = "") { box.innerHTML = `<div class="state"><b>${esc(title)}</b>${esc(hint)}</div>`; }
function failed(box, e, retry) {
  box.innerHTML = `<div class="notice err">${esc(e && e.message || e)}</div>`;
  if (retry) { const b = el("button", { textContent: "Try again", className: "small", type: "button" }); b.onclick = retry; box.firstChild.appendChild(b); }
}
// A table that turns into stacked cards on a phone: every cell carries its column title.
function cardify(t) {
  t.classList.add("rt");
  const hdr = t.querySelector("tr"); hdr.classList.add("hdr");
  const labels = [...hdr.children].map((th) => th.textContent.trim());
  for (const tr of t.querySelectorAll("tr:not(.hdr)")) [...tr.children].forEach((td, i) => {
    if (!labels[i]) { td.classList.add("acts"); return; }
    td.dataset.l = labels[i];
    if (!td.firstChild) return;
    const w = el("div", { className: "v" }); while (td.firstChild) w.appendChild(td.firstChild); td.appendChild(w);   // one box per value: label left, value right
  });
  return t;
}
function putTable(box, t) { cardify(t); const w = el("div", { className: "tablewrap" }); w.appendChild(t); box.innerHTML = ""; box.appendChild(w); }
function chipBar(box, items, current, onPick) {
  box.innerHTML = "";
  for (const [id, label, n] of items) {
    const b = el("button", { type: "button", className: "chip" });
    b.setAttribute("aria-pressed", String(id === current));
    b.innerHTML = esc(label) + (n === undefined ? "" : `<b>${n}</b>`);
    b.onclick = () => onPick(id); box.appendChild(b);
  }
}
async function copyText(text) {
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; } } catch { /* fall back below */ }
  try {
    const ta = el("textarea", { value: text }); ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;";
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand("copy"); ta.remove(); return ok;
  } catch { return false; }
}
// A Refresh button that shows it is working, so a list that did not change still answers the press.
function refreshOn(btn, fn) {
  btn.onclick = async () => {
    const label = btn.textContent; btn.disabled = true; btn.textContent = "Refreshing…";
    try { await fn(); } finally { btn.disabled = false; btn.textContent = label; }
  };
}
function copyOn(btn, text, label) {
  btn.onclick = async () => {
    const ok = await copyText(String(text));
    btn.textContent = ok ? "Copied ✓" : "Could not copy — select it"; btn.classList.toggle("done", ok);
    setTimeout(() => { btn.textContent = label; btn.classList.remove("done"); }, 2200);
  };
}

// ---- time and numbers ----
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—");
const fmtDay = (ms) => (ms ? new Date(ms).toLocaleDateString([], { dateStyle: "medium" }) : "—");
function rel(ms) {                        // "3 h ago" / "in 22 h"; a plain date once it is far away
  if (!ms) return "—";
  const d = ms - Date.now(), a = Math.abs(d), past = d < 0;
  if (a < 45e3) return past ? "just now" : "in a moment";
  if (a > 45 * 86400e3) return (past ? "" : "on ") + fmtDay(ms);
  const [n, u] = a < 3600e3 ? [Math.round(a / 60e3), "min"] : a < 86400e3 ? [Math.round(a / 3600e3), "h"] : [Math.round(a / 86400e3), "d"];
  return past ? `${n} ${u} ago` : `in ${n} ${u}`;
}
const relT = (ms) => (ms ? `<span title="${esc(fmtTime(ms))}">${esc(rel(ms))}</span>` : "—");
// 5 minutes of slack: a clock a little behind the server must not show "101 days" for a fresh 100-day pass
const daysLeft = (ms) => Math.max(0, Math.ceil((ms - Date.now() - 300000) / 86400000));
const fmtCode = (c) => { c = String(c ?? ""); return c.length === 6 ? c.slice(0, 3) + " " + c.slice(3) : c.length === 10 ? c.slice(0, 5) + " " + c.slice(5) : c; };

// ---- compatibility engine (same rules as tools/compat.mjs) ----
function matchesCriteria(v, c) {
  if (!c) return true;
  if (Array.isArray(c.chipset) && c.chipset.length) { const chip = v.hardware?.chipset; if (!chip || !c.chipset.includes(chip)) return false; }
  if (typeof c.minAndroidVersion === "number" && (v.androidVersion ?? 0) < c.minAndroidVersion) return false;
  if (Array.isArray(c.tags) && c.tags.length) { const s = new Set(v.tags || []); if (!c.tags.every((t) => s.has(t))) return false; }
  return true;
}
function isAppCompatible(app, v) {
  if (!app.enabled) return false;
  const c = app.compatibility || {};
  const gate = c.allVehicles === true || (Array.isArray(c.vehicles) && c.vehicles.includes(v.id));
  if (!gate) return false;
  if (!matchesCriteria(v, c.require)) return false;
  if (c.exclude) { if ((c.exclude.vehicles || []).includes(v.id)) return false; if ((c.exclude.tags || []).some((t) => (v.tags || []).includes(t))) return false; }
  return true;
}

// ---- sign in / out ----
function showLogin(message) {
  ME = null;
  $("#app").classList.add("hidden"); $("#login").classList.remove("hidden");
  const e = $("#loginErr"); e.textContent = message || ""; e.classList.toggle("hidden", !message);
  if ($("#ask").open) $("#ask").close();
}
async function doLogin() {
  const username = $("#u").value.trim(), password = $("#p").value, btn = $("#loginBtn");
  if (!username || !password) return;
  $("#loginErr").classList.add("hidden");
  btn.disabled = true; btn.textContent = "Signing in…";
  try {
    const r = await api("/api/login", { method: "POST", body: { username, password } });
    ME = { username: r.username, role: r.role, csrf: r.csrf };
    $("#p").value = "";
    await enterApp();
  } catch (e) {
    $("#loginErr").textContent = e.message === "invalid credentials" ? "Wrong username or password." : e.message;
    $("#loginErr").classList.remove("hidden");
  } finally { btn.disabled = false; btn.textContent = "Sign in"; }
}
async function doLogout() { try { await api("/api/logout", { method: "POST" }); } catch { /* signed out anyway */ } ME = null; location.href = location.pathname; }

async function enterApp() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#whoami").textContent = ME.username;
  $("#whorole").textContent = isAdmin() ? "Admin" : "Distributor";
  // Role-hiding has its own class, so showing a pane can never reveal what a role must not see.
  $$(".admin-only").forEach((e) => e.classList.toggle("role-hide", !isAdmin()));
  $$(".uploader-only").forEach((e) => e.classList.toggle("role-hide", ME.role !== "uploader"));
  $("#cl-scope-note").textContent = isAdmin()
    ? "This list shows every long code on the platform, and the daily codes you created yourself."
    : "This list shows the codes you created.";
  $("#nc-out").innerHTML = MINT_PLACEHOLDER; $("#nc-out").className = "mint-out";
  if (ME.role === "uploader") loadStoreProducts();
  showPane((location.hash || "").slice(1) || "codes", false);
  await Promise.all([reloadData(), loadCodes()]);
  if (PANE !== "codes" && LOADERS[PANE]) LOADERS[PANE]();
}

async function reloadData() {
  try {
    DATA = await api("/api/data");
    renderUploadForm(); renderApps(); renderVehicles(); renderNoticeModels(); renderCars(); renderCodeList();
  } catch (e) { if (ME) { failed($("#apps-list"), e, reloadData); failed($("#veh-list"), e, reloadData); } }
}

// ---- navigation ----
const LOADERS = {
  codes: () => loadCodes(),
  cars: () => loadCars(),
  messages: () => { loadNotices(); if (!CARS.length) loadCars(); },
  models: () => { if (isAdmin()) loadInstallMethods(); },
  dealers: () => loadLongGrants(),
  audit: () => renderAudit(),
};
function showPane(name, load = true) {
  let btn = document.querySelector(`#nav [data-tab="${CSS.escape(name)}"]`);
  if (!btn || btn.classList.contains("role-hide")) { name = "codes"; btn = document.querySelector('#nav [data-tab="codes"]'); }
  PANE = name;
  $$("#nav [role=tab]").forEach((x) => x.setAttribute("aria-selected", String(x === btn)));
  $$("[data-pane]").forEach((p) => p.classList.toggle("hidden", p.dataset.pane !== name));
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
  btn.scrollIntoView({ block: "nearest", inline: "center" });
  window.scrollTo(0, 0);
  if (load && LOADERS[name]) LOADERS[name]();
}

// =====================================================================
// CODES — create a daily or a long code, and see what became of each one
// =====================================================================
const VIN_OK = /^[A-HJ-NPR-Z0-9]{17}$/;           // the same rule the platform applies
const MINT_PLACEHOLDER = `<div class="ph"><b>••• •••</b>The new code appears here, ready to copy.</div>`;
const STORE_VER = { 27: "4.0", 28: "4.1", 29: "4.2", 30: "4.3", 31: "4.4", 32: "4.5", 33: "4.6" };
const storeVer = (vc) => (vc ? "v" + (STORE_VER[vc] || "? (" + vc + ")") : "v4.0 or older");
const appName = (id) => { const a = (DATA.apps.apps || []).find((x) => x.id === id); return a ? a.name : id; };
const modelName = (id) => (DATA.vehicles.vehicles || []).find((v) => v.id === id)?.name || id || "";
let CARS = [], CARS_STAMP = 0, CARS_AT = 0, LP_ALLOW = { days: [], left: 0 };
let LP_ITEMS = [], MY_CODES = { factory: [], activation: [] }, CODES_AT = 0;
let NC_TYPE = "daily", NC_BUSY = false, CL_FILTER = "all";

const live = (v) => !!(v.pass && v.pass.status !== "expired");
const canLong = () => (LP_ALLOW.days || []).length > 0 && (LP_ALLOW.left === null || LP_ALLOW.left > 0);

function renderMintTypes() {
  const box = $("#nc-type"); if (!box) return;
  const opts = [["daily", "Daily", "24 hours"]];
  if (canLong()) for (const d of LP_ALLOW.days) opts.push([String(d), `${d} days`, "long pass"]);
  if (!opts.some((o) => o[0] === NC_TYPE)) NC_TYPE = "daily";
  box.innerHTML = "";
  for (const [v, a, b] of opts) {
    const bt = el("button", { type: "button" });
    bt.setAttribute("role", "radio"); bt.setAttribute("aria-checked", String(v === NC_TYPE));
    bt.innerHTML = `<b>${esc(a)}</b><small>${esc(b)}</small>`;
    bt.onclick = () => { NC_TYPE = v; renderMintTypes(); };
    box.appendChild(bt);
  }
  let hint = NC_TYPE === "daily"
    ? "Unlocks installing apps on one car for a day. Works once, for 24 hours."
    : `Typed once; the car then stays unlocked for ${NC_TYPE} days with no daily codes. The customer has 30 days to type it.`;
  if (NC_TYPE !== "daily" && LP_ALLOW.left !== null) hint += ` ${LP_ALLOW.left} long code(s) left on your quota.`;
  if (!isAdmin() && !canLong()) hint += (LP_ALLOW.days || []).length ? " Your long-code quota is used up." : " Long codes (100 / 300 days) need the administrator's permission.";
  $("#nc-type-hint").textContent = hint;
  updateVinUi();
}

// What is wrong with a VIN as it is being typed. Empty is fine: the VIN is optional.
function vinState(raw) {
  const v = String(raw || "").toUpperCase().replace(/[\s-]/g, "");
  if (!v) return { v, ok: true, empty: true };
  const bad = v.match(/[^A-HJ-NPR-Z0-9]/);
  if (bad) {
    const ch = bad[0];
    return { v, ok: false, msg: /[IOQ]/.test(ch) ? `A VIN never contains the letter ${ch} — it is probably ${ch === "I" ? "the digit 1" : "the digit 0"}.` : `“${ch}” cannot be part of a VIN: letters and digits only.` };
  }
  if (v.length < 17) return { v, ok: false, short: true, msg: `${17 - v.length} more character${17 - v.length === 1 ? "" : "s"} — a VIN has 17.` };
  if (v.length > 17) return { v, ok: false, msg: `Too long by ${v.length - 17} — a VIN has 17 characters.` };
  return { v, ok: true };
}
function updateVinUi(strict) {
  const inp = $("#nc-vin"); if (!inp) return { ok: true, v: "" };
  const st = vinState(inp.value);
  if (inp.value !== st.v) { const at = inp.selectionStart; inp.value = st.v; try { inp.setSelectionRange(at, at); } catch { /* not focused */ } }
  const long = NC_TYPE !== "daily", wrap = $("#nc-vin-wrap"), msg = $("#nc-vin-msg");
  const bad = !st.ok && (!st.short || strict);       // still typing is not an error yet
  wrap.className = "vin-wrap" + (st.empty ? "" : st.ok ? " ok" : bad ? " bad" : "");
  $("#nc-vin-count").textContent = st.empty ? "" : st.ok ? "✓ 17" : `${st.v.length}/17`;
  msg.className = "hint" + (st.empty ? "" : st.ok ? " ok" : bad ? " bad" : "");
  msg.textContent = st.empty
    ? (long ? "Recommended: with a VIN the code works on that vehicle only. Empty = it locks to the first vehicle that types it."
            : "Kept with the code for your records. Empty is fine: a daily code works once, on the car that types it.")
    : st.ok ? (long ? "VIN looks right — the code will work on this vehicle only." : "VIN looks right.")
    : st.msg;
  $("#nc-create").textContent = NC_BUSY ? "Creating…" : long ? `Create ${NC_TYPE}-day code` : "Create daily code";
  renderSuggest(st.v); renderKnown(st.ok ? st.v : "");
  return st;
}
// Cars the platform already knows whose VIN contains what was typed: one tap fills it in.
function renderSuggest(v) {
  const box = $("#nc-suggest"); box.innerHTML = "";
  if (v.length < 3 || v.length >= 17) return;
  const seen = new Set();
  for (const c of CARS) {
    if (!c.vin || !c.vin.includes(v) || seen.has(c.vin)) continue;
    seen.add(c.vin); if (seen.size > 4) break;
    const b = el("button", { type: "button", className: "chip", textContent: c.vin + (c.model ? " · " + modelName(c.model) : "") });
    b.onclick = () => { $("#nc-vin").value = c.vin; updateVinUi(); };
    box.appendChild(b);
  }
}
function accessHtml(v) {
  const p = v.pass;
  if (live(v)) {
    const left = daysLeft(p.expires_ms), ends = `ends ${esc(fmtDay(p.expires_ms))}`;
    if (p.status === "disabled") return `<span class="pill off">Disabled</span><div class="sub2">long pass, ${left} d left · ${ends}${p.disabled_by ? " · by " + esc(p.disabled_by) : ""}</div>`;
    return `<span class="pill ${left <= 7 ? "off" : left <= 30 ? "warn" : "on"}">Long pass · ${left} d left</span><div class="sub2">${ends}</div>`;
  }
  return `<span class="pill mute">Daily codes</span><div class="sub2">last code ${esc(rel(v.code_ms))}${p ? " · long pass ended " + esc(fmtDay(p.expires_ms)) : ""}</div>`;
}
const canPass = (v) => (live(v) ? isAdmin() : (isAdmin() || (LP_ALLOW.days || []).length > 0));
// The typed VIN belongs to a car the platform knows: show its state, and let the pass be
// given or extended right here, with no code at all.
function renderKnown(vin) {
  const box = $("#nc-known");
  const v = vin ? CARS.find((c) => c.vin === vin) : null;
  const key = v ? v.id + ":" + CARS_STAMP : "";
  if (box.dataset.key === key) return;                 // nothing new: keep an open form as it is
  box.dataset.key = key; box.innerHTML = "";
  if (!v) return;
  const card = el("div", { className: "known" });
  card.innerHTML = `<div class="known-hd"><b>Known vehicle</b><span class="muted small">${esc(modelName(v.model) || "model not reported")} · store ${esc(storeVer(v.app_ver))} · last seen ${esc(rel(v.last_seen_ms || v.first_seen_ms))}</span></div>
    <div>${accessHtml(v)}</div>${v.same_vin ? '<div class="sub2">More than one head unit reports this VIN; this is the one seen most recently.</div>' : ""}`;
  if (canPass(v)) {
    const row = el("div", { className: "row" }), form = el("div", { className: "known-form hidden" });
    const b = el("button", { type: "button", textContent: live(v) ? "Add days to its pass" : "Give it a long pass now — nothing to type" });
    b.onclick = () => {
      if (!form.classList.toggle("hidden")) passForm(form, v, { prefer: parseInt(NC_TYPE, 10), onClose: () => form.classList.add("hidden"), onDone: () => { $("#nc-vin").value = ""; loadCodes(true); } });
    };
    row.appendChild(b); card.append(row, form);
  }
  box.appendChild(card);
}

async function createCode() {
  if (NC_BUSY) return;
  const st = updateVinUi(true);
  if (!st.ok) { $("#nc-vin").focus(); return; }
  const out = $("#nc-out"), long = NC_TYPE !== "daily";
  NC_BUSY = true; $("#nc-create").disabled = true; updateVinUi(true);
  try {
    let c;
    if (long) {
      const r = await api("/api/pass/create", { method: "POST", body: { days: parseInt(NC_TYPE, 10), vin: st.v } });
      c = { long: true, id: r.id, code: r.code, days: r.days, vin: r.vin, until: r.redeem_by_ms };
    } else {
      const r = await api("/api/factory-pass/create", { method: "POST", body: { vin: st.v } });
      c = { long: false, code: r.code, vin: r.vin, until: r.expires_at };
    }
    showNewCode(c);
    $("#nc-vin").value = "";
    loadCodes(true);
  } catch (e) {
    out.className = "mint-out"; out.innerHTML = `<div class="notice err">${esc(e.message)}</div>`;
  } finally { NC_BUSY = false; $("#nc-create").disabled = false; updateVinUi(); }
}
function showNewCode(c) {
  const out = $("#nc-out");
  out.className = "mint-out has " + (c.long ? "long" : "daily");
  const meta = c.long
    ? `<p>${c.vin ? `Works only on VIN <span class="vin">${esc(c.vin)}</span>.` : "Locks to the first vehicle that types it."}</p>
       <p>Typed once, in the same box as a daily code, before <b>${esc(fmtDay(c.until))}</b>. Treat it like a key.</p>`
    : `<p>Valid until <b>${esc(fmtTime(c.until))}</b>.${c.vin ? ` Noted for VIN <span class="vin">${esc(c.vin)}</span>.` : ""}</p>
       <p>The customer types it once in the store's code box.</p>`;
  out.innerHTML = `<div class="newcode">
    <div class="nc-kind">${c.long ? `Long code · ${c.days} days` : "Daily code · 24 hours"} · one use</div>
    <button type="button" class="nc-code" title="Click to copy">${esc(fmtCode(c.code))}</button>
    <button type="button" class="primary big" id="nc-copy">Copy code</button>
    <div class="nc-meta">${meta}</div>
    ${c.long ? '<div class="nc-foot"><button type="button" class="danger small" id="nc-cancel">Cancel this code</button></div>' : ""}
  </div>`;
  const cp = $("#nc-copy"); copyOn(cp, c.code, "Copy code");
  out.querySelector(".nc-code").onclick = () => cp.click();
  const cancel = $("#nc-cancel");
  if (cancel) cancel.onclick = async () => {
    if (!(await cancelLongCode(c.id))) return;
    out.querySelector(".newcode").classList.add("gone");
    out.querySelector(".nc-kind").textContent = "Cancelled — this code no longer works";
    cp.remove(); cancel.remove(); out.querySelector(".nc-code").onclick = null;
  };
}
async function cancelLongCode(id) {
  if (!(await ask("Cancel this code?", "It stops working at once and cannot be brought back. You can always create a new one.", "Cancel the code", true, "Keep it"))) return false;
  try { await api("/api/pass/revoke", { method: "POST", body: { id } }); flash("Code cancelled"); loadCodes(true); return true; }
  catch (e) { flash(e.message, "err"); return false; }
}

// One list for every code: daily codes (and a distributor's activation codes) come from
// /api/my-codes, long codes from /api/pass/list. The platform's "pending" is our Unused,
// its "unused" (never typed within 30 days) is Expired, and a code with a pass was Used.
const CODE_ST = { unused: ["Unused", "on"], used: ["Used", "info"], expired: ["Expired", "mute"], cancelled: ["Cancelled", "off"] };
function codeRows() {
  const nowMs = Date.now(), rows = [];
  const short = (c, kind, label) => {
    const used = !!c.used_ms, expired = !used && c.expires_ms && c.expires_ms < nowMs;
    rows.push({ kind, label, code: String(c.code ?? ""), vin: c.vin || "", whoFor: "Any vehicle", by: ME.username, created_ms: c.created_ms || 0,
      status: used ? "used" : expired ? "expired" : "unused",
      note: used ? "used " + rel(c.used_ms) : expired ? "ended " + rel(c.expires_ms) : "expires " + rel(c.expires_ms) });
  };
  for (const c of MY_CODES.factory || []) short(c, "daily", "Daily");
  for (const c of MY_CODES.activation || []) short(c, "activation", "Activation");
  for (const c of LP_ITEMS) {
    if (c.granted) continue;                              // given from the platform: there never was a code
    const used = ["active", "disabled", "expired"].includes(c.status);
    const status = c.status === "pending" ? "unused" : c.status === "cancelled" ? "cancelled" : used ? "used" : "expired";
    const note = status === "unused" ? "type it before " + fmtDay(c.redeem_by_ms)
      : status === "expired" ? "not typed within 30 days"
      : status === "cancelled" ? ""
      : "used " + fmtDay(c.used_ms) + (c.status === "active" ? ` · pass running, ${daysLeft(c.expires_ms)} d left` : c.status === "disabled" ? " · pass disabled" : " · pass ended");
    rows.push({ kind: "long", id: c.id, label: `${c.days} days`, code: c.code || "", vin: c.vin || "",
      whoFor: used ? (c.on_device_id ? "No VIN (device-locked)" : "—") : "First vehicle that types it",
      by: c.created_by, created_ms: c.created_ms || 0, status, note });
  }
  return rows.sort((a, b) => b.created_ms - a.created_ms);
}
function renderCodeList() {
  const box = $("#cl-list"); if (!box || !ME || !CODES_AT) return;
  const all = codeRows(), count = { all: all.length };
  for (const r of all) count[r.status] = (count[r.status] || 0) + 1;
  if (CL_FILTER !== "all" && !count[CL_FILTER]) CL_FILTER = "all";
  chipBar($("#cl-filter"), [["all", "All", count.all], ...Object.entries(CODE_ST).filter(([k]) => count[k]).map(([k, [label]]) => [k, label, count[k]])],
    CL_FILTER, (id) => { CL_FILTER = id; renderCodeList(); });
  const q = ($("#cl-find").value || "").trim().toUpperCase().replace(/\s/g, "");
  const rows = all.filter((r) => (CL_FILTER === "all" || r.status === CL_FILTER) && (!q || (r.code + " " + r.vin + " " + r.by.toUpperCase()).includes(q)));
  if (!all.length) return empty(box, "No codes yet", "Create the first one above.");
  if (!rows.length) return empty(box, "No code matches", "Try another filter or search.");
  const admin = isAdmin(), t = el("table");
  t.innerHTML = `<tr><th>Code</th><th>Type</th><th>For</th><th>Status</th><th>Created</th>${admin ? "<th>By</th>" : ""}<th></th></tr>`;
  for (const r of rows) {
    const [label, cls] = CODE_ST[r.status];
    const tr = el("tr");
    tr.innerHTML = `<td class="codecell">${r.code ? esc(fmtCode(r.code)) : '<span class="muted" title="A used code is never shown again">••• •••</span>'}</td>
      <td>${esc(r.label)}</td>
      <td>${r.vin ? `<span class="vin">${esc(r.vin)}</span>` : `<span class="muted">${esc(r.whoFor)}</span>`}</td>
      <td><span class="pill ${cls}">${label}</span>${r.note ? `<div class="sub2">${esc(r.note)}</div>` : ""}</td>
      <td class="muted nw">${relT(r.created_ms)}</td>${admin ? `<td class="muted">${esc(r.by)}</td>` : ""}<td></td>`;
    const cell = tr.lastElementChild;
    if (r.status === "unused" && r.code) { const b = el("button", { type: "button", textContent: "Copy" }); copyOn(b, r.code, "Copy"); cell.appendChild(b); }
    if (r.kind === "long" && r.status === "unused") { const b = el("button", { type: "button", textContent: "Cancel", className: "danger" }); b.onclick = () => cancelLongCode(r.id); cell.appendChild(b); }
    t.appendChild(tr);
  }
  putTable(box, t);
}
async function loadCodes(quiet) {
  const box = $("#cl-list");
  if (!quiet && !CODES_AT) loading(box);
  try {
    const [my, lp, cars] = await Promise.all([api("/api/my-codes"), api("/api/pass/list"), api("/api/vehicle/list")]);
    MY_CODES = my; LP_ITEMS = lp.items || []; LP_ALLOW = lp.allow || LP_ALLOW;
    CARS = cars.items || []; CARS_STAMP++; CODES_AT = CARS_AT = Date.now();
    renderMintTypes(); renderCodeList(); renderCars(); renderNoticeModels();
    return true;
  } catch (e) { if (ME) { if (CODES_AT) flash(e.message, "err"); else failed(box, e, () => loadCodes()); } return false; }
}

// =====================================================================
// VEHICLES — every car that accepted a code (the end date is shown here only, never in the car)
// =====================================================================
let VH_FILTER = "all";
const VH_FILTERS = [
  ["all", "All", () => true],
  ["long", "Long pass", (v) => live(v)],
  ["daily", "Daily codes", (v) => !live(v)],
  ["ending", "Ending within 30 days", (v) => live(v) && daysLeft(v.pass.expires_ms) <= 30],
  ["disabled", "Disabled", (v) => live(v) && v.pass.status === "disabled"],
  ["old", "Store older than v4.1", (v) => (v.app_ver || 0) < 28],
];

// One inline editor at a time, opened right under the row it belongs to.
function lpEditorRow(after, build) {
  $$("tr.lp-edit").forEach((x) => x.remove());
  const tr = el("tr", { className: "lp-edit" }); const td = el("td"); td.colSpan = after.children.length;
  tr.appendChild(td); after.after(tr); build(td);      // in the page first: the builders look their fields up by id
  if (tr.scrollIntoView) tr.scrollIntoView({ block: "nearest", behavior: "smooth" });
}
// A head unit with no VIN is known by its Android device id (the store shows it as "ID · ...").
const carId = (v) => v.vin || (v.device ? "ID " + v.device : "");
const vhLabel = (v) => esc(carId(v) || "this vehicle") + (v.model ? " (" + esc(modelName(v.model)) + ")" : "");
const sortedApps = () => [...(DATA.apps.apps || [])].filter((a) => a.enabled !== false)
  .sort((a, b) => (b.private ? 1 : 0) - (a.private ? 1 : 0) || String(a.name).localeCompare(String(b.name)));

// Give a long pass from the platform (nothing is typed in the car), or add days to a
// running one. Used under a row in Vehicles and next to a recognised VIN in Codes.
function passForm(box, v, { onDone, onClose, prefer } = {}) {
  const running = live(v), admin = isAdmin();
  const quick = admin ? [30, 100, 300] : (LP_ALLOW.days || []);
  let days = quick.includes(prefer) ? prefer : admin ? (running ? 30 : 100) : quick[0];
  box.innerHTML = `<div class="ed-title">${running ? "Add days to the long pass of" : "Give a long pass to"} ${vhLabel(v)}</div>
    <p class="muted small">${running
      ? `It now ends on ${esc(fmtDay(v.pass.expires_ms))} (${daysLeft(v.pass.expires_ms)} days left).`
      : "Nothing is typed in the car: it unlocks by itself the next time the store is opened with internet, and stays unlocked without daily codes."}
      The car never shows when the pass ends.</p>
    ${(v.app_ver || 0) < 28 && !running ? '<div class="notice err">This car runs store v4.0 or older: it may not pick the pass up until it is updated to v4.1. Give it a long code to type instead.</div>' : ""}
    <div class="row"><div class="chips" data-q></div>${admin ? '<span class="muted small">or</span><input type="number" min="1" max="400" class="num" data-n placeholder="other" aria-label="Number of days" />' : ""}</div>
    <div class="row top-gap"><button type="button" class="primary" data-save></button>${onClose ? '<button type="button" data-close>Close</button>' : ""}</div>`;
  const q = box.querySelector("[data-q]"), n = box.querySelector("[data-n]"), save = box.querySelector("[data-save]");
  const cur = () => { if (n && n.value) { const x = parseInt(n.value, 10); return x >= 1 && x <= 400 ? x : 0; } return days || 0; };
  const paint = () => {
    chipBar(q, quick.map((d) => [d, `${d} days`]), n && n.value ? null : days, (d) => { days = d; if (n) n.value = ""; paint(); });
    const d = cur();
    save.textContent = running ? `Add ${d || "…"} days` : `Give a ${d || "…"}-day pass`; save.disabled = !d;
  };
  if (n) n.oninput = paint;
  paint();
  if (onClose) box.querySelector("[data-close]").onclick = onClose;
  save.onclick = async () => {
    const d = cur(); if (!d) return;
    const who = (carId(v) || "This vehicle") + (v.model ? " · " + modelName(v.model) : "");
    if (!(await ask(running ? `Add ${d} days?` : `Give a ${d}-day long pass?`,
      who + "\n\n" + (running ? "Days that were added cannot be taken back." : "The car unlocks by itself; nothing is typed. A pass cannot be taken back, only disabled."),
      running ? "Add days" : "Give the pass"))) return;
    save.disabled = true;
    try {
      const r = await api("/api/vehicle/pass", { method: "POST", body: { id: v.id, days: d } });
      flash(`${r.mode === "extended" ? "Days added" : "Long pass given"} — now ends ${fmtDay(r.expires_ms)}`);
      if (onDone) onDone(r);
    } catch (e) { flash(e.message, "err"); save.disabled = false; }
  };
}
function appsForm(box, v) {
  const chosen = new Set((v.apps || []).map((a) => a.id));
  box.innerHTML = `<div class="ed-title">Apps shown to ${vhLabel(v)} only</div>
    <p class="muted small">Ticked apps appear in this vehicle's store on top of the public list, with no message. Hidden apps are marked 🔒.</p>
    <div class="checks" data-list style="max-height:260px;overflow:auto;"></div>
    <div class="row top-gap"><button type="button" class="primary" data-save>Save the list</button></div>`;
  const list = box.querySelector("[data-list]");
  for (const a of sortedApps()) {
    const l = el("label");
    l.appendChild(el("input", { type: "checkbox", value: a.id, checked: chosen.has(a.id) }));
    l.appendChild(el("span", { textContent: (a.private ? "🔒 " : "") + a.name })); list.appendChild(l);
  }
  box.querySelector("[data-save]").onclick = async () => {
    const ids = [...list.querySelectorAll("input:checked")].map((x) => x.value);
    try { await api("/api/vehicle/apps", { method: "POST", body: { id: v.id, apps: ids } }); flash(`Saved: ${ids.length} app(s) for this vehicle`); loadCars(); }
    catch (e) { flash(e.message, "err"); }
  };
}
// Everything that can be done to one car, opened under its row, the pass first.
function vhManage(row, v, tab) {
  const next = row.nextElementSibling;
  if (!tab && next && next.classList.contains("lp-edit")) { next.remove(); return; }     // a second press closes it
  lpEditorRow(row, (td) => {
    const admin = isAdmin(), p = v.pass, isLive = live(v);
    const tabs = [];
    if (canPass(v)) tabs.push(["pass", isLive ? "Add days" : "Give a long pass"]);
    tabs.push(["msg", "Message"]);
    if (admin) tabs.push(["app", "Send an app"], ["apps", "Its app list"]);
    const bar = el("div", { className: "row mg-bar" }), chips = el("div", { className: "chips" }), body = el("div");
    const close = () => td.parentElement.remove();
    const act = async (path, done) => {
      try { await api(path, { method: "POST", body: { id: v.id } }); flash(done); loadCodes(true); } catch (e) { flash(e.message, "err"); }
    };
    const btn = (text, cls, fn) => { const b = el("button", { type: "button", textContent: text, className: cls }); b.onclick = fn; bar.appendChild(b); };
    const open = (id) => {
      chipBar(chips, tabs, id, open); body.innerHTML = "";
      if (id === "pass") passForm(body, v, { onDone: () => loadCodes(true) });
      else if (id === "apps") appsForm(body, v);
      else notifyForm(body, v, id === "app", close);
    };
    bar.append(chips, el("span", { className: "spacer" }));
    if (isLive && p.status === "active") btn("Disable", "danger small", async () => {
      if (await ask("Disable this vehicle?", `${carId(v) || "This vehicle"}\n\nIt locks again within a day. You can enable it later without a new code.`, "Disable", true)) act("/api/vehicle/disable", "Vehicle disabled");
    });
    if (isLive && p.status === "disabled") btn("Enable", "primary small", () => act("/api/vehicle/enable", "Vehicle enabled — it unlocks the next time the store opens"));
    if (admin && !isLive) btn("Forget", "danger small", async () => {
      if (await ask("Remove this vehicle from the list?", `${carId(v) || "This vehicle"}\n\nIts messages and its app list are removed too. It comes back the next time it accepts a code.`, "Remove", true)) act("/api/vehicle/forget", "Vehicle removed");
    });
    btn("Close", "small", close);
    td.append(bar, body);
    open(tab || tabs[0][0]);
  });
}

// ---- a message in up to three languages: each car shows the one its store is set to
const N_LANGS = [["en", "English"], ["ar", "العربية"], ["ru", "Русский"]];
const N_READY = {
  new_apps: { label: "New apps in the store",
    en: ["New apps in the store", "New apps have been added to TAM Store. Open the store to see them and install what you like."],
    ar: ["تطبيقات جديدة في المتجر", "تمت إضافة تطبيقات جديدة إلى متجر TAM. افتح المتجر لمشاهدتها وتثبيت ما يناسبك."],
    ru: ["Новые приложения в магазине", "В TAM Store добавлены новые приложения. Откройте магазин, чтобы посмотреть и установить их."] },
  updates: { label: "Updated apps",
    en: ["App updates are available", "Some of your apps have new versions. Open TAM Store and tap “Updates” to install them."],
    ar: ["تحديثات جديدة للتطبيقات", "توجد إصدارات جديدة لبعض تطبيقاتك. افتح متجر TAM واضغط «تحديثات» لتثبيتها."],
    ru: ["Доступны обновления приложений", "Для некоторых ваших приложений вышли новые версии. Откройте TAM Store и нажмите «Обновления», чтобы установить их."] },
  both: { label: "New and updated apps",
    en: ["New and updated apps", "TAM Store has new apps and new versions of your apps. Open the store to see them."],
    ar: ["تطبيقات جديدة وتحديثات", "يوجد في متجر TAM تطبيقات جديدة وإصدارات أحدث لتطبيقاتك. افتح المتجر لمشاهدتها."],
    ru: ["Новые приложения и обновления", "В TAM Store появились новые приложения и новые версии ваших приложений. Откройте магазин, чтобы посмотреть их."] },
};
const N_APP_READY = {   // sent together with one app; {app} = the app's name
  en: ["New app for you", "{app} is ready for your vehicle. Tap “Install”."],
  ar: ["تطبيق جديد لك", "التطبيق {app} جاهز لمركبتك. اضغط «تثبيت»."],
  ru: ["Новое приложение для вас", "Приложение {app} готово для вашего автомобиля. Нажмите «Установить»."],
};
function nLangFields(p) {
  return `<div class="langs">${N_LANGS.map(([l, name]) => `<div class="lang">
      <div class="lang-hd">${name}<span class="pill mute">${l.toUpperCase()}</span></div>
      <input id="${p}-title-${l}" maxlength="80" autocomplete="off" placeholder="Title" aria-label="${name}: title"${l === "ar" ? ' dir="rtl"' : ""} />
      <textarea id="${p}-body-${l}" rows="3" maxlength="600" placeholder="Message" aria-label="${name}: message"${l === "ar" ? ' dir="rtl"' : ""}></textarea>
    </div>`).join("")}</div>`;
}
function nReadySelect(id) {
  return `<label class="field" style="width:260px;max-width:100%;"><span>Ready message</span><select id="${id}"><option value="">— write my own —</option>${Object.entries(N_READY).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join("")}</select></label>`;
}
function nFill(root, p, set, app) {       // set = { en: [title, body], ar: […], ru: […] } or null to clear
  for (const [l] of N_LANGS) {
    const t = set && set[l];
    root.querySelector(`#${p}-title-${l}`).value = t ? t[0] : "";
    root.querySelector(`#${p}-body-${l}`).value = t ? t[1].replace("{app}", app || "") : "";
  }
}
// Only the languages that were filled in. Returns null (after saying why) when one of
// them has a title without a message or the other way round.
function nRead(root, p) {
  const texts = {};
  for (const [l, name] of N_LANGS) {
    const title = root.querySelector(`#${p}-title-${l}`).value.trim(), body = root.querySelector(`#${p}-body-${l}`).value.trim();
    if (!title && !body) continue;
    if (!title || !body) { flash(`${name}: write both a title and a message, or leave both empty`, "err"); root.querySelector(`#${p}-${title ? "body" : "title"}-${l}`).focus(); return null; }
    texts[l] = { title, body };
  }
  if (!Object.keys(texts).length) { flash("Write the message in at least one language", "err"); return null; }
  return texts;
}
const N_HINT = `<p class="hint">Fill one language or all three. A car shows the text that matches its store language (store v4.2+); a language you leave empty, and older stores, get the first one you filled (English, then Arabic, then Russian).</p>`;

// A message to one vehicle. With withApp it carries one app: the car shows an Install
// button and reports back when the app is installed.
function notifyForm(box, v, withApp, close) {
  box.innerHTML = `<div class="ed-title">${withApp ? "Send an app to" : "Message to"} ${vhLabel(v)}</div>
    <div class="row end-align">
      ${withApp ? `<label class="field grow" style="max-width:420px;"><span>App <em>the car shows it with an Install button</em></span><select id="lpn-app"></select></label>` : nReadySelect("lpn-ready")}
      <label class="field narrow"><span>Show for (days)</span><input id="lpn-days" type="number" min="1" max="90" value="${withApp ? 30 : 7}" /></label>
    </div>
    ${nLangFields("lpn")}${N_HINT}
    <div class="row top-gap"><button type="button" class="primary" id="lpn-send">${withApp ? "Send the app" : "Send the message"}</button></div>`;
  const ready = box.querySelector("#lpn-ready");
  if (ready) ready.onchange = () => nFill(box, "lpn", ready.value ? N_READY[ready.value] : null);
  const sel = box.querySelector("#lpn-app");
  if (sel) {
    for (const a of sortedApps()) sel.appendChild(el("option", { value: a.id, textContent: (a.private ? "🔒 " : "") + a.name }));
    const fill = () => nFill(box, "lpn", N_APP_READY, appName(sel.value));
    sel.onchange = fill; fill();
  }
  const send = box.querySelector("#lpn-send");
  send.onclick = async () => {
    const texts = nRead(box, "lpn"); if (!texts) return;
    const body = { vehicle_id: v.id, texts, days: box.querySelector("#lpn-days").value };
    if (sel) body.app_id = sel.value;
    send.disabled = true;
    try { await api("/api/notice/send", { method: "POST", body }); flash(sel ? "App sent to the vehicle" : "Message sent to the vehicle"); close(); loadCars(); loadNotices(); }
    catch (e) { flash(e.message, "err"); send.disabled = false; }
  };
}
function renderCars() {
  const box = $("#vh-list"); if (!box || !ME || !CARS_AT) return;
  const count = Object.fromEntries(VH_FILTERS.map(([id, , fn]) => [id, CARS.filter(fn).length]));
  if (VH_FILTER !== "all" && !count[VH_FILTER]) VH_FILTER = "all";
  chipBar($("#vh-filter"), VH_FILTERS.filter(([id]) => id === "all" || count[id]).map(([id, label]) => [id, label, count[id]]),
    VH_FILTER, (id) => { VH_FILTER = id; renderCars(); });
  const q = $("#vh-find").value.trim().toLowerCase(), match = VH_FILTERS.find((f) => f[0] === VH_FILTER)[2];
  const rows = CARS.filter((v) => match(v) && (!q || `${v.vin} ${v.device || ""} ${v.model} ${modelName(v.model)}`.toLowerCase().includes(q)));
  if (!CARS.length) return empty(box, "No vehicles yet", "A vehicle appears here the first time it accepts a code on store v4.1 or newer.");
  if (!rows.length) return empty(box, "No vehicle matches", "Try another filter or search.");
  const t = el("table");
  t.innerHTML = `<tr><th>Vehicle</th><th>Access</th><th>By</th><th>Last seen</th><th>Apps sent</th><th></th></tr>`;
  for (const v of rows) {
    const p = v.pass, isLive = live(v);
    const apps = (v.apps || []).map((a) => `<div>${esc(appName(a.id))} ${a.installed_ver
      ? `<span class="pill on" title="reported by the car ${esc(fmtTime(a.checked_ms))}">installed</span>`
      : (v.app_ver || 0) < 28 ? `<span class="pill off" title="Store v4.0 or older does not report installs">not reported</span>`
      : `<span class="pill mute" title="${a.checked_ms ? "the car last reported " + esc(fmtTime(a.checked_ms)) : "the car has not reported yet"}">not installed</span>`}</div>`).join("");
    const tr = el("tr");
    tr.innerHTML = `<td><span class="vin"><b>${esc(v.vin || (v.device ? "ID " + v.device : "no VIN (device-locked)"))}</b></span>${!v.vin && v.device ? ' <span class="pill mute" title="This head unit reports no VIN: it is known by its Android device id, shown in the store as ID">no VIN</span>' : ""}${v.same_vin ? ' <span class="pill off" title="More than one head unit reports this VIN">same VIN twice</span>' : ""}<div class="sub2">${esc(modelName(v.model) || "model not reported")} · store ${esc(storeVer(v.app_ver))}</div></td>
      <td>${accessHtml(v)}</td>
      <td class="muted">${esc(isLive ? p.by : v.owner)}</td>
      <td class="muted nw">${relT(v.last_seen_ms)}</td>
      <td>${apps || '<span class="muted">—</span>'}</td><td></td>`;
    const b = el("button", { type: "button", textContent: "Manage" }); b.onclick = () => vhManage(tr, v);
    tr.lastElementChild.appendChild(b);
    tr.classList.add("clickable");
    tr.onclick = (e) => { if (!e.target.closest("button, a, input")) vhManage(tr, v); };
    t.appendChild(tr);
  }
  putTable(box, t);
}
async function loadCars() {
  const box = $("#vh-list"); if (!box) return;
  if (!CARS_AT) loading(box);
  try {
    const r = await api("/api/vehicle/list");
    CARS = r.items || []; CARS_STAMP++; LP_ALLOW = r.allow || LP_ALLOW; CARS_AT = Date.now();
    renderCars(); renderNoticeModels(); renderMintTypes();
  } catch (e) { if (ME) failed(box, e, loadCars); }
}

// =====================================================================
// MESSAGES — to every vehicle, or only to the ticked models
// =====================================================================
function renderNoticeModels() {           // keeps the ticks; the count = vehicles of that model in the list
  const box = $("#nt-models"); if (!box) return;
  const ticked = new Set($$(".nt-model:checked", box).map((x) => x.value));
  const count = {};
  for (const c of CARS) if (c.model) count[c.model] = (count[c.model] || 0) + 1;
  box.innerHTML = (DATA.vehicles.vehicles || []).map((v) =>
    `<label><input type="checkbox" class="nt-model" value="${esc(v.id)}" ${ticked.has(v.id) ? "checked" : ""}/> ${esc(v.name)} <span class="muted">(${count[v.id] || 0})</span></label>`).join("")
    || `<span class="muted">No models in the catalog.</span>`;
}
function noticeScope() {
  const some = $("#nt-some").checked;
  $("#nt-models-box").classList.toggle("hidden", !some);
  $("#nt-send").textContent = some ? "Send to the chosen models" : "Send to all vehicles";
}
async function loadNotices() {
  const box = $("#nt-list"); if (!box) return;
  if (!box.firstChild) loading(box);
  try {
    const r = await api("/api/notice/list");
    if (!r.notices.length) return empty(box, "No messages sent yet", isAdmin() ? "Write one above, or message a single car from Vehicles." : "Message a car from its row in Vehicles.");
    const t = el("table");
    t.innerHTML = `<tr><th>To</th><th>Message</th><th>Status</th><th>Sent</th><th>Shown until</th><th></th></tr>`;
    for (const n of r.notices) {
      const isLive = n.expires_ms > Date.now();
      let status;
      if (n.all) status = `seen on <b>${n.shown_n}</b> vehicle(s)<div class="sub2">acknowledged on ${n.read_n}</div>`;
      else status = n.read_n ? `<span class="pill on">Read</span><div class="sub2">${esc(fmtTime(n.read_ms))}</div>`
        : n.shown_n ? `<span class="pill info">Shown</span><div class="sub2">${esc(fmtTime(n.shown_ms))}</div>`
        : `<span class="pill mute">Not seen yet</span>`;
      if (n.app_id) status += `<div class="sub2">${esc(appName(n.app_id))}: ${n.installed_ver ? '<span class="pill on">installed</span>' : '<span class="pill mute">not installed</span>'}</div>`;
      const have = Object.keys(n.texts || {});
      const langs = have.length ? `<div class="sub2">${have.map((l) => `<span class="pill mute" title="${esc(n.texts[l].title)}">${l.toUpperCase()}</span>`).join(" ")}</div>` : "";
      const toMany = (n.models || []).length
        ? n.models.map((m) => `<span class="pill info" style="margin:1px;" title="${esc(m)}">${esc(modelName(m))}</span>`).join(" ")
        : '<span class="pill info">All vehicles</span>';
      const tr = el("tr");
      tr.innerHTML = `<td>${n.all ? toMany : `<span class="vin">${esc(n.vin || "vehicle")}</span>` + (n.model ? `<div class="sub2">${esc(modelName(n.model))}</div>` : "")}</td>
        <td class="wide msg"><b>${esc(n.title)}</b><div class="muted" style="white-space:pre-wrap;">${esc(n.body)}</div>${langs}</td>
        <td class="nw">${status}</td>
        <td class="muted nw">${relT(n.created_ms)}<div class="sub2">by ${esc(n.created_by)}</div></td>
        <td class="nw">${isLive ? esc(fmtDay(n.expires_ms)) : '<span class="pill mute">Ended</span>'}</td><td></td>`;
      const b = el("button", { type: "button", textContent: "Delete", className: "danger" });
      b.onclick = async () => {
        if (!(await ask("Delete this message?", `“${n.title}”\n\nVehicles stop showing it, and its status is removed.`, "Delete", true))) return;
        try { await api("/api/notice/delete", { method: "POST", body: { id: n.id } }); flash("Message deleted"); loadNotices(); } catch (e) { flash(e.message, "err"); }
      };
      tr.lastElementChild.appendChild(b); t.appendChild(tr);
    }
    putTable(box, t);
  } catch (e) { if (ME) failed(box, e, loadNotices); }
}
async function sendBroadcast() {
  const texts = nRead(document, "nt"); if (!texts) return;
  const have = Object.keys(texts);
  const some = $("#nt-some").checked;      // the choice stays as it is after sending; the question below always names who gets it
  const models = some ? $$(".nt-model:checked").map((x) => x.value) : null;
  if (some && !models.length) { flash("Tick at least one model, or choose All vehicles", "err"); return; }
  const to = some ? `ONLY vehicles of these models:\n${models.map(modelName).join(", ")}` : "EVERY vehicle that uses the store";
  if (!(await ask("Send this message?", `To ${to}\n\n“${texts[have[0]].title}”\nLanguages: ${have.map((l) => l.toUpperCase()).join(", ")}`, some ? "Send to these models" : "Send to all vehicles"))) return;
  const btn = $("#nt-send"); btn.disabled = true;
  try {
    await api("/api/notice/send", { method: "POST", body: { texts, days: $("#nt-days").value, ...(some ? { models } : {}) } });
    nFill(document, "nt", null); $("#nt-ready").value = ""; flash(some ? `Sent to ${models.length} model(s)` : "Sent to all vehicles"); loadNotices();
  } catch (e) { flash(e.message, "err"); }
  finally { btn.disabled = false; }
}

// =====================================================================
// APPS — upload, list, edit
// =====================================================================
function vehicleCheckboxes(containerSel, selected = []) {
  const box = $(containerSel); box.innerHTML = "";
  for (const v of DATA.vehicles.vehicles || []) {
    const lbl = el("label");
    lbl.innerHTML = `<input type="checkbox" value="${esc(v.id)}" ${selected.includes(v.id) ? "checked" : ""}/> ${esc(v.name)} <span class="muted">(${esc(v.id)})</span>`;
    box.appendChild(lbl);
  }
}
function slugify(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-+/g, "-"); }
function titleCase(s) { return String(s || "").split(/[-_.\s]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" "); }

function renderUploadForm() {
  const cat = $("#up-cat"), keep = cat.value; cat.innerHTML = "";
  for (const c of DATA.categories.categories || []) cat.appendChild(el("option", { value: c.id, textContent: c.name }));
  if (keep) cat.value = keep;
  const ticked = $$("#up-vehchecks input:checked").map((x) => x.value);
  vehicleCheckboxes("#up-vehchecks", ticked);
  upScope();
}
const upScope = () => { $("#up-vehchecks").style.opacity = $("#up-all").checked ? ".45" : "1"; };

async function onApkChosen(file) {
  if (!file) return;
  const det = $("#up-detected");
  $("#up-drop").querySelector(".dz-main").textContent = file.name;
  det.classList.remove("hidden"); det.style.background = ""; det.innerHTML = '<span class="spin"></span>Reading the APK…';
  $("#up-hint").textContent = "Reading APK…";
  try {
    const info = await window.TamApk.parseApk(file);
    const pkg = info.packageName || "";
    const existing = (DATA.apps.apps || []).find((a) => a.packageName && a.packageName === pkg);
    $("#up-pkg").value = pkg;
    $("#up-vname").value = info.versionName || "";
    $("#up-vcode").value = info.versionCode || "";
    $("#up-newid").value = existing ? existing.id : (slugify(pkg) || slugify(file.name.replace(/\.apk$/i, "")));
    if (!$("#up-name").value) $("#up-name").value = existing ? existing.name : titleCase(pkg.split(".").slice(-1)[0] || file.name.replace(/\.apk$/i, ""));
    if (existing && existing.category) $("#up-cat").value = existing.category;
    det.innerHTML = `<div class="d-title">✓ ${existing ? "Updating " + esc(existing.name) : "New app detected"}</div>
      <div class="d-row">Package <code>${esc(pkg || "—")}</code> · version <code>${esc(info.versionName || "—")}</code> (code ${esc(info.versionCode ?? "—")}) · ${(file.size / 1048576).toFixed(1)} MB</div>`;
    $("#up-submit").disabled = false;
    $("#up-hint").textContent = existing ? "Updates an existing app." : "Creates a new app.";
  } catch (err) {
    det.style.background = "var(--no-weak)";
    det.innerHTML = `<div class="d-title" style="color:var(--no)">Couldn't read the APK automatically</div>
      <div class="d-row">${esc(err.message)}. Open <b>Advanced</b> to fill the details manually, then upload.</div>`;
    $("#up-submit").disabled = false;
    $("#up-hint").textContent = "Fill details in Advanced, then upload.";
  }
}

async function doUpload() {
  const file = $("#up-file").files[0];
  const appId = $("#up-newid").value.trim() || slugify($("#up-pkg").value.trim());
  if (!file) return flash("Choose an APK file", "err");
  if (!appId) return flash("Could not determine the app id — set one in Advanced", "err");

  const allV = $("#up-all").checked;
  const chosen = $$("#up-vehchecks input:checked").map((x) => x.value);
  if (!allV && chosen.length === 0) return flash("Pick at least one model, or choose All", "err");
  const relCompat = allV ? {} : { vehicles: chosen };
  const appCompat = allV ? { allVehicles: true, vehicles: [], require: {} } : { allVehicles: false, vehicles: chosen, require: {} };
  const variant = $("#up-variant").value.trim() || "universal";

  const fd = new FormData();
  fd.set("apk", file);
  fd.set("appId", appId);
  fd.set("name", $("#up-name").value.trim());
  fd.set("packageName", $("#up-pkg").value.trim());
  fd.set("category", $("#up-cat").value || "tools");
  fd.set("variant", variant);
  fd.set("versionName", $("#up-vname").value.trim() || "1.0.0");
  fd.set("versionCode", $("#up-vcode").value || "1");
  fd.set("releaseTag", $("#up-tag").value.trim() || `${variant}-${new Date().toISOString().slice(0, 7)}`);
  if ($("#up-minos").value) fd.set("minAndroidVersion", $("#up-minos").value);
  fd.set("changelog", $("#up-changelog").value.trim());
  fd.set("compatibility", JSON.stringify(relCompat));
  fd.set("appCompatibility", JSON.stringify(appCompat));
  const isPrivate = $("#up-private").checked;
  let privCode = $("#up-code").value.replace(/\D/g, "");
  if (isPrivate && !privCode) privCode = String(Math.floor(100000 + Math.random() * 900000));
  fd.set("private", isPrivate ? "true" : "false");
  fd.set("code", privCode);

  const btn = $("#up-submit"); btn.disabled = true; btn.textContent = "Uploading…";
  $("#up-result").innerHTML = `<div class="notice ok"><span class="spin"></span>Uploading ${esc(file.name)} (${(file.size / 1048576).toFixed(1)} MB)…</div>`;
  try {
    const r = await api("/api/upload", { method: "POST", form: fd });
    const codeLine = isPrivate ? `<div style="margin-top:6px;">Private — install code: <b class="codecell" style="font-size:20px;">${esc(privCode)}</b></div>` : "";
    $("#up-result").innerHTML = `<div class="notice ok">✓ Uploaded. SHA-256 ${esc(r.sha256.slice(0, 16))}… · ${(r.sizeBytes / 1048576).toFixed(1)} MB${codeLine}<div><a href="${esc(r.apkUrl)}" target="_blank" rel="noopener">${esc(r.apkUrl)}</a></div></div>`;
    await reloadData();
  } catch (e) {
    $("#up-result").innerHTML = `<div class="notice err">✗ ${esc(e.message)}</div>`;
  } finally { btn.disabled = false; btn.textContent = "Upload"; }
}

function renderApps() {
  const box = $("#apps-list"); if (!box) return;
  const all = DATA.apps.apps || [], models = DATA.vehicles.vehicles || [];
  const q = ($("#apps-find").value || "").trim().toLowerCase();
  const rows = all.filter((a) => !q || `${a.name} ${a.id} ${a.packageName || ""}`.toLowerCase().includes(q));
  $("#apps-count").textContent = q ? `${rows.length} of ${all.length} app(s)` : `${all.length} app(s)`;
  if (!all.length) return empty(box, "No apps yet", "Press Upload APK to add the first one.");
  if (!rows.length) return empty(box, "No app matches", "Try another search.");
  const t = el("table");
  t.innerHTML = `<tr><th>App</th><th>Status</th><th>Opens on</th><th>Releases</th><th></th></tr>`;
  for (const app of rows) {
    const n = models.filter((v) => isAppCompatible(app, v)).length;
    const rels = app.releases || [];
    const last = rels.reduce((m, r) => (!m || (r.versionCode || 0) >= (m.versionCode || 0) ? r : m), null);
    const tr = el("tr"); tr.dataset.id = app.id;
    tr.innerHTML = `<td><b>${esc(app.name)}</b><div class="sub2">${esc(app.id)}</div></td>
      <td><span class="pill ${app.enabled ? "on" : "off"}">${app.enabled ? "Enabled" : "Disabled"}</span>${app.private ? ' <span class="pill mute" title="Hidden from the store: install only by code">🔒 Private</span>' : ""}</td>
      <td class="nw">${app.compatibility?.allVehicles ? "All models" : `${(app.compatibility?.vehicles || []).length} selected`}<div class="sub2">${n} of ${models.length} match</div></td>
      <td class="nw">${rels.length}${last && last.versionName ? `<div class="sub2">latest ${esc(last.versionName)}</div>` : ""}</td><td></td>`;
    const edit = el("button", { type: "button", textContent: "Edit" }); edit.onclick = () => editApp(app.id);
    tr.lastElementChild.appendChild(edit);
    t.appendChild(tr);
  }
  putTable(box, t);
}

function editApp(id) {
  const app = (DATA.apps.apps || []).find((a) => a.id === id);
  const row = document.querySelector(`#apps-list tr[data-id="${CSS.escape(id)}"]`);
  if (!app || !row) return;
  const c = app.compatibility ||= {}; c.vehicles ||= []; c.require ||= {};
  const chipsets = [...new Set((DATA.vehicles.vehicles || []).map((v) => v.hardware?.chipset).filter(Boolean))];
  lpEditorRow(row, (ed) => {
    ed.innerHTML = `
      <div class="ed-title">${esc(app.name)} <span class="muted small">${esc(app.id)}</span></div>
      <label class="field"><span>App name <em>shown in the store</em></span><input id="e-name" value="${esc(app.name || "")}"/></label>
      <div class="grid2">
        <label class="field"><span>Category</span><select id="e-cat">${(DATA.categories.categories || []).map((cc) => `<option value="${esc(cc.id)}" ${app.category === cc.id ? "selected" : ""}>${esc(cc.name)}</option>`).join("")}</select></label>
        <label class="field"><span>Package name</span><input id="e-pkg" value="${esc(app.packageName || "")}"/></label>
      </div>
      <label class="row"><input type="checkbox" id="e-enabled" ${app.enabled ? "checked" : ""}/> <b>Enabled</b> <span class="muted">— shown in the store</span></label>
      <fieldset class="scope">
        <legend>Private app</legend>
        <label class="row"><input type="checkbox" id="e-private" ${app.private ? "checked" : ""}/> Hidden from the store — install only by code</label>
        <label class="field top-gap"><span>Install code <em>digits</em></span><input id="e-code" value="${esc(app.code || "")}" placeholder="digits only" inputmode="numeric" autocomplete="off"/></label>
      </fieldset>
      <fieldset class="scope">
        <legend>Opens on</legend>
        <div class="row">
          <label class="row"><input type="radio" name="e-scope" id="e-all" ${c.allVehicles ? "checked" : ""}/> All models</label>
          <label class="row"><input type="radio" name="e-scope" id="e-spec" ${!c.allVehicles ? "checked" : ""}/> Specific models</label>
        </div>
        <div class="checks top-gap" id="e-vehs">${(DATA.vehicles.vehicles || []).map((v) => `<label><input type="checkbox" class="e-veh" value="${esc(v.id)}" ${c.vehicles.includes(v.id) ? "checked" : ""}/> ${esc(v.name)}</label>`).join("")}</div>
        <div class="lbl top-gap">Requirements</div>
        <div class="muted small">Mandatory chipset(s)</div>
        <div class="checks">${chipsets.map((ch) => `<label><input type="checkbox" class="e-chip" value="${esc(ch)}" ${(c.require.chipset || []).includes(ch) ? "checked" : ""}/> ${esc(ch)}</label>`).join("") || '<span class="muted">none</span>'}</div>
        <div class="grid2 top-gap">
          <label class="field"><span>Min Android version</span><input id="e-minos" type="number" min="1" value="${esc(c.require.minAndroidVersion ?? "")}"/></label>
          <label class="field"><span>Required tags <em>comma separated</em></span><input id="e-reqtags" value="${esc((c.require.tags || []).join(", "))}"/></label>
        </div>
        <div id="e-preview"></div>
      </fieldset>
      <div class="row">
        <button type="button" class="primary" id="e-save">Save</button>
        <button type="button" id="e-toggle">${app.enabled ? "Disable" : "Enable"} app</button>
        <button type="button" id="e-close">Close</button>
        <span class="spacer"></span>
        ${isAdmin() ? `<button type="button" class="danger" id="e-del">Delete app</button>` : ""}
      </div>`;
    const preview = () => {
      const tmp = JSON.parse(JSON.stringify(app));
      tmp.enabled = $("#e-enabled").checked;
      tmp.compatibility.allVehicles = $("#e-all").checked;
      tmp.compatibility.vehicles = $$(".e-veh:checked", ed).map((x) => x.value);
      const chips = $$(".e-chip:checked", ed).map((x) => x.value);
      tmp.compatibility.require = {};
      if (chips.length) tmp.compatibility.require.chipset = chips;
      const ma = parseInt($("#e-minos").value, 10); if (!isNaN(ma)) tmp.compatibility.require.minAndroidVersion = ma;
      const tags = $("#e-reqtags").value.split(",").map((s) => s.trim()).filter(Boolean); if (tags.length) tmp.compatibility.require.tags = tags;
      $("#e-vehs").style.opacity = tmp.compatibility.allVehicles ? ".45" : "1";
      const list = (DATA.vehicles.vehicles || []).map((v) => `<span class="pill ${isAppCompatible(tmp, v) ? "on" : "mute"}" style="margin:2px;">${isAppCompatible(tmp, v) ? "✓" : "–"} ${esc(v.name)}</span>`).join(" ");
      $("#e-preview").innerHTML = `<div class="muted small">With these settings it opens on:</div>${list}`;
      return tmp;
    };
    $$("input", ed).forEach((i) => i.addEventListener("change", preview));
    $$("#e-reqtags,#e-minos", ed).forEach((i) => i.addEventListener("input", preview));
    preview();
    $("#e-close").onclick = () => ed.parentElement.remove();
    $("#e-save").onclick = async () => {
      const tmp = preview();
      try {
        await api("/api/apps", { method: "POST", body: {
          id: app.id,
          name: $("#e-name").value.trim() || app.name,
          category: $("#e-cat").value,
          packageName: $("#e-pkg").value.trim(),
          private: $("#e-private").checked,
          code: $("#e-code").value.replace(/\D/g, ""),
          enabled: tmp.enabled, compatibility: tmp.compatibility,
        } });
        flash("Saved " + app.id); await reloadData(); editApp(app.id);
      } catch (e) { flash(e.message, "err"); }
    };
    $("#e-toggle").onclick = async () => {
      try { await api("/api/apps", { method: "POST", body: { id: app.id, enabled: !app.enabled } }); flash(app.enabled ? "App disabled" : "App enabled"); await reloadData(); editApp(app.id); }
      catch (e) { flash(e.message, "err"); }
    };
    if ($("#e-del")) $("#e-del").onclick = async () => {
      if (!(await ask(`Delete ${app.name}?`, `This removes ${app.id} from the store's app list. Its APK files on Releases stay.`, "Delete app", true))) return;
      try { await api("/api/apps/" + encodeURIComponent(app.id), { method: "DELETE" }); flash("App deleted"); await reloadData(); }
      catch (e) { flash(e.message, "err"); }
    };
  });
}

// =====================================================================
// MODELS — the vehicle catalog, and (admin) how each model installs
// =====================================================================
function renderVehicles() {
  const box = $("#veh-list"); if (!box) return;
  const list = DATA.vehicles.vehicles || [];
  if (!list.length) return empty(box, "No models yet", "Press Add a model.");
  const t = el("table");
  t.innerHTML = `<tr><th>Model</th><th>Brand</th><th>Android</th><th>Chipset</th><th>Tags</th><th></th></tr>`;
  for (const v of list) {
    const tr = el("tr");
    tr.innerHTML = `<td><b>${esc(v.name)}</b><div class="sub2">${esc(v.id)}</div></td>
      <td>${esc(v.brand)}</td><td>${esc(v.androidVersion)}</td><td>${esc(v.hardware?.chipset || "")}</td>
      <td class="muted small">${esc((v.tags || []).join(", "))}</td><td></td>`;
    const td = tr.lastElementChild;
    const e = el("button", { type: "button", textContent: "Edit" }); e.onclick = () => fillVehicle(v); td.appendChild(e);
    if (isAdmin()) { const d = el("button", { type: "button", textContent: "Delete", className: "danger" }); d.onclick = () => delVehicle(v); td.appendChild(d); }
    t.appendChild(tr);
  }
  putTable(box, t);
}
function fillVehicle(v) {                 // v = a model to edit, or null for a new one
  $("#v-id").value = v ? v.id : ""; $("#v-name").value = v ? v.name || "" : ""; $("#v-brand").value = v ? v.brand || "" : "";
  $("#v-model").value = v ? v.model || "" : ""; $("#v-os").value = v ? v.androidVersion || "" : ""; $("#v-chip").value = v ? v.hardware?.chipset || "" : "";
  $("#v-tags").value = v ? (v.tags || []).join(", ") : "";
  $("#v-card-title").textContent = v ? `Edit ${v.name}` : "Add a model";
  $("#v-card").classList.remove("hidden");
  $("#v-card").scrollIntoView({ block: "start", behavior: "smooth" });
  (v ? $("#v-name") : $("#v-id")).focus({ preventScroll: true });
}
async function saveVehicle() {
  const id = $("#v-id").value.trim();
  if (!id || !$("#v-name").value.trim()) return flash("Model id and name are required", "err");
  const v = {
    id, name: $("#v-name").value.trim(), brand: $("#v-brand").value.trim(), model: $("#v-model").value.trim(),
    androidVersion: parseInt($("#v-os").value, 10) || 10,
    hardware: { chipset: $("#v-chip").value.trim() || "unknown" },
    tags: $("#v-tags").value.split(",").map((s) => s.trim()).filter(Boolean),
  };
  try { await api("/api/vehicles", { method: "POST", body: v }); flash("Saved model " + id); $("#v-card").classList.add("hidden"); await reloadData(); }
  catch (e) { flash(e.message, "err"); }
}
async function delVehicle(v) {
  if (!(await ask(`Delete the model ${v.name}?`, `${v.id}\n\nApps that were set to open on it no longer match it.`, "Delete model", true))) return;
  try { await api("/api/vehicles/" + encodeURIComponent(v.id), { method: "DELETE" }); flash("Model deleted"); await reloadData(); }
  catch (e) { flash(e.message, "err"); }
}

// ---- install methods (admin): kept in the platform database, never in the repository ----
async function loadInstallMethods() {
  const box = $("#im-json"); if (!box) return;
  try {
    const r = await api("/api/install-methods");
    box.value = JSON.stringify(r.config || {}, null, 2);
    $("#im-state").innerHTML = r.source === "platform"
      ? `Saved in the platform database${r.updated_by ? " by <b>" + esc(r.updated_by) + "</b>" : ""}${r.updated_ms ? " · " + esc(fmtTime(r.updated_ms)) : ""}.`
      : r.source === "repo" ? '<span style="color:var(--no);font-weight:600;">Not saved here yet</span> — this is the old file from the public repository. Press Save to move it into the platform database.'
      : '<span style="color:var(--no);font-weight:600;">Nothing saved and the old file is unreadable</span> — installs use plain defaults and no factory code is given.';
    checkInstallJson();
  } catch (e) { if (ME) $("#im-state").textContent = e.message; }
}
// Says, while typing, whether the text is valid JSON. Names models only, never a command.
function checkInstallJson() {
  const box = $("#im-check"); let cfg;
  try { cfg = JSON.parse($("#im-json").value); } catch (e) { box.className = "small bad"; box.textContent = "Not valid JSON yet: " + e.message; return null; }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) { box.className = "small bad"; box.textContent = "This must be a JSON object: { … }"; return null; }
  box.className = "small ok";
  box.textContent = `Valid JSON · ${Object.keys(cfg.vehicles || {}).length} model(s) with their own method · factory code for: ${(cfg.factoryCodeVehicles || []).join(", ") || "none"}`;
  return cfg;
}
async function saveInstallMethods() {
  const config = checkInstallJson();
  if (!config) { flash("Fix the JSON first: " + $("#im-check").textContent, "err"); return; }
  const steps = Object.entries(config.vehicles || {}).filter(([, r]) => r && r.installer === "steps").map(([id]) => id);
  if (!(await ask("Save the install methods?", `Models that need the factory code: ${(config.factoryCodeVehicles || []).join(", ") || "none"}\nModels that run commands on the car: ${steps.join(", ") || "none"}\n\nCars use the new methods from their next install.`, "Save"))) return;
  try { await api("/api/install-methods", { method: "POST", body: { config } }); flash("Install methods saved"); loadInstallMethods(); }
  catch (e) { flash(e.message, "err"); }
}

// =====================================================================
// ACTIVATION CODES (distributors) — services from the licensing account
// =====================================================================
let STORE_PRODUCTS = [];
// Group services by VEHICLE (first match wins — specific models first), with a
// General apps bucket for anything not tied to a vehicle.
const SVC_CATS = [
  { id: "netax",   title: "NETA X",       ic: "🚙", re: /neta[\s-]*x\b|netax/i },
  { id: "netau",   title: "NETA U",       ic: "🚗", re: /neta[\s-]*u\b|\bu\s?22\b/i },
  { id: "netav",   title: "NETA V",       ic: "🚐", re: /neta[\s-]*v\b/i },
  { id: "y2023",   title: "Neta 2023",    ic: "🗓️", re: /\b2023\b/ },
  { id: "y2021",   title: "2021 models",  ic: "🗓️", re: /\b2021\b/ },
  { id: "general", title: "General apps", ic: "📱", re: /.*/ },
];
const SVC_CAT_ORDER = ["netax", "netau", "netav", "y2023", "y2021", "general"];
function catOf(p) { const s = `${p.name || ""} ${p.key || ""}`; for (const c of SVC_CATS) if (c.re.test(s)) return c.id; return "general"; }

async function loadStoreProducts() {
  const box = $("#code-svcs"); if (!box) return;
  try {
    const r = await api("/api/store-products");
    STORE_PRODUCTS = r.products || [];
  } catch (e) { box.innerHTML = `<span class="muted">Couldn't load services.</span>`; return; }
  renderCodeServices();
  updateCodeTotal();
}
function renderCodeServices() {
  const box = $("#code-svcs"); if (!box) return;
  if (STORE_PRODUCTS.length === 0) { box.innerHTML = `<span class="muted">No services available.</span>`; return; }
  const groups = {}; for (const p of STORE_PRODUCTS) (groups[catOf(p)] ||= []).push(p);
  box.innerHTML = "";
  for (const id of SVC_CAT_ORDER) {
    const items = groups[id]; if (!items || !items.length) continue;
    items.sort((a, b) => (a.name || a.key).localeCompare(b.name || b.key));
    const cat = SVC_CATS.find((c) => c.id === id);
    const sec = el("div", { className: "svc-cat collapsed" });   // start collapsed; click a header to expand
    sec.dataset.cat = id;
    const hd = el("div", { className: "svc-cat-hd" });
    hd.innerHTML = `<span class="ic">${cat.ic}</span><span>${esc(cat.title)}</span><span class="cnt">${items.length}</span><span class="chev">▾</span>`;
    hd.onclick = () => sec.classList.toggle("collapsed");
    const body = el("div", { className: "svc-cat-body" });
    for (const p of items) {
      const cost = Number(p.cost) || 0;
      const lbl = el("label", { className: "svc-item" });
      lbl.dataset.name = `${(p.name || "")} ${(p.key || "")}`.toLowerCase();
      lbl.innerHTML = `<input type="checkbox" class="code-svc" value="${esc(p.key)}" data-cost="${cost}"/>` +
        `<span class="ic">${cat.ic}</span><span class="nm">${esc(p.name)}</span><span class="ct">${cost} tok</span>`;
      const cb = lbl.querySelector("input");
      cb.addEventListener("change", () => { lbl.classList.toggle("sel", cb.checked); updateCodeTotal(); });
      body.appendChild(lbl);
    }
    sec.append(hd, body); box.appendChild(sec);
  }
}
function filterCodeServices(q) {
  const term = String(q || "").trim().toLowerCase();
  $$("#code-svcs .svc-cat").forEach((sec) => {
    let shown = 0;
    $$(".svc-item", sec).forEach((it) => {
      const hit = !term || (it.dataset.name || "").includes(term);
      it.style.display = hit ? "" : "none"; if (hit) shown++;
    });
    sec.style.display = shown ? "" : "none";
    if (term) sec.classList.remove("collapsed");
  });
}
function updateCodeTotal() {
  const picked = $$(".code-svc:checked");
  const hint = $("#code-total");
  $("#code-selcount").textContent = picked.length ? `${picked.length} selected` : "";
  if (picked.length === 0) {
    const ts = STORE_PRODUCTS.find((p) => p.key === "tam-store");
    hint.textContent = `Plain store unlock${ts ? " · " + (Number(ts.cost) || 0) + " tok" : ""}`;
  } else {
    const total = picked.reduce((s, c) => s + (Number(c.dataset.cost) || 0), 0);
    hint.textContent = `${picked.length} service(s) · ${total} tok on activation`;
  }
}
async function generateCode() {
  const btn = $("#code-gen"), out = $("#code-out");
  const vin = $("#code-vin").value.trim();
  const products = $$(".code-svc:checked").map((c) => c.value);
  btn.disabled = true; btn.textContent = "Generating…";
  try {
    const r = await api("/api/store-code/create", { method: "POST", body: { vin, products } });
    let when = "";
    if (r.expires_at) { const d = new Date(String(r.expires_at).replace(" ", "T") + "Z"); when = fmtTime(d.getTime()); }
    const svcList = (r.services || []).map((s) => `${esc(s.name)} (${esc(s.cost)})`).join(", ");
    out.innerHTML = `<div class="mint-out has"><div class="newcode">
      <div class="nc-kind">Activation code · one use · expires ${esc(when || "in 24 h")}</div>
      <button type="button" class="nc-code" title="Click to copy">${esc(fmtCode(r.code))}</button>
      <button type="button" class="primary big" id="code-copy">Copy code</button>
      <div class="nc-meta"><p>${r.vin ? 'VIN <span class="vin">' + esc(r.vin) + "</span> · " : ""}Services: ${svcList || "—"} · <b>${esc(r.total)} tokens</b> on activation</p></div>
    </div></div>`;
    const cp = $("#code-copy"); copyOn(cp, r.code, "Copy code");
    out.querySelector(".nc-code").onclick = () => cp.click();
    loadCodes(true);
  } catch (e) {
    out.innerHTML = `<div class="notice err">${esc(e.message)}</div>`;
  } finally { btn.disabled = false; btn.textContent = "Generate activation code"; }
}

// =====================================================================
// DISTRIBUTORS (admin) — who may create long codes
// =====================================================================
async function loadLongGrants() {
  const box = $("#lg-list"); if (!box) return;
  if (!box.firstChild) loading(box);
  try {
    const r = await api("/api/pass/grants");
    const sel = $("#lg-days"), keep = sel.value;
    sel.innerHTML = (r.days || []).map((d) => `<option value="${d}">up to ${d} days</option>`).join("");
    if (keep) sel.value = keep;
    if (!r.grants.length) return empty(box, "No distributor may create long codes yet", "Add one above.");
    const t = el("table");
    t.innerHTML = `<tr><th>Distributor</th><th>Longest</th><th>Used / quota</th><th>Allowed by</th><th></th></tr>`;
    for (const g of r.grants) {
      const tr = el("tr");
      tr.innerHTML = `<td><b>${esc(g.username)}</b></td><td>${esc(g.max_days)} days</td>
        <td>${esc(g.used)} / ${esc(g.quota)}<span class="quota"><i style="width:${Math.min(100, g.quota ? (g.used / g.quota) * 100 : 0)}%"></i></span></td>
        <td class="muted">${esc(g.granted_by)}</td><td></td>`;
      const ed = el("button", { type: "button", textContent: "Change" });
      ed.onclick = () => { $("#lg-user").value = g.username; $("#lg-days").value = String(g.max_days); $("#lg-quota").value = g.quota; $("#lg-quota").focus(); };
      const b = el("button", { type: "button", textContent: "Remove", className: "danger" });
      b.onclick = async () => {
        if (!(await ask(`Stop ${g.username} from creating long codes?`, "Passes that are already active keep working until you disable them in Vehicles.", "Remove", true))) return;
        try { await api("/api/pass/grants", { method: "POST", body: { username: g.username, quota: 0 } }); flash("Removed"); loadLongGrants(); } catch (e) { flash(e.message, "err"); }
      };
      tr.lastElementChild.append(ed, b); t.appendChild(tr);
    }
    putTable(box, t);
  } catch (e) { if (ME) failed(box, e, loadLongGrants); }
}
async function saveLongGrant() {
  const username = ($("#lg-user").value || "").trim();
  if (!username) { flash("Enter the distributor's username", "err"); $("#lg-user").focus(); return; }
  const quota = parseInt($("#lg-quota").value, 10) || 0;
  if (quota <= 0) { flash("Quota must be 1 or more. To stop a distributor, press Remove on their row.", "err"); $("#lg-quota").focus(); return; }
  try {
    await api("/api/pass/grants", { method: "POST", body: { username, max_days: parseInt($("#lg-days").value, 10), quota } });
    $("#lg-user").value = ""; flash(`Saved: ${username} may create long codes`); loadLongGrants();
  } catch (e) { flash(e.message, "err"); }
}

// =====================================================================
// AUDIT (admin)
// =====================================================================
let AUDIT = null;
function auditDetail(d) {
  if (!d) return "";
  try { const o = JSON.parse(d); if (o && typeof o === "object") return Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(" · "); } catch { /* plain text */ }
  return String(d);
}
function paintAudit() {
  const box = $("#audit-list"); if (!AUDIT) return;
  const q = ($("#audit-find").value || "").trim().toLowerCase();
  const rows = AUDIT.filter((a) => !q || `${a.actor} ${a.action} ${a.target || ""} ${a.detail || ""}`.toLowerCase().includes(q));
  if (!AUDIT.length) return empty(box, "Nothing logged yet");
  if (!rows.length) return empty(box, "Nothing matches", "Try another search.");
  const t = el("table");
  t.innerHTML = `<tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Detail</th></tr>`;
  for (const a of rows) {
    const tr = el("tr");
    tr.innerHTML = `<td class="muted" style="white-space:nowrap;">${esc(fmtTime(a.created_at * 1000))}</td>
      <td>${esc(a.actor)}</td><td><code>${esc(a.action)}</code></td><td>${esc(a.target || "")}</td>
      <td class="muted small wide" style="word-break:break-word;">${esc(auditDetail(a.detail))}</td>`;
    t.appendChild(tr);
  }
  putTable(box, t);
}
async function renderAudit() {
  const box = $("#audit-list"); if (!box) return;
  if (!AUDIT) loading(box);
  try { AUDIT = (await api("/api/audit")).audit || []; paintAudit(); }
  catch (e) { if (ME) failed(box, e, renderAudit); }
}

// =====================================================================
// wiring
// =====================================================================
$("#loginForm").addEventListener("submit", (e) => { e.preventDefault(); doLogin(); });
$("#logoutBtn").onclick = doLogout;
$$("#nav [role=tab]").forEach((b) => { b.onclick = () => showPane(b.dataset.tab); });
window.addEventListener("hashchange", () => { const h = location.hash.slice(1); if (ME && h && h !== PANE) showPane(h); });
// Back on the page after a while: see straight away which codes were used meanwhile.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && ME && PANE === "codes" && Date.now() - CODES_AT > 30000 && !document.querySelector("#nc-known .known-form:not(.hidden)")) loadCodes(true);
});

$("#nc-vin").addEventListener("input", () => updateVinUi());
$("#nc-vin").addEventListener("blur", () => updateVinUi(true));
$("#nc-vin").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); createCode(); } });
$("#nc-create").onclick = createCode;
refreshOn($("#cl-refresh"), () => loadCodes(true));
$("#cl-find").oninput = renderCodeList;

refreshOn($("#lp-refresh"), loadCars);
$("#vh-find").oninput = renderCars;

$("#nt-langs").innerHTML = nLangFields("nt") + N_HINT;
$("#nt-ready-box").innerHTML = nReadySelect("nt-ready");
$("#nt-ready").onchange = () => nFill(document, "nt", $("#nt-ready").value ? N_READY[$("#nt-ready").value] : null);
$("#nt-send").onclick = sendBroadcast;
$("#nt-all").onchange = noticeScope; $("#nt-some").onchange = noticeScope;
refreshOn($("#nt-refresh"), loadNotices);

$("#up-open").onclick = () => { $("#up-card").classList.remove("hidden"); $("#up-card").scrollIntoView({ block: "start", behavior: "smooth" }); };
$("#up-close").onclick = () => $("#up-card").classList.add("hidden");
$("#up-submit").onclick = doUpload;
$("#up-all").onchange = upScope; $("#up-spec").onchange = upScope;
$("#up-file").onchange = (e) => onApkChosen(e.target.files[0]);
{ // drag and drop onto the dropzone
  const dz = $("#up-drop");
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault(); dz.classList.remove("drag");
    const f = e.dataTransfer.files[0];
    if (f) { $("#up-file").files = e.dataTransfer.files; onApkChosen(f); }
  });
}
$("#apps-find").oninput = renderApps;

$("#v-new").onclick = () => fillVehicle(null);
$("#v-cancel").onclick = () => $("#v-card").classList.add("hidden");
$("#v-save").onclick = saveVehicle;
$("#im-save").onclick = saveInstallMethods; $("#im-reload").onclick = loadInstallMethods;
$("#im-json").addEventListener("input", checkInstallJson);

$("#code-gen").onclick = generateCode;
$("#code-search").oninput = () => filterCodeServices($("#code-search").value);
$("#code-clear-sel").onclick = () => { $$(".code-svc:checked").forEach((c) => { c.checked = false; c.closest(".svc-item")?.classList.remove("sel"); }); updateCodeTotal(); };

$("#lg-save").onclick = saveLongGrant;
refreshOn($("#audit-refresh"), renderAudit);
$("#audit-find").oninput = paintAudit;

// restore the session if there is one; otherwise show the sign-in form
(async () => {
  try {
    const me = await api("/api/me");
    if (me.authenticated) { ME = { username: me.username, role: me.role, csrf: me.csrf }; await enterApp(); return; }
  } catch { /* fall through to the sign-in form */ }
  if (!ME) showLogin();
})();
