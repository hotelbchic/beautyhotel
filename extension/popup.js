/* eslint-disable */
// popup：顯示已抓資料、儲存 GitHub 設定、把抓到的房價推送到 repo 的 data/latest.json
// + data/history/<入住日>.json（給 Phase D 歷史趨勢用）。

const ALL_IDS = ["own","bchic","qiancai","roumei","shemei","zhenmei","tianjin","yunfu","apt35","napt"];
const CFG_KEY = "bhConfig";

const $ = (id) => document.getElementById(id);
const getScrapes = () => new Promise((r) => chrome.storage.local.get(["bhScrapes"], (o) => r(o.bhScrapes || [])));
const getCfg = () => new Promise((r) => chrome.storage.local.get([CFG_KEY], (o) => r(o[CFG_KEY] || {})));

function setStatus(el, msg, kind) {
  el.className = "status show " + (kind || "info");
  el.innerHTML = msg;
}
function clearStatus(el) { el.className = "status"; el.innerHTML = ""; }

// ---- 列表 + 日期下拉 ----
async function render() {
  const arr = await getScrapes();
  $("count").textContent = arr.length;

  // 列表（依時間新到舊，top 20）
  const listEl = $("list");
  if (arr.length === 0) {
    listEl.innerHTML = `<div class="empty">尚未抓取任何資料</div>`;
  } else {
    const sorted = [...arr].sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 20);
    listEl.innerHTML = sorted.map((e) => {
      const vals = Object.values(e.prices).filter((v) => typeof v === "number");
      const min = vals.length ? Math.min(...vals) : "—";
      return `<div class="row">
        <div><div class="name">${e.hotelId}</div><div class="date">${e.checkin || "?"}</div></div>
        <div style="text-align:right;font-weight:700;">$${min}</div>
      </div>`;
    }).join("");
  }

  // 入住日下拉（distinct checkin，依該日最新 scrape 時間排序）
  const sel = $("pushDate");
  const byDate = {};
  arr.forEach((e) => {
    if (!e.checkin) return;
    if (!byDate[e.checkin]) byDate[e.checkin] = { count: 0, ts: 0 };
    byDate[e.checkin].count++;
    byDate[e.checkin].ts = Math.max(byDate[e.checkin].ts, e.ts || 0);
  });
  const dates = Object.keys(byDate).sort((a, b) => byDate[b].ts - byDate[a].ts);
  sel.innerHTML = dates.length
    ? dates.map((d) => `<option value="${d}">${d}（${byDate[d].count} 間）</option>`).join("")
    : `<option value="">尚無資料</option>`;
  $("push").disabled = dates.length === 0;
}

// ---- 把某入住日的 scrapes 組成 latest.json 結構 ----
async function buildSnapshot(checkin) {
  const arr = await getScrapes();
  const forDate = arr.filter((e) => e.checkin === checkin);
  const hotels = {};
  ALL_IDS.forEach((id) => { hotels[id] = { agoda: null, trip: null, booking: null }; });
  forDate.forEach((e) => {
    hotels[e.hotelId] = {
      agoda: e.prices.agoda ?? null,
      trip: e.prices.trip ?? null,
      booking: e.prices.booking ?? null,
    };
  });
  // checkout = checkin + 1 天；星期幾與週末判斷（checkin 格式 MM-DD，補今年年份）
  let checkout = null, dayOfWeek = "", isWeekend = false;
  const m = checkin.match(/(\d{2})-(\d{2})/);
  if (m) {
    const year = new Date().getFullYear();
    const ci = new Date(year, +m[1] - 1, +m[2]);
    const co = new Date(ci.getTime() + 86400000);
    checkout = `${String(co.getMonth() + 1).padStart(2, "0")}-${String(co.getDate()).padStart(2, "0")}`;
    const names = ["週日","週一","週二","週三","週四","週五","週六"];
    dayOfWeek = names[ci.getDay()];
    isWeekend = ci.getDay() === 5 || ci.getDay() === 6; // 五、六入住算週末
  }
  const now = new Date();
  const scrapeDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return {
    schemaVersion: 1,
    lastUpdated: now.toISOString(),
    scrapeDate,            // 抓這份的日期（給歷史趨勢用 x 軸）
    checkin, checkout, dayOfWeek, isWeekend,
    source: "beautyhotel-sync extension push",
    hotels,
  };
}

