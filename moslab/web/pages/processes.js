/* Processes section (Processes & Threads · 1): enumeration and state of processes/threads/jobs.
 *
 * Fast tier: /api/procs/list full snapshot (NtQuerySystemInformation, millisecond-level),
 *       loaded at mount, tree built by the frontend from ppid; auto-refresh off by default (manual button).
 * Deep tier: clicking a process → full-screen overlay showing thread details + start-address module attribution.
 * Shared capability: numbers/addresses/sizes always carry data-inspect (inspect cards), and the
 *       calculator entry is available site-wide.
 *
 * Column layout borrows TaskExplorer's (GPL-3.0) column layout persistence + versioning convention:
 * the localStorage key is versioned; bump it when column definitions change to invalidate old layouts.
 * Name column minmax(0,1fr): the 0 floor removes the min-content constraint, so the tree's depth
 * indentation only affects the inside of the Name cell and can't widen the column pushing the whole
 * row; the other columns are drag-resizable.
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";
import { makeMatcher } from "../textfilter.js";

function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;   // reset the animation
  el.classList.add("sc-appear");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtBytes(n) {
  if (!n) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const THREAD_STATES = {
  0: "Initialized", 1: "Ready", 2: "Running", 3: "Standby",
  4: "Terminated", 5: "Waiting", 6: "Transition", 7: "Unknown",
};
const WAIT_REASONS = {
  0: "Executive", 1: "FreePage", 2: "PageIn", 3: "PoolAllocation",
  4: "DelayExecution", 5: "Suspended", 6: "UserRequest", 7: "WrExecutive",
  11: "WrDelayExecution", 12: "WrSuspended", 13: "WrUserRequest",
  15: "WrQueue", 18: "WrVirtualMemory", 28: "WrPushLock", 29: "WrMutex",
  30: "WrQuantumEnd", 31: "WrDispatchInt", 32: "WrPreempted",
  33: "WrYieldExecution", 34: "WrFastMutex", 35: "WrGuardedMutex",
};

const COLS_KEY = "moslab-proc-cols-v2";
const DEF_COLS = "minmax(0,1fr) 72px 76px 60px 92px 64px";
let cols = DEF_COLS;
try {
  const saved = localStorage.getItem(COLS_KEY);
  if (saved && saved.split(/\s+/).length === DEF_COLS.split(/\s+/).length) cols = saved;
} catch {}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("进程")}</h1>
      <p>${translate("进程&线程&作业的枚举&状态。")}</p>
    </div>
    <div class="proc-toolbar">
      <input id="proc-search" class="dbg-input" spellcheck="false"
             title="${translate("支持正则表达式，无效时按普通文本过滤")}"
             placeholder="${translate("搜索进程名或 PID")}">
      <button id="proc-mode" type="button" class="as-btn" data-tip="${translate("切换进程列表的树状与平铺布局")}">${translate("树状")}</button>
      <button id="proc-auto" type="button" class="as-btn"
              data-tip="${translate("每 3 秒刷新列表并统计 CPU 占用")}">${translate("自动刷新")}</button>
    </div>
    <div class="proc-layout" style="--proc-cols:${cols}">
      <section class="proc-left"><div id="proc-rows" class="proc-rows"></div></section>
    </div>
    <div class="proc-extra">
      <div class="proc-extra-bar">
        <div class="proc-extra-tabs">
          <button type="button" class="proc-extra-tab on" data-tab="net">${translate("网络连接")}</button>
          <button type="button" class="proc-extra-tab" data-tab="wnd">${translate("窗口")}</button>
        </div>
        <input id="proc-extra-filter" class="dbg-input" spellcheck="false"
               placeholder="${translate("筛选进程、地址或标题")}">
        <button id="proc-extra-refresh" type="button" class="as-btn"
                data-tip="${translate("重新枚举当前表")}">${translate("刷新")}</button>
        <span id="proc-extra-count" class="proc-extra-count mono"></span>
      </div>
      <div class="proc-extra-body" id="proc-extra-body"></div>
    </div>
    <div class="proc-overlay" id="proc-overlay" hidden></div>`;

  const layoutEl = el.querySelector(".proc-layout");
  const rowsEl = el.querySelector("#proc-rows");
  const searchEl = el.querySelector("#proc-search");
  const modeBtn = el.querySelector("#proc-mode");
  const autoBtn = el.querySelector("#proc-auto");
  const overlayEl = el.querySelector("#proc-overlay");

  let items = [];            // fast-tier snapshot
  let selPid = null;
  let mode = "tree";         // tree | flat
  let query = "";
  let autoTimer = null;
  let lastSnap = null;       // CPU% stats baseline (the previous snapshot's items)
  let lastSnapAt = 0;        // when the previous snapshot was taken (the delta's dt basis)
  let fetchedAt = 0;
  let newPids = new Set();   // pids newly appearing between two snapshots (highlight hint)

  /* ---- Column width dragging (handle at the header's right edge, rAF merged; modeled on TaskExplorer's column layout persistence) ---- */
  function saveCols() {
    try { localStorage.setItem(COLS_KEY, cols); } catch {}
  }
  function bindColResize(head) {
    head.querySelectorAll(":scope > span").forEach((cell, i) => {
      if (i === 0) return;   // the Name column auto-fills the remainder, not draggable
      const hd = document.createElement("span");
      hd.className = "col-hd";
      hd.title = translate("拖动调整列宽");
      cell.appendChild(hd);
      hd.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        hd.setPointerCapture(e.pointerId);
        const w0 = cell.getBoundingClientRect().width;
        const x0 = e.clientX;
        const tracks = cols.split(/\s+/);
        let raf = 0, next = null;
        const move = (ev) => {
          next = Math.max(40, Math.round(w0 + ev.clientX - x0)) + "px";
          if (raf) return;
          raf = requestAnimationFrame(() => {
            raf = 0;
            tracks[i] = next;
            cols = tracks.join(" ");
            layoutEl.style.setProperty("--proc-cols", cols);
            saveCols();
          });
        };
        const up = () => {
          hd.removeEventListener("pointermove", move);
          hd.removeEventListener("pointerup", up);
        };
        hd.addEventListener("pointermove", move);
        hd.addEventListener("pointerup", up);
      });
    });
  }

  /* ---- List rendering: tree (merged by ppid) / flat ---- */
  function match(it) {
    if (!query) return true;
    if (/^\d+$/.test(query)) return String(it.pid).startsWith(query);
    const m = makeMatcher(query);
    return m ? m(it.name) : true;
  }

  function cpuPct(it) {
    if (!lastSnap || !lastSnapAt || !lastSnap.has(it.pid)) return null;
    const prev = lastSnap.get(it.pid);
    const dt = (Date.now() - lastSnapAt) / 1000;
    const d = (it.kernelTime + it.userTime) - (prev.kernelTime + prev.userTime);
    return dt > 0 ? Math.max(0, (d / dt) * 100) : null;
  }

  function rowHtml(it, depth) {
    const pct = cpuPct(it);
    const sendAttr = esc(JSON.stringify({ type: "process", payload: { pid: it.pid, name: it.name } }));
    return `
      <div class="proc-row${it.pid === selPid ? " on" : ""}${newPids.has(it.pid) ? " row-new" : ""}"
           data-pid="${it.pid}" data-handoff="${sendAttr}" style="--depth:${depth}">
        <span class="nm mono"><span data-inspect="f:${it.pid}">${esc(it.name)}</span></span>
        <span class="pid mono"><span data-inspect="n:${it.pid}">${it.pid}</span></span>
        <span class="ppid mono">${it.ppid ? `<span data-inspect="n:${it.ppid}">${it.ppid}</span>` : ""}</span>
        <span class="th mono"><span data-inspect="n:${it.threadsCount}">${it.threadsCount}</span></span>
        <span class="ws mono"><span data-inspect="s:${it.workingSet}">${fmtBytes(it.workingSet)}</span></span>
        <span class="cpu mono">${pct === null ? "—" : `<span data-inspect="d:${pct.toFixed(1)}">${pct.toFixed(1)}%</span>`}</span>
        <button type="button" class="handoff-btn" data-send="${sendAttr}"
                data-tip="${translate("发送到其他功能")}">⇒</button>
      </div>`;
  }

  function renderList() {
    const shown = items.filter(match);
    const inSet = new Set(shown.map((it) => it.pid));
    let html = `<div class="proc-head">
      <span class="nm">${translate("名称")}</span>
      <span class="pid">${translate("PID")}</span>
      <span class="ppid">${translate("父 PID")}</span>
      <span class="th">${translate("线程")}</span>
      <span class="ws">${translate("工作集")}</span>
      <span class="cpu">${translate("CPU")}</span>
    </div>`;
    if (mode === "flat") {
      const sorted = [...shown].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      html += sorted.map((it) => rowHtml(it, 0)).join("");
    } else {
      const kids = new Map();
      for (const it of shown) {
        const k = kids.get(it.ppid) ?? [];
        k.push(it.pid);
        kids.set(it.ppid, k);
      }
      const byPid = new Map(shown.map((it) => [it.pid, it]));
      const visited = new Set();
      const emit = (pid, depth) => {
        const it = byPid.get(pid);
        if (!it || visited.has(pid)) return;
        visited.add(pid);
        html += rowHtml(it, depth);
        for (const c of (kids.get(pid) ?? []).sort(
          (a, b) => byPid.get(a).name.toLowerCase().localeCompare(byPid.get(b).name.toLowerCase()))) {
          emit(c, depth + 1);
        }
      };
      const roots = shown
        .filter((it) => !inSet.has(it.ppid))
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      for (const r of roots) emit(r.pid, 0);
      for (const it of shown) emit(it.pid, 0);   // orphan-cycle fallback
    }
    rowsEl.innerHTML = html;
    bindColResize(rowsEl.querySelector(".proc-head"));
    rowsEl.querySelectorAll(".proc-row").forEach((row) => {
      row.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-inspect], [data-send]")) return;   // inspect/handoff clicks don't open the detail
        openDetail(Number(row.dataset.pid));
      });
    });
  }

  /* ---- Deep tier: full-screen overlay (osu! style), five lazy tabs ----
   * Each tab pulls its own endpoint on first open (explicit-request tier,
   * nothing is batched into the fast tier); results are cached per pid+tab. */
  const OV_TABS = [
    ["threads", "线程"],
    ["token", "Token"],
    ["env", "环境变量"],
    ["meters", "内存与 I/O"],
    ["job", "作业"],
    ["stack", "调用栈"],
  ];
  const TAB_LOADERS = {
    threads: (pid) => apiGet(`/api/procs/threads?pid=${pid}`),
    token: (pid) => apiGet(`/api/procs/token?pid=${pid}`),
    env: (pid) => apiGet(`/api/procs/env?pid=${pid}&limit=512`),
    meters: (pid) => apiGet(`/api/procs/meters?pid=${pid}`),
    job: (pid) => apiGet(`/api/procs/job?pid=${pid}`),
    stack: (pid) => apiGet(`/api/procs/threads?pid=${pid}`),
  };
  let ovTab = "threads";
  const tabCache = new Map();   // `${pid}:${tab}` → payload

  const hex32 = (v) => `0x${(v >>> 0).toString(16)}`;
  const onOff = (v) => (v === undefined || v === null ? "—" : (v ? translate("启用") : translate("禁用")));

  async function openDetail(pid) {
    selPid = pid;
    ovTab = "threads";
    renderList();
    overlayEl.hidden = false;
    requestAnimationFrame(() => overlayEl.classList.add("open"));
    const it = items.find((x) => x.pid === pid);
    overlayEl.innerHTML = `
      <div class="proc-ov-bar">
        <button id="proc-ov-back" type="button" class="as-btn" data-tip="${translate("回到进程列表")}">${translate("返回")}</button>
        <div class="proc-ov-title">
          <h3 class="mono">${esc(it?.name ?? "…")} <span class="pid-tag"><span data-inspect="n:${pid}">${pid}</span></span></h3>
          <p class="proc-ov-path mono"></p>
          <p class="proc-ov-meta"></p>
        </div>
      </div>
      <div class="proc-ov-tabs"></div>
      <div class="proc-ov-body"><div class="loading-row">${translate("加载中…")}</div></div>`;
    overlayEl.querySelector("#proc-ov-back").addEventListener("click", closeDetail);
    const tabbar = overlayEl.querySelector(".proc-ov-tabs");
    tabbar.innerHTML = OV_TABS.map(([id, label]) =>
      `<button type="button" class="proc-ov-tab${id === ovTab ? " on" : ""}" data-tab="${id}">${translate(label)}</button>`).join("");
    tabbar.querySelectorAll(".proc-ov-tab").forEach((b) => {
      b.addEventListener("click", () => {
        if (ovTab === b.dataset.tab) return;
        ovTab = b.dataset.tab;
        tabbar.querySelectorAll(".proc-ov-tab").forEach((x) => x.classList.toggle("on", x.dataset.tab === ovTab));
        loadTab(pid);
      });
    });
    loadTab(pid);
  }

  async function loadTab(pid) {
    const body = overlayEl.querySelector(".proc-ov-body");
    body.innerHTML = `<div class="loading-row">${translate("加载中…")}</div>`;
    try {
      let d = tabCache.get(`${pid}:${ovTab}`);
      if (!d) {
        d = await TAB_LOADERS[ovTab](pid);
        if (selPid !== pid) return;   // the user switched/closed while waiting
        tabCache.set(`${pid}:${ovTab}`, d);
      }
      if (ovTab === "threads") renderThreads(d, body);
      else if (ovTab === "token") body.innerHTML = renderToken(d);
      else if (ovTab === "env") renderEnv(d, body);
      else if (ovTab === "meters") body.innerHTML = renderMeters(d);
      else if (ovTab === "stack") renderStack(d, body);
      else body.innerHTML = renderJob(d);
      appear(body);
    } catch (err) {
      body.innerHTML =
        `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  function renderThreads(d, body) {
    const rows = d.threads.map((th) => `
      <tr>
        <td class="mono"><span data-inspect="n:${th.tid}">${th.tid}</span></td>
        <td class="mono">${THREAD_STATES[th.state] ?? th.state}</td>
        <td class="mono">${th.waitReason === null || th.waitReason === undefined
          ? "—" : (WAIT_REASONS[th.waitReason] ?? `#${th.waitReason}`)}</td>
        <td class="mono num"><span data-inspect="n:${th.priority}">${th.priority}</span></td>
        <td class="mono num"><span data-inspect="n:${th.basePriority}">${th.basePriority}</span></td>
        <td class="mono num"><span data-inspect="n:${th.contextSwitches}">${th.contextSwitches.toLocaleString()}</span></td>
        <td class="mono"><span data-inspect="a:${th.startAddress}">${th.startAddress}</span></td>
        <td class="mono">${th.module
          ? `${esc(th.module)} <span class="mod-off">+${th.offset}</span>` : "—"}</td>
        <td class="mono num"><span data-inspect="d:${th.kernelTime + th.userTime}">${(th.kernelTime + th.userTime).toFixed(3)}</span></td>
      </tr>`).join("");
    overlayEl.querySelector("h3").innerHTML =
      `${esc(d.name)} <span class="pid-tag"><span data-inspect="n:${d.pid}">${d.pid}</span></span>`;
    const pathEl = overlayEl.querySelector(".proc-ov-path");
    pathEl.textContent = d.path || "—";
    if (d.path) pathEl.title = d.path;
    overlayEl.querySelector(".proc-ov-meta").innerHTML = `
      ${translate("基本优先级")} <b class="mono"><span data-inspect="n:${d.basePriority}">${d.basePriority}</span></b>
      · ${translate("句柄")} <b class="mono"><span data-inspect="n:${d.handles}">${d.handles.toLocaleString()}</span></b>
      · ${translate("工作集")} <b class="mono"><span data-inspect="s:${d.workingSet}">${fmtBytes(d.workingSet)}</span></b>
      · ${translate("线程")} <b class="mono">${d.threads.length}</b>`;
    body.innerHTML = `
      <table class="proc-table mono">
        <thead><tr>
          <th>${translate("TID")}</th><th>${translate("状态")}</th><th>${translate("等待原因")}</th>
          <th>${translate("优先级")}</th><th>${translate("基本")}</th><th>${translate("上下文切换")}</th>
          <th>${translate("起始地址")}</th><th>${translate("模块归属")}</th><th>${translate("CPU 秒")}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  function renderStack(d, body) {
    overlayEl.querySelector("h3").innerHTML =
      `${esc(d.name)} <span class="pid-tag"><span data-inspect="n:${d.pid}">${d.pid}</span></span>`;
    const pathEl = overlayEl.querySelector(".proc-ov-path");
    pathEl.textContent = d.path || "—";
    if (d.path) pathEl.title = d.path;
    body.innerHTML = `
      <div class="proc-stack-bar">
        <select id="proc-stack-tid" class="dbg-input mono">
          ${d.threads.map((th) => `<option value="${th.tid}">TID ${th.tid}</option>`).join("")}
        </select>
        <button id="proc-stack-go" type="button" class="as-btn"
          data-tip="${esc(translate("抓取时短暂挂起目标线程, 行走完成后立即恢复"))}">${translate("抓取调用栈")}</button>
        <span class="proc-stack-note ov-note"></span>
      </div>
      <div id="proc-stack-out"></div>`;
    body.querySelector("#proc-stack-go").addEventListener("click", async () => {
      const tid = Number(body.querySelector("#proc-stack-tid").value);
      const note = body.querySelector(".proc-stack-note");
      const out = body.querySelector("#proc-stack-out");
      note.textContent = "";
      out.innerHTML = `<div class="loading-row">${translate("加载中…")}</div>`;
      try {
        const r = await apiGet(`/api/procs/threadstack?pid=${selPid}&tid=${tid}`);
        out.innerHTML = `
          <div class="ov-note mono">${r.machine} · ${translate("{n} 帧", { n: r.frames.length })}${r.symbolPath ? ` · ${translate("符号路径 {p}", { p: r.symbolPath })}` : ""}</div>
          <table class="proc-table mono">
            <thead><tr><th class="num">#</th><th>${translate("地址")}</th><th>${translate("模块")}</th><th>${translate("符号")}</th><th class="num">${translate("偏移")}</th></tr></thead>
            <tbody>${r.frames.map((f, i) => `
              <tr>
                <td class="num">${i}</td>
                <td><span data-inspect="n:${f.addr}">${f.addr}</span></td>
                <td>${esc(f.module ?? "—")}</td>
                <td>${esc(f.symbol ?? "—")}</td>
                <td class="num">${f.disp === null || f.disp === undefined
                  ? "—" : `<span data-inspect="n:${f.disp}">+0x${f.disp.toString(16)}</span>`}</td>
              </tr>`).join("")}</tbody>
          </table>`;
        appear(out);
      } catch (err) {
        out.innerHTML =
          `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
      }
    });
  }

  function renderToken(d) {
    const grows = (d.groups ?? []).map((g) => `
      <tr><td>${esc(g.name ?? "—")}</td>
          <td class="num"><span data-inspect="n:${g.attributes}">${hex32(g.attributes)}</span></td></tr>`).join("");
    const prows = (d.privileges ?? []).map((p) => `
      <tr><td>${esc(p.name ?? "—")}</td>
          <td class="num">${(p.attributes & 2) ? translate("启用") : translate("禁用")}</td>
          <td class="num"><span data-inspect="n:${p.attributes}">${hex32(p.attributes)}</span></td></tr>`).join("");
    const kv = [
      [translate("完整性"), esc(d.integrity ?? "—")],
      [translate("提升类型"), esc(d.elevationType ?? "—")],
      [translate("UAC 虚拟化"), onOff(d.virtualization)],
      ["UIAccess", onOff(d.uiAccess)],
      [translate("会话"), d.session === undefined || d.session === null ? "—"
        : `<span data-inspect="n:${d.session}">${d.session}</span>`],
    ].map(([k, v]) => `<span>${k}</span><b>${v}</b>`).join("");
    return `
      <div class="proc-kv">${kv}</div>
      <h4>${translate("组")} <span class="mono">${d.groups?.length ?? 0}</span>${d.groupsTruncated ? ` <span class="ov-note">${translate("已截断")}</span>` : ""}</h4>
      <table class="proc-table mono"><thead><tr>
        <th>${translate("名称")}</th><th class="num">${translate("属性")}</th></tr></thead>
        <tbody>${grows}</tbody></table>
      <h4>${translate("特权")} <span class="mono">${d.privileges?.length ?? 0}</span>${d.privilegesTruncated ? ` <span class="ov-note">${translate("已截断")}</span>` : ""}</h4>
      <table class="proc-table mono"><thead><tr>
        <th>${translate("名称")}</th><th class="num">${translate("状态")}</th><th class="num">${translate("属性")}</th></tr></thead>
        <tbody>${prows}</tbody></table>`;
  }

  function envRows(items, q) {
    const f = q ? items.filter((x) =>
      x.key.toLowerCase().includes(q) || x.value.toLowerCase().includes(q)) : items;
    return f.map((x) => `
      <tr><td>${esc(x.key)}</td><td>${esc(x.value)}</td></tr>`).join("");
  }

  function renderEnv(d, body) {
    const q = { v: "" };
    body.innerHTML = `
      <div class="proc-env-bar">
        <input id="proc-env-filter" class="dbg-input" spellcheck="false"
               placeholder="${translate("筛选名称或值")}">
        <span class="proc-env-count mono">${translate("共 {n} 条变量", { n: d.count })}${d.truncated ? ` · ${translate("已截断")}` : ""}${d.wow64 ? " · WOW64" : ""}</span>
      </div>
      <table class="proc-table mono proc-env-table">
        <thead><tr><th style="width:280px">${translate("名称")}</th><th>${translate("值")}</th></tr></thead>
        <tbody id="proc-env-rows">${envRows(d.items, "")}</tbody>
      </table>`;
    body.querySelector("#proc-env-filter").addEventListener("input", (e) => {
      q.v = e.target.value.trim().toLowerCase();
      body.querySelector("#proc-env-rows").innerHTML = envRows(d.items, q.v);
    });
  }

  function renderMeters(d) {
    const io = d.io ?? {};
    const pools = d.pools ?? {};
    const ws = d.ws;
    const wsHtml = ws ? `
      <table class="proc-table mono"><tbody>
        <tr><td>${translate("工作集页")}</td><td class="num"><span data-inspect="n:${ws.pages}">${ws.pages.toLocaleString()}</span></td></tr>
        <tr><td>${translate("私有")}</td><td class="num"><span data-inspect="s:${ws.private}">${fmtBytes(ws.private)}</span></td></tr>
        <tr><td>${translate("共享")}</td><td class="num"><span data-inspect="s:${ws.shared}">${fmtBytes(ws.shared)}</span></td></tr>
        <tr><td>${translate("可共享")}</td><td class="num"><span data-inspect="s:${ws.shareable}">${fmtBytes(ws.shareable)}</span></td></tr>
      </tbody></table>`
      : `<div class="ov-note">${translate("工作集分类不可用")}${d.wsStatus ? ` <span class="mono">${esc(d.wsStatus)}</span>` : ""}</div>`;
    return `
      <div class="proc-mgrid">
        <section>
          <h4>${translate("I/O 计数")}</h4>
          <table class="proc-table mono">
            <thead><tr><th></th><th>${translate("字节")}</th><th class="num">${translate("操作数")}</th></tr></thead>
            <tbody>
              <tr><td>${translate("读取")}</td>
                  <td><span data-inspect="s:${io.readBytes ?? 0}">${fmtBytes(io.readBytes)}</span></td>
                  <td class="num"><span data-inspect="n:${io.readOps ?? 0}">${(io.readOps ?? 0).toLocaleString()}</span></td></tr>
              <tr><td>${translate("写入")}</td>
                  <td><span data-inspect="s:${io.writeBytes ?? 0}">${fmtBytes(io.writeBytes)}</span></td>
                  <td class="num"><span data-inspect="n:${io.writeOps ?? 0}">${(io.writeOps ?? 0).toLocaleString()}</span></td></tr>
              <tr><td>${translate("其他")}</td><td>—</td>
                  <td class="num"><span data-inspect="n:${io.otherOps ?? 0}">${(io.otherOps ?? 0).toLocaleString()}</span></td></tr>
            </tbody>
          </table>
        </section>
        <section>
          <h4>${translate("内存池")}</h4>
          <table class="proc-table mono"><tbody>
            <tr><td>${translate("分页池")}</td><td class="num"><span data-inspect="s:${pools.paged ?? 0}">${fmtBytes(pools.paged)}</span></td></tr>
            <tr><td>${translate("非分页池")}</td><td class="num"><span data-inspect="s:${pools.nonPaged ?? 0}">${fmtBytes(pools.nonPaged)}</span></td></tr>
            <tr><td>${translate("私有内存")}</td><td class="num"><span data-inspect="s:${pools.private ?? 0}">${fmtBytes(pools.private)}</span></td></tr>
            <tr><td>${translate("页错误")}</td><td class="num"><span data-inspect="n:${pools.pagefaults ?? 0}">${(pools.pagefaults ?? 0).toLocaleString()}</span></td></tr>
          </tbody></table>
        </section>
        <section>
          <h4>${translate("工作集分类")}</h4>
          ${wsHtml}
        </section>
      </div>`;
  }

  function renderJob(d) {
    if (!d.jobs?.length) {
      return `<div class="ov-note">${d.restricted ? translate("进程受限, 句柄复制被拒") : translate("无关联作业")}</div>`;
    }
    const kvRow = (k, v) => `<span>${k}</span><b>${v}</b>`;
    return d.jobs.map((j) => `
      <section class="proc-job">
        <h4 class="mono">${esc(j.name ?? translate("未命名作业"))}</h4>
        <div class="proc-kv">
          ${kvRow(translate("句柄"), `<span data-inspect="a:${j.handle}">${esc(j.handle)}</span>`)}
          ${kvRow(translate("限额"), j.limitFlags?.length ? esc(j.limitFlags.join(", ")) : "—")}
          ${kvRow(translate("关闭时终止"), j.killOnClose ? translate("是") : translate("否"))}
          ${j.activeProcesses != null ? kvRow(translate("活跃进程上限"), `<span data-inspect="n:${j.activeProcesses}">${j.activeProcesses}</span>`) : ""}
          ${j.minWorkingSet ? kvRow(translate("最小工作集"), `<span data-inspect="s:${j.minWorkingSet}">${fmtBytes(j.minWorkingSet)}</span>`) : ""}
          ${j.maxWorkingSet ? kvRow(translate("最大工作集"), `<span data-inspect="s:${j.maxWorkingSet}">${fmtBytes(j.maxWorkingSet)}</span>`) : ""}
          ${j.priorityClass != null ? kvRow(translate("优先级类"), `<span data-inspect="n:${j.priorityClass}">${j.priorityClass}</span>`) : ""}
          ${j.processMemoryLimit != null ? kvRow(translate("进程内存限额"), `<span data-inspect="s:${j.processMemoryLimit}">${fmtBytes(j.processMemoryLimit)}</span>`) : ""}
          ${j.jobMemoryLimit != null ? kvRow(translate("作业内存限额"), `<span data-inspect="s:${j.jobMemoryLimit}">${fmtBytes(j.jobMemoryLimit)}</span>`) : ""}
          ${kvRow(translate("进程内存峰值"), `<span data-inspect="s:${j.peakProcessMemory}">${fmtBytes(j.peakProcessMemory)}</span>`)}
          ${kvRow(translate("作业内存峰值"), `<span data-inspect="s:${j.peakJobMemory}">${fmtBytes(j.peakJobMemory)}</span>`)}
          ${kvRow(translate("I/O 字节"), `${fmtBytes(j.io?.readBytes)} / ${fmtBytes(j.io?.writeBytes)}`)}
          ${kvRow(translate("成员"), j.members?.length
            ? j.members.map((m) => `<span class="pid-tag mono"><span data-inspect="n:${m}">${m}</span></span>`).join(" ")
            : "—")}
        </div>
      </section>`).join("");
  }

  function closeDetail() {
    selPid = null;
    ovTab = "threads";
    tabCache.clear();
    renderList();
    overlayEl.classList.remove("open");
    setTimeout(() => { overlayEl.hidden = true; overlayEl.innerHTML = ""; }, 90);
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && overlayEl.isConnected && !overlayEl.hidden) closeDetail();
  });

  /* ---- New section: connections / windows tables (ms-level queries, cached,
   *     explicit refresh, row click opens the process detail) ---- */
  const EXTRA_LOADERS = {
    net: () => apiGet("/api/procs/connections"),
    wnd: () => apiGet("/api/procs/windows"),
  };
  let extraTab = "net";
  const extraData = { net: null, wnd: null };
  let extraQuery = "";
  const extraEl = el.querySelector(".proc-extra");
  const extraBodyEl = el.querySelector("#proc-extra-body");
  const extraCountEl = el.querySelector("#proc-extra-count");

  const _matchRow = (obj, q) => Object.values(obj).some(
    (v) => v != null && String(v).toLowerCase().includes(q));

  function renderNet(d) {
    const q = extraQuery.toLowerCase();
    const shown = q ? d.items.filter((r) => _matchRow(r, q)) : d.items;
    const rows = shown.map((r) => `
      <tr class="mono" data-pid="${r.pid}" data-clickable="1">
        <td>${r.proto}</td>
        <td>${r.state === "ESTABLISHED" ? `<b>${r.state}</b>` : r.state}</td>
        <td><span data-inspect="a:${esc(r.local)}">${esc(r.local)}</span></td>
        <td><span data-inspect="a:${esc(r.remote)}">${esc(r.remote)}</span></td>
        <td>${esc(r.name ?? "—")}</td>
        <td class="num"><span data-inspect="n:${r.pid}">${r.pid}</span></td>
      </tr>`).join("");
    return `
      <table class="proc-table mono net-table">
        <thead><tr>
          <th>${translate("协议")}</th><th>${translate("状态")}</th>
          <th>${translate("本地地址")}</th><th>${translate("远程地址")}</th>
          <th>${translate("名称")}</th><th class="num">${translate("PID")}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  function renderWnd(d) {
    const q = extraQuery.toLowerCase();
    const shown = q ? d.items.filter((r) => _matchRow(r, q)) : d.items;
    const rows = shown.map((r) => {
      const rect = r.rect ? `${r.rect.w}×${r.rect.h}` : "—";
      const flags = [r.visible ? translate("可见") : translate("隐藏"),
                     r.minimized ? translate("最小化") : null,
                     r.cloaked ? translate("已遮蔽") : null].filter(Boolean).join(", ");
      return `
      <tr class="mono" data-pid="${r.pid}" data-clickable="1">
        <td class="num"><span data-inspect="n:${r.pid}">${r.pid}</span></td>
        <td>${esc(r.name ?? "—")}</td>
        <td class="wnd-title"><span data-inspect="f:${esc(r.title)}">${esc(r.title || "—")}</span></td>
        <td>${esc(r.cls || "—")}</td>
        <td>${flags}</td>
        <td>${r.hung ? `<span class="iv-kbadge iv-warn">${translate("无响应")}</span>` : "—"}</td>
        <td class="num">${rect}</td>
      </tr>`;
    }).join("");
    return `
      <table class="proc-table mono wnd-table">
        <thead><tr>
          <th class="num">${translate("PID")}</th><th>${translate("名称")}</th>
          <th>${translate("标题")}</th><th>${translate("类名")}</th>
          <th>${translate("可见")}</th><th>${translate("响应")}</th><th class="num">${translate("尺寸")}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  async function loadExtra() {
    extraBodyEl.innerHTML = `<div class="loading-row">${translate("加载中…")}</div>`;
    try {
      if (!extraData[extraTab]) {
        extraData[extraTab] = await EXTRA_LOADERS[extraTab]();
      }
      const d = extraData[extraTab];
      const q = extraQuery.toLowerCase();
      const shown = q ? d.items.filter((r) => _matchRow(r, q)) : d.items;
      const hungN = extraTab === "wnd"
        ? d.items.filter((r) => r.hung && r.visible).length : 0;
      extraCountEl.textContent =
        `${translate("共 {n} / {t} 条", { n: shown.length, t: d.total })}` +
        (d.capped ? ` · ${translate("已截断")}` : "") +
        (extraTab === "wnd" && hungN ? ` · ${translate("无响应 {n} 个", { n: hungN })}` : "");
      extraBodyEl.innerHTML = extraTab === "net" ? renderNet(d) : renderWnd(d);
      extraBodyEl.querySelectorAll("tr[data-clickable]").forEach((tr) => {
        tr.addEventListener("click", (ev) => {
          if (ev.target.closest("[data-inspect]")) return;
          openDetail(Number(tr.dataset.pid));
        });
      });
      appear(extraBodyEl);
    } catch (err) {
      extraBodyEl.innerHTML =
        `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  extraEl.querySelectorAll(".proc-extra-tab").forEach((b) => {
    b.addEventListener("click", () => {
      if (extraTab === b.dataset.tab) return;
      extraTab = b.dataset.tab;
      extraEl.querySelectorAll(".proc-extra-tab").forEach(
        (x) => x.classList.toggle("on", x.dataset.tab === extraTab));
      loadExtra();
    });
  });
  el.querySelector("#proc-extra-refresh").addEventListener("click", () => {
    extraData[extraTab] = null;
    loadExtra();
  });
  el.querySelector("#proc-extra-filter").addEventListener("input", (e) => {
    extraQuery = e.target.value.trim();
    loadExtra();
  });

  /* ---- Fast-tier loading + auto refresh (off by default; CPU% needs a two-snapshot delta) ---- */
  async function refresh(silent = true) {
    try {
      const t0 = Date.now();
      const s = await apiGet("/api/procs/list");
      lastSnap = new Map(items.map((it) => [it.pid, it]));
      lastSnapAt = fetchedAt;
      fetchedAt = t0;
      items = s.items;
      if (lastSnap.size) {
        newPids = new Set(items.filter((it) => !lastSnap.has(it.pid)).map((it) => it.pid));
      }
      renderList();
      if (selPid !== null && !items.some((it) => it.pid === selPid)) closeDetail();
    } catch (err) {
      rowsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  searchEl.addEventListener("input", () => {
    query = searchEl.value.trim();
    renderList();
  });
  modeBtn.addEventListener("click", () => {
    mode = mode === "tree" ? "flat" : "tree";
    modeBtn.textContent = mode === "tree" ? translate("树状") : translate("平铺");
    renderList();
  });
  autoBtn.addEventListener("click", () => {
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = null;
      autoBtn.classList.remove("on");
    } else {
      autoTimer = setInterval(refresh, 3000);
      autoBtn.classList.add("on");
      refresh();
    }
  });

  await refresh(false);
  loadExtra();
  assembleOnce(layoutEl, ":scope > *");
}
