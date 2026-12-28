const CFG = {
  db: "https://hilal-khair-default-rtdb.firebaseio.com",
  firebaseKey: "AIzaSyCqKS3dihGvh1nj5ERKLMfDa5tbA4ApWIM",
  workerUrl: "https://hilal.alqubaty470.workers.dev"
};
let SQL, db, currentMember = null, currentSerial = "", currentToken = "",
  currentCurrency = "YER", databaseReady = false, updating = false,
  suggestionPoll = null, suggestionsBusy = false, drivePoll = null, lastDriveSyncAt = 0;
const DRIVE_SYNC_INTERVAL_MS = 10 * 60 * 1000;
const $ = x => document.getElementById(x);
const status = (s, c = "") => { $("syncText").textContent = s; $("dot").className = c; };
function setDatabaseReady(ready) {
  databaseReady = ready;
  if ($("sync")) $("sync").disabled = updating;
  if (!currentMember) { $("submit").disabled = false; $("serial").disabled = false; $("submit").textContent = "دخول"; }
}
function explainError(e) {
  const m = String(e?.message || e || "خطأ غير معروف");
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return "تعذر الوصول إلى الخدمة عبر الإنترنت. تحقق من الاتصال بالإنترنت أو إعدادات الشبكة.";
  return m;
}
const fmt = n => new Intl.NumberFormat("ar-YE", { maximumFractionDigits: 2 }).format(Number(n) || 0);
const currencyName = c => ({ YER: "ريال يمني", SAR: "ريال سعودي", USD: "دولار أمريكي" }[String(c || "").toUpperCase()] || c || "—");
function formatTotalsByCurrency(mapObj) {
  const parts = Object.entries(mapObj).filter(([, v]) => Math.abs(v) > 1e-4).map(([c, v]) => `${fmt(v)} ${c}`);
  return parts.length ? parts.join(" · ") : "0";
}
function dateSortValue(v) { const t = Date.parse(String(v || "")); return Number.isFinite(t) ? t : 0; }
function formatBackupDate(iso) {
  const d = new Date(iso);
  if (!iso || isNaN(d)) return "";
  return d.toLocaleString("ar-YE", {
    timeZone: "Asia/Aden",
    weekday: "long", day: "numeric", month: "long", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true
  });
}
async function sql() {
  if (!SQL) SQL = await initSqlJs({ locateFile: f => "https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/" + f });
  return SQL;
}
function check(bytes) {
  const d = new SQL.Database(bytes);
  try {
    let t = d.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='members'");
    if (!t.length) throw Error("قاعدة البيانات لا تحتوي جدول members");
    let c = d.exec("PRAGMA table_info(members)")[0].values.map(x => x[1]);
    if (!c.includes("serial") || !c.includes("is_active")) throw Error("حقول serial أو is_active غير موجودة");
  } finally { d.close(); }
}
function readLastSyncTime() {
  if (lastDriveSyncAt) return lastDriveSyncAt;
  const saved = Number(localStorage.getItem("hilal_last_drive_sync_at") || 0);
  lastDriveSyncAt = Number.isFinite(saved) ? saved : 0;
  return lastDriveSyncAt;
}
function writeLastSyncTime(ts = Date.now()) {
  lastDriveSyncAt = ts;
  try { localStorage.setItem("hilal_last_drive_sync_at", String(ts)); } catch (_) {}
}
async function driveSync(forceFresh = false) {
  if (updating) return;
  updating = true;
  if ($("sync")) $("sync").disabled = true;
  status("جارٍ البحث عن أحدث نسخة...");
  try {
    if (!CFG.workerUrl || CFG.workerUrl.includes("XXXX")) throw Error("رابط وسيط Cloudflare Worker غير مضبوط في إعدادات التطبيق.");
    const token = await refreshSessionIfNeeded();
    if (!token) throw Error("انتهت جلسة الدخول. سجّل الدخول مرة أخرى.");
    const endpoint = new URL("/api/backup", CFG.workerUrl);
    endpoint.searchParams.set("_t", String(Date.now()));
    if (forceFresh) endpoint.searchParams.set("nocache", "1");
    const r = await fetch(endpoint.toString(), { cache: "no-store", headers: { Authorization: `Bearer ${token}`, "X-Device-Id": getDeviceId() } });
    if (!r.ok) { const err = await r.json().catch(() => ({})); throw Error(err.error || `تعذر تنزيل النسخة من الوسيط (HTTP ${r.status})`); }
    const backupModified = r.headers.get("X-Backup-Modified") || "";
    const backupFileId = r.headers.get("X-Backup-File-Id") || "";
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (new TextDecoder().decode(bytes.slice(0, 15)) !== "SQLite format 3") throw Error("الملف المنزّل ليس SQLite");
    await sql(); check(bytes);
    let chunks = [];
    for (let i = 0; i < bytes.length; i += 32768) chunks.push(String.fromCharCode(...bytes.slice(i, i + 32768)));
    const b64 = btoa(chunks.join(""));
    const nextDb = new SQL.Database(bytes);
    if (db) db.close();
    db = nextDb;
    try {
      localStorage.setItem("hilal_db_b64", b64);
      localStorage.setItem("hilal_db_name", "hilal_latest_backup.db");
      if (backupFileId) localStorage.setItem("hilal_db_file_id", backupFileId);
      if (backupModified) localStorage.setItem("hilal_db_modified", backupModified);
    } catch (storageError) { console.warn("تعذر حفظ النسخة محلياً", storageError); }
    writeLastSyncTime(Date.now()); setDatabaseReady(true);
    const when = formatBackupDate(backupModified);
    status(when ? "آخر تحديث للبيانات: " + when : "تم تحديث البيانات", "ready");
  } finally { updating = false; if ($("sync")) $("sync").disabled = false; }
}
async function syncDriveIfStale(force = false) {
  if (!currentMember || updating) return;
  if (!force && Date.now() - readLastSyncTime() < DRIVE_SYNC_INTERVAL_MS) return;
  await driveSync(force); renderDashboard(); renderReadOnlySections();
}
function startDrivePoll() {
  stopDrivePoll();
  drivePoll = setInterval(async () => {
    if (!currentMember || updating || document.hidden) return;
    try { await syncDriveIfStale(false); } catch (e) { console.warn("فشل التحديث التلقائي من Drive:", e); }
  }, DRIVE_SYNC_INTERVAL_MS);
}
function stopDrivePoll() { if (drivePoll) { clearInterval(drivePoll); drivePoll = null; } }
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !currentMember || updating) return;
  try { await syncDriveIfStale(false); } catch (e) { console.warn("فشل تحديث Drive عند العودة للتبويب:", e); }
});
async function cached() {
  let b = localStorage.getItem("hilal_db_b64");
  if (!b) return false;
  await sql();
  let raw = atob(b), bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  check(bytes); db = new SQL.Database(bytes); setDatabaseReady(true);
  const when = formatBackupDate(localStorage.getItem("hilal_db_modified") || "");
  status(when ? "آخر تحديث للبيانات: " + when : "قاعدة البيانات المحفوظة جاهزة", "ready");
  return true;
}
function member(serial) {
  if (!db) return null;
  let s = db.prepare("SELECT * FROM members WHERE serial=? LIMIT 1");
  try { s.bind([serial]); return s.step() ? s.getAsObject() : null; } finally { s.free(); }
}
async function auth(serial) {
  if (CFG.firebaseKey.includes("PUT_")) throw Error("مفتاح Firebase غير مضبوط في إعدادات التطبيق.");
  let r;
  try {
    r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${CFG.firebaseKey}`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: `app.local@${serial}.com`, password: serial, returnSecureToken: true })
    });
  } catch (e) { throw Error("تعذر الاتصال بخدمة تسجيل الدخول في Firebase: " + explainError(e)); }
  let j = {}; try { j = await r.json(); } catch (_) {}
  if (!r.ok) {
    const code = j.error?.message || "AUTH_ERROR";
    const map = { EMAIL_NOT_FOUND: "بيانات العضو غير مسجلة في Firebase Authentication.", INVALID_PASSWORD: "الرقم التسلسلي غير صحيح.", USER_DISABLED: "حساب Firebase موقوف.", TOO_MANY_ATTEMPTS_TRY_LATER: "محاولات كثيرة؛ حاول لاحقاً.", API_KEY_INVALID: "مفتاح Firebase غير صحيح.", NETWORK_REQUEST_FAILED: "تعذر الاتصال بخدمة Firebase." };
    throw Error(map[code] || ("فشل تسجيل الدخول في Firebase: " + code));
  }
  return j;
}
async function refreshSessionIfNeeded() {
  const raw = localStorage.getItem("hilal_session");
  if (!raw) return currentToken;
  let session; try { session = JSON.parse(raw); } catch (_) { return currentToken; }
  if (!session?.refreshToken) return currentToken;
  if (Date.now() < (Number(session.expiresAt) || 0) - 60000 && currentToken) return currentToken;
  const r = await fetch(`https://securetoken.googleapis.com/v1/token?key=${CFG.firebaseKey}`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: session.refreshToken })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id_token) throw Error("انتهت جلسة الدخول. سجّل الدخول مرة أخرى.");
  currentToken = j.id_token;
  localStorage.setItem("hilal_session", JSON.stringify({ serial: session.serial || currentSerial, deviceId: session.deviceId || getDeviceId(), refreshToken: j.refresh_token || session.refreshToken, expiresAt: Date.now() + Number(j.expires_in || 3600) * 1000 }));
  return currentToken;
}
function getDeviceId() {
  const key = "hilal_device_id";
  let id = localStorage.getItem(key);
  if (!id) { id = (crypto?.randomUUID ? crypto.randomUUID() : `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`); localStorage.setItem(key, id); }
  return id;
}
function getBoundDeviceId(m) { return String(m?.device_uuid ?? m?.deviceId ?? m?.device_id ?? m?.bound_device ?? "").trim(); }
async function fbJson(path, token, method = "GET", body = undefined) {
  const opts = { method };
  if (body !== undefined) { opts.headers = { "Content-Type": "application/json" }; opts.body = JSON.stringify(body); }
  const r = await fetch(`${CFG.db}/${path}.json?auth=${encodeURIComponent(token)}`, opts);
  let data = null; try { data = await r.json(); } catch (_) {}
  if (!r.ok) { const detail = typeof data === "object" ? (data?.error || JSON.stringify(data)) : String(data || ""); throw Error(`رفضت قاعدة Firebase العملية (${path} · HTTP ${r.status}): ${detail}`); }
  return data;
}
async function verifyAndBindDevice(serial, token, fbMember) {
  const localDeviceId = getDeviceId();
  const forceUnlock = fbMember?.force_unlock === true;
  const boundDeviceId = getBoundDeviceId(fbMember);
  if (boundDeviceId && boundDeviceId !== localDeviceId && !forceUnlock) throw Error("هذا الحساب مرتبط بجهاز آخر. تواصل مع الإدارة لفك الربط.");
  if (!boundDeviceId || forceUnlock) {
    await fbJson(`devices/${encodeURIComponent(localDeviceId)}`, token, "PUT", { device_uuid: localDeviceId, bound_serial: serial, updated_at: new Date().toISOString() });
    const memberPatch = { device_uuid: localDeviceId };
    if (forceUnlock) memberPatch.force_unlock = false;
    await fbJson(`members/${encodeURIComponent(serial)}`, token, "PATCH", memberPatch);
    const freshMember = await fbJson(`members/${encodeURIComponent(serial)}`, token, "GET");
    const confirmedDevice = getBoundDeviceId(freshMember);
    if (confirmedDevice !== localDeviceId) throw Error("تعذر تثبيت ربط الجهاز في Firebase.");
    fbMember.device_uuid = confirmedDevice; fbMember.force_unlock = false;
  }
  return localDeviceId;
}
async function firebaseMember(serial, token) {
  let r;
  try { r = await fetch(`${CFG.db}/members/${encodeURIComponent(serial)}.json?auth=${encodeURIComponent(token)}`); }
  catch (e) { throw Error("تم التحقق من كلمة المرور، لكن تعذر الاتصال بقاعدة Firebase Realtime Database: " + explainError(e)); }
  let data; try { data = await r.json(); } catch (_) { throw Error("استجابة قاعدة Firebase غير مفهومة."); }
  if (!r.ok) { const detail = typeof data === "object" ? (data.error || JSON.stringify(data)) : String(data); throw Error("تعذر قراءة سجل العضو من Firebase (HTTP " + r.status + "): " + detail); }
  if (!data) throw Error("لم يتم العثور على سجل هذا العضو في Firebase ضمن members/" + serial);
  if (String(data.status || "").toLowerCase() === "blocked") throw Error("تم حظرك من قبل الإدارة.");
  if (data.is_active !== undefined && Number(data.is_active) !== 1 && data.is_active !== true) throw Error("الحساب موقوف في Firebase.");
  return data;
}
function tableRows(name, limit = 3000) {
  if (!db) return [];
  try {
    const exists = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [name]);
    if (!exists.length) return [];
    const q = db.exec(`SELECT * FROM "${name}" ORDER BY id DESC LIMIT ${Number(limit) || 3000}`);
    if (!q.length) return [];
    return q[0].values.map(v => Object.fromEntries(q[0].columns.map((c, i) => [c, v[i]])));
  } catch (e) { console.warn("تعذر قراءة الجدول", name, e); return []; }
}
function active(r) { return !(r.archived === 1 || r.archived === true || String(r.archived) === "1"); }
function cur(r) { return String(r.currency || "YER").toUpperCase(); }
function amount(r, key = "amount") { return Number(r[key]) || 0; }
function sumRows(rows, currency, key = "amount") { return rows.filter(r => active(r) && cur(r) === currency).reduce((a, r) => a + amount(r, key), 0); }
function labelRow(r) { return r.title || r.name || r.kind || r.type || r.details || "عملية مالية"; }
function dateRow(r) { return r.date_text || r.created_at || r.date || ""; }
function operationMeta(r, source) {
  const raw = String(r.kind ?? r.type ?? r.action ?? r.operation ?? "").trim();
  const lower = raw.toLowerCase();
  let branch = "عملية مالية", verb = "إضافة", icon = "＋", sign = "+";
  if (source === "member_transactions") { branch = "مساهمة"; verb = "إضافة مساهمة"; icon = "↗"; sign = "+"; }
  else if (source === "loan_transactions") {
    if (["2", "3"].includes(raw) || lower.includes("repay") || raw.includes("سداد")) { branch = "سداد من قرض"; verb = "سداد"; icon = "↙"; sign = "+"; }
    else { branch = "قرض"; verb = "إصدار قرض"; icon = "↗"; sign = "−"; }
  } else if (source === "expense_transactions") { branch = "مصروف"; verb = "صرف"; icon = "↘"; sign = "−"; }
  else if (source === "project_transactions") {
    if (raw.includes("توريد") || lower.includes("supply") || lower.includes("income")) { branch = "مشروع"; verb = "توريد من مشروع"; icon = "↗"; sign = "+"; }
    else { branch = "مشروع"; verb = "صرف من مشروع"; icon = "↘"; sign = "−"; }
  }
  const actionText = String(r.action ?? r.operation ?? r.operation_type ?? r.change_type ?? "").toLowerCase();
  if (actionText.includes("delete") || actionText.includes("حذف")) { verb = "حذف · " + branch; icon = "✕"; sign = "−"; }
  else if (actionText.includes("update") || actionText.includes("edit") || actionText.includes("تعديل")) { verb = "تعديل · " + branch; icon = "✎"; }
  else if (actionText.includes("add") || actionText.includes("insert") || actionText.includes("إضافة")) { verb = "إضافة · " + branch; }
  return { _branch: branch, _verb: verb, _icon: icon, _sign: sign };
}
function tableColumns(name) {
  try { const q = db.exec(`PRAGMA table_info("${name}")`); return q.length ? q[0].values.map(v => String(v[1])) : []; }
  catch (_) { return []; }
}
function findOperationsTable() {
  if (!db) return "";
  const known = new Set(["members", "member_transactions", "project_transactions", "expense_transactions", "loan_transactions", "loans", "projects", "sqlite_sequence", "android_metadata"]);
  let names = [];
  try { const q = db.exec("SELECT name FROM sqlite_master WHERE type='table'"); names = q.length ? q[0].values.map(v => String(v[0])) : []; }
  catch (_) { return ""; }
  const exact = ["operations", "operation", "operations_log", "operation_log", "activity_log", "audit_log", "transactions_log", "history", "movements", "journal"];
  for (const n of exact) if (names.includes(n)) return n;
  const scored = names.filter(n => !known.has(n)).map(n => {
    const l = n.toLowerCase(); let s = 0;
    if (l.includes("operation")) s += 10;
    if (l.includes("log")) s += 6;
    if (l.includes("history")) s += 6;
    if (l.includes("audit")) s += 6;
    if (l.includes("activity")) s += 5;
    if (l.includes("movement")) s += 5;
    if (l.includes("journal")) s += 5;
    if (l.includes("transaction")) s += 3;
    return { n, s };
  }).filter(x => x.s > 0).sort((a, b) => b.s - a.s);
  return scored.length ? scored[0].n : "";
}
function pickField(r, keys) {
  for (const k of keys) if (r[k] !== undefined && r[k] !== null && String(r[k]).trim() !== "") return r[k];
  return "";
}
function recentFromOperationsTable(currency) {
  const table = findOperationsTable();
  if (!table) return null;
  const cols = tableColumns(table);
  const rowsAll = tableRows(table, 500);
  if (!rowsAll.length) return null;
  const hasCurrency = cols.includes("currency");
  const mapped = rowsAll.map(r => {
    const values = Object.values(r).filter(v => v !== null && v !== undefined).map(v => String(v));
    const allText = values.join(" | ").toLowerCase();
    const rawAmount = Number(pickField(r, ["amount", "value", "total_amount", "money"]) || 0);
    const nameText = String(pickField(r, ["member_name", "name", "title", "entity_name", "subject"]) || "");
    const detailsText = String(pickField(r, ["details", "description", "note", "reason"]) || "");
    let action = "";
    if (allText.includes("حذف") || allText.includes("delete")) action = "حذف";
    else if (allText.includes("تعديل") || allText.includes("update") || allText.includes("edit")) action = "تعديل";
    else if (allText.includes("إضافة") || allText.includes("اضافة") || allText.includes("add") || allText.includes("insert") || allText.includes("create")) action = "إضافة";
    let branch = "";
    if (allText.includes("سداد") || allText.includes("repay")) branch = "سداد";
    else if (allText.includes("مساهمة") || allText.includes("contrib")) branch = "مساهمة";
    else if (allText.includes("قرض") || allText.includes("loan") || r.loan_id !== undefined) branch = "قرض";
    else if (allText.includes("مصروف") || allText.includes("expense")) branch = "مصروف";
    else if (allText.includes("مشروع") || allText.includes("project")) branch = "مشروع";
    else if (allText.includes("عضو") || allText.includes("member")) branch = "عضو";
    if (!branch) branch = "عملية";
    if (!action) action = rawAmount ? branch : "حذف";
    let refId = pickField(r, ["loan_id", "reference_id", "entity_id", "record_id", "related_id", "target_id", "ref_id"]);
    if (!refId) { const m = (nameText + " " + detailsText).match(/#\s*(\d+)/); if (m) refId = m[1]; }
    const title = nameText || (refId ? `${branch} #${refId}` : branch);
    return { ...r, _source: table, _branch: branch, _verb: action, _label: title,
      _ref: refId ? `${branch} #${refId}` : "",
      _date: String(pickField(r, ["date_text", "created_at", "operation_date", "date", "timestamp", "updated_at"]) || ""),
      amount: Math.abs(rawAmount), currency: hasCurrency ? normalizeCurrency(r.currency) : currency, details: detailsText };
  });
  const filtered = hasCurrency ? mapped.filter(r => r.currency === currency) : mapped;
  return filtered.slice(0, 10);
}
function dashboardData(currency) {
  const contributions = tableRows("member_transactions"), projects = tableRows("project_transactions"),
    expenses = tableRows("expense_transactions"), loans = tableRows("loans");
  const contrib = sumRows(contributions, currency),
    projectIncome = projects.filter(r => active(r) && cur(r) === currency && String(r.kind || "").trim() === "توريد").reduce((a, r) => a + amount(r), 0),
    projectExpense = projects.filter(r => active(r) && cur(r) === currency && String(r.kind || "").trim() === "صرف").reduce((a, r) => a + amount(r), 0),
    generalExpense = sumRows(expenses, currency),
    loanRemaining = loans.filter(r => active(r) && cur(r) === currency).reduce((a, r) => a + amount(r, "remaining_amount"), 0);
  const net = contrib + projectIncome - generalExpense - projectExpense - loanRemaining;
  let recent = recentFromOperationsTable(currency);
  if (!recent || !recent.length) {
    const make = (rows, source) => rows.map(r => ({ ...r, _source: source, ...operationMeta(r, source), _label: labelRow(r), _date: dateRow(r) }));
    recent = [...make(contributions, "member_transactions"), ...make(projects, "project_transactions"), ...make(expenses, "expense_transactions"), ...make(tableRows("loan_transactions"), "loan_transactions")]
      .filter(r => active(r) && cur(r) === currency)
      .sort((a, b) => (dateSortValue(b._date) - dateSortValue(a._date)) || String(b._date).localeCompare(String(a._date)) || Number(b.id || 0) - Number(a.id || 0))
      .slice(0, 10);
  }
  return { contrib, projectIncome, projectExpense, generalExpense, loanRemaining, net, recent };
}
function esc(v) { return String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function renderRecent(items) {
  const el = $("recentList");
  if (!items.length) { el.innerHTML = '<p class="empty">لا توجد عمليات مسجلة لهذه العملة.</p>'; return; }
  el.innerHTML = items.map(r => {
    const badgeColor = r._verb === "حذف" ? "#c0392b" : r._verb === "تعديل" ? "#ef6c00" : "#1e7d4f";
    const badgeBg = "#e6f4ea";
    const amountLine = r.amount && r._verb !== "حذف" ? `<div style="color:#1e7d4f;font-weight:bold">المبلغ: ${fmt(r.amount)} ${esc(String(r.currency || currentCurrency).toUpperCase())}</div>` : "";
    const refLine = r._ref && r._label !== r._ref ? " · " + esc(r._ref) : "";
    return `<article class="transaction">
      <span style="background:${badgeBg};color:${badgeColor};border-radius:999px;padding:4px 14px;font-size:13px;white-space:nowrap">${esc(r._verb || "عملية")}</span>
      <div class="tx-info"><b>${esc(r._label || r._branch || "عملية")}</b>${amountLine}
      <small>${esc(r._date || "—")}${refLine}${r.details && r.details !== r._label ? " · " + esc(r.details) : ""}</small></div>
    </article>`;
  }).join("");
}
function renderDashboard() {
  if (!currentMember) return;
  const m = currentMember;
  $("name").textContent = m.name || "عضو الصندوق";
  $("serialShow").textContent = currentSerial;
  if ($("phoneShow")) $("phoneShow").textContent = m.phone || "—";
  if ($("joinShow")) $("joinShow").textContent = m.join_date || "—";
  $("memberState").textContent = Number(m.is_active) === 1 || m.is_active === true ? "نشط" : "غير نشط";
  const d = dashboardData(currentCurrency);
  $("currencyTitle").textContent = `إجمالي رصيد الصندوق · ${currencyName(currentCurrency)}`;
  $("balanceValue").textContent = fmt(d.net);
  $("contribValue").textContent = fmt(d.contrib);
  $("incomeValue").textContent = fmt(d.projectIncome);
  $("loanValue").textContent = fmt(d.loanRemaining);
  $("expenseValue").textContent = fmt(d.generalExpense + d.projectExpense);
  $("currencyCode").textContent = currencyName(currentCurrency);
  renderRecent(d.recent);
  document.querySelectorAll("[data-currency]").forEach(b => b.classList.toggle("selected", b.dataset.currency === currentCurrency));
}
$("sync").onclick = async () => {
  try {
    await driveSync(true);
    $("message").textContent = "تم تحديث البيانات بنجاح.";
    if (currentMember) { renderDashboard(); renderReadOnlySections(); }
  } catch (e) {
    const msg = explainError(e);
    $("message").textContent = msg; status(msg, "error");
    if (!databaseReady) setDatabaseReady(false);
  }
};
$("form").onsubmit = async e => {
  e.preventDefault();
  const serial = $("serial").value.trim(), btn = $("submit");
  if (!serial) return;
  btn.disabled = true;
  $("message").textContent = "جارٍ التحقق من العضو في Firebase...";
  try {
    const a = await auth(serial);
    const fbMember = await firebaseMember(serial, a.idToken);
    await verifyAndBindDevice(serial, a.idToken, fbMember);
    currentMember = fbMember; currentSerial = serial; currentToken = a.idToken;
    localStorage.setItem("hilal_session", JSON.stringify({ serial, deviceId: getDeviceId(), refreshToken: a.refreshToken, expiresAt: Date.now() + Number(a.expiresIn || 3600) * 1000 }));
    $("message").textContent = "تم التحقق من الجهاز. جارٍ تحديث قاعدة البيانات...";
    await sql();
    try { await driveSync(false); }
    catch (syncErr) {
      const hasCached = await cached().catch(() => false);
      if (!hasCached) throw syncErr;
      status("تعذر التحديث؛ تم فتح النسخة المحفوظة", "error");
    }
    const localMember = member(serial);
    if (localMember) currentMember = { ...localMember, ...fbMember };
    $("login").hidden = true; $("home").hidden = false; $("logout").hidden = false;
    renderDashboard(); renderReadOnlySections(); loadSuggestions(); startSuggestionPoll(); startDrivePoll();
    $("message").textContent = "";
  } catch (err) { $("message").textContent = explainError(err); }
  finally { btn.disabled = false; }
};
document.querySelectorAll("[data-currency]").forEach(b => b.addEventListener("click", () => { currentCurrency = b.dataset.currency; renderDashboard(); }));
$("logout").onclick = () => {
  localStorage.removeItem("hilal_session");
  currentMember = null; currentSerial = ""; currentToken = "";
  stopSuggestionPoll(); stopDrivePoll();
  $("home").hidden = true; $("login").hidden = false; $("logout").hidden = true;
};
function startSuggestionPoll() { stopSuggestionPoll(); suggestionPoll = setInterval(loadSuggestions, 30000); }
function stopSuggestionPoll() { if (suggestionPoll) { clearInterval(suggestionPoll); suggestionPoll = null; } }
async function restoreSession() {
  const raw = localStorage.getItem("hilal_session");
  if (!raw) return false;
  let session;
  try { session = JSON.parse(raw); } catch (_) { return false; }
  if (!session?.serial || !session?.refreshToken) return false;
  const serial = session.serial;
  $("message").textContent = "جارٍ استعادة الجلسة...";
  const token = await refreshSessionIfNeeded();
  if (!token) return false;
  const fbMember = await firebaseMember(serial, token);
  await verifyAndBindDevice(serial, token, fbMember);
  currentMember = fbMember; currentSerial = serial; currentToken = token;
  await sql();
  const hasCached = await cached().catch(() => false);
  if (!hasCached) await driveSync(false);
  const localMember = member(serial);
  if (localMember) currentMember = { ...localMember, ...fbMember };
  $("login").hidden = true; $("home").hidden = false; $("logout").hidden = false;
  renderDashboard(); renderReadOnlySections(); loadSuggestions();
  startSuggestionPoll(); startDrivePoll();
  $("message").textContent = "";
  syncDriveIfStale(false).catch(() => {});
  return true;
}
(async () => {
  setDatabaseReady(false); readLastSyncTime();
  try {
    await sql();
    const restored = await restoreSession().catch(e => {
      $("message").textContent = explainError(e);
      return false;
    });
    if (!restored) status("جاهز لتسجيل الدخول", "ready");
  } catch (e) {
    status("تعذر تحميل محرك SQLite: " + explainError(e), "error");
    $("message").textContent = "تعذر تحميل محرك قاعدة البيانات. تحقق من الإنترنت ثم أعد فتح الصفحة.";
  }
})();
function suggestionText(s, keys, fallback = "") {
  for (const k of keys) if (s && s[k] !== undefined && s[k] !== null && String(s[k]).trim() !== "") return String(s[k]);
  return fallback;
}
function suggestionVoteValue(v) { if (v === 1 || v === "1" || v === true) return 1; if (v === -1 || v === "-1") return -1; return 0; }
function showSuggestionsMessage(message, error = false) {
  const el = $("suggestionsMessage"); if (!el) return;
  el.textContent = message || ""; el.className = "suggestions-message" + (error ? " error" : "");
}
async function firebaseRequest(path, method = "GET", body) {
  await refreshSessionIfNeeded();
  if (!currentToken) throw Error("انتهت جلسة الدخول. سجّل الدخول مرة أخرى.");
  let response;
  try {
    response = await fetch(`${CFG.db}/${path}.json?auth=${encodeURIComponent(currentToken)}`, {
      method, headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch (e) { throw Error("تعذر الاتصال بقاعدة Firebase: " + explainError(e)); }
  let data = null; try { data = await response.json(); } catch (_) {}
  if (!response.ok) { const detail = typeof data === "string" ? data : (data?.error || `HTTP ${response.status}`); throw Error("رفضت قاعدة Firebase العملية: " + detail); }
  return data;
}
function suggestionVoteCounts(votes) {
  let up = 0, down = 0;
  if (votes && typeof votes === "object") for (const value of Object.values(votes)) { const v = suggestionVoteValue(value); if (v === 1) up++; else if (v === -1) down++; }
  return { up, down };
}
function renderSuggestions(items) {
  const el = $("suggestionsList"); if (!el) return;
  if (!items.length) { el.innerHTML = '<p class="empty">لا توجد مقترحات منشورة حالياً.</p>'; return; }
  el.innerHTML = items.slice(0, 1).map(({ id, data }) => {
    const texts = Object.entries(data)
      .filter(([k, v]) => typeof v === "string" && v.trim() && !["status", "id", "created_by", "author"].includes(k))
      .map(([, v]) => v.trim())
      .filter(v => !/^\d{10,}$/.test(v));
    const byLength = [...new Set(texts)].sort((a, b) => a.length - b.length);
    let title = suggestionText(data, ["title", "name", "subject"], "");
    let desc = suggestionText(data, ["description", "content", "text", "message"], "");
    if (!title && byLength.length) title = byLength[0];
    if (!desc && byLength.length > 1) desc = byLength[byLength.length - 1];
    if (desc === title) desc = byLength.length > 1 ? byLength[byLength.length - 1] : "";
    if (!title) title = "مقترح بدون عنوان";
    if (!desc) desc = "لا يوجد وصف إضافي.";
    let date = suggestionText(data, ["date_text", "created_at", "date", "timestamp"], "");
    if (/^\d{10,}$/.test(String(date))) {
      const n = Number(date);
      date = new Date(n < 1e12 ? n * 1000 : n).toLocaleString("ar-YE");
    }
    const votes = data.votes && typeof data.votes === "object" ? data.votes : {};
    const mine = suggestionVoteValue(votes[currentSerial]);
    const count = suggestionVoteCounts(votes);
    const safeId = esc(id);
    return `<article class="suggestion-card" data-suggestion-id="${safeId}">
      <div class="suggestion-top"><span class="suggestion-bulb${mine !== 0 ? " done" : ""}">💡</span><h3>${esc(title)}</h3><small class="suggestion-date">${esc(date)}</small></div>
      <p class="suggestion-desc">${esc(desc)}</p>
      <div class="suggestion-votes">
        <button type="button" class="vote-btn ${mine === 1 ? "chosen" : ""}" data-vote="1" data-id="${safeId}" ${suggestionsBusy ? "disabled" : ""}>👍 موافق</button>
        <button type="button" class="vote-btn down ${mine === -1 ? "chosen" : ""}" data-vote="-1" data-id="${safeId}" ${suggestionsBusy ? "disabled" : ""}>👎 غير موافق</button>
        <span class="vote-count">👍 ${count.up} · 👎 ${count.down}</span>
      </div>
    </article>`;
  }).join("");
  el.querySelectorAll("[data-vote]").forEach(btn => btn.addEventListener("click", () => castSuggestionVote(btn.dataset.id, Number(btn.dataset.vote))));
}
async function loadSuggestions() {
  if (!currentMember || !currentToken || suggestionsBusy) return;
  const el = $("suggestionsList");
  try {
    const data = await firebaseRequest("suggestions");
    const items = [];
    if (data && typeof data === "object") {
      for (const [id, value] of Object.entries(data)) {
        if (!value || typeof value !== "object") continue;
        if (value.is_active === false || String(value.status || "").toLowerCase() === "closed" || String(value.status || "").toLowerCase() === "archived") continue;
        items.push({ id, data: value });
      }
    }
    items.sort((a, b) => {
      const da = suggestionText(a.data, ["created_at", "date", "timestamp"], "");
      const dbStr = suggestionText(b.data, ["created_at", "date", "timestamp"], "");
      return (dateSortValue(dbStr) - dateSortValue(da)) || dbStr.localeCompare(da);
    });
    renderSuggestions(items); showSuggestionsMessage("");
  } catch (e) {
    if (el) el.innerHTML = `<p class="empty">${esc(explainError(e))}</p>`;
    showSuggestionsMessage(explainError(e), true);
  }
}
async function castSuggestionVote(id, vote) {
  if (!id || !currentSerial || suggestionsBusy) return;
  suggestionsBusy = true; stopSuggestionPoll();
  showSuggestionsMessage("جارٍ حفظ تصويتك...");
  const buttons = document.querySelectorAll(`[data-id="${CSS.escape(id)}"]`);
  buttons.forEach(b => b.disabled = true);
  try {
    const current = await firebaseRequest(`suggestions/${encodeURIComponent(id)}/votes/${encodeURIComponent(currentSerial)}`);
    const old = suggestionVoteValue(current);
    if (old === vote) await firebaseRequest(`suggestions/${encodeURIComponent(id)}/votes/${encodeURIComponent(currentSerial)}`, "DELETE");
    else await firebaseRequest(`suggestions/${encodeURIComponent(id)}/votes/${encodeURIComponent(currentSerial)}`, "PUT", vote);
    showSuggestionsMessage(old === vote ? "تم إلغاء تصويتك." : "تم تسجيل تصويتك.");
    suggestionsBusy = false; await loadSuggestions();
  } catch (e) { showSuggestionsMessage(explainError(e), true); buttons.forEach(b => b.disabled = false); }
  finally { suggestionsBusy = false; if (currentMember) startSuggestionPoll(); }
}
$("refreshSuggestions")?.addEventListener("click", loadSuggestions);
function rows(sqlText, params = []) {
  if (!db) return [];
  try {
    const r = db.exec(sqlText, params);
    if (!r.length) return [];
    return r[0].values.map(v => Object.fromEntries(r[0].columns.map((c, i) => [c, v[i]])));
  } catch (e) { console.warn("SQL read failed", sqlText, e); return []; }
}
function hasTable(name) { return !!db?.exec("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name=?", [name]).length; }
function money(v) { return fmt(Number(v) || 0); }
function textMatch(row, keys, q) { if (!q) return true; return keys.some(k => String(row[k] ?? "").toLocaleLowerCase().includes(q)); }
let memberFilter = "ALL", contribFilter = "ALL", loanFilter = "ACTIVE", expenseSort = 0, memberMaster = [];
function normalizeCurrency(v) {
  const x = String(v || "").toUpperCase();
  if (x.includes("SAR") || x.includes("سعودي") || x.includes("ر.س")) return "SAR";
  if (x.includes("USD") || x.includes("دولار") || x.includes("$")) return "USD";
  if (x.includes("YER") || x.includes("يمني") || x.includes("ر.ي") || !x) return "YER";
  return x;
}
function reportRows() { return hasTable("v_member_final_report") ? rows("SELECT * FROM v_member_final_report") : []; }
function loadMemberReports() {
  const members = rows("SELECT id,name,phone FROM members ORDER BY name ASC");
  const byId = new Map(members.map(m => [Number(m.id), { ...m, currencies: { YER: { contrib: 0, loans: 0, repay: 0, rem: 0 }, SAR: { contrib: 0, loans: 0, repay: 0, rem: 0 }, USD: { contrib: 0, loans: 0, repay: 0, rem: 0 } } }]));
  for (const r of reportRows()) {
    const id = Number(r.member_id ?? r.COL_MEMBER_ID ?? r.id), m = byId.get(id);
    if (!m) continue;
    const c = normalizeCurrency(r.currency ?? r.COL_CURRENCY), d = m.currencies[c] || (m.currencies[c] = { contrib: 0, loans: 0, repay: 0, rem: 0 });
    d.contrib += Number(r.contributions_total ?? r.COL_CONTRIBUTIONS_TOTAL) || 0;
    d.loans += Number(r.loans_total ?? r.COL_LOANS_TOTAL) || 0;
    d.repay += Number(r.repayments_total ?? r.COL_REPAYMENTS_TOTAL) || 0;
    d.rem += Number(r.loans_remaining ?? r.COL_LOANS_REMAINING) || 0;
  }
  memberMaster = [...byId.values()]; renderMemberReports();
}
function renderMemberReports() {
  const q = ($("memberSearch")?.value || "").trim().toLocaleLowerCase();
  const list = memberMaster.filter(m => {
    if (!textMatch(m, ["name", "phone"], q)) return false;
    const vals = Object.values(m.currencies);
    const rem = vals.reduce((a, x) => a + x.rem, 0), con = vals.reduce((a, x) => a + x.contrib, 0);
    if (memberFilter === "WITH_LOANS") return rem > 1e-4;
    if (memberFilter === "NO_DUES") return rem <= 1e-4;
    if (memberFilter === "ACTIVE") return con > 1e-4 || rem > 1e-4;
    return true;
  });
  $("membersList").innerHTML = list.length ? list.map(m => {
    const vals = ["YER", "SAR", "USD"].map(c => {
      const d = m.currencies[c] || { contrib: 0, loans: 0, repay: 0, rem: 0 };
      return `<div class="member-currency"><strong>${c}</strong><span>مساهمات<br><b>${money(d.contrib)}</b><br><button class="detail-link" data-member-detail="contrib" data-mid="${m.id}" data-cur="${c}">التفاصيل</button></span><span>قروض / متبقي<br><b>${money(d.loans)} / ${money(d.rem)}</b><br><button class="detail-link" data-member-detail="loans" data-mid="${m.id}" data-cur="${c}">التفاصيل</button></span><span>سداد<br><b>${money(d.repay)}</b><br><button class="detail-link" data-member-detail="repay" data-mid="${m.id}" data-cur="${c}">التفاصيل</button></span></div>`;
    }).join("");
    const rem = Object.values(m.currencies).reduce((a, x) => a + x.rem, 0), con = Object.values(m.currencies).reduce((a, x) => a + x.contrib, 0);
    return `<article class="data-card member-card"><div class="data-card-head"><div><b>${esc(m.name || "—")}</b><small>${esc(m.phone || "—")}</small></div><span class="member-badge">${rem > 1e-4 ? "عليه قرض" : con > 1e-4 ? "عضو مساهم" : "عضو بالصندوق"}</span></div><div class="member-currencies">${vals}</div><small>اضغط «التفاصيل» لعرض الحركات</small></article>`;
  }).join("") : '<p class="empty">لا توجد نتائج مطابقة.</p>';
  $("membersList").querySelectorAll("[data-member-detail]").forEach(b => b.addEventListener("click", () => showMemberDetails(Number(b.dataset.mid), b.dataset.cur, b.dataset.memberDetail)));
}
function showMemberDetails(memberId, currency, type) {
  const m = memberMaster.find(x => Number(x.id) === memberId);
  if (!m) return;
  let title = "", items = [];
  if (type === "contrib") {
    title = "تفاصيل المساهمات";
    items = rows("SELECT date_text,kind,amount,details,currency FROM member_transactions WHERE member_id=? ORDER BY id DESC", [memberId]).filter(x => normalizeCurrency(x.currency || currency) === currency);
  } else if (type === "loans") {
    title = "تفاصيل القروض";
    items = rows("SELECT id,date_text,created_at,total_amount,remaining_amount,reason,currency FROM loans WHERE member_id=? ORDER BY id DESC", [memberId]).filter(x => normalizeCurrency(x.currency) === currency).map(x => ({ ...x, amount: x.total_amount ?? x.amount }));
  } else {
    title = "تفاصيل السداد";
    const loanIds = rows("SELECT id FROM loans WHERE member_id=?", [memberId]).map(x => Number(x.id));
    items = tableRows("loan_transactions", 10000).filter(x => loanIds.includes(Number(x.loan_id)) && (String(x.kind) === "2" || String(x.kind) === "3") && normalizeCurrency(x.currency || currency) === currency)
      .map(x => ({ date_text: x.date_text || x.created_at, amount: x.amount, details: x.details, loan_id: x.loan_id }));
  }
  const html = items.length ? items.map(x => `<article class="data-card"><div class="data-card-head"><b>${esc(x.date_text || x.created_at || "—")}</b><strong>${money(x.amount ?? x.total_amount)} ${currency}</strong></div><small>${esc(x.details || x.reason || x.kind || ("قرض رقم " + (x.loan_id || x.id || "")))}</small></article>`).join("") : '<p class="empty">لا توجد تفاصيل لهذه العملة.</p>';
  $("memberDetailsTitle").textContent = `${title} · ${m.name} · ${currency}`;
  $("memberDetailsBody").innerHTML = html;
  $("memberDetailsModal").hidden = false;
}
$("closeMemberDetails")?.addEventListener("click", () => { $("memberDetailsModal").hidden = true; });
$("memberDetailsModal")?.addEventListener("click", e => { if (e.target.id === "memberDetailsModal") e.target.hidden = true; });
function loadContributionRows() {
  const members = new Map(rows("SELECT id,name FROM members").map(m => [Number(m.id), m.name]));
  return tableRows("member_transactions", 10000).filter(r => active(r)).map(r => ({ ...r, memberName: members.get(Number(r.member_id)) || `عضو #${r.member_id}` }));
}
function renderContributions() {
  const q = ($("contribSearch").value || "").trim().toLocaleLowerCase();
  const filtered = loadContributionRows().filter(r => (contribFilter === "ALL" || normalizeCurrency(r.currency) === contribFilter) && textMatch(r, ["memberName", "details"], q));
  const totalsByCur = {};
  for (const r of filtered) { const c = normalizeCurrency(r.currency); totalsByCur[c] = (totalsByCur[c] || 0) + (Number(r.amount) || 0); }
  $("contribTotal").textContent = `${filtered.length} عملية · ${formatTotalsByCurrency(totalsByCur)}`;
  $("contributionsList").innerHTML = filtered.length ? filtered.map(r => `<article class="data-card"><div class="data-card-head"><b>${esc(r.memberName)}</b><strong class="data-amount">${money(r.amount)} ${esc(normalizeCurrency(r.currency))}</strong></div><div class="data-meta"><span>${esc(r.date_text || "—")}</span><span>${esc(r.details || "")}</span></div></article>`).join("") : '<p class="empty">لا توجد مساهمات مطابقة.</p>';
}
function renderLoans() {
  const members = new Map(rows("SELECT id,name FROM members").map(m => [Number(m.id), m.name]));
  const all = tableRows("loans", 10000).map(r => ({ ...r, memberName: members.get(Number(r.member_id)) || `عضو #${r.member_id}`, remaining: Number(r.remaining_amount) || 0, total: Number(r.total_amount ?? r.amount) || 0, archived: Number(r.archived) || 0 }));
  const q = ($("loanSearch").value || "").trim().toLocaleLowerCase();
  const filtered = all.filter(r => {
    const done = r.archived === 1 || r.remaining <= 1e-4;
    if (loanFilter === "ACTIVE" && done) return false;
    if (loanFilter === "PAID" && !done) return false;
    return textMatch(r, ["memberName", "reason"], q);
  });
  const remByCur = {};
  for (const r of all) if (!r.archived && r.remaining > 1e-4) { const c = normalizeCurrency(r.currency); remByCur[c] = (remByCur[c] || 0) + r.remaining; }
  $("loansTotals").textContent = `متبقي: ${formatTotalsByCurrency(remByCur)}`;
  $("loansList").innerHTML = filtered.length ? filtered.map(r => `<article class="data-card"><div class="data-card-head"><b>${esc(r.memberName)}</b><strong class="data-amount">${money(r.total)} ${esc(normalizeCurrency(r.currency))}</strong></div><div class="data-meta"><span>${esc(r.created_at || r.date_text || "—")}</span><span>${esc(r.reason || "")}</span><span>المسدد: ${money(Math.max(0, r.total - r.remaining))}</span><span>المتبقي: ${money(r.remaining)}</span><span>${r.archived || r.remaining <= 1e-4 ? "مسدد" : "نشط"}</span></div></article>`).join("") : '<p class="empty">لا توجد قروض مطابقة.</p>';
}
function renderProjects() {
  const q = ($("projectSearch")?.value || "").trim().toLocaleLowerCase();
  const projectNames = new Map(tableRows("projects", 10000).map(p => [Number(p.id), p.name || p.title || p.project_name || `مشروع #${p.id}`]));
  const list = tableRows("project_transactions", 10000).filter(r => active(r)).map(r => {
    const pid = Number(r.project_id ?? r.projectId ?? r.project);
    const projectName = r.project_name || r.projectName || r.project_title || projectNames.get(pid) || (Number.isFinite(pid) && pid ? `مشروع #${pid}` : "مشروع");
    const kind = String(r.kind || r.type || "").trim();
    const kindLabel = kind === "توريد" ? "توريد للمشروع" : kind === "صرف" ? "صرف للمشروع" : kind || "حركة مشروع";
    return { ...r, projectName, kindLabel };
  }).filter(r => textMatch(r, ["projectName", "kindLabel", "details", "currency"], q));
  $("projectsCount").textContent = `${list.length} حركة`;
  $("projectsList").innerHTML = list.length ? list.map(r => `<article class="data-card"><div class="data-card-head"><div><b>${esc(r.projectName)}</b><small>${esc(r.kindLabel)}</small></div><strong class="data-amount">${money(r.amount)} ${esc(normalizeCurrency(r.currency))}</strong></div><div class="data-meta"><span>${esc(r.date_text || r.created_at || r.date || "—")}</span><span>${esc(r.details || "")}</span></div></article>`).join("") : '<p class="empty">لا توجد حركات مشاريع مطابقة.</p>';
}
function renderExpenses() {
  const q = ($("expenseSearch").value || "").trim().toLocaleLowerCase();
  let list = tableRows("expense_transactions", 10000).filter(r => active(r));
  list = list.filter(r => textMatch(r, ["title", "currency", "details"], q) || String(r.amount ?? "").includes(q));
  list.sort((a, b) => expenseSort === 1 ? (Number(b.amount) || 0) - (Number(a.amount) || 0) : expenseSort === 2 ? (Number(a.amount) || 0) - (Number(b.amount) || 0) : (Number(b.id) || 0) - (Number(a.id) || 0));
  $("expensesCount").textContent = `${list.length} مصروف`;
  $("expensesList").innerHTML = list.length ? list.map(r => `<article class="data-card"><div class="data-card-head"><b>${esc(r.title || "مصروف")}</b><strong class="data-amount">${money(r.amount)} ${esc(normalizeCurrency(r.currency))}</strong></div><div class="data-meta"><span>${esc(r.date_text || "—")}</span><span>${esc(r.details || "")}</span></div></article>`).join("") : '<p class="empty">لا توجد مصروفات مطابقة.</p>';
}
function renderReadOnlySections() { if (!db) return; loadMemberReports(); renderProjects(); renderContributions(); renderLoans(); renderExpenses(); }
$("memberSearch")?.addEventListener("input", renderMemberReports);
$("projectSearch")?.addEventListener("input", renderProjects);
$("contribSearch")?.addEventListener("input", renderContributions);
$("loanSearch")?.addEventListener("input", renderLoans);
$("expenseSearch")?.addEventListener("input", renderExpenses);
document.querySelectorAll("[data-filter]").forEach(b => b.addEventListener("click", () => { memberFilter = b.dataset.filter; document.querySelectorAll("[data-filter]").forEach(x => x.classList.toggle("selected", x === b)); renderMemberReports(); }));
document.querySelectorAll("[data-currency-filter]").forEach(b => b.addEventListener("click", () => { contribFilter = b.dataset.currencyFilter; document.querySelectorAll("[data-currency-filter]").forEach(x => x.classList.toggle("selected", x === b)); renderContributions(); }));
document.querySelectorAll("[data-loan-filter]").forEach(b => b.addEventListener("click", () => { loanFilter = b.dataset.loanFilter; document.querySelectorAll("[data-loan-filter]").forEach(x => x.classList.toggle("selected", x === b)); renderLoans(); }));
document.querySelectorAll("[data-sort]").forEach(b => b.addEventListener("click", () => { expenseSort = Number(b.dataset.sort); document.querySelectorAll("[data-sort]").forEach(x => x.classList.toggle("selected", x === b)); renderExpenses(); }));
const pageTargets = { home: "pageHome", members: "pageMembers", projects: "navProjectsTarget", contributions: "navContributionsTarget", loans: "navLoansTarget", expenses: "navExpensesTarget" };
function showAppPage(name) {
  for (const [key, id] of Object.entries(pageTargets)) { const page = $(id); if (page) page.hidden = key !== name; }
  document.querySelectorAll("[data-nav]").forEach(x => x.classList.toggle("active", x.dataset.nav === name));
  window.scrollTo({ top: 0, behavior: "smooth" });
}
document.querySelectorAll("[data-nav]").forEach(btn => btn.addEventListener("click", () => showAppPage(btn.dataset.nav)));
showAppPage("home");