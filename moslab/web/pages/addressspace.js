/* Address Space: a read-only process virtual memory inspector.
 *
 * Layout (follows the shell/win32api conventions):
 * - Page header: title + hint roundel + taskmgr-style searchable process picker (header right, with refresh/auto-refresh)
 * - Summary: system macro stats laid out separately (process-independent); process data in small tables (state/type aggregation)
 * - Region table: lazy-loads the next page automatically when scrolled to the bottom (IntersectionObserver sentinel),
 *   DOM row count capped, oldest pages dropped promptly to prevent accumulation when pulling from start to end
 * - Right column: hex preview (click a readable region row)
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
      <h1>${translate("地址空间")}<span class="page-hint" title="${esc(translate("遍历目标进程的虚拟内存区域与模块映射，支持有界内容预览；不包含任何写入能力。点击可读区域行查看内容预览。"))}">?</span></h1>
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
        <div id="as-hex" class="as-hex"><p class="table-meta">${translate("点击左侧可读区域查看内容预览")}</p></div>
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

  /* ---- taskmgr-style process picker (shared component; search/sort/friendly names load progressively) ---- */
  const picker = createProcPicker({
    host: el.querySelector("#as-picker"),
    defaultPid: deepPid,
    onPick: (pid, name) => {
      targetPid = pid;
      targetName = name;
      loadAll(true);
    },
    onLoaded: () => {
      const t = picker.getTarget();
      targetPid = t.pid;
      targetName = t.name;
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
      <tr${modSend} class="${row.readable ? "rd" : "nord"}" data-addr="${row.base}" data-rd="${row.readable ? 1 : 0}">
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
      loadHex(tr.dataset.addr);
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

  function loadHex(addr) {
    hexEl.innerHTML = `<ui-spinner></ui-spinner>`;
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
    loadAll();
  }
}
