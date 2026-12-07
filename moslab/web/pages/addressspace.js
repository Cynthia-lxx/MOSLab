/* Address Space：只读的进程虚拟内存检查器。
 *
 * 形态（沿用 shell/win32api 范式）：
 * - 页头：标题 + hint + 目标进程选择器（页头右侧，含刷新与自动刷新）
 * - 内容区（fill 布局）：左=汇总卡+区域表（内部滚动），右=hex 预览
 * - 只读哲学：全部能力基于 VirtualQueryEx/ReadProcessMemory 只读原语
 *
 * 深链：#/addressspace?pid=1234
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { swapContent, motionScale } from "../motion.js";
// 本页依赖的自定义元件：页面模块顶层 import（懒加载约定）
import "../vendor/components/ui-spinner/ui-spinner.js";

const HEX_LEN = 128;

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export async function mount(el) {
  const _t0 = performance.now();
  window.__asPerf = { mountMs: 0, regionsMs: 0 };

  const deepPid = Number(query().get("pid") || 0) || null;
  let targetPid = null;
  let autoTimer = null;

  /* ---- 页头骨架（立即上屏，不 await 网络——渐进就绪） ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1 data-i18n-key="as.title">地址空间</h1>
      <span class="page-hint" data-i18n-title="只读检查器：遍历目标进程的虚拟内存区域与模块映射，支持有界内容预览；不包含任何写入能力。点击可读区域行查看内容预览。">${translate("只读检查器：遍历目标进程的虚拟内存区域与模块映射，支持有界内容预览；不包含任何写入能力。点击可读区域行查看内容预览。")}</span>
      <div class="page-head-actions">
        <select id="as-pick" class="as-pick" title="${translate("目标进程")}"></select>
        <button id="as-refresh" class="ntl-toggle-btn" title="${translate("重新加载当前进程的区域数据")}">${translate("刷新")}</button>
        <button id="as-auto" class="ntl-toggle-btn" title="${translate("每 3 秒自动刷新汇总与区域表")}">${translate("自动刷新")}</button>
      </div>
    </div>
    <div class="as-wrap" style="display:none">
      <section class="as-left">
        <div id="as-summary" class="as-summary"></div>
        <div id="as-regions" class="as-regions"></div>
        <div id="as-more" class="as-more"></div>
      </section>
      <aside class="as-right">
        <div id="as-hex" class="as-hex"><p class="table-meta">${translate("点击左侧可读区域查看内容预览")}</p></div>
      </aside>
    </div>
    <div id="as-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;
  window.__asPerf.mountMs = Math.round(performance.now() - _t0);

  const wrapEl = el.querySelector(".as-wrap");
  const pick = el.querySelector("#as-pick");
  const refreshBtn = el.querySelector("#as-refresh");
  const autoBtn = el.querySelector("#as-auto");
  const summaryEl = el.querySelector("#as-summary");
  const regionsEl = el.querySelector("#as-regions");
  const moreEl = el.querySelector("#as-more");
  const hexEl = el.querySelector("#as-hex");

  /* ---- 目标选择器：后台加载（渐进就绪） ---- */
  let procs = null;
  apiGet("/api/addrspace/processes").then(({ items, self }) => {
    procs = { items, self };
    targetPid = targetPid || deepPid || self;
    renderPicker();
    loadAll();
  }).catch(() => {
    pick.innerHTML = `<option>${translate("进程列表加载失败")}</option>`;
  });

  function renderPicker() {
    pick.innerHTML = "";
    for (const p of procs.items) {
      const o = document.createElement("option");
      o.value = p.pid;
      o.textContent = `${p.pid} · ${p.name}`;
      if (p.pid === targetPid) o.selected = true;
      pick.appendChild(o);
    }
  }
  pick.addEventListener("change", () => {
    targetPid = Number(pick.value);
    loadAll(true);
  });

  /* ---- 汇总卡 + 区域表 ---- */
  function renderSummary(s) {
    const chip = (label, val) =>
      `<div class="as-card"><span class="k">${esc(label)}</span><span class="v">${esc(val)}</span></div>`;
    const stat = (label, val) =>
      `<div class="as-stat"><span class="k">${esc(label)}</span><span class="v">${esc(val)}</span></div>`;
    summaryEl.innerHTML = `
      <div class="as-target">
        <h3>${esc(s.name)}</h3>
        <span class="as-chip${s.self ? " self" : ""}">${s.self ? translate("本进程") : `PID ${s.pid}`}</span>
      </div>
      <div class="as-cards">
        ${chip(translate("系统内存负载"), `${s.memory_load}%`)}
        ${chip(translate("可用物理内存"), `${s.avail_phys} / ${s.total_phys}`)}
        ${chip(translate("工作集"), s.working_set_mb === null ? "—" : `${s.working_set_mb} MB`)}
        ${chip(translate("模块"), String(s.modules))}
      </div>
      <div class="as-stats">
        ${stat(translate("区域总数"), String(s.regions_total))}
        ${Object.entries(s.by_state).map(([k, v]) => stat(translate("状态 {k}", { k }), v)).join("")}
        ${Object.entries(s.by_type).map(([k, v]) => stat(translate("类型 {k}", { k }), v)).join("")}
      </div>`;
  }

  function renderRegions(r) {
    const rows = r.items.map((row) => `
      <tr class="${row.readable ? "rd" : "nord"}" data-addr="${row.base}" data-rd="${row.readable ? 1 : 0}">
        <td class="mono">${esc(row.base)}</td>
        <td>${esc(row.size_h)}</td>
        <td><span class="as-tag st-${esc(row.state)}">${esc(row.state)}</span></td>
        <td>${esc(row.protect)}</td>
        <td>${esc(row.type)}</td>
        <td class="mono mod" title="${esc(row.module)}">${esc(row.module)}</td>
      </tr>`).join("");
    regionsEl.innerHTML = `
      <table class="as-table">
        <thead><tr>
          <th>${translate("基址")}</th><th>${translate("大小")}</th><th>${translate("状态")}</th>
          <th>${translate("保护")}</th><th>${translate("类型")}</th><th>${translate("映射")}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`;
    moreEl.innerHTML = r.truncated
      ? `<button class="ntl-toggle-btn" id="as-morebtn">${translate("加载更多（{a}/{b}）", { a: r.items.length, b: r.total })}</button>`
      : "";
    const mb = moreEl.querySelector("#as-morebtn");
    if (mb) mb.addEventListener("click", () => loadRegions(r.items.length));
    regionsEl.querySelectorAll("tr[data-rd='1']").forEach((tr) => {
      tr.addEventListener("click", () => {
        regionsEl.querySelectorAll("tr.sel").forEach((x) => x.classList.remove("sel"));
        tr.classList.add("sel");
        loadHex(tr.dataset.addr);
      });
    });
  }

  function renderHex(d) {
    const rows = [];
    const bytes = d.hex ? d.hex.split(" ").map((x) => parseInt(x, 16)) : [];
    const base = parseInt(d.addr, 16);
    for (let i = 0; i < bytes.length; i += 16) {
      const line = bytes.slice(i, i + 16);
      const hexPart = line.map((b) => b.toString(16).padStart(2, "0")).join(" ");
      const asc = line.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
      rows.push(`<div class="as-hexline"><span class="off">${(base + i).toString(16).padStart(12, "0")}</span>  <span class="hx">${esc(hexPart)}</span>  <span class="asc">${esc(asc)}</span></div>`);
    }
    hexEl.innerHTML = `
      <div class="as-hexhead">${esc(d.addr)} · ${d.len} ${translate("字节")} · ${translate("可打印比 {r}", { r: d.printable_ratio })}</div>
      <div class="as-hexbody">${rows.join("")}</div>`;
  }

  /* ---- 数据加载（渐进：汇总先上、区域随后） ---- */
  let regionOffset = 0;
  let loading = false;
  function loadAll(reset = true) {
    if (!targetPid || loading) return;
    loading = true;
    if (reset) regionOffset = 0;
    wrapEl.style.display = "";
    el.querySelector("#as-loading").style.display = "none";
    apiGet(`/api/addrspace/summary?pid=${targetPid}`).then((s) => {
      renderSummary(s);
      window.__asPerf.summaryMs = Math.round(performance.now() - _t0);
    }).catch((err) => {
      summaryEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
    loadRegions(0);
    loading = false;
  }

  function loadRegions(offset) {
    regionOffset = offset;
    const t0 = performance.now();
    apiGet(`/api/addrspace/regions?pid=${targetPid}&offset=${offset}&limit=400`).then((r) => {
      window.__asPerf.regionsMs = Math.round(performance.now() - t0);
      renderRegions(r);
    }).catch((err) => {
      regionsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
      moreEl.innerHTML = "";
    });
  }

  function loadHex(addr) {
    hexEl.innerHTML = `<ui-spinner></ui-spinner>`;
    apiGet(`/api/addrspace/hex?pid=${targetPid}&addr=${addr}&length=${HEX_LEN}`).then(renderHex).catch((err) => {
      hexEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
  }

  refreshBtn.addEventListener("click", () => loadAll(true));

  autoBtn.classList.toggle("on", false);
  autoBtn.addEventListener("click", () => {
    const on = autoBtn.classList.toggle("on");
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    if (on) {
      autoTimer = setInterval(() => {
        // 页面已被 router 换掉时自清理（无 unmount 钩子的兜底）
        if (!el.isConnected) { clearInterval(autoTimer); autoTimer = null; return; }
        loadAll(true);
      }, 3000);
    }
  });

  // 深链直接带 pid：不等进程列表，先按 pid 拉数据（渐进就绪）
  if (deepPid) {
    targetPid = deepPid;
    loadAll();
  }

  // 深链/语言切换等场景的重渲染由 router 统一处理；本页定时器随元素销毁自动失效
  el.addEventListener("page-exit", () => {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  });

  window.__asPerf.mountMs = Math.round(performance.now() - _t0);
}
