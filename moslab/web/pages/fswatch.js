/* fswatch — change-log observatory (MOS 4.3.6 journaling FS, live).
 *
 * Two large sections under the smart accordion (an open one collapses and
 * merges the other into the single bar, as on fatsim):
 * - Directory event stream: ReadDirectoryChangesW driven by the backend
 *   watcher session; start/stop on a picked directory (subtree toggle),
 *   per-reason colored rows with a diff-based entry animation, type
 *   filters, pause (polling stops, catch-up pull on resume) and an
 *   events-per-second sparkline. Polling ticks only while the page is
 *   connected; the session itself keeps recording while you navigate away
 *   and the next mount catches up from the last sequence number.
 * - Volume USN journal: one-shot snapshot of the Change Journal (admin-
 *   gated server-side); a non-admin caller gets the one-line neutral note
 *   and stays on the directory-level stream.
 */
import { apiGet, apiPost, pickPath } from "../api.js";
import { t as translate } from "../i18n.js";
import { claim } from "../handoff.js";
import { icon } from "../icons.js";
import { adminTag, isAdmin, restartEntry, wireRestart } from "../elevate.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function hex64(n) {
  return "0x" + BigInt(n).toString(16).toUpperCase().padStart(16, "0");
}

function shortTs(iso) {
  return iso ? iso.replace("T", " ").replace(/(\.\d{3})\d*(\+|-)\d\d(:\d\d)$/, "$1$2$3") : "—";
}

const ACTIONS = ["added", "removed", "modified", "renamed"];
const ACTION_LABELS = {
  added: "新增", removed: "删除", modified: "修改", renamed: "重命名",
};

/* USN reason families for badge coloring (the raw bit names stay as-is) */
function reasonFamily(name) {
  if (name.startsWith("FILE_CREATE") || name.startsWith("DATA_EXTEND")) return "add";
  if (name.startsWith("FILE_DELETE") || name.startsWith("DATA_TRUNCATION")) return "del";
  if (name.startsWith("RENAME")) return "ren";
  if (name === "CLOSE") return "dim";
  return "mod";
}

const POLL_MS = 800;
const ROWS_MAX = 300;
const SPARK_N = 60;

const errKindText = {
  journal_inactive: "此卷未启用变更日志",
  access_denied: "拒绝访问",
  query_failed: "查询失败",
  not_found: "路径不存在",
  invalid_path: "路径无效",
  open_failed: "打开失败",
};

function errText(e) {
  return translate(errKindText[e?.code] || e?.message || String(e));
}

function win32Note(e) {
  return e?.detail?.win32 !== undefined
    ? ` <span class="fw-ev-ts">win32 ${e.detail.win32}${e.detail.ioctl ? ` · ${e.detail.ioctl}` : ""}</span>`
    : "";
}

