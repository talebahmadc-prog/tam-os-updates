// TAM OS Store admin — frontend logic.
"use strict";
const $ = (s) => document.querySelector(s);
const el = (t, p = {}) => Object.assign(document.createElement(t), p);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));

let ME = null;         // { username, role, csrf }
let DATA = { apps: { apps: [] }, vehicles: { vehicles: [] }, categories: { categories: [] } };
let SELECTED_APP = null;

// ---- API helper ----
async function api(path, { method = "GET", body, form } = {}) {
  const headers = {};
  if (ME && method !== "GET") headers["x-csrf-token"] = ME.csrf;
  let payload;
  if (form) { payload = form; }
  else if (body !== undefined) { headers["content-type"] = "application/json"; payload = JSON.stringify(body); }
  const r = await fetch(path, { method, headers, body: payload, credentials: "same-origin" });
  const text = await r.text();
  let j; try { j = text ? JSON.parse(text) : {}; } catch { j = { error: text }; }
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

function flash(message, kind = "ok") {
  const m = $("#msg");
  m.innerHTML = `<div class="notice ${kind}">${esc(message)}</div>`;
  setTimeout(() => { if (m.firstChild) m.innerHTML = ""; }, 6000);
}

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

// ---- auth ----
async function doLogin() {
  const username = $("#u").value.trim(), password = $("#p").value;
  $("#loginErr").classList.add("hidden");
  try {
    const r = await api("/api/login", { method: "POST", body: { username, password } });
    ME = { username: r.username, role: r.role, csrf: r.csrf };
    await enterApp();
  } catch (e) {
    $("#loginErr").textContent = e.message; $("#loginErr").classList.remove("hidden");
  }
}
async function doLogout() { try { await api("/api/logout", { method: "POST" }); } catch {} ME = null; location.reload(); }

async function enterApp() {
  $("#login").classList.add("hidden");
  $("#app").classList.remove("hidden");
  $("#whoami").textContent = `${ME.username} · ${ME.role}`;
  document.querySelectorAll(".admin-only").forEach((e) => e.classList.toggle("hidden", ME.role !== "admin"));
  document.querySelectorAll(".uploader-only").forEach((e) => e.classList.toggle("hidden", ME.role !== "uploader"));
  if (ME.role === "uploader") loadStoreProducts();
  await reloadData();
}

async function reloadData() {
  try {
    DATA = await api("/api/data");
    $("#repoLine").textContent = "";
    renderUploadForm(); renderApps(); renderVehicles();
    if (ME.role === "admin") { renderAudit(); }
  } catch (e) { flash("Failed to load data: " + e.message, "err"); }
}

// ---- tabs ----
document.querySelectorAll("[role=tab]").forEach((b) => b.onclick = () => {
  document.querySelectorAll("[role=tab]").forEach((x) => x.setAttribute("aria-selected", x === b));
  document.querySelectorAll("[data-pane]").forEach((p) => p.classList.toggle("hidden", p.dataset.pane !== b.dataset.tab));
  if (b.dataset.tab === "mycodes") loadMyCodes();
  if (b.dataset.tab === "longpass") loadLongPasses();
});

// ---- MY CODES (a distributor's own activation + factory codes, with status) ----
async function loadMyCodes() {
  const box = $("#mc-list"); if (!box) return;
  box.innerHTML = `<span class="muted">Loading…</span>`;
  try {
    const r = await api("/api/my-codes");
    const all = [...(r.activation || []), ...(r.factory || [])].sort((a, b) => (b.created_ms || 0) - (a.created_ms || 0));
    const cnt = $("#mc-count"); if (cnt) cnt.textContent = all.length ? `${all.length} code(s)` : "";
    if (!all.length) { box.innerHTML = `<span class="muted">You haven't generated any codes yet.</span>`; return; }
    const nowMs = Date.now();
    const fmt = (ms) => ms ? new Date(ms).toLocaleString() : "—";
    const t = el("table");
    t.innerHTML = `<tr><th>Type</th><th>Code</th><th>Vehicle</th><th>Created</th><th>Expires</th><th>Used</th><th>Status</th></tr>`;
    for (const c of all) {
      const used = !!c.used_ms;
      const expired = !used && c.expires_ms && c.expires_ms < nowMs;
      const status = used ? `<span class="pill off">Used</span>`
        : (expired ? `<span class="pill off">Expired</span>` : `<span class="pill on">Active</span>`);
      const tr = el("tr");
      tr.innerHTML = `<td>${c.type === "factory" ? "🔑 Factory" : "🎫 Activation"}</td>
        <td style="font-variant-numeric:tabular-nums;font-weight:600;">${esc(String(c.code))}</td>
        <td class="muted">${esc(c.vin || "any")}</td>
        <td class="muted" style="font-size:12px;">${fmt(c.created_ms)}</td>
        <td class="muted" style="font-size:12px;">${fmt(c.expires_ms)}</td>
        <td class="muted" style="font-size:12px;">${used ? fmt(c.used_ms) : "—"}</td>
        <td>${status}</td>`;
      t.appendChild(tr);
    }
    box.innerHTML = ""; box.appendChild(t);
  } catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}

// ---- UPLOAD ----
function vehicleCheckboxes(containerSel, selected = []) {
  const box = $(containerSel); box.innerHTML = "";
  for (const v of DATA.vehicles.vehicles || []) {
    const id = `${containerSel}-${v.id}`.replace(/[^a-z0-9-]/gi, "");
    const lbl = el("label");
    lbl.innerHTML = `<input type="checkbox" value="${esc(v.id)}" ${selected.includes(v.id) ? "checked" : ""}/> ${esc(v.name)} <span class="muted">(${esc(v.id)})</span>`;
    box.appendChild(lbl);
  }
}
function slugify(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").replace(/-+/g, "-"); }
function titleCase(s) { return String(s || "").split(/[-_.\s]/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" "); }

function renderUploadForm() {
  const cat = $("#up-cat"); cat.innerHTML = "";
  for (const c of DATA.categories.categories || []) cat.appendChild(el("option", { value: c.id, textContent: c.name }));
  vehicleCheckboxes("#up-vehchecks");
  const toggleSpec = () => $("#up-vehchecks").style.opacity = $("#up-all").checked ? ".45" : "1";
  $("#up-all").onchange = toggleSpec; $("#up-spec").onchange = toggleSpec; toggleSpec();
  $("#up-file").onchange = (e) => onApkChosen(e.target.files[0]);
  // drag & drop onto the dropzone
  const dz = $("#up-drop");
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("drag"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault(); dz.classList.remove("drag");
    const f = e.dataTransfer.files[0];
    if (f) { $("#up-file").files = e.dataTransfer.files; onApkChosen(f); }
  });
}

async function onApkChosen(file) {
  if (!file) return;
  const det = $("#up-detected");
  $("#up-drop").querySelector(".dz-main").textContent = file.name;
  det.classList.remove("hidden"); det.style.background = ""; det.innerHTML = "Reading the APK…";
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
  const chosen = [...document.querySelectorAll("#up-vehchecks input:checked")].map((x) => x.value);
  if (!allV && chosen.length === 0) return flash("Pick at least one vehicle, or choose All", "err");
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
  $("#up-result").innerHTML = `<div class="notice ok">Uploading ${esc(file.name)} (${(file.size / 1048576).toFixed(1)} MB)…</div>`;
  try {
    const r = await api("/api/upload", { method: "POST", form: fd });
    const codeLine = isPrivate ? `<div style="margin-top:6px;font-size:14px;">Private — install code: <b style="font-size:20px;letter-spacing:2px;">${esc(privCode)}</b></div>` : "";
    $("#up-result").innerHTML = `<div class="notice ok">✓ Uploaded. SHA-256 ${r.sha256.slice(0, 16)}… · ${(r.sizeBytes / 1048576).toFixed(1)} MB${codeLine}<br><a href="${esc(r.apkUrl)}" target="_blank">${esc(r.apkUrl)}</a></div>`;
    await reloadData();
  } catch (e) {
    $("#up-result").innerHTML = `<div class="notice err">✗ ${esc(e.message)}</div>`;
  } finally { btn.disabled = false; btn.textContent = "Upload"; }
}

// ---- APPS ----
function renderApps() {
  const box = $("#apps-list"); box.innerHTML = "";
  const t = el("table");
  t.innerHTML = `<tr><th>App</th><th>Status</th><th>Opens on</th><th>Releases</th><th></th></tr>`;
  for (const app of DATA.apps.apps || []) {
    const n = (DATA.vehicles.vehicles || []).filter((v) => isAppCompatible(app, v)).length;
    const tr = el("tr");
    tr.innerHTML = `<td><b>${esc(app.name)}</b><br><span class="muted">${esc(app.id)}</span></td>
      <td><span class="pill ${app.enabled?'on':'off'}">${app.enabled?'enabled':'disabled'}</span></td>
      <td>${app.compatibility?.allVehicles ? "all vehicles" : `${(app.compatibility?.vehicles||[]).length} selected`} · ${n} match</td>
      <td>${(app.releases||[]).length}</td>`;
    const td = el("td");
    const edit = el("button", { textContent: "Edit" }); edit.onclick = () => editApp(app.id);
    td.appendChild(edit);
    tr.appendChild(td);
    t.appendChild(tr);
  }
  box.appendChild(t);
}

function editApp(id) {
  SELECTED_APP = id;
  const app = (DATA.apps.apps || []).find((a) => a.id === id);
  if (!app) return;
  const c = app.compatibility ||= {}; c.vehicles ||= []; c.require ||= {};
  $("#app-editor-card").classList.remove("hidden");
  $("#app-editor-title").textContent = `${app.name} — ${app.id}`;
  const chipsets = [...new Set((DATA.vehicles.vehicles || []).map((v) => v.hardware?.chipset).filter(Boolean))];
  const ed = $("#app-editor");
  ed.innerHTML = `
    <label class="field"><span>App name (shown in the store)</span><input id="e-name" value="${esc(app.name||'')}"/></label>
    <div class="grid2">
      <label class="field"><span>Category</span><select id="e-cat">${(DATA.categories.categories||[]).map((cc)=>`<option value="${esc(cc.id)}" ${app.category===cc.id?'selected':''}>${esc(cc.name)}</option>`).join("")}</select></label>
      <label class="field"><span>Package name</span><input id="e-pkg" value="${esc(app.packageName||'')}"/></label>
    </div>
    <fieldset class="scope" style="margin:6px 0 12px;">
      <legend>Private app</legend>
      <label class="row"><input type="checkbox" id="e-private" ${app.private?'checked':''}/> Hidden from the store — install only by code</label>
      <label class="field" style="margin-top:8px;"><span>Install code (digits)</span><input id="e-code" value="${esc(app.code||'')}" placeholder="e.g. 6 digits" inputmode="numeric"/></label>
    </fieldset>
    <label class="row"><input type="checkbox" id="e-enabled" ${app.enabled?'checked':''}/> <b>Enabled</b></label>
    <div class="row" style="margin:8px 0;">
      <label><input type="radio" name="e-scope" id="e-all" ${c.allVehicles?'checked':''}/> All vehicles</label>
      <label><input type="radio" name="e-scope" id="e-spec" ${!c.allVehicles?'checked':''}/> Specific vehicles</label>
    </div>
    <div class="checks" id="e-vehs">${(DATA.vehicles.vehicles||[]).map((v)=>`<label><input type="checkbox" class="e-veh" value="${esc(v.id)}" ${c.vehicles.includes(v.id)?'checked':''}/> ${esc(v.name)}</label>`).join("")}</div>
    <div style="margin-top:10px;">
      <span class="muted" style="font-size:12px;">Mandatory chipset(s):</span>
      <div class="checks">${chipsets.map((ch)=>`<label><input type="checkbox" class="e-chip" value="${ch}" ${(c.require.chipset||[]).includes(ch)?'checked':''}/> ${ch}</label>`).join("")||'<span class="muted">none</span>'}</div>
    </div>
    <label class="field" style="margin-top:8px;"><span>Min Android version (mandatory)</span><input id="e-minos" type="number" min="1" value="${c.require.minAndroidVersion ?? ''}"/></label>
    <label class="field"><span>Required tags (comma)</span><input id="e-reqtags" value="${(c.require.tags||[]).join(', ')}"/></label>
    <div class="row">
      <button class="primary" id="e-save">Save</button>
      <button id="e-toggle">${app.enabled?'Disable':'Enable'} app</button>
      ${ME.role==='admin'?`<button class="danger" id="e-del">Delete app</button>`:''}
    </div>
    <div id="e-preview" style="margin-top:10px;"></div>`;
  const preview = () => {
    const tmp = JSON.parse(JSON.stringify(app));
    tmp.enabled = $("#e-enabled").checked;
    tmp.compatibility.allVehicles = $("#e-all").checked;
    tmp.compatibility.vehicles = [...ed.querySelectorAll(".e-veh:checked")].map((x)=>x.value);
    const chips = [...ed.querySelectorAll(".e-chip:checked")].map((x)=>x.value);
    tmp.compatibility.require = {};
    if (chips.length) tmp.compatibility.require.chipset = chips;
    const ma = parseInt($("#e-minos").value,10); if (!isNaN(ma)) tmp.compatibility.require.minAndroidVersion = ma;
    const tags = $("#e-reqtags").value.split(",").map((s)=>s.trim()).filter(Boolean); if (tags.length) tmp.compatibility.require.tags = tags;
    $("#e-vehs").style.opacity = tmp.compatibility.allVehicles ? ".45" : "1";
    const list = (DATA.vehicles.vehicles||[]).map((v)=>`<span class="pill ${isAppCompatible(tmp,v)?'on':'off'}" style="margin:2px;">${isAppCompatible(tmp,v)?'✓':'–'} ${esc(v.name)}</span>`).join(" ");
    $("#e-preview").innerHTML = `<span class="muted" style="font-size:12px;">Opens on:</span><br>${list}`;
    return tmp;
  };
  ed.querySelectorAll("input").forEach((i)=>i.addEventListener("change",preview));
  ed.querySelectorAll("#e-reqtags,#e-minos").forEach((i)=>i.addEventListener("input",preview));
  preview();
  $("#e-save").onclick = async () => {
    const tmp = preview();
    try {
      await api("/api/apps", { method:"POST", body: {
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
    try { await api("/api/apps", { method:"POST", body: { id: app.id, enabled: !app.enabled } }); flash("Updated"); await reloadData(); editApp(app.id); }
    catch (e) { flash(e.message, "err"); }
  };
  if ($("#e-del")) $("#e-del").onclick = async () => {
    if (!confirm(`Delete app ${app.id}? This removes it from apps.json (APK assets on Releases stay).`)) return;
    try { await api("/api/apps/"+encodeURIComponent(app.id), { method:"DELETE" }); flash("Deleted"); $("#app-editor-card").classList.add("hidden"); await reloadData(); }
    catch (e) { flash(e.message, "err"); }
  };
}

// ---- VEHICLES ----
function renderVehicles() {
  const box = $("#veh-list"); box.innerHTML = "";
  const t = el("table");
  t.innerHTML = `<tr><th>Vehicle</th><th>Brand</th><th>Android</th><th>Chipset</th><th>Tags</th><th></th></tr>`;
  for (const v of DATA.vehicles.vehicles || []) {
    const tr = el("tr");
    tr.innerHTML = `<td><b>${esc(v.name)}</b><br><span class="muted">${esc(v.id)}</span></td>
      <td>${esc(v.brand)}</td><td>${esc(v.androidVersion)}</td><td>${esc(v.hardware?.chipset||'')}</td>
      <td class="muted" style="font-size:12px;">${esc((v.tags||[]).join(', '))}</td>`;
    const td = el("td");
    const e = el("button", { textContent:"Edit" }); e.onclick = () => fillVehicle(v); td.appendChild(e);
    if (ME.role === "admin") { const d = el("button", { textContent:"Delete", className:"danger" }); d.onclick = () => delVehicle(v.id); td.appendChild(d); }
    tr.appendChild(td); t.appendChild(tr);
  }
  box.appendChild(t);
}
function fillVehicle(v) {
  $("#v-id").value=v.id; $("#v-name").value=v.name||""; $("#v-brand").value=v.brand||"";
  $("#v-model").value=v.model||""; $("#v-os").value=v.androidVersion||""; $("#v-chip").value=v.hardware?.chipset||"";
  $("#v-tags").value=(v.tags||[]).join(", ");
  document.querySelector('[data-tab=vehicles]').click();
  window.scrollTo(0,0);
}
async function saveVehicle() {
  const id = $("#v-id").value.trim();
  if (!id || !$("#v-name").value.trim()) return flash("Vehicle id and name required","err");
  const v = {
    id, name:$("#v-name").value.trim(), brand:$("#v-brand").value.trim(), model:$("#v-model").value.trim(),
    androidVersion: parseInt($("#v-os").value,10)||10,
    hardware: { chipset: $("#v-chip").value.trim() || "unknown" },
    tags: $("#v-tags").value.split(",").map((s)=>s.trim()).filter(Boolean),
  };
  try { await api("/api/vehicles", { method:"POST", body: v }); flash("Saved vehicle "+id); await reloadData(); }
  catch (e) { flash(e.message,"err"); }
}
async function delVehicle(id) {
  if (!confirm(`Delete vehicle ${id}?`)) return;
  try { await api("/api/vehicles/"+encodeURIComponent(id), { method:"DELETE" }); flash("Deleted"); await reloadData(); }
  catch (e) { flash(e.message,"err"); }
}

// ---- USERS (admin) ----
// ---- ACTIVATION CODES (distributors) ----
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
const SVC_ICON = Object.fromEntries(SVC_CATS.map((c) => [c.id, c.ic]));
function catOf(p) { const s = `${p.name || ""} ${p.key || ""}`; for (const c of SVC_CATS) if (c.re.test(s)) return c.id; return "general"; }

async function loadStoreProducts() {
  const box = $("#code-svcs"); if (!box) return;
  try {
    const r = await api("/api/store-products");
    STORE_PRODUCTS = r.products || [];
  } catch (e) { box.innerHTML = `<span class="muted">Couldn't load services.</span>`; return; }
  renderCodeServices();
  const srch = $("#code-search"); if (srch) srch.oninput = () => filterCodeServices(srch.value);
  const clr = $("#code-clear-sel"); if (clr) clr.onclick = () => { document.querySelectorAll(".code-svc:checked").forEach((c) => { c.checked = false; c.closest(".svc-item")?.classList.remove("sel"); }); updateCodeTotal(); };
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
  document.querySelectorAll("#code-svcs .svc-cat").forEach((sec) => {
    let shown = 0;
    sec.querySelectorAll(".svc-item").forEach((it) => {
      const hit = !term || (it.dataset.name || "").includes(term);
      it.style.display = hit ? "" : "none"; if (hit) shown++;
    });
    sec.style.display = shown ? "" : "none";
    if (term) sec.classList.remove("collapsed");
  });
}

function updateCodeTotal() {
  const picked = [...document.querySelectorAll(".code-svc:checked")];
  const hint = $("#code-total");
  const sel = $("#code-selcount");
  if (sel) sel.textContent = picked.length ? `${picked.length} selected` : "";
  if (!hint) return;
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
  const products = [...document.querySelectorAll(".code-svc:checked")].map((c) => c.value);
  btn.disabled = true; btn.textContent = "Generating…";
  try {
    const r = await api("/api/store-code/create", { method: "POST", body: { vin, products } });
    const pretty = String(r.code).replace(/(\d{5})(\d{5})/, "$1-$2");
    let when = "";
    if (r.expires_at) { const d = new Date(r.expires_at.replace(" ", "T") + "Z"); when = d.toLocaleString(); }
    const svcList = (r.services || []).map((s) => `${esc(s.name)} (${s.cost})`).join(", ");
    out.innerHTML = `<div class="notice ok">
      <div style="font-size:13px;">Activation code — valid once, expires ${esc(when || "in 24h")}</div>
      <div style="font-size:30px;font-weight:800;letter-spacing:3px;margin:8px 0;font-variant-numeric:tabular-nums;">${esc(pretty)}</div>
      <div style="font-size:13px;">${r.vin ? "VIN <code>" + esc(r.vin) + "</code> · " : ""}Services: ${svcList || "—"} · <b>${r.total} tokens</b> on activation</div>
      <button id="code-copy" style="margin-top:8px;">Copy code</button>
    </div>`;
    const cp = $("#code-copy");
    if (cp) cp.onclick = () => { navigator.clipboard?.writeText(String(r.code)); cp.textContent = "Copied ✓"; };
  } catch (e) {
    out.innerHTML = `<div class="notice err">${esc(e.message)}</div>`;
  } finally { btn.disabled = false; btn.textContent = "Generate activation code"; }
}

// ---- FACTORY PASS (daily, per-VIN) ----
async function getFactoryPass() {
  const btn = $("#fp-get"), out = $("#fp-out");
  const vin = ($("#fp-vin").value || "").trim().toUpperCase();   // empty = any vehicle
  btn.disabled = true; btn.textContent = "…";
  try {
    const r = await api("/api/factory-pass/create", { method: "POST", body: { vin } });
    const any = r.scope === "any";
    const pretty = String(r.code).replace(/(\d{3})(\d{3})/, "$1 $2");
    const scope = any ? "Works on ANY vehicle" : `For VIN ${esc(r.vin)}`;
    out.innerHTML = `<div class="fp-card ${any ? "fp-any" : "fp-vin"}">
      <div class="fp-scope">${any ? "🌐" : "🚗"} ${scope} · single-use · 24h</div>
      <div class="fp-code">${esc(pretty)}</div>
      <div class="fp-sub">New code each time · the customer types it once into the car's Factory Pass screen</div>
      <button id="fp-copy" class="primary fp-copy">Copy code</button>
    </div>`;
    const cp = $("#fp-copy");
    if (cp) cp.onclick = () => { navigator.clipboard?.writeText(String(r.code)); cp.textContent = "Copied ✓"; };
  } catch (e) {
    out.innerHTML = `<div class="notice err">${esc(e.message)}</div>`;
  } finally { btn.disabled = false; btn.textContent = "Generate code"; }
}

// ---- CARS & LONG PASSES (the end date is shown here only, never in the car) ----
const LP_STATUS = { pending: ["Waiting to be typed", "on"], cancelled: ["Cancelled", "off"], unused: ["Never used", "off"] };
const STORE_VER = { 27: "4.0", 28: "4.1", 29: "4.2" };
const storeVer = (vc) => (vc ? "v" + (STORE_VER[vc] || "? (" + vc + ")") : "v4.0 or older");
const appName = (id) => { const a = (DATA.apps.apps || []).find((x) => x.id === id); return a ? a.name : id; };
const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString() : "—");
const fmtDay = (ms) => (ms ? new Date(ms).toLocaleDateString() : "—");
// 5 minutes of slack: a clock a little behind the server must not show "101 days" for a fresh 100-day pass
const daysLeft = (ms) => Math.max(0, Math.ceil((ms - Date.now() - 300000) / 86400000));
let CARS = [], LP_ALLOW = { days: [], left: 0 };

// One inline editor at a time, opened right under the row it belongs to.
function lpEditorRow(after, build) {
  document.querySelectorAll("tr.lp-edit").forEach((x) => x.remove());
  const tr = el("tr", { className: "lp-edit" }); const td = el("td"); td.colSpan = after.children.length; td.style.background = "var(--bg)";
  build(td); tr.appendChild(td); after.after(tr);
}
const vhLabel = (v) => esc(v.vin || "this vehicle") + (v.model ? " (" + esc(v.model) + ")" : "");
const sortedApps = () => [...(DATA.apps.apps || [])].filter((a) => a.enabled !== false)
  .sort((a, b) => (b.private ? 1 : 0) - (a.private ? 1 : 0) || String(a.name).localeCompare(String(b.name)));

function vhAppsEditor(row, v) {
  lpEditorRow(row, (td) => {
    const chosen = new Set((v.apps || []).map((a) => a.id));
    td.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">Apps shown to ${vhLabel(v)} only</div>
      <div class="muted" style="font-size:12px;margin-bottom:8px;">Ticked apps appear in this vehicle's store on top of the public list, with no message. Hidden apps are marked 🔒.</div>
      <div id="lpa-box" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:4px 14px;max-height:260px;overflow:auto;"></div>
      <div class="row" style="margin-top:10px;gap:8px;"><button class="primary" id="lpa-save">Save</button><button id="lpa-cancel">Close</button></div>`;
    const box = td.querySelector("#lpa-box");
    for (const a of sortedApps()) {
      const l = el("label"); l.style.cssText = "display:flex;gap:6px;align-items:center;";
      l.appendChild(el("input", { type: "checkbox", value: a.id, checked: chosen.has(a.id) }));
      l.appendChild(el("span", { textContent: (a.private ? "🔒 " : "") + a.name })); box.appendChild(l);
    }
    td.querySelector("#lpa-cancel").onclick = () => td.parentElement.remove();
    td.querySelector("#lpa-save").onclick = async () => {
      const ids = [...box.querySelectorAll("input:checked")].map((x) => x.value);
      try { await api("/api/vehicle/apps", { method: "POST", body: { id: v.id, apps: ids } }); flash(`Saved: ${ids.length} app(s) for this vehicle`); loadCars(); }
      catch (e) { flash(e.message, "err"); }
    };
  });
}
// A message to one vehicle. With withApp it carries one app: the car shows an Install
// button and reports back when the app is installed.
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
  return N_LANGS.map(([l, name]) => `<div class="row" style="gap:12px;flex-wrap:wrap;align-items:flex-start;margin-top:8px;">
      <label class="field" style="width:260px;"><span>${name} — title</span><input id="${p}-title-${l}" maxlength="80" autocomplete="off"${l === "ar" ? ' dir="rtl"' : ""} /></label>
      <label class="field" style="flex:1;min-width:260px;"><span>${name} — message</span><textarea id="${p}-body-${l}" rows="2" maxlength="600" style="width:100%;"${l === "ar" ? ' dir="rtl"' : ""}></textarea></label>
    </div>`).join("");
}
function nReadySelect(id) {
  return `<label class="field" style="width:260px;"><span>Ready message</span><select id="${id}"><option value="">— write my own —</option>${Object.entries(N_READY).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join("")}</select></label>`;
}
function nFill(root, p, set, app) {       // set = { en: [title, body], ar: […], ru: […] } or null to clear
  for (const [l] of N_LANGS) {
    const t = set && set[l];
    root.querySelector(`#${p}-title-${l}`).value = t ? t[0] : "";
    root.querySelector(`#${p}-body-${l}`).value = t ? t[1].replace("{app}", app || "") : "";
  }
}
function nRead(root, p) {                 // only the languages that were filled in
  const texts = {};
  for (const [l] of N_LANGS) {
    const title = root.querySelector(`#${p}-title-${l}`).value.trim(), body = root.querySelector(`#${p}-body-${l}`).value.trim();
    if (title || body) texts[l] = { title, body };
  }
  return texts;
}
const N_HINT = `<p class="muted" style="margin:8px 0 0;font-size:12px;">Fill one language or all three. A car shows the text that matches its store language (store v4.2+); a language you leave empty, and older stores, get the first one you filled (English, then Arabic, then Russian).</p>`;

function vhNotifyEditor(row, v, withApp) {
  lpEditorRow(row, (td) => {
    td.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">${withApp ? "Send an app to" : "Message to"} ${vhLabel(v)}</div>
      ${withApp ? `<label class="field" style="margin-bottom:8px;max-width:420px;"><span>App — the car shows it with an Install button</span><select id="lpn-app"></select></label>` : ""}
      <div class="row" style="gap:12px;flex-wrap:wrap;align-items:flex-end;">
        ${withApp ? "" : nReadySelect("lpn-ready")}
        <label class="field" style="width:120px;"><span>Show for (days)</span><input id="lpn-days" type="number" min="1" max="90" value="${withApp ? 30 : 7}" /></label>
      </div>
      ${nLangFields("lpn")}${N_HINT}
      <div class="row" style="margin-top:10px;gap:8px;"><button class="primary" id="lpn-send">Send</button><button id="lpn-cancel">Close</button></div>`;
    const ready = td.querySelector("#lpn-ready");
    if (ready) ready.onchange = () => nFill(td, "lpn", ready.value ? N_READY[ready.value] : null);
    const sel = td.querySelector("#lpn-app");
    if (sel) {
      for (const a of sortedApps()) sel.appendChild(el("option", { value: a.id, textContent: (a.private ? "🔒 " : "") + a.name }));
      const fill = () => nFill(td, "lpn", N_APP_READY, appName(sel.value));
      sel.onchange = fill; fill();
    }
    td.querySelector("#lpn-cancel").onclick = () => td.parentElement.remove();
    td.querySelector("#lpn-send").onclick = async () => {
      const texts = nRead(td, "lpn");
      if (!Object.keys(texts).length) { flash("Write the message in at least one language", "err"); return; }
      const body = { vehicle_id: v.id, texts, days: td.querySelector("#lpn-days").value };
      if (sel) body.app_id = sel.value;
      try { await api("/api/notice/send", { method: "POST", body }); flash(sel ? "App sent to the vehicle" : "Message sent to the vehicle"); td.parentElement.remove(); loadCars(); loadNotices(); }
      catch (e) { flash(e.message, "err"); }
    };
  });
}
// Give a long pass from here (nothing is typed in the car), or add days to a running one.
function vhPassEditor(row, v) {
  const running = v.pass && v.pass.status !== "expired";
  lpEditorRow(row, (td) => {
    const admin = ME.role === "admin";
    const input = admin
      ? `<input id="lpp-days" type="number" min="1" max="400" value="${running ? 30 : 100}" style="width:110px;" />`
      : `<select id="lpp-days">${(LP_ALLOW.days || []).map((d) => `<option value="${d}">${d} days</option>`).join("")}</select>`;
    td.innerHTML = `<div style="font-weight:600;margin-bottom:6px;">${running ? "Add days to the long pass of" : "Give a long pass to"} ${vhLabel(v)}</div>
      <div class="muted" style="font-size:12px;margin-bottom:8px;">${running
        ? `It now ends on ${fmtDay(v.pass.expires_ms)} (${daysLeft(v.pass.expires_ms)} days left).`
        : "Nothing is typed in the car: it unlocks by itself the next time the store is opened with internet, and stays unlocked without daily codes."}
        The car never shows when the pass ends.${(v.app_ver || 0) < 28 && !running ? '<div style="color:var(--no);margin-top:4px;">This car runs store v4.0 or older: it may not pick the pass up until it is updated to v4.1. Give it a long code to type instead.</div>' : ""}</div>
      <div class="row" style="gap:10px;align-items:flex-end;flex-wrap:wrap;">
        <label class="field"><span>${running ? "Days to add" : "Days"}</span>${input}</label>
        <button class="primary" id="lpp-save">${running ? "Add days" : "Give long pass"}</button><button id="lpp-cancel">Close</button>
      </div>`;
    td.querySelector("#lpp-cancel").onclick = () => td.parentElement.remove();
    td.querySelector("#lpp-save").onclick = async () => {
      const days = parseInt(td.querySelector("#lpp-days").value, 10);
      if (!confirm(running ? `Add ${days} days to this vehicle's long pass?` : `Give this vehicle a ${days}-day long pass?`)) return;
      try {
        const r = await api("/api/vehicle/pass", { method: "POST", body: { id: v.id, days } });
        flash(`${r.mode === "extended" ? "Days added" : "Long pass given"} — now ends ${fmtDay(r.expires_ms)}`); loadLongPasses();
      } catch (e) { flash(e.message, "err"); }
    };
  });
}
function renderCars() {
  const box = $("#vh-list"); if (!box) return;
  const f = $("#vh-filter").value, q = $("#vh-find").value.trim().toLowerCase();
  const live = (v) => v.pass && v.pass.status !== "expired";
  const rows = CARS.filter((v) =>
    (f === "all" || (f === "long" && live(v)) || (f === "daily" && !live(v)) ||
     (f === "ending" && live(v) && daysLeft(v.pass.expires_ms) <= 30) || (f === "old" && (v.app_ver || 0) < 28)) &&
    (!q || (v.vin + " " + v.model).toLowerCase().includes(q)));
  $("#vh-count").textContent = `${rows.length} of ${CARS.length} vehicle(s)`;
  if (!rows.length) { box.innerHTML = `<span class="muted">${CARS.length ? "No vehicle matches." : "No vehicles yet. A vehicle appears here the first time it accepts a code on store v4.1 or newer."}</span>`; return; }
  const admin = ME.role === "admin";
  const t = el("table");
  t.innerHTML = `<tr><th>Vehicle</th><th>Access</th><th>By</th><th>Store</th><th>Last seen</th><th>Apps sent</th><th></th></tr>`;
  for (const v of rows) {
    const p = v.pass, isLive = live(v);
    let access;
    if (isLive) {
      const left = daysLeft(p.expires_ms);
      access = `<span class="pill ${p.status === "active" ? "on" : "off"}">${p.status === "active" ? "Long pass" : "Disabled"}</span>
        <div style="font-size:12px;margin-top:3px;">ends ${fmtDay(p.expires_ms)} <span class="${left <= 30 ? "" : "muted"}" ${left <= 30 ? 'style="color:var(--no);font-weight:600;"' : ""}>(${left} d left)</span></div>
        ${p.status === "disabled" && p.disabled_by ? `<small class="muted">disabled by ${esc(p.disabled_by)}</small>` : ""}`;
    } else {
      access = `<span class="pill uploader">Daily codes</span><div class="muted" style="font-size:12px;margin-top:3px;">last code ${fmtDay(v.code_ms)}${p ? "<br>long pass ended " + fmtDay(p.expires_ms) : ""}</div>`;
    }
    const apps = (v.apps || []).map((a) => `<div>${esc(appName(a.id))} ${a.installed_ver
      ? `<span class="pill on" title="reported by the car ${esc(fmtTime(a.checked_ms))}">installed</span>`
      : (v.app_ver || 0) < 28 ? `<span class="pill off" title="Store v4.0 or older does not report installs">not reported</span>`
      : `<span class="pill uploader" title="${a.checked_ms ? "the car last reported " + esc(fmtTime(a.checked_ms)) : "the car has not reported yet"}">not installed</span>`}</div>`).join("");
    const tr = el("tr");
    tr.innerHTML = `<td><b>${esc(v.vin || "no VIN (device-locked)")}</b>${v.same_vin ? ' <span class="pill off" title="More than one head unit reports this VIN">same VIN twice</span>' : ""}<br><small class="muted">${esc(v.model || "")}</small></td>
      <td>${access}</td>
      <td class="muted">${esc(isLive ? p.by : v.owner)}</td>
      <td class="muted" style="font-size:12px;">${esc(storeVer(v.app_ver))}</td>
      <td class="muted" style="font-size:12px;">${fmtTime(v.last_seen_ms)}</td>
      <td style="font-size:12px;">${apps || '<span class="muted">—</span>'}</td><td style="white-space:nowrap;"></td>`;
    const cell = tr.lastElementChild;
    const btn = (text, cls, fn) => { const b = el("button", { textContent: text, className: cls || "" }); b.style.marginRight = "6px"; b.onclick = fn; cell.appendChild(b); };
    const act = async (path, question, done) => {
      if (question && !confirm(question)) return;
      try { await api(path, { method: "POST", body: { id: v.id } }); if (done) flash(done); loadCars(); } catch (e) { flash(e.message, "err"); }
    };
    if (isLive ? admin : (admin || (LP_ALLOW.days || []).length > 0)) btn(isLive ? "Add days" : "Long pass", "", () => vhPassEditor(tr, v));
    btn("Notify", "", () => vhNotifyEditor(tr, v, false));
    if (admin) { btn("Send app", "", () => vhNotifyEditor(tr, v, true)); btn("Apps", "", () => vhAppsEditor(tr, v)); }
    if (isLive && p.status === "active") btn("Disable", "danger", () => act("/api/vehicle/disable", "Disable this vehicle? It locks again within a day. You can enable it later without a new code.", "Vehicle disabled"));
    if (isLive && p.status === "disabled") btn("Enable", "primary", () => act("/api/vehicle/enable", null, "Vehicle enabled — it unlocks the next time the store opens"));
    if (admin && !isLive) btn("Forget", "danger", () => act("/api/vehicle/forget", "Remove this vehicle from the list, with its messages and app list? It comes back the next time it accepts a code.", "Vehicle removed"));
    t.appendChild(tr);
  }
  box.innerHTML = ""; box.appendChild(t);
}
async function loadCars() {
  const box = $("#vh-list"); if (!box) return;
  try { const r = await api("/api/vehicle/list"); CARS = r.items || []; LP_ALLOW = r.allow || LP_ALLOW; renderCars(); }
  catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}
async function loadLongPasses() {
  const box = $("#lp-list"); if (!box) return;
  box.innerHTML = `<span class="muted">Loading…</span>`;
  try {
    const r = await api("/api/pass/list");
    const can = (r.allow.days || []).length > 0 && (r.allow.left === null || r.allow.left > 0);
    $("#lp-mint").classList.toggle("hidden", !can);
    $("#lp-none").classList.toggle("hidden", can || ME.role === "admin");
    $("#lp-days").innerHTML = (r.allow.days || []).map((d) => `<option value="${d}">${d} days</option>`).join("");
    $("#lp-quota").textContent = r.allow.left === null ? "" : `${r.allow.left} long pass(es) left on your quota`;
    const items = r.items.filter((c) => LP_STATUS[c.status] && !c.granted);
    if (!items.length) { box.innerHTML = `<span class="muted">No unused long codes.</span>`; }
    else {
      const t = el("table");
      t.innerHTML = `<tr><th>Status</th><th>Code</th><th>Days</th><th>For</th><th>By</th><th>Created</th><th>Type before</th><th></th></tr>`;
      for (const c of items) {
        const [label, cls] = LP_STATUS[c.status];
        const tr = el("tr");
        tr.innerHTML = `<td><span class="pill ${cls}">${esc(label)}</span></td>
          <td style="font-variant-numeric:tabular-nums;font-weight:600;">${c.code ? esc(c.code.replace(/(\d{5})(\d{5})/, "$1 $2")) : '<span class="muted">—</span>'}</td>
          <td>${c.days}</td><td class="muted">${esc(c.vin || "first vehicle that types it")}</td><td class="muted">${esc(c.created_by)}</td>
          <td class="muted" style="font-size:12px;">${fmtDay(c.created_ms)}</td><td class="muted" style="font-size:12px;">${fmtDay(c.redeem_by_ms)}</td><td></td>`;
        if (c.status === "pending") {
          const b = el("button", { textContent: "Cancel", className: "danger" });
          b.onclick = async () => { if (!confirm("Cancel this unused code?")) return; try { await api("/api/pass/revoke", { method: "POST", body: { id: c.id } }); flash("Code cancelled"); loadLongPasses(); } catch (e) { flash(e.message, "err"); } };
          tr.lastElementChild.appendChild(b);
        }
        t.appendChild(tr);
      }
      box.innerHTML = ""; box.appendChild(t);
    }
    loadCars(); loadNotices();
    if (ME.role === "admin") loadLongGrants();
  } catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}
async function loadNotices() {
  const box = $("#nt-list"); if (!box) return;
  try {
    const r = await api("/api/notice/list");
    if (!r.notices.length) { box.innerHTML = `<span class="muted">No notifications sent yet.</span>`; return; }
    const t = el("table");
    t.innerHTML = `<tr><th>To</th><th>Title</th><th>Message</th><th>Status</th><th>By</th><th>Sent</th><th>Shown until</th><th></th></tr>`;
    for (const n of r.notices) {
      const live = n.expires_ms > Date.now();
      let status;
      if (n.all) status = `seen on <b>${n.shown_n}</b> vehicle(s)<br><small class="muted">acknowledged on ${n.read_n}</small>`;
      else status = n.read_n ? `<span class="pill on">Read</span><br><small class="muted">${esc(fmtTime(n.read_ms))}</small>`
        : n.shown_n ? `<span class="pill admin">Shown</span><br><small class="muted">${esc(fmtTime(n.shown_ms))}</small>`
        : `<span class="pill uploader">Not seen yet</span>`;
      if (n.app_id) status += `<div style="margin-top:4px;font-size:12px;">${esc(appName(n.app_id))}: ${n.installed_ver ? '<span class="pill on">installed</span>' : '<span class="pill uploader">not installed</span>'}</div>`;
      const have = Object.keys(n.texts || {});
      const langs = have.length ? `<div style="margin-top:3px;font-weight:400;">${have.map((l) => `<span class="pill uploader" title="${esc(n.texts[l].title)}">${l.toUpperCase()}</span>`).join(" ")}</div>` : "";
      const tr = el("tr");
      tr.innerHTML = `<td>${n.all ? '<span class="pill admin">All vehicles</span>' : esc(n.vin || "vehicle") + (n.model ? "<br><small class=\"muted\">" + esc(n.model) + "</small>" : "")}</td>
        <td style="font-weight:600;">${esc(n.title)}${langs}</td><td class="muted" style="max-width:300px;white-space:pre-wrap;">${esc(n.body)}</td>
        <td style="font-size:12px;">${status}</td>
        <td class="muted">${esc(n.created_by)}</td><td class="muted" style="font-size:12px;">${esc(fmtTime(n.created_ms))}</td>
        <td style="font-size:12px;">${live ? fmtDay(n.expires_ms) : '<span class="pill off">Ended</span>'}</td><td></td>`;
      const b = el("button", { textContent: "Delete", className: "danger" });
      b.onclick = async () => { if (!confirm("Delete this notification? Vehicles stop showing it.")) return; try { await api("/api/notice/delete", { method: "POST", body: { id: n.id } }); loadNotices(); } catch (e) { flash(e.message, "err"); } };
      tr.lastElementChild.appendChild(b); t.appendChild(tr);
    }
    box.innerHTML = ""; box.appendChild(t);
  } catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}
async function sendBroadcast() {
  const texts = nRead(document, "nt");
  const have = Object.keys(texts);
  if (!have.length) { flash("Write the message in at least one language", "err"); return; }
  if (!confirm(`Send this message to EVERY vehicle that uses the store?\n\nLanguages: ${have.map((l) => l.toUpperCase()).join(", ")}`)) return;
  try {
    await api("/api/notice/send", { method: "POST", body: { texts, days: $("#nt-days").value } });
    nFill(document, "nt", null); $("#nt-ready").value = ""; flash("Sent to all vehicles"); loadNotices();
  } catch (e) { flash(e.message, "err"); }
}
async function createLongPass() {
  const btn = $("#lp-get"), out = $("#lp-out");
  const days = parseInt($("#lp-days").value, 10);
  const vin = ($("#lp-vin").value || "").trim().toUpperCase();
  if (!confirm(`Create a ${days}-day pass code${vin ? " for VIN " + vin : " (locks to the first vehicle that types it)"}?`)) return;
  btn.disabled = true;
  try {
    const r = await api("/api/pass/create", { method: "POST", body: { days, vin } });
    const pretty = String(r.code).replace(/(\d{5})(\d{5})/, "$1 $2");
    out.innerHTML = `<div class="fp-card ${r.vin ? "fp-vin" : "fp-any"}">
      <div class="fp-scope">${r.vin ? "🚗 For VIN " + esc(r.vin) : "🔒 Locks to the first vehicle that types it"} · ${r.days} days · single-use</div>
      <div class="fp-code">${esc(pretty)}</div>
      <div class="fp-sub">Type it once in the car's Factory Pass screen before ${esc(new Date(r.redeem_by_ms).toLocaleDateString())} (30 days). Treat it like a key — send it only to the customer.</div>
      <button id="lp-copy" class="primary fp-copy">Copy code</button>
    </div>`;
    const cp = $("#lp-copy");
    if (cp) cp.onclick = () => { navigator.clipboard?.writeText(String(r.code)); cp.textContent = "Copied ✓"; };
    $("#lp-vin").value = "";
    loadLongPasses();
  } catch (e) { out.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
  finally { btn.disabled = false; }
}
async function loadLongGrants() {
  const box = $("#lg-list"); if (!box) return;
  try {
    const r = await api("/api/pass/grants");
    $("#lg-days").innerHTML = (r.days || []).map((d) => `<option value="${d}">up to ${d} days</option>`).join("");
    if (!r.grants.length) { box.innerHTML = `<span class="muted">No distributor may create long passes yet.</span>`; return; }
    const t = el("table");
    t.innerHTML = `<tr><th>Distributor</th><th>Longest</th><th>Used / quota</th><th>Granted by</th><th></th></tr>`;
    for (const g of r.grants) {
      const tr = el("tr");
      tr.innerHTML = `<td>${esc(g.username)}</td><td>${g.max_days} days</td><td>${g.used} / ${g.quota}</td><td class="muted">${esc(g.granted_by)}</td><td></td>`;
      const b = el("button", { textContent: "Remove", className: "danger" });
      b.onclick = async () => {
        if (!confirm(`Stop ${g.username} from creating long passes? Passes already active keep working until you revoke them.`)) return;
        try { await api("/api/pass/grants", { method: "POST", body: { username: g.username, quota: 0 } }); loadLongGrants(); } catch (e) { flash(e.message, "err"); }
      };
      tr.lastElementChild.appendChild(b); t.appendChild(tr);
    }
    box.innerHTML = ""; box.appendChild(t);
  } catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}
async function saveLongGrant() {
  const username = ($("#lg-user").value || "").trim();
  if (!username) { flash("Enter the distributor's username", "err"); return; }
  try {
    await api("/api/pass/grants", { method: "POST", body: { username, max_days: parseInt($("#lg-days").value, 10), quota: parseInt($("#lg-quota").value, 10) || 0 } });
    $("#lg-user").value = ""; flash("Saved"); loadLongGrants();
  } catch (e) { flash(e.message, "err"); }
}

// ---- AUDIT ----
async function renderAudit() {
  const box = $("#audit-list");
  try {
    const { audit } = await api("/api/audit");
    const t = el("table");
    t.innerHTML = `<tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr>`;
    for (const a of audit) {
      const tr = el("tr");
      tr.innerHTML = `<td class="muted">${new Date(a.created_at*1000).toLocaleString()}</td>
        <td>${esc(a.actor)}</td><td>${esc(a.action)}</td><td>${esc(a.target||'')}</td>
        <td class="muted" style="font-size:12px;">${esc(a.detail||'')}</td>`;
      t.appendChild(tr);
    }
    box.innerHTML=""; box.appendChild(t);
  } catch (e) { box.innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
}

// ---- wiring ----
$("#loginBtn").onclick = doLogin;
$("#p").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(); });
$("#logoutBtn").onclick = doLogout;
$("#up-submit").onclick = doUpload;
$("#v-save").onclick = saveVehicle;
$("#code-gen").onclick = generateCode;
$("#fp-get").onclick = getFactoryPass;
$("#mc-refresh").onclick = loadMyCodes;
$("#lp-get").onclick = createLongPass;
$("#lp-refresh").onclick = loadLongPasses;
$("#lg-save").onclick = saveLongGrant;
$("#nt-langs").innerHTML = nLangFields("nt") + N_HINT;
$("#nt-ready-box").innerHTML = nReadySelect("nt-ready");
$("#nt-ready").onchange = () => nFill(document, "nt", $("#nt-ready").value ? N_READY[$("#nt-ready").value] : null);
$("#nt-send").onclick = sendBroadcast;
$("#vh-filter").onchange = renderCars;
$("#vh-find").oninput = renderCars;

// restore session if present
(async () => {
  try {
    const me = await api("/api/me");
    if (me.authenticated) { ME = { username: me.username, role: me.role, csrf: me.csrf }; await enterApp(); }
  } catch {}
})();
