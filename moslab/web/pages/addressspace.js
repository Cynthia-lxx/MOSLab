/* Address Space: a read-only process virtual memory inspector.
 *
 * Layout (follows the shell/win32api conventions):
 * - Page header: title + hint roundel + taskmgr-style searchable process picker (header right, with refresh/auto-refresh)
 * - Summary: system macro stats laid out separately (process-independent); process data in small tables (state/type aggregation)
 * - Region table: lazy-loads the next page automatically when scrolled to the bottom (IntersectionObserver sentinel),
 *   DOM row count capped, oldest pages dropped promptly to prevent accumulation when pulling from start to end
 * - Right column tabs: hex preview (click a readable region row) / disassembly (ImHex-style
 *   listing with a control-flow gutter, explicit trigger, results capped) / strings / bookmarks
 * - Read-only philosophy: all capability is built on the VirtualQueryEx/ReadProcessMemory read-only primitives
 *
 * Deep link: #/addressspace?pid=1234
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { installInspector, registerAddressLocator } from "../inspector.js";
import { createProcPicker } from "../procPicker.js";
import { claim } from "../handoff.js";
import { assembleOnce } from "../motion.js";
import "../vendor/components/ui-spinner/ui-spinner.js";

const HEX_LEN = 128;
const PAGE = 400;          // region rows per page
const MAX_DOM_ROWS = 800;  // region table DOM row cap (oldest page dropped beyond it)
// Tests can lower the cap to trigger the drop path: window.__asMaxRows
function maxRows() {
  return window.__asMaxRows ?? MAX_DOM_ROWS;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function modBase(path) {
  return String(path || "").split(/[\\/]/).pop();
}

export async function mount(el) {
  // Handoff claim: process objects preselect the picker; module objects preselect
  // the pid and flash the matching region rows as they render
  const handed = claim("addressspace");
  const deepPid = ((handed?.type === "process" || handed?.type === "module") && handed.payload?.pid)
    || Number(query().get("pid") || 0) || null;
  let hitModule = handed?.type === "module" ? String(handed.payload?.name || "") : "";
  let targetPid = null;
  let targetName = "";
  let autoTimer = null;

  installInspector();
  registerAddressLocator(async (addr) => {
    if (!targetPid) return { found: false };
    return apiGet("/api/addrspace/locate", { pid: targetPid, addr: addr.toString(16) });
  });

  /* ---- Page header skeleton (paints immediately, no network await — progressive readiness) ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("地址空间")}<span class="page-hint" title="${esc(translate("遍历目标进程的虚拟内存区域与模块映射，支持有界内容预览；不包含任何写入能力。点击可读区域行查看内容预览，右键模块单元格查看导入表与加壳检测。"))}">?</span></h1>
      <div class="page-head-actions">
        <div id="as-picker"></div>
        <button id="as-refresh" type="button" class="as-btn" data-tip="${translate("重新加载当前进程的区域数据")}">${translate("刷新")}</button>
        <button id="as-auto" type="button" class="as-btn" data-tip="${translate("每 3 秒自动刷新汇总与区域表")}">${translate("自动刷新")}</button>
      </div>
    </div>
    <div class="as-wrap" style="display:none">
      <section class="as-left">
        <div id="as-summary" class="as-summary"></div>
        <div id="as-regions" class="as-regions"></div>
        <!-- The sentinel is created dynamically by installSentinel and attached into .as-regions (must be re-attached after innerHTML rewrites); no static copy in the template -->
      </section>
      <aside class="as-right">
        <div class="as-tabs" role="tablist">
          <button type="button" class="as-tab on" data-tab="hex">${translate("内容预览")}</button>
          <button type="button" class="as-tab" data-tab="disasm">${translate("反汇编")}</button>
          <button type="button" class="as-tab" data-tab="strings">${translate("字符串")}</button>
          <button type="button" class="as-tab" data-tab="marks">${translate("书签")}</button>
        </div>
        <div class="as-tabpanes">
          <div class="as-pane on" data-pane="hex">
            <div id="as-hex" class="as-hex"><p class="table-meta">${translate("点击左侧可读区域查看内容预览")}</p></div>
            <div class="as-analysis">
              <div class="ipc-controls">
                <span class="ipc-strat-label">${translate("采样")}</span>
                <select id="as-an-size" class="ipc-speed">
                  <option value="262144">256 KiB</option>
                  <option value="1048576" selected>1 MiB</option>
                  <option value="4194304">4 MiB</option>
                </select>
                <button id="as-an-go" type="button" class="as-btn"
                        data-tip="${translate("对选中区域分块计算熵与字节类型，明文与相似字节段自动标注")}">${translate("分析")}</button>
              </div>
              <div id="as-an-out" class="as-an-out"></div>
            </div>
          </div>
          <div class="as-pane" data-pane="disasm">
            <div class="ipc-controls as-da-controls">
              <span class="as-da-pair">
                <span class="ipc-strat-label">${translate("架构")}</span>
                <select id="as-da-arch" class="ipc-speed"></select>
              </span>
              <span class="as-da-pair">
                <span class="ipc-strat-label">${translate("模式")}</span>
                <select id="as-da-mode" class="ipc-speed"></select>
              </span>
              <span class="as-da-pair">
                <span class="ipc-strat-label" id="as-da-syntax-label">${translate("语法")}</span>
                <select id="as-da-syntax" class="ipc-speed"></select>
              </span>
              <span class="as-da-pair">
                <span class="ipc-strat-label">${translate("加载地址")}</span>
                <input id="as-da-load" class="mono ipc-term" type="text" spellcheck="false"
                       title="${translate("指令地址换算的起始虚拟地址，留空跟随采样地址")}">
              </span>
              <span class="as-da-pair">
                <span class="ipc-strat-label">${translate("采样")}</span>
                <select id="as-da-size" class="ipc-speed">
                  <option value="4096">4 KiB</option>
                  <option value="16384">16 KiB</option>
                  <option value="65536" selected>64 KiB</option>
                </select>
              </span>
              <div class="as-da-actions">
                <button id="as-da-go" type="button" class="as-btn"
                        data-tip="${translate("反汇编选中区域，直接跳转与调用画出流向边")}">${translate("反汇编")}</button>
                <button id="as-da-export" type="button" class="as-btn"
                        data-tip="${translate("下载当前指令列表为 asm 文本")}">${translate("导出")}</button>
              </div>
            </div>
            <div id="as-da-out" class="as-da-out"><p class="table-meta">${translate("先选中一个区域")}</p></div>
          </div>
          <div class="as-pane" data-pane="strings">
            <div class="ipc-controls">
              <span class="ipc-strat-label">${translate("最短长度")}</span>
              <input id="as-st-len" class="mono ipc-term" type="number" value="5" min="2" max="64">
              <label class="as-st-opt"><input type="checkbox" class="as-st-enc" value="ascii" checked> ASCII</label>
              <label class="as-st-opt"><input type="checkbox" class="as-st-enc" value="utf8" checked> UTF-8</label>
              <label class="as-st-opt"><input type="checkbox" class="as-st-enc" value="utf16le" checked> UTF-16LE</label>
              <label class="as-st-opt"><input type="checkbox" class="as-st-enc" value="utf16be"> UTF-16BE</label>
              <select id="as-st-size" class="ipc-speed">
                <option value="65536">64 KiB</option>
                <option value="262144" selected>256 KiB</option>
                <option value="1048576">1 MiB</option>
              </select>
              <button id="as-st-go" type="button" class="as-btn"
                      data-tip="${translate("从选中区域提取可打印字符串，UTF-8 完整序列校验")}">${translate("扫描")}</button>
            </div>
            <div id="as-st-out" class="as-st-out"></div>
          </div>
          <div class="as-pane" data-pane="marks">
            <div class="ipc-controls">
              <input id="as-mk-name" class="ipc-term" type="text" placeholder="${translate("名称")}"
                     title="${translate("书签标注当前选中区域的起始地址")}">
              <span id="as-mk-palette" class="as-mk-palette"></span>
              <button id="as-mk-add" type="button" class="as-btn">${translate("添加")}</button>
            </div>
            <div id="as-mk-out" class="as-mk-out"></div>
          </div>
        </div>
      </aside>
    </div>
    <div id="as-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;

  const wrapEl = el.querySelector(".as-wrap");
  const refreshBtn = el.querySelector("#as-refresh");
  const autoBtn = el.querySelector("#as-auto");
  const summaryEl = el.querySelector("#as-summary");
  const regionsEl = el.querySelector("#as-regions");
  const hexEl = el.querySelector("#as-hex");

  /* ---- right column tabs (swap animation: out fast, in slower) ---- */
  const panes = el.querySelectorAll(".as-pane");
  el.querySelectorAll(".as-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      if (tab.classList.contains("on")) return;
      el.querySelectorAll(".as-tab").forEach((x) => x.classList.remove("on"));
      tab.classList.add("on");
      panes.forEach((p) => {
        const on = p.dataset.pane === tab.dataset.tab;
        p.classList.remove("out", "on");
        if (on) {
          p.classList.add("out");
          setTimeout(() => { p.classList.remove("out"); p.classList.add("on"); }, 70);
        }
      });
    });
  });
  const switchTab = (name) =>
    el.querySelector(`.as-tab[data-tab="${name}"]`)?.click();

  /* ---- taskmgr-style process picker (shared component; search/sort/friendly names load progressively) ---- */
  const picker = createProcPicker({
    host: el.querySelector("#as-picker"),
    defaultPid: deepPid,
    onPick: (pid, name) => {
      targetPid = pid;
      targetName = name;
      renderMarks();
      loadAll(true);
    },
    onLoaded: () => {
      const t = picker.getTarget();
      targetPid = t.pid;
      targetName = t.name;
      renderMarks();
      loadAll();
    },
  });

  /* ---- Summary: system macro stats laid out separately; process data in small tables ---- */
  function statRow(label, val, insp = "") {
    const attr = insp ? ` data-inspect="${insp}"` : "";
    return `<tr><td class="k">${esc(label)}</td><td class="v"${attr}>${esc(val)}</td></tr>`;
  }

  function renderSummary(s) {
    const sysHtml = `
      <div class="as-sys">
        <span class="k">${translate("系统内存负载")}</span><span class="v"><span data-inspect="n:${s.memory_load}">${s.memory_load}</span>%</span>
        <span class="k">${translate("可用物理内存")}</span><span class="v"><span${s.avail_phys_raw != null ? ` data-inspect="s:${s.avail_phys_raw}"` : ""}>${esc(s.avail_phys)}</span> / <span${s.total_phys_raw != null ? ` data-inspect="s:${s.total_phys_raw}"` : ""}>${esc(s.total_phys)}</span></span>
      </div>`;
    const procHtml = `
      <div class="as-target">
        <h3>${esc(s.name)}</h3>
        <span class="as-chip${s.self ? " self" : ""}">${s.self ? translate("本进程") : `PID <span data-inspect="n:${s.pid}">${s.pid}</span>`}</span>
      </div>
      <div class="as-mini">
        <table class="as-mini-table">
          <tbody>
            ${statRow(translate("工作集"), s.working_set_mb === null ? "—" : `${s.working_set_mb} MB`,
              s.working_set_mb === null ? "" : `s:${Math.round(s.working_set_mb * 1048576)}`)}
            ${statRow(translate("模块"), String(s.modules), `n:${s.modules}`)}
            ${statRow(translate("区域总数"), String(s.regions_total), `n:${s.regions_total}`)}
          </tbody>
        </table>
      </div>
      <div class="as-twin">
        <table class="as-mini-table">
          <thead><tr><th colspan="2">${translate("按状态")}</th></tr></thead>
          <tbody>${Object.entries(s.by_state).map(([k, v]) => statRow(translate("状态 {k}", { k }), v, s.by_state_raw?.[k] != null ? `n:${s.by_state_raw[k]}` : "")).join("")}</tbody>
        </table>
        <table class="as-mini-table">
          <thead><tr><th colspan="2">${translate("按类型")}</th></tr></thead>
          <tbody>${Object.entries(s.by_type).map(([k, v]) => statRow(translate("类型 {k}", { k }), v, s.by_type_raw?.[k] != null ? `n:${s.by_type_raw[k]}` : "")).join("")}</tbody>
        </table>
      </div>`;
    summaryEl.innerHTML = sysHtml + procHtml;
  }

  /* ---- Region table: scroll-sentinel lazy loading + prompt dropping of the oldest pages ---- */
  let nextOffset = 0;
  let totalRegions = 0;
  let domRows = 0;
  let trimmed = 0;
  let loadingPage = false;

  function regionRowHtml(row) {
    const modInspect = row.module_base
      ? ` data-inspect="m:${targetPid}:${row.module_base}"` : "";
    // Module handoff: rows attributed to a module carry the object (right-click to send)
    const modSend = row.module
      ? ` data-handoff="${esc(JSON.stringify({ type: "module", payload: { pid: targetPid, name: modBase(row.module), path: row.module } }))}" data-mod="${esc(modBase(row.module))}"`
      : "";
    const pt = row.protect.replace("+", "");
    return `
      <tr${modSend} class="${row.readable ? "rd" : "nord"}" data-addr="${row.base}" data-size="${row.size}" data-rd="${row.readable ? 1 : 0}" data-mbase="${esc(row.module_base || "")}">
        <td class="mono" data-inspect="a:${row.base}"
            data-handoff="${esc(JSON.stringify({ type: "vaddr", payload: { addr: row.base } }))}">${esc(row.base)}</td>
        <td data-inspect="s:${row.size}">${esc(row.size_h)}</td>
        <td><span class="as-tag st-${esc(row.state)}">${esc(row.state)}</span></td>
        <td><span class="as-tag pt-${esc(pt)}">${esc(row.protect)}</span></td>
        <td>${esc(row.type)}</td>
        <td class="mono mod" title="${esc(row.module)}"${modInspect}>${esc(row.module)}</td>
      </tr>`;
  }

  function bindRowEvents(tr) {
    if (tr.dataset.rd !== "1") return;
    tr.addEventListener("click", () => {
      regionsEl.querySelectorAll("tr.sel").forEach((x) => x.classList.remove("sel"));
      tr.classList.add("sel");
      loadHex(tr.dataset.addr, Number(tr.dataset.size) || 0);
    });
  }

  function appendRegions(r) {
    let tbody = regionsEl.querySelector("tbody");
    if (!tbody) {
      regionsEl.innerHTML = `
        <table class="as-table">
          <thead><tr>
            <th>${translate("基址")}</th><th>${translate("大小")}</th><th>${translate("状态")}</th>
            <th>${translate("保护")}</th><th>${translate("类型")}</th><th>${translate("映射")}</th>
          </tr></thead>
          <tbody></tbody>
        </table>`;
      tbody = regionsEl.querySelector("tbody");
      regionsEl.appendChild(sentEl);   // innerHTML rewrites wipe the sentinel; it must be re-attached
    }
    const frag = document.createElement("tbody");
    frag.innerHTML = r.items.map(regionRowHtml).join("");
    for (const tr of [...frag.children]) {
      bindRowEvents(tr);
      tbody.appendChild(tr);
      domRows++;
    }
    // Module handoff consumption: flash the first rendered row matching the sent module
    if (hitModule) {
      const hit = [...tbody.querySelectorAll("[data-mod]")].find((tr) => tr.dataset.mod === hitModule);
      if (hit) {
        hitModule = "";
        hit.classList.add("handoff-hit");
        hit.scrollIntoView({ block: "center" });
      }
    }
    // Prompt dropping: when DOM rows exceed the cap, remove the oldest rows (no accumulation when pulling start to end)
    if (domRows > maxRows()) {
      const drop = domRows - maxRows();
      for (let i = 0; i < drop; i++) tbody.firstElementChild?.remove();
      domRows -= drop;
      trimmed += drop;
    }
    totalRegions = r.total;
    renderStatus();
  }

  function loadRegionsPage() {
    if (loadingPage) return;
    loadingPage = true;
    const t0 = performance.now();
    apiGet(`/api/addrspace/regions?pid=${targetPid}&offset=${nextOffset}&limit=${PAGE}`).then((r) => {
      window.__asPerf = window.__asPerf || {};
      window.__asPerf.regionsMs = Math.round(performance.now() - t0);
      totalRegions = r.total;
      if (nextOffset >= r.total && nextOffset > 0) {
        renderStatus();   // reached the end
        return;
      }
      nextOffset += r.items.length;
      appendRegions(r);
    }).catch((err) => {
      regionsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }).finally(() => { loadingPage = false; });
  }

  function resetRegions() {
    nextOffset = 0;
    totalRegions = 0;
    domRows = 0;
    trimmed = 0;
    regionsEl.innerHTML = "";
    installSentinel();
    loadRegionsPage();
  }

  // Scroll sentinel: must live inside the scroll container (.as-regions); loading the next page on viewport entry
  let io = null;
  const sentEl = document.createElement("div");
  sentEl.className = "as-sentinel";
  sentEl.innerHTML = `<span class="table-meta"></span>`;
  const statusEl = sentEl.querySelector(".table-meta");

  function installSentinel() {
    if (io) io.disconnect();
    if (sentEl.isConnected) sentEl.remove();
    regionsEl.appendChild(sentEl);
    io = new IntersectionObserver((entries) => {
      if (entries.some((en) => en.isIntersecting) && el.isConnected
          && targetPid !== null && nextOffset < (totalRegions || Number.MAX_SAFE_INTEGER)) {
        loadRegionsPage();
      }
    }, { rootMargin: "120px" });
    io.observe(sentEl);
  }

  function renderStatus() {
    statusEl.textContent = translate("已显示 {a} / {b} 个已跟踪区域", {
      a: domRows + trimmed, b: totalRegions,
    }) + (trimmed ? ` · ${translate("已丢弃 {n} 行", { n: trimmed })}` : "");
  }

  function renderHex(d) {
    const bytes = d.hex ? d.hex.split(" ").map((x) => parseInt(x, 16)) : [];
    const base = parseInt(d.addr, 16);
    const rows = [];
    for (let i = 0; i < bytes.length; i += 8) {
      const line = bytes.slice(i, i + 8);
      // 8 bytes per line: fits the right column's width; zero bytes dimmed
      const hexPart = line
        .map((b) => `<span${b === 0 ? ' class="z"' : ""}>${b.toString(16).padStart(2, "0")}</span>`)
        .join(" ");
      // ascii column inspectable per character (data-inspect carries the real byte value; non-printables show a placeholder dot)
      const asc = line.map((b) => {
        const ch = b >= 32 && b < 127 ? String.fromCharCode(b) : ".";
        return `<span data-inspect="c:${b}">${esc(ch)}</span>`;
      }).join("");
      const off = (base + i).toString(16).padStart(12, "0");
      rows.push(`<div class="as-hexline"><span class="off" data-inspect="a:0x${off}">${off}</span>  <span class="hx">${hexPart}</span>  <span class="asc">${asc}</span></div>`);
    }
    hexEl.innerHTML = `
      <div class="as-hexhead"><span data-inspect="a:${esc(d.addr)}">${esc(d.addr)}</span> · ${d.len} ${translate("字节")} · ${translate("可打印比 {r}", { r: d.printable_ratio })}</div>
      <div class="as-hexbody">${rows.join("")}</div>`;
  }

  /* ---- right column shared state: current hex base/size drives analysis, strings and bookmarks ---- */
  let hexBase = null;
  let hexSize = 0;
  let anStale = true;
  let stStale = true;

  function renderHex(d) {
    const bytes = d.hex ? d.hex.split(" ").map((x) => parseInt(x, 16)) : [];
    const base = parseInt(d.addr, 16);
    hexBase = base;
    anStale = true;
    stStale = true;
    const lines = [];
    for (let i = 0; i < bytes.length; i += 8) {
      const line = bytes.slice(i, i + 8);
      // 8 bytes per line: fits the right column's width; zero bytes dimmed
      const hexPart = line
        .map((b) => `<span${b === 0 ? ' class="z"' : ""}>${b.toString(16).padStart(2, "0")}</span>`)
        .join(" ");
      // ascii column inspectable per character (data-inspect carries the real byte value; non-printables show a placeholder dot)
      const asc = line.map((b) => {
        const ch = b >= 32 && b < 127 ? String.fromCharCode(b) : ".";
        return `<span data-inspect="c:${b}">${esc(ch)}</span>`;
      }).join("");
      const off = (base + i).toString(16).padStart(12, "0");
      const tint = bookmarkTint(base + i, 8);
      const style = tint ? ` style="background: ${tint}"` : "";
      lines.push(`<div class="as-hexline"${style}><span class="off" data-inspect="a:0x${off}">${off}</span>  <span class="hx">${hexPart}</span>  <span class="asc">${asc}</span></div>`);
    }
    hexEl.innerHTML = `
      <div class="as-hexhead"><span data-inspect="a:${esc(d.addr)}">${esc(d.addr)}</span> · ${d.len} ${translate("字节")} · ${translate("可打印比 {r}", { r: d.printable_ratio })}</div>
      <div class="as-hexbody">${lines.join("")}</div>`;
  }

  /* ---- bookmarks (per-pid, localStorage JSON) ---- */
  const BK_KEY = "moslab-as-bookmarks";
  const BK_COLORS = ["#e5534b", "#3fb26f", "#58a6ff", "#d29922", "#bc8cff", "#f0883e"];
  let bkColor = BK_COLORS[0];
  let bkSeq = 0;

  const loadBkMap = () => {
    try { return JSON.parse(localStorage.getItem(BK_KEY) || "{}"); } catch { return {}; }
  };
  const saveBkMap = (m) => localStorage.setItem(BK_KEY, JSON.stringify(m));
  const bookmarksOf = () => (loadBkMap()[targetPid] || []);

  /* alpha-over composite of bookmark colors covering [addr, addr+len) */
  function bookmarkTint(addr, len) {
    let r = 0, g = 0, b = 0, a = 0;
    for (const bk of bookmarksOf()) {
      const s = parseInt(bk.addr, 16), e = s + (bk.len || 4096);
      if (addr + len <= s || e <= addr) continue;
      const c = bk.rgb;
      const da = 0.30 * (1 - a);
      r = Math.round(c.r * da + r * a); g = Math.round(c.g * da + g * a); b = Math.round(c.b * da + b * a);
      a = da + a;
    }
    return a > 0 ? `rgba(${r},${g},${b},${a.toFixed(3)})` : null;
  }

  function hexToRgb(hex) {
    const v = parseInt(hex.slice(1), 16);
    return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
  }

  function renderMarks() {
    const out = el.querySelector("#as-mk-out");
    const list = bookmarksOf();
    if (!list.length) {
      out.innerHTML = `<p class="table-meta">${translate("无书签")}</p>`;
      return;
    }
    out.innerHTML = list.map((bk, i) => `
      <div class="as-mk row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms">
        <span class="dot" style="background: ${bk.color}"></span>
        <span class="nm" title="${esc(bk.name)}">${esc(bk.name)}</span>
        <span class="mono ad" data-inspect="a:${esc(bk.addr)}">${esc(bk.addr)}</span>
        <span class="mono sz">${esc(humanLen(bk.len))}</span>
        <span class="ops">
          <button type="button" class="as-btn" data-mk-go="${bk.id}" data-tip="${translate("把内容预览切到书签地址")}">${translate("定位")}</button>
          <button type="button" class="as-btn" data-mk-del="${bk.id}" data-tip="${translate("删除这条书签")}">${translate("删除")}</button>
        </span>
      </div>`).join("");
  }

  function humanLen(n) {
    if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MiB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${n} B`;
  }

  el.querySelector("#as-mk-palette").innerHTML = BK_COLORS.map((c, i) =>
    `<button type="button" class="as-mk-color${i === 0 ? " on" : ""}" data-color="${c}"
             style="background: ${c}" aria-label="${c}"></button>`).join("");
  el.querySelector("#as-mk-palette").addEventListener("click", (e) => {
    const b = e.target.closest("[data-color]");
    if (!b) return;
    el.querySelectorAll(".as-mk-color").forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    bkColor = b.dataset.color;
  });
  el.querySelector("#as-mk-add").addEventListener("click", () => {
    if (!hexBase) {
      el.querySelector("#as-mk-name").placeholder = translate("先选中一个区域");
      return;
    }
    const name = el.querySelector("#as-mk-name").value.trim()
      || `mark ${String(++bkSeq).padStart(2, "0")}`;
    const m = loadBkMap();
    (m[targetPid] = m[targetPid] || []).push({
      id: `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`,
      addr: `0x${hexBase.toString(16).toUpperCase().padStart(12, "0")}`,
      len: hexSize || 4096,
      name,
      color: bkColor,
      rgb: hexToRgb(bkColor),
    });
    saveBkMap(m);
    el.querySelector("#as-mk-name").value = "";
    renderMarks();
    // re-tint the visible hex lines
    if (hexBase) {
      const addr = `0x${hexBase.toString(16).toUpperCase().padStart(12, "0")}`;
      loadHex(addr, hexSize);
    }
  });
  el.querySelector("#as-mk-out").addEventListener("click", (e) => {
    const go = e.target.closest("[data-mk-go]");
    const del = e.target.closest("[data-mk-del]");
    if (go) {
      const bk = bookmarksOf().find((x) => x.id === go.dataset.mkGo);
      if (bk) { loadHex(bk.addr, bk.len); switchTab("hex"); }
    } else if (del) {
      const m = loadBkMap();
      m[targetPid] = (m[targetPid] || []).filter((x) => x.id !== del.dataset.mkDel);
      saveBkMap(m);
      renderMarks();
    }
  });

  /* ---- region analysis: chunked entropy band + auto annotations ---- */
  function drawEntropyBand(canvas, chunks, annotations, chunkBytes) {
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, w, h);
    const total = chunks.length;
    const cellW = Math.max(1, w / total);
    chunks.forEach((ch, i) => {
      // ImHex minimap hue rule: hue = entropy/8/0.75 (clamped to the wheel)
      const hue = Math.min(360, (ch.entropy / 8) / 0.75 * 360);
      ctx.fillStyle = `hsl(${hue}, 65%, 52%)`;
      ctx.fillRect(i * cellW, 0, Math.max(1, cellW), h - 4);
    });
    // annotations as underline strokes: green for text, gray for similar bytes
    for (const ann of annotations) {
      const a0 = ann.off / chunkBytes, a1 = (ann.off + ann.len) / chunkBytes;
      ctx.fillStyle = ann.kind === "text" ? "#3fb26f" : "#8b949e";
      ctx.fillRect(a0 * cellW, h - 3, Math.max(1, (a1 - a0) * cellW), 3);
    }
  }

  function renderAnalysis(r) {
    const out = el.querySelector("#as-an-out");
    const annChips = r.annotations.slice(0, 16).map((ann, i) => `
      <span class="as-an-chip row-in ${ann.kind}" style="animation-delay: ${Math.min(i, 16) * 20}ms"
            title="${esc(`0x${(parseInt(r.addr, 16) + ann.off).toString(16).toUpperCase()} +${humanLen(ann.len)}`)}">
        ${ann.kind === "text" ? translate("纯文本") : translate("相似字节")}
      </span>`).join("");
    out.innerHTML = `
      <canvas class="as-an-band" width="356" height="26"></canvas>
      <div class="as-an-meta mono">${translate("平均熵 {v}", { v: r.avg_entropy })}
        · ${translate("峰值 {v}", { v: r.peak.entropy })}
        · ${translate("谷值 {v}", { v: r.low.entropy })}
        · ${humanLen(r.sampled)}${r.truncated ? " · " + translate("已截断采样") : ""}</div>
      ${annChips ? `<div class="as-an-chips">${annChips}</div>` : ""}`;
    drawEntropyBand(out.querySelector("canvas"), r.chunks, r.annotations, r.chunk);
  }

  el.querySelector("#as-an-go").addEventListener("click", async () => {
    if (!hexBase) {
      el.querySelector("#as-an-out").innerHTML =
        `<p class="table-meta">${translate("先选中一个区域")}</p>`;
      return;
    }
    anStale = false;
    const out = el.querySelector("#as-an-out");
    const btn = el.querySelector("#as-an-go");
    btn.disabled = true;
    out.innerHTML = `<ui-spinner></ui-spinner>`;
    try {
      const r = await apiGet(`/api/addrspace/analyze?pid=${targetPid}&addr=${hexBase.toString(16)}&max_bytes=${el.querySelector("#as-an-size").value}`);
      renderAnalysis(r);
    } catch (err) {
      out.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });

  /* ---- strings panel ---- */
  el.querySelector("#as-st-go").addEventListener("click", async () => {
    if (!hexBase) {
      el.querySelector("#as-st-out").innerHTML =
        `<p class="table-meta">${translate("先选中一个区域")}</p>`;
      return;
    }
    stStale = false;
    const out = el.querySelector("#as-st-out");
    const btn = el.querySelector("#as-st-go");
    btn.disabled = true;
    out.innerHTML = `<ui-spinner></ui-spinner>`;
    const encs = {};
    el.querySelectorAll(".as-st-enc").forEach((c) => { encs[c.value] = c.checked; });
    try {
      const q = new URLSearchParams({
        pid: targetPid,
        addr: hexBase.toString(16),
        max_bytes: el.querySelector("#as-st-size").value,
        min_length: el.querySelector("#as-st-len").value,
        ascii: encs.ascii, utf8: encs.utf8, utf16le: encs.utf16le, utf16be: encs.utf16be,
      });
      const r = await apiGet(`/api/addrspace/strings?${q}`);
      if (!r.items.length) {
        out.innerHTML = `<p class="table-meta">${translate("没有匹配的字符串")}</p>`;
        return;
      }
      out.innerHTML =
        `<div class="as-st-meta mono table-meta">${translate("{n} 条", { n: r.items.length })}${r.truncated_results ? " · " + translate("已达上限") : ""}${r.truncated_scan ? " · " + translate("已截断采样") : ""}</div>`
        + r.items.map((it, i) => `
          <div class="as-st row-in mono" style="animation-delay: ${Math.min(i, 16) * 20}ms"
               data-off="${it.off}" role="button" tabindex="0"
               title="${esc(`0x${(parseInt(r.addr, 16) + it.off).toString(16).toUpperCase()}`)}">
            <span class="enc">${esc(it.enc)}</span>
            <span class="off">+${it.off}</span>
            <span class="tx">${esc(it.text)}</span>
          </div>`).join("");
    } catch (err) {
      out.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });
  el.querySelector("#as-st-out").addEventListener("click", (e) => {
    const row = e.target.closest(".as-st[data-off]");
    if (!row || !hexBase) return;
    const addr = `0x${(hexBase + Number(row.dataset.off)).toString(16).toUpperCase().padStart(12, "0")}`;
    loadHex(addr, hexSize);
    switchTab("hex");
  });

  /* ---- disassembly panel (ImHex-style listing + control-flow gutter) ---- */
  // Lane/slot math comes from the backend; the frontend only draws the lines.
  const DA_MAX_ROWS = 2048;  // DOM row cap; instructions beyond it stay in the export
  const DA_ROW_H = 20;       // px, must match the .as-da-row height
  let daArch = null;         // arch registry (loaded on first tab activation)
  let daArchesLoaded = false;
  let daResult = null;       // last response, drives export + selection sync
  let daIndex = new Map();   // rendered instruction address -> row index

  el.querySelector('.as-tab[data-tab="disasm"]').addEventListener("click", () => {
    if (daArchesLoaded) return;
    daArchesLoaded = true;
    apiGet("/api/addrspace/disasm/arches").then((r) => {
      daArch = r;
      el.querySelector("#as-da-arch").innerHTML =
        r.arches.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join("");
      fillDaModes();
    }).catch(() => { daArchesLoaded = false; });
  });

  function fillDaModes() {
    if (!daArch) return;
    const a = daArch.arches.find((x) => x.id === el.querySelector("#as-da-arch").value) || daArch.arches[0];
    const modeSel = el.querySelector("#as-da-mode");
    modeSel.innerHTML = a.modes.map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join("");
    modeSel.value = a.default_mode;
    const synLabel = el.querySelector("#as-da-syntax-label");
    const synSel = el.querySelector("#as-da-syntax");
    synLabel.style.display = a.syntax.length ? "" : "none";
    synSel.style.display = a.syntax.length ? "" : "none";
    synSel.innerHTML = a.syntax.map((s) => `<option value="${s}">${esc(s)}</option>`).join("");
    if (a.default_syntax) synSel.value = a.default_syntax;
  }
  el.querySelector("#as-da-arch").addEventListener("change", fillDaModes);

  const daEndpointOffset = (slot, count) => {
    if (count <= 1) return 0;
    const spacing = Math.min(3, DA_ROW_H * 0.65 / (count - 1));
    return (slot - (count - 1) / 2) * spacing;
  };

  function renderDisasm(r) {
    daResult = r;
    const rows = r.instructions.slice(0, DA_MAX_ROWS);
    const trimmed = r.instructions.length - rows.length;
    daIndex = new Map();
    rows.forEach((ins, i) => { if (!daIndex.has(ins.address)) daIndex.set(ins.address, i); });
    const gutterW = 44;
    const laneCount = r.edges.length ? Math.min(8, Math.max(...r.edges.map((e) => e.lane)) + 1) : 0;
    const edgesHtml = r.edges.filter((e) => e.source < rows.length && e.target < rows.length).map((e) => {
      const y1 = e.source * DA_ROW_H + DA_ROW_H / 2 + daEndpointOffset(e.source_slot, e.source_slot_count);
      const y2 = e.target * DA_ROW_H + DA_ROW_H / 2 + daEndpointOffset(e.target_slot, e.target_slot_count);
      const laneX = Math.max(4, gutterW - 6 - e.lane * 9);
      const color = `hsl(${Math.floor(((e.target * 0.6180339887) % 1) * 360)} 62% 62%)`;
      const head = `M ${gutterW - 6} ${y2 - 3.5} L ${gutterW - 1} ${y2} L ${gutterW - 6} ${y2 + 3.5} Z`;
      return `<path class="as-da-edge" d="M ${gutterW} ${y1} L ${laneX} ${y1} L ${laneX} ${y2} L ${gutterW - 6} ${y2}" style="stroke: ${color}"></path>` +
        `<path class="as-da-head" d="${head}" style="fill: ${color}"></path>`;
    }).join("");
    const rowsHtml = rows.map((ins, i) => {
      const addr = `0x${ins.address.toString(16).toUpperCase().padStart(12, "0")}`;
      const bytesShort = ins.bytes.length > 14 ? `${ins.bytes.slice(0, 11)} ...` : ins.bytes;
      const icon = ins.type === "call" && ins.target != null && daIndex.has(ins.target)
        ? `<button type="button" class="as-da-call" data-da-jump="${daIndex.get(ins.target)}" title="0x${ins.target.toString(16).toUpperCase()}">→</button>`
        : ins.type === "int" ? `<span class="as-da-int">!</span>` : "";
      const cls = `as-da-row row-in mono${ins.type === "ret" ? " ret" : ""}${ins.type === "data" ? " data" : ""}`;
      return `<div class="${cls}" style="animation-delay: ${Math.min(i, 16) * 20}ms" data-da-i="${i}" role="button" tabindex="0">` +
        `<span class="off" data-inspect="a:${addr.toLowerCase()}">${addr}</span>` +
        `<span class="hx" title="${esc(ins.bytes)}">${esc(bytesShort)}</span>` +
        `<span class="ty">${icon}</span>` +
        `<span class="mn">${esc(ins.mnemonic)}</span>` +
        `<span class="ops">${esc(ins.operators)}</span></div>`;
    }).join("");
    el.querySelector("#as-da-out").innerHTML =
      `<div class="as-da-meta mono table-meta">${translate("指令 {n} · 流向边 {m}", { n: r.instructions.length, m: r.edge_count })}${trimmed ? " · " + translate("已丢弃 {n} 行", { n: trimmed }) : ""}</div>` +
      `<div class="as-da-list" style="--da-gutter: ${gutterW}px">` +
      `<svg class="as-da-gutter" width="${gutterW}" height="${rows.length * DA_ROW_H}" aria-hidden="true">${edgesHtml}</svg>` +
      `<div class="as-da-rows">${rowsHtml}</div></div>`;
  }

  function selectDaRow(row) {
    el.querySelectorAll(".as-da-row.sel").forEach((r) => r.classList.remove("sel"));
    row.classList.add("sel");
  }

  function flashDaRow(row) {
    row.classList.remove("flash");
    void row.offsetWidth;
    row.classList.add("flash");
  }

  // reverse sync (ImHex: hex selection highlights the covering instruction)
  function syncDaSelection(addr) {
    if (!daResult || !daResult.instructions.length) return;
    const display = addr - parseInt(daResult.addr, 16) + parseInt(daResult.load, 16);
    const ins = daResult.instructions;
    let lo = 0, hi = ins.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (display < ins[mid].address) hi = mid - 1;
      else { found = mid; lo = mid + 1; }
    }
    if (found < 0 || display >= ins[found].address + ins[found].size) return;
    const row = el.querySelector(`.as-da-row[data-da-i="${found}"]`);
    if (row) { selectDaRow(row); row.scrollIntoView({ block: "nearest" }); }
  }

  el.querySelector("#as-da-out").addEventListener("click", (e) => {
    const jump = e.target.closest("[data-da-jump]");
    if (jump) {
      e.stopPropagation();
      const row = el.querySelector(`.as-da-row[data-da-i="${jump.dataset.daJump}"]`);
      if (row) { selectDaRow(row); flashDaRow(row); row.scrollIntoView({ block: "nearest" }); }
      return;
    }
    const row = e.target.closest(".as-da-row[data-da-i]");
    if (!row) return;
    const ins = daResult?.instructions[Number(row.dataset.daI)];
    if (ins) {
      selectDaRow(row);
      loadHex(ins.address.toString(16), 0);
    }
  });

  el.querySelector("#as-da-go").addEventListener("click", async () => {
    if (!hexBase) {
      el.querySelector("#as-da-out").innerHTML = `<p class="table-meta">${translate("先选中一个区域")}</p>`;
      return;
    }
    const out = el.querySelector("#as-da-out");
    const btn = el.querySelector("#as-da-go");
    btn.disabled = true;
    out.innerHTML = `<ui-spinner></ui-spinner>`;
    const q = new URLSearchParams({
      pid: targetPid,
      addr: hexBase.toString(16),
      max_bytes: el.querySelector("#as-da-size").value,
      arch: el.querySelector("#as-da-arch").value,
      mode: el.querySelector("#as-da-mode").value,
    });
    if (daArch) {
      const a = daArch.arches.find((x) => x.id === q.get("arch"));
      if (a?.syntax.length) q.set("syntax", el.querySelector("#as-da-syntax").value);
    }
    const loadRaw = el.querySelector("#as-da-load").value.trim();
    if (loadRaw) q.set("load", loadRaw.replace(/^0x/i, ""));
    try {
      const r = await apiGet(`/api/addrspace/disasm?${q}`);
      renderDisasm(r);
    } catch (err) {
      out.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    } finally {
      btn.disabled = false;
    }
  });

  el.querySelector("#as-da-export").addEventListener("click", () => {
    if (!daResult) return;
    const text = daResult.instructions.map((i) => `${i.mnemonic} ${i.operators}`.trimEnd()).join("\n") + "\n";
    const blob = new Blob([text], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `disasm_${daResult.load.slice(2).toLowerCase()}.asm`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  /* ---- Module PE detail: right-click a mapped module cell for the
         import-table / packed report (modeled on PhIsExecutablePacked:
         count import modules/functions, flag the suspiciously few) ---- */
  const pePanel = document.createElement("div");
  pePanel.className = "as-pepanel";
  pePanel.style.display = "none";
  el.appendChild(pePanel);
  let pePanelReq = 0;
  // click-away close (the contextmenu gesture re-opens with fresh content anyway)
  document.addEventListener("click", (ev) => {
    if (pePanel.style.display !== "none" && !pePanel.contains(ev.target)) closePePanel();
  });
  const PE_REASON_TEXT = {
    no_imports: "无导入表",
    few_imports: "导入过少",
    exec_entropy: "可执行区段熵偏高",
    packer_sections: "区段名命中打包器",
  };
  function closePePanel() {
    pePanel.style.display = "none";
    pePanelReq++;
  }
  function renderPe(r) {
    const badge = r.packed
      ? `<span class="iv-kbadge iv-k-mem">${esc(translate("检出加壳特征"))}</span>`
      : `<span class="iv-kbadge iv-k-irq">${esc(translate("未见加壳特征"))}</span>`;
    const reasons = r.reasons.map((c) =>
      `<span class="as-pe-reason">${esc(translate(PE_REASON_TEXT[c] || c))}</span>`).join("");
    const secs = r.sections.map((s, i) => `
      <div class="fa-tr as-pe-sec mono row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms">
        <span class="n" title="${esc(s.name)}">${esc(s.name)}</span>
        <span data-inspect="n:${s.entropy}">${s.entropy}</span>
        <span class="x">${s.executable ? "x" : ""}</span>
      </div>`).join("");
    const dlls = r.dlls.map((d, i) => `
      <div class="fa-tr as-pe-dll mono row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms">
        <span class="n" title="${esc(d.dll)}">${esc(d.dll)}</span>
        <span data-inspect="n:${d.functions}">${d.functions}</span>${d.delay ? `<span class="d">${esc(translate("延迟"))}</span>` : ""}
      </div>`).join("");
    return `
      ${badge}
      ${reasons ? `<div class="as-pe-reasons">${reasons}</div>` : ""}
      <div class="as-pe-stats">
        <div class="fa-tr"><span class="k">${esc(translate("导入模块"))}</span><span class="v mono" data-inspect="n:${r.import_modules}">${r.import_modules}</span></div>
        <div class="fa-tr"><span class="k">${esc(translate("导入函数"))}</span><span class="v mono" data-inspect="n:${r.import_functions}">${r.import_functions}</span></div>
        <div class="fa-tr"><span class="k">${esc(translate("映像大小"))}</span><span class="v mono" data-inspect="s:${r.size_of_image}">${(r.size_of_image / 1048576).toFixed(1)} MB</span></div>
        <div class="fa-tr"><span class="k">${esc(translate("文件大小"))}</span><span class="v mono" data-inspect="s:${r.file.size}">${(r.file.size / 1048576).toFixed(1)} MB</span></div>
      </div>
      <div class="as-pe-block"><div class="fa-dim">${esc(translate("区段"))}</div>${secs}</div>
      <div class="as-pe-block"><div class="fa-dim">${esc(translate("导入 DLL"))}${r.dll_truncated ? ` · ${esc(translate("已截断"))}` : ""}</div>${dlls || `<div class="fa-dim">${esc(translate("无导入表"))}</div>`}</div>`;
  }
  async function openPePanel(path, x, y, displayName) {
    const req = ++pePanelReq;
    pePanel.style.display = "block";
    pePanel.innerHTML = `
      <div class="as-pe-head">
        <span class="as-pe-name mono" title="${esc(path || displayName || "")}">${esc(displayName || modBase(path))}</span>
        ${path ? `<button type="button" class="as-btn handoff-btn" data-send="${esc(JSON.stringify({ type: "module", payload: { pid: targetPid, name: modBase(path), path } }))}">${esc(translate("发送到"))}</button>
        <button type="button" class="as-btn" data-peview="${esc(path)}">${esc(translate("PE 文件"))}</button>` : ""}
        <button type="button" class="as-pe-close" aria-label="close">×</button>
      </div>
      <div class="as-pe-body"><ui-spinner></ui-spinner></div>`;
    pePanel.style.left = `${Math.max(8, Math.min(x + 10, window.innerWidth - 388))}px`;
    pePanel.style.top = `${Math.max(8, Math.min(y + 8, window.innerHeight - 480))}px`;
    pePanel.querySelector(".as-pe-close").addEventListener("click", closePePanel);
    pePanel.querySelector("[data-peview]")?.addEventListener("click", (ev) => {
      location.hash = `#/peview?path=${encodeURIComponent(ev.currentTarget.dataset.peview)}`;
      closePePanel();
    });
    if (!path) return;   // placeholder open: the caller resolves the full path next
    try {
      const r = await apiGet("/api/pe/packed", { path });
      if (req !== pePanelReq) return;
      pePanel.querySelector(".as-pe-body").innerHTML = renderPe(r);
    } catch (err) {
      if (req !== pePanelReq) return;
      pePanel.querySelector(".as-pe-body").innerHTML =
        `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }
  regionsEl.addEventListener("contextmenu", (ev) => {
    const cell = ev.target.closest("td.mod");
    const tr = cell?.closest("tr[data-mbase]");
    const name = cell?.textContent?.trim();
    if (!cell || !name || !tr?.dataset.mbase) return;
    ev.preventDefault();
    ev.stopPropagation();   // the PE panel replaces the handoff menu here; sending stays available inside the panel
    // the region table carries short names only; resolve the full path via
    // the module record, then run the packed report on it
    openPePanel(null, ev.clientX, ev.clientY, name);
    apiGet("/api/addrspace/module", { pid: targetPid, base: tr.dataset.mbase })
      .then((info) => {
        if (info?.path) return openPePanel(info.path, ev.clientX, ev.clientY, name);
        throw new Error(info?.error ?? "no path");
      })
      .catch((err) => {
        if (pePanel.style.display === "none") return;
        pePanel.querySelector(".as-pe-body").innerHTML =
          `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
      });
  });

  /* ---- Data loading ---- */
  // General convention: assembleOnce plays the assemble animation only on the first load after
  // page mount (the three framed panels fly in as blocks + border drawing); afterwards, target
  // switches / manual refresh / auto refresh are all silent.
  function loadAll(reset = true) {
    if (!targetPid) return;
    wrapEl.style.display = "";
    el.querySelector("#as-loading").style.display = "none";
    assembleOnce(wrapEl, ":scope > * > *");
    apiGet(`/api/addrspace/summary?pid=${targetPid}`).then((s) => {
      targetName = s.name;
      picker.setTarget(targetPid, s.name);
      renderSummary(s);
    }).catch((err) => {
      summaryEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
    if (reset) {
      resetRegions();   // internally calls loadRegionsPage
    } else {
      loadRegionsPage();
    }
  }

  function loadHex(addr, size = 0) {
    const nb = parseInt(addr, 16);
    // region switched: previous analysis/strings results become stale
    if (hexBase !== null && hexBase !== nb) {
      const note = `<p class="table-meta as-stale">${translate("区域已切换，结果为上一次采样")}</p>`;
      const anOut = el.querySelector("#as-an-out");
      const stOut = el.querySelector("#as-st-out");
      if (!anStale && anOut.firstElementChild) anOut.insertAdjacentHTML("afterbegin", note);
      if (!stStale && stOut.firstElementChild) stOut.insertAdjacentHTML("afterbegin", note);
    }
    hexBase = nb;
    hexSize = size || 0;
    hexEl.innerHTML = `<ui-spinner></ui-spinner>`;
    syncDaSelection(hexBase);
    apiGet(`/api/addrspace/hex?pid=${targetPid}&addr=${addr}&length=${HEX_LEN}`).then(renderHex).catch((err) => {
      hexEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
  }

  refreshBtn.addEventListener("click", () => loadAll(true));

  autoBtn.addEventListener("click", () => {
    const on = autoBtn.classList.toggle("on");
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    if (on) {
      autoTimer = setInterval(() => {
        // Self-cleanup when the page has been swapped out by the router (fallback for the missing unmount hook)
        if (!el.isConnected) { clearInterval(autoTimer); autoTimer = null; return; }
        loadAll(true);   // after mount, entrancePending is consumed; data swaps silently
      }, 3000);
    }
  });

  // Deep link carries a pid directly: don't wait for the process list, fetch data by pid first (progressive readiness)
  if (deepPid) {
    targetPid = deepPid;
    renderMarks();
    loadAll();
  }
}