// ---- 雲梯後端：讀/寫檔（取代 GitHub API）----
const CLOUDLIFT_BASE = "https://price-radar.app.saltycloud.ai";
const INGEST_SECRET = self.BH_INGEST_SECRET || ""; // 來自 secret.js(不進版控)
function dpath(p) { return String(p).replace(/^data\//, ""); }
async function ghGetJson(path, cfg) {
  try {
    const res = await fetch(`${CLOUDLIFT_BASE}/data/${dpath(path)}?t=${Date.now()}`, { cache: "no-store" });
    if (res.ok) return { json: await res.json(), sha: undefined };
  } catch (e) {}
  return { json: null, sha: undefined };
}
async function ghPut(path, obj, message, cfg, sha) {
  const secret = (cfg && cfg.ingestSecret) || INGEST_SECRET;
  const res = await fetch(`${CLOUDLIFT_BASE}/api/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-ingest-secret": secret },
    body: JSON.stringify({ path: dpath(path), content: obj }),
  });
  if (!res.ok) throw new Error(`寫入 ${path} 失敗：${res.status} ${(await res.text()).slice(0, 120)}`);
  return res.json();
}

// ---- 推送 ----
async function doPush() {
  const st = $("pushStatus");
  const cfg = await getCfg();
  cfg.repo = cfg.repo || "hotelbchic/beautyhotel";
  cfg.branch = cfg.branch || "main";

  const checkin = $("pushDate").value;
  if (!checkin) { setStatus(st, "❌ 沒有可發布的日期", "err"); return; }

  $("push").disabled = true;
  setStatus(st, "⏳ 正在推送 latest.json …", "info");
  try {
    const snap = await buildSnapshot(checkin);
    const sd = snap.scrapeDate;
    await ghPut("data/latest.json", snap, `data: 更新 ${checkin} 房價 (extension)`, cfg);

    setStatus(st, "⏳ latest.json 完成，寫入歷史快照 …", "info");
    // 歷史檔以「抓取日期」命名：每天一份，記錄「那天看到的價」→ 可看 pickup 趨勢
    await ghPut(`data/history/${sd}.json`, snap, `data: 歷史快照 ${sd} (extension)`, cfg);

    // 維護 history/index.json（檔案清單，給比價表的歷史趨勢分頁讀）
    const idx = await ghGetJson("data/history/index.json", cfg);
    const list = Array.isArray(idx.json) ? idx.json : [];
    if (!list.includes(sd)) list.push(sd);
    list.sort();
    await ghPut("data/history/index.json", list, `data: 更新歷史索引 (${sd})`, cfg, idx.sha);

    setStatus(st, `✅ 推送成功！<br>雲梯即時更新，手機開比價表即可看到 ${checkin} 的房價。`, "ok");
  } catch (e) {
    setStatus(st, `❌ ${e.message || e}`, "err");
  } finally {
    $("push").disabled = false;
  }
}

// ---- 設定存讀（GitHub 設定已移除，資料改存雲梯，保留空函式相容舊呼叫）----
async function loadCfgToForm() {}
function saveCfg() {}

// ---- 補推歷史：把擴充本機存的每一天資料，一次補推到雲梯 ----
function _snapMeta(mmdd, year) {
  let checkout = null, dayOfWeek = "", isWeekend = false;
  const m = mmdd.match(/(\d{2})-(\d{2})/);
  if (m) {
    const ci = new Date(year, +m[1] - 1, +m[2]);
    const co = new Date(ci.getTime() + 86400000);
    checkout = `${String(co.getMonth() + 1).padStart(2, "0")}-${String(co.getDate()).padStart(2, "0")}`;
    dayOfWeek = ["週日","週一","週二","週三","週四","週五","週六"][ci.getDay()];
    isWeekend = ci.getDay() === 5 || ci.getDay() === 6;
  }
  return { checkout, dayOfWeek, isWeekend };
}
async function recoverHistory() {
  const st = $("pushStatus");
  const arr = await getScrapes();
  const today = new Date().toISOString().slice(0, 10);
  const year = new Date().getFullYear();
  // 依入住日分組（本機每個 hotel@日期 只留最新一筆）
  const byDate = {};
  arr.forEach((e) => {
    if (!e.checkin) return;
    const iso = `${year}-${e.checkin}`;
    if (iso > today) return; // 未來日期不當歷史
    (byDate[e.checkin] = byDate[e.checkin] || []).push(e);
  });
  const dates = Object.keys(byDate).sort();
  if (!dates.length) { setStatus(st, "沒有可補推的資料", "err"); return; }
  $("recover").disabled = true;
  let ok = 0; const idxDates = [];
  for (let i = 0; i < dates.length; i++) {
    const mmdd = dates[i];
    setStatus(st, `⏳ 補推 ${i + 1}/${dates.length}：${year}-${mmdd} …`, "info");
    const hotels = {};
    ALL_IDS.forEach((id) => { hotels[id] = { agoda: null, trip: null, booking: null }; });
    byDate[mmdd].forEach((e) => {
      hotels[e.hotelId] = { agoda: e.prices.agoda ?? null, trip: e.prices.trip ?? null, booking: e.prices.booking ?? null };
    });
    const meta = _snapMeta(mmdd, year);
    const scrapeDate = `${year}-${mmdd}`;
    const snap = { schemaVersion: 1, lastUpdated: new Date().toISOString(), scrapeDate, checkin: mmdd,
      checkout: meta.checkout, dayOfWeek: meta.dayOfWeek, isWeekend: meta.isWeekend, source: "recovered", hotels };
    try { await ghPut(`data/history/${scrapeDate}.json`, snap, `recover ${scrapeDate}`, {}); idxDates.push(scrapeDate); ok++; }
    catch (e) { /* 個別失敗略過，繼續補 */ }
  }
  // 合併歷史索引
  try {
    const idx = await ghGetJson("data/history/index.json", {});
    const existing = Array.isArray(idx.json) ? idx.json : [];
    const merged = Array.from(new Set(existing.concat(idxDates))).sort();
    await ghPut("data/history/index.json", merged, "recover index", {});
  } catch (e) {}
  $("recover").disabled = false;
  setStatus(st, `✅ 補推完成！共補 ${ok} 天到雲梯。到比價表看「歷史趨勢／調閱歷史價格」就有 7～9 月了。`, "ok");
}

// ---- 抓指定日期區間 ----
function _isoOf(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
function rangeDaysCount() {
  const a = $("rangeStart").value, b = $("rangeEnd").value;
  if (!a || !b) return null;
  return Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000) + 1;
}
function refreshRangeHint() {
  const el = $("rangeHint"); const n = rangeDaysCount();
  if (n === null) { el.textContent = "請選開始與結束日期"; return false; }
  if (n < 1) { el.textContent = "結束日不能早於開始日"; return false; }
  if (n > 62) { el.textContent = `${n} 天太多，最多 62 天`; return false; }
  const mins = Math.ceil(n * 10 * 8 / 60);
  el.textContent = `共 ${n} 天 × 10 間 ≈ ${n * 10} 次，約 ${mins} 分鐘${n > 20 ? "（較久，放著讓它跑）" : ""}`;
  return true;
}
function initRange() {
  const today = new Date(), end = new Date(today.getTime() + 13 * 86400000);
  $("rangeStart").value = _isoOf(today); $("rangeStart").min = _isoOf(today);
  $("rangeEnd").value = _isoOf(end); $("rangeEnd").min = _isoOf(today);
  $("rangeStart").onchange = refreshRangeHint;
  $("rangeEnd").onchange = refreshRangeHint;
  refreshRangeHint();
  $("rangeScan").onclick = () => {
    if (!refreshRangeHint()) { setStatus($("rangeScanStatus"), "⚠️ " + $("rangeHint").textContent, "err"); return; }
    const startISO = $("rangeStart").value, endISO = $("rangeEnd").value;
    chrome.runtime.sendMessage({ type: "startRangeScan", startISO, endISO }, (resp) => {
      if (resp && resp.started) {
        setStatus($("rangeScanStatus"), `⏳ 開始抓 ${startISO} ~ ${endISO}，會彈出新視窗自動跑，跑完自動關。可關掉此彈窗。`, "info");
        startAutoPoll();
      } else {
        setStatus($("rangeScanStatus"), "⚠️ 已經有工作在跑了，等它跑完再試", "err");
      }
    });
  };
}

// ---- 一鍵全抓 + 推送 ----
let autoPollTimer = null;
function renderAutoStatus(s) {
  const el = $("autoStatus");
  if (!s) { clearStatus(el); return; }
  const kind = s.error ? "err" : s.done ? "ok" : "info";
  const head = s.running ? `⏳ (${s.i}/${s.total}) ` : "";
  setStatus(el, head + (s.msg || ""), kind);
  $("auto").disabled = !!s.running;
}
function startAutoPoll() {
  if (autoPollTimer) clearInterval(autoPollTimer);
  autoPollTimer = setInterval(() => {
    chrome.storage.local.get(["bhAutoStatus"], (r) => {
      renderAutoStatus(r.bhAutoStatus);
      if (r.bhAutoStatus && r.bhAutoStatus.done) { clearInterval(autoPollTimer); autoPollTimer = null; render(); }
    });
  }, 1000);
}

document.addEventListener("DOMContentLoaded", () => {
  $("auto").onclick = () => {
    chrome.runtime.sendMessage({ type: "startAutoBatch" }, (resp) => {
      if (resp && resp.started) {
        setStatus($("autoStatus"), "⏳ 已開始，請看新開的分頁逐間跑…可關掉此視窗，跑完再開來看結果", "info");
        $("auto").disabled = true;
        startAutoPoll();
      } else {
        setStatus($("autoStatus"), "⚠️ 已經在跑了", "info");
      }
    });
  };
  // 開啟時若正在跑，接續顯示
  chrome.storage.local.get(["bhAutoStatus"], (r) => {
    if (r.bhAutoStatus) { renderAutoStatus(r.bhAutoStatus); if (r.bhAutoStatus.running) startAutoPoll(); }
  });

  $("open-bh").onclick = () => chrome.tabs.create({ url: "https://price-radar.app.saltycloud.ai/" });
  $("open-gt").onclick = () => chrome.tabs.create({ url: "https://www.google.com/travel/hotels?hl=zh-TW&gl=tw" });
  $("clear").onclick = () => {
    if (!confirm("確定要清空所有抓取的房價資料？")) return;
    chrome.storage.local.set({ bhScrapes: [] }, render);
  };
  $("push").onclick = doPush;
  if ($("recover")) $("recover").onclick = recoverHistory;
  if ($("saveCfg")) $("saveCfg").onclick = saveCfg;

  // ---- 每天自動排程 ----
  chrome.storage.local.get(["bhConfig"], (r) => {
    const c = r.bhConfig || {};
    $("schedOn").checked = c.scheduleEnabled !== false;
    const hh = String(typeof c.scheduleHour === "number" ? c.scheduleHour : 9).padStart(2, "0");
    const mm = String(typeof c.scheduleMinute === "number" ? c.scheduleMinute : 30).padStart(2, "0");
    $("schedTime").value = `${hh}:${mm}`;
    // 14 天日曆排程
    $("rangeSchedOn").checked = !!c.rangeScheduleEnabled;
    $("rangeSchedDays").value = (typeof c.rangeScheduleDays === "number" && c.rangeScheduleDays > 0) ? c.rangeScheduleDays : 3;
    const rhh = String(typeof c.rangeScheduleHour === "number" ? c.rangeScheduleHour : 3).padStart(2, "0");
    const rmm = String(typeof c.rangeScheduleMinute === "number" ? c.rangeScheduleMinute : 0).padStart(2, "0");
    $("rangeSchedTime").value = `${rhh}:${rmm}`;
  });
  $("schedSave").onclick = () => {
    const [hh, mm] = ($("schedTime").value || "09:30").split(":").map(Number);
    chrome.storage.local.get(["bhConfig"], (r) => {
      const c = r.bhConfig || {};
      c.scheduleEnabled = $("schedOn").checked;
      c.scheduleHour = hh; c.scheduleMinute = mm;
      chrome.storage.local.set({ bhConfig: c }, () => {
        chrome.runtime.sendMessage({ type: "setupAlarm" }, () => {
          setStatus($("schedStatus"), c.scheduleEnabled ? `✅ 已設定每天 ${String(hh).padStart(2,"0")}:${String(mm).padStart(2,"0")} 自動抓今日比價` : "⏸ 已關閉今日比價排程", "ok");
          setTimeout(() => clearStatus($("schedStatus")), 3000);
        });
      });
    });
  };
  $("rangeSchedSave").onclick = () => {
    const [hh, mm] = ($("rangeSchedTime").value || "03:00").split(":").map(Number);
    const days = Math.max(1, Math.min(30, parseInt($("rangeSchedDays").value) || 3));
    chrome.storage.local.get(["bhConfig"], (r) => {
      const c = r.bhConfig || {};
      c.rangeScheduleEnabled = $("rangeSchedOn").checked;
      c.rangeScheduleHour = hh; c.rangeScheduleMinute = mm; c.rangeScheduleDays = days;
      chrome.storage.local.set({ bhConfig: c }, () => {
        chrome.runtime.sendMessage({ type: "setupAlarm" }, () => {
          setStatus($("rangeSchedStatus"), c.rangeScheduleEnabled ? `✅ 已設定每 ${days} 天 ${String(hh).padStart(2,"0")}:${String(mm).padStart(2,"0")} 自動抓 14 天日曆` : "⏸ 已關閉 14 天日曆排程", "ok");
          setTimeout(() => clearStatus($("rangeSchedStatus")), 3500);
        });
      });
    });
  };

  loadCfgToForm();
  initRange();
  render();
});