export async function mount(el) {
  const admin = await isAdmin();
  const handed = claim("fswatch");
  const handedPath = handed?.type === "path" ? String(handed.payload?.path || "") : "";

  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("变更日志")}<span class="page-hint" title="${esc(translate("目录事件流实时显示文件的建删改与重命名；卷级 USN 快照需要管理员权限，受限时只显示目录级事件。"))}">?</span></h1>
      <p>${translate("一个观察目录事件流与卷级 USN 记录的界面。")}</p>
    </div>
    <div class="fw-wrap">
      <div class="fa-row">
        <input id="fw-path" class="mono" type="text" spellcheck="false"
               placeholder="${translate("输入本机任意目录")}"
               title="${translate("要监视的目录，事件按相对路径显示")}">
        <button id="fw-pick" type="button" class="as-btn" data-tip="${esc(translate("弹出系统目录选择对话框，选中路径自动填入"))}">${translate("选择")}</button>
        <label class="fa-check" title="${translate("子目录内的变更也纳入事件流")}">
          <input type="checkbox" id="fw-subtree" checked>${translate("包含子目录")}
        </label>
        <button id="fw-toggle" type="button" class="as-btn" data-tip="${translate("起停监视会话，停止后已收事件保留在列表里")}">${translate("开始监视")}</button>
        <button id="fw-send" type="button" class="as-btn" data-tip="${translate("把当前路径发送到文件档案等其他页面")}">${translate("发送")}</button>
        <span id="fw-err" class="vmp-err"></span>
      </div>
      <div id="fw-empty" class="panel placeholder-panel">
        <span class="ph-ico">${icon("history")}</span>
        <span>${translate("选定一个目录开始监视，文件变更会逐条出现在这里。")}</span>
      </div>
      <div id="fw-cards" style="display:none">
        <section class="sync-sec open" data-size="lg" id="fw-sec-stream">
          <div class="sync-sec-head" data-sec="stream">
            <span class="sync-chevron"></span>
            <h2>${translate("目录事件流")}</h2>
            <span class="sync-sec-hint">${translate("建、删、改与重命名逐条滚动")}</span>
            <span class="sync-scan-meta mono" id="fw-stream-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="fw-controls">
              <div class="fw-filters" id="fw-filters">
                <button type="button" class="fw-fchip on" data-f="all">${translate("全部")}</button>
                ${ACTIONS.map((a) => `<button type="button" class="fw-fchip" data-f="${a}">${translate(ACTION_LABELS[a])}</button>`).join("")}
              </div>
              <button id="fw-pause" type="button" class="as-btn" data-tip="${translate("暂停拉取，恢复后从停下的位置补齐")}">${translate("暂停")}</button>
              <button id="fw-clear" type="button" class="as-btn" data-tip="${translate("清空当前显示的事件列表，会话统计不变")}">${translate("清空")}</button>
            </div>
            <div class="wlb-spark-row">
              <span class="k">${translate("事件速率")}</span>
              <div class="pr-curve-wrap">
                <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
                  <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
                  <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
                  <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
                  <path class="pr-area c0" d="" pathLength="1"></path>
                  <path class="pr-line c0" d="" pathLength="1"></path>
                </svg>
                <span class="pr-axis" style="top: 8.3%" data-ax="hi"></span>
                <span class="pr-axis" style="top: 52.1%" data-ax="mid"></span>
                <span class="pr-axis" style="top: 95.8%">0</span>
              </div>
            </div>
            <div id="fw-events" class="fw-events"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="fw-sec-usn">
          <div class="sync-sec-head" data-sec="usn">
            <span class="sync-chevron"></span>
            <h2>${translate("卷级 USN 日志")}</h2>
            <span class="sync-sec-hint">${translate("Change Journal 的记录快照")}</span>
            ${admin ? "" : adminTag()}
            <span class="sync-scan-meta mono" id="fw-usn-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="ipc-controls">
              <span class="ipc-strat-label">${translate("卷")}</span>
              <select id="fw-vol" class="ipc-speed" title="${translate("只读 NTFS 与 ReFS 卷的日志记录")}"></select>
              <span class="ipc-strat-label">${translate("条数")}</span>
              <input id="fw-usn-max" class="mono ipc-term" type="number" value="200" min="1" max="1000" title="${translate("本次快照最多解析的记录数")}">
              <button id="fw-usn-go" type="button" class="as-btn" data-tip="${translate("读取该卷 Change Journal 最近一段记录")}">${translate("查询")}</button>
            </div>
            <div id="fw-usn-note"></div>
            <div id="fw-usn-journal" class="fa-kv"></div>
            <div id="fw-usn-table"></div>
          </div></div>
        </section>
      </div>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const pathInput = $("fw-path");
  const toggleBtn = $("fw-toggle");
  const errEl = $("fw-err");
  const eventsEl = $("fw-events");
  const streamMeta = $("fw-stream-meta");

  let curPath = "";
  let running = false;
  let paused = false;
  let lastSeq = 0;
  let filter = "all";
  let pollTimer = null;
  let pollBusy = false;
  const rates = new Map();   // epoch-second -> event count (per-second buckets)

  /* ---- smart accordion (same behavior as fatsim: lg open merges the
     closed sections into one bar, no sm sections here) ---- */
  const sections = { stream: $("fw-sec-stream"), usn: $("fw-sec-usn") };
  function applyAccordion() {
    el.querySelector(".ft-collapse-bar")?.remove();
    for (const s of Object.values(sections)) s.style.display = "";
    const anyLgOpen = Object.values(sections).some((s) => s.dataset.size === "lg" && s.classList.contains("open"));
    if (!anyLgOpen) return;
    const closed = Object.values(sections).filter((s) => !s.classList.contains("open"));
    for (const s of closed) s.style.display = "none";
    const bar = document.createElement("div");
    bar.className = "ft-collapse-bar";
    bar.innerHTML = `<span class="ft-cb-label">${esc(translate("收起分区"))}</span>` +
      closed.map((s) => `<button type="button" data-open="${s.id}">${esc(s.querySelector("h2").textContent)}</button>`).join("");
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-open]");
      if (!b) return;
      for (const s of Object.values(sections)) s.classList.remove("open");
      sections[b.dataset.open.replace("fw-sec-", "")].classList.add("open");
      applyAccordion();
    });
    el.querySelector(".fw-wrap").appendChild(bar);
  }
  for (const sec of Object.values(sections)) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) s.classList.remove("open");
      }
      sec.classList.toggle("open", !wasOpen);
      applyAccordion();
    });
  }

  /* ---- event rows: the `rows` array is the single source of truth, the
     DOM is a projection (latest first, capped); only genuinely new rows
     get the entry animation, retained rows keep their DOM state ---- */
  const rows = [];

  function actionLabel(a) {
    return translate(ACTION_LABELS[a] || a);
  }

  function eventRow(ev, delayIdx) {
    const div = document.createElement("div");
    div.className = `fw-ev fw-r-${ev.action} row-in`;
    div.style.animationDelay = `${Math.min(delayIdx, 16) * 20}ms`;
    div.dataset.seq = ev.seq;
    const renamed = ev.action === "renamed" && ev.old
      ? `<s>${esc(ev.old)}</s><span class="fw-arrow">→</span>${esc(ev.path)}`
      : esc(ev.path);
    div.innerHTML = `<span class="fw-ev-ts mono">${shortTs(ev.ts)}</span>` +
      `<span class="fw-ev-badge">${actionLabel(ev.action)}</span>` +
      `<span class="fw-ev-path mono">${renamed}</span>`;
    return div;
  }

  function visibleRows() {
    return rows.filter((ev) => filter === "all" || ev.action === filter);
  }

  function statsLine() {
    const shown = visibleRows().length;
    const parts = [`${translate("共 {n} 条", { n: shown })}`];
    if (running && !paused) parts.push(translate("监视中"));
    if (paused) parts.push(translate("已暂停"));
    if (filter !== "all") parts.push(actionLabel(filter));
    streamMeta.textContent = parts.join(" · ");
  }

  function renderEvents() {
    eventsEl.replaceChildren(...visibleRows().slice(-ROWS_MAX).reverse().map((ev, i) => eventRow(ev, i)));
    statsLine();
  }

  function ingest(fresh) {
    for (const ev of fresh) {
      const sec = Math.floor(new Date(ev.ts).getTime() / 1000);
      rates.set(sec, (rates.get(sec) || 0) + 1);
    }
    const cutoff = Math.floor(Date.now() / 1000) - SPARK_N - 5;
    for (const sec of rates.keys()) {
      if (sec < cutoff) rates.delete(sec);
    }
    rows.push(...fresh);
    while (rows.length > ROWS_MAX * 2) rows.shift();
    // prepend only the rows that match the filter; older rows are never touched
    const add = fresh.filter((ev) => filter === "all" || ev.action === filter);
    // reading back through history: prepends must not push the viewport down
    const atTop = eventsEl.scrollTop <= 1;
    const prevH = eventsEl.scrollHeight;
    for (const node of [...eventsEl.children].slice(ROWS_MAX - add.length)) node.remove();
    add.slice().reverse().forEach((ev, i) => eventsEl.prepend(eventRow(ev, i)));
    if (!atTop && add.length) eventsEl.scrollTop += eventsEl.scrollHeight - prevH;
    statsLine();
  }

  /* ---- events-per-second sparkline (robust scale: bursts clip, wslab policy) ---- */
  const linePath = el.querySelector(".pr-line");
  const areaPath = el.querySelector(".pr-area");
  const axHi = el.querySelector('[data-ax="hi"]');
  const axMid = el.querySelector('[data-ax="mid"]');

  function drawSpark() {
    const now = Math.floor(Date.now() / 1000);
    const vals = [];
    for (let i = SPARK_N - 1; i >= 0; i--) vals.push(rates.get(now - i) || 0);
    const sorted = [...vals].sort((a, b) => a - b);
    const q = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.93))];
    const max = Math.max(4, q * 1.25);
    const yOf = (v) => 115 - (Math.min(v, max) / max) * 105;
    const step = 600 / (SPARK_N - 1);
    const pts = vals.map((v, i) => [i * step, yOf(v)]);
    const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
    linePath.setAttribute("d", d);
    areaPath.setAttribute("d", `${d} L600 115 L0 115 Z`);
    axHi.textContent = String(Math.round(max));
    axMid.textContent = String(Math.round(max / 2));
  }

  /* ---- polling: ticks only while the page is connected; the watcher
     session keeps recording server-side across navigation ---- */
  async function poll() {
    if (!running || paused || pollBusy) return;
    if (!el.isConnected) {          // page switched away: stop polling, keep recording
      clearInterval(pollTimer);
      pollTimer = null;
      return;
    }
    pollBusy = true;
    try {
      const r = await apiGet("/api/fs/watch/events", { since: lastSeq, limit: 400 });
      lastSeq = r.last_seq;
      if (r.error) errEl.textContent = r.error;
      ingest(r.events);
      drawSpark();
      if (r.dropped) streamMeta.title = translate("系统缓冲溢出，部分事件被丢弃");
    } catch { /* transient pull errors stay silent; the next tick retries */ }
    finally { pollBusy = false; }
  }

  function startPolling() {
    if (pollTimer === null) {
      pollTimer = setInterval(poll, POLL_MS);
      poll();
    }
  }

  function setRunning(on, snapPath = "", meta = null) {
    running = on;
    if (on) {
      curPath = meta?.path || snapPath || curPath;
      pathInput.value = curPath;
      $("fw-send").dataset.send = JSON.stringify({ type: "path", payload: { path: curPath } });
      $("fw-empty").style.display = "none";
      $("fw-cards").style.display = "";
      toggleBtn.textContent = translate("停止监视");
      if (meta) {
        const tips = [meta.fs_name, meta.subtree ? translate("含子目录") : translate("仅本层")];
        if (meta.timeout_protected) tips.push(translate("超时保护"));
        streamMeta.title = tips.join(" · ");
      }
      applyAccordion();
      startPolling();
    } else {
      toggleBtn.textContent = translate("开始监视");
      clearInterval(pollTimer);
      pollTimer = null;
      paused = false;
      $("fw-pause").textContent = translate("暂停");
      $("fw-pause").classList.remove("paused");
      statsLine();
    }
  }

  /* ---- start / stop / pause / clear / filters ---- */
  async function toggleWatch() {
    errEl.textContent = "";
    if (running) {
      try {
        await apiPost("/api/fs/watch/stop", {});
        setRunning(false);
      } catch (e) { errEl.textContent = String(e?.message || e); }
      return;
    }
    const p = pathInput.value.trim();
    if (!p) { errEl.textContent = translate("输入本机任意目录"); return; }
    toggleBtn.disabled = true;
    try {
      const snap = await apiPost("/api/fs/watch/start", { path: p, subtree: $("fw-subtree").checked });
      lastSeq = 0;
      rates.clear();
      rows.length = 0;
      eventsEl.replaceChildren();
      setRunning(true, p, snap);
    } catch (e) {
      errEl.textContent = String(e?.message || e);
    } finally { toggleBtn.disabled = false; }
  }

  $("fw-toggle").addEventListener("click", toggleWatch);
  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") toggleWatch(); });

  $("fw-pause").addEventListener("click", () => {
    paused = !paused;
    $("fw-pause").textContent = paused ? translate("继续") : translate("暂停");
    $("fw-pause").classList.toggle("paused", paused);
    statsLine();
    if (!paused) poll();   // resume: catch up from where the pull stopped
  });

  $("fw-clear").addEventListener("click", () => {
    rows.length = 0;
    renderEvents();
  });

  /* the filter switch re-renders over the retained rows (row-in replay) */
  $("fw-filters").addEventListener("click", (e) => {
    const chip = e.target.closest(".fw-fchip");
    if (!chip) return;
    filter = chip.dataset.f;
    el.querySelectorAll(".fw-fchip").forEach((c) => c.classList.toggle("on", c === chip));
    renderEvents();
  });

  /* ---- USN journal section ---- */
  async function loadVolumes() {
    const sel = $("fw-vol");
    sel.innerHTML = `<option>…</option>`;
    try {
      const r = await apiGet("/api/fs/usn/volumes");
      if (!r.admin) {
        $("fw-usn-note").innerHTML =
          `<div class="fa-note" title="${esc(translate("卷句柄需要 GENERIC_READ，Windows 只授予管理员令牌"))}">${esc(translate("管理员权限不可用，功能受限"))}</div>` +
          `<div class="ev-box">${restartEntry()}</div>`;
        wireRestart($("fw-usn-note"));
      }
      sel.innerHTML = r.volumes.map((v) => {
        const dt = { fixed: "固定磁盘", removable: "可移动", remote: "网络",
                     cdrom: "光驱", ramdisk: "RAM 盘", unknown: "未知" }[v.drive_type] || v.drive_type;
        return `<option value="${v.letter}" ${v.usn_capable ? "" : "disabled"}>${v.letter} · ${v.fs} · ${translate(dt)}</option>`;
      }).join("");
    } catch (e) {
      sel.innerHTML = "";
      $("fw-usn-note").innerHTML = `<div class="fa-note">${esc(String(e?.message || e))}</div>`;
    }
  }

  function usnTable(records) {
    if (!records.length) return `<span class="fa-dim">${translate("无记录")}</span>`;
    return `
      <div class="fa-thead cols4 mono"><span>USN</span><span>${translate("变更")}</span><span>${translate("文件名")}</span><span>${translate("父引用")}</span></div>`
      + records.map((rec) => `
        <div class="fa-tr cols4 mono">
          <span>${rec.usn}</span>
          <span class="fw-usn-reasons">${rec.reasons.map((r) =>
            `<span class="fw-usn-tag fw-usn-${reasonFamily(r)}">${esc(r)}</span>`).join("")}</span>
          <span>${esc(rec.name)}</span>
          <span>${rec.parent_id}</span>
        </div>`).join("");
  }

  $("fw-usn-go").addEventListener("click", async () => {
    const letter = $("fw-vol").value?.slice(0, 2) || "C:";
    const max = Math.max(1, Math.min(1000, Number($("fw-usn-max").value) || 200));
    $("fw-usn-note").innerHTML = "";
    $("fw-usn-journal").innerHTML = "";
    $("fw-usn-table").innerHTML = `<span class="fa-dim">…</span>`;
    $("fw-usn-meta").textContent = "";
    try {
      const r = await apiPost("/api/fs/usn/read", { letter, max_records: max });
      if (r.restricted) {
        $("fw-usn-note").innerHTML =
          `<div class="fa-note" title="${esc(translate("卷句柄需要 GENERIC_READ，Windows 只授予管理员令牌"))}">${esc(translate("管理员权限不可用，功能受限"))}</div>` +
          `<div class="ev-box">${restartEntry()}</div>`;
        wireRestart($("fw-usn-note"));
        $("fw-usn-table").innerHTML = "";
        return;
      }
      const j = r.journal;
      $("fw-usn-journal").innerHTML = [
        ["Journal ID", j.id, true],
        [translate("Next USN"), j.next_usn, true],
        [translate("First USN"), j.first_usn, true],
        [translate("日志上限"), `${(j.max_size / 1048576).toFixed(0)} MiB`, false],
        [translate("分配增量"), `${(j.alloc_delta / 1048576).toFixed(0)} MiB`, false],
      ].map(([k, v, mono]) => `<div class="fa-kv-row"><span class="k">${esc(k)}</span><span class="v${mono ? " mono" : ""}">${esc(v)}</span></div>`).join("");
      $("fw-usn-table").innerHTML = usnTable(r.records);
      $("fw-usn-meta").textContent = `${translate("起点")} ${r.read_from}`;
    } catch (e) {
      const tip = e?.code === "journal_inactive"
        ? esc(translate("管理员可用 fsutil usn createjournal 在该卷启用后查询"))
        : "";
      $("fw-usn-table").innerHTML =
        `<div class="fa-note"${tip ? ` title="${tip}"` : ""}>${esc(errText(e))}${win32Note(e)}</div>`;
    }
  });

  /* ---- wiring ---- */
  $("fw-pick").addEventListener("click", async () => {
    const btn = $("fw-pick");
    btn.disabled = true;
    try {
      const p = await pickPath("folder");
      if (p) pathInput.value = p;
    } catch (e) { errEl.textContent = String(e?.message || e); }
    finally { btn.disabled = false; }
  });
  $("fw-send").dataset.send = JSON.stringify(handedPath
    ? { type: "path", payload: { path: handedPath } } : { type: "path", payload: { path: "" } });

  loadVolumes();
  applyAccordion();

  /* resume an already-running session (navigation round-trip): render the
     accumulated events first, then continue polling from the last sequence */
  try {
    const snap = await apiGet("/api/fs/watch/state");
    if (snap.running) {
      const r0 = await apiGet("/api/fs/watch/events", { since: 0, limit: 400 });
      rows.push(...r0.events.slice(-ROWS_MAX));
      lastSeq = r0.last_seq;
      setRunning(true, snap.path, snap);
      renderEvents();
      drawSpark();
    } else if (handedPath) {
      pathInput.value = handedPath;
    }
  } catch { /* server unavailable; the user starts manually */ }
}
