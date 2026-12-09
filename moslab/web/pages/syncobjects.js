/* 同步对象：信号量、互斥体与事件的实操（《现代操作系统》2.3 同步）。
 *
 * 实验台（快层）：服务进程内自建的命名对象（互斥体/信号量/自动·手动重置
 *   事件），挂载即加载；acquire/release/set/reset/wait 实时操纵并读回内核
 *   状态（NtQuery*）——副作用仅限服务进程。
 * 系统枚举（深扫）：全系统句柄表扫描同步对象，显式按钮触发（后端缓存 +
 *   TTL，遵守算力调度纪律），聚合到进程；行展开句柄明细，句柄行展开
 *   单句柄检视（对象名 + 类型状态）。
 * 内核术语（Mutant/Semaphore/Event/Timer、signaled）保留英文不翻译。
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";

function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;   // 重置动画
  el.classList.add("sc-appear");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const KIND_CLASS = { Mutant: "mutant", Semaphore: "semaphore", Event: "event", Timer: "timer" };

/* 教学描述在前端 i18n（core 返回的 desc 是中文兜底） */
const LAB_DESCS = {
  "mutex": "互斥体 Local\\MOSLabLabMutex：同一时刻至多一个持有者",
  "semaphore": "信号量 Local\\MOSLabLabSemaphore：计数 [0,5]，初始 2",
  "event-auto": "自动重置事件 Local\\MOSLabLabEventAuto：唤醒单个等待者后自动复位",
  "event-manual": "手动重置事件 Local\\MOSLabLabEventManual：保持 signaled 直至手动复位",
};

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("同步对象")}</h1>
      <p>${translate("信号量、互斥体与事件的实操。")}</p>
    </div>
    <section class="sync-sec open" id="sync-sec-lab">
      <div class="sync-sec-head" data-sec="lab">
        <span class="sync-chevron"></span>
        <h2>${translate("实验台")}</h2>
        <span class="sync-sec-hint">${translate("服务进程内的命名对象，操纵后实时读回内核状态")}</span>
        <button id="sync-lab-refresh" type="button" class="as-btn">${translate("刷新")}</button>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="sync-cards" id="sync-cards">
          <div class="loading-row">${translate("加载中…")}</div>
        </div>
      </div></div>
    </section>
    <section class="sync-sec" id="sync-sec-scan">
      <div class="sync-sec-head" data-sec="scan">
        <span class="sync-chevron"></span>
        <h2>${translate("系统枚举")}</h2>
        <span class="sync-sec-hint">${translate("全系统句柄表扫描（手动触发，结果缓存）")}</span>
        <span class="sync-scan-meta mono" id="sync-scan-meta"></span>
        <button id="sync-scan-btn" type="button" class="as-btn">${translate("扫描")}</button>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="sync-typebar">
          <div class="sync-chips" id="sync-chips"></div>
          <input id="sync-proc-search" class="dbg-input" spellcheck="false"
                 placeholder="${translate("搜索进程名或 PID")}">
        </div>
        <div class="sync-procs" id="sync-procs">
          <div class="sync-placeholder">${translate("点击「扫描」枚举全系统同步对象")}</div>
        </div>
      </div></div>
    </section>`;

  const cardsEl = el.querySelector("#sync-cards");
  const labRefresh = el.querySelector("#sync-lab-refresh");
  const scanBtn = el.querySelector("#sync-scan-btn");
  const scanMeta = el.querySelector("#sync-scan-meta");
  const chipsEl = el.querySelector("#sync-chips");
  const procsEl = el.querySelector("#sync-procs");
  const searchEl = el.querySelector("#sync-proc-search");

  /* ---- 手风琴：头部点击 toggle（已展开的折叠、可全折叠），区内按钮不触发切换 ---- */
  const secLab = el.querySelector("#sync-sec-lab");
  const secScan = el.querySelector("#sync-sec-scan");
  function setSection(name, open) {
    const sec = name === "lab" ? secLab : secScan;
    const wasOpen = sec.classList.contains("open");
    secLab.classList.toggle("open", name === "lab" && open);
    secScan.classList.toggle("open", name === "scan" && open);
    if (wasOpen !== open) {
      // 新展开区整块快速淡入上浮（软切换的一部分）
      appear(sec.querySelector(".sync-sec-inner"));
    }
    // 切换可视区后重算布局（表格 sticky 头/strip 依赖尺寸）
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  function openSection(name) { setSection(name, true); }   // doScan 用：确保展开
  el.querySelectorAll(".sync-sec-head").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.parentElement;
      setSection(head.dataset.sec, !sec.classList.contains("open"));
    });
    head.querySelectorAll("button, input").forEach((ctl) => {
      ctl.addEventListener("click", (e) => e.stopPropagation());
    });
  });

  let scanData = null;        // 最近一次扫描聚合
  let typeFilter = "";        // "" = 全部
  let procQuery = "";
  let expandedPid = null;
  let handleDetail = null;    // { key, data } 展开的句柄详情
  let scanning = false;

  /* ================= 实验台 ================= */

  function cardButtons(it) {
    const btn = (op, label) =>
      `<button type="button" class="as-btn sync-op" data-key="${it.key}" data-op="${op}">${label}</button>`;
    if (it.kind === "Mutant") return btn("acquire", translate("获取")) + btn("release", translate("释放"));
    if (it.kind === "Semaphore") return btn("acquire", translate("获取")) + btn("release", translate("释放"));
    return btn("wait", translate("等待")) + btn("set", translate("置位")) + btn("reset", translate("复位"));
  }

  function cardStatus(it) {
    if (it.kind === "Mutant") {
      const tag = it.ownedByCaller
        ? `<span class="sync-tag on">${translate("已持有")}</span>`
        : (it.available > 0 ? `<span class="sync-tag">${translate("可用")}</span>`
                            : `<span class="sync-tag off">${translate("被其他线程持有")}</span>`);
      return `
        <div class="sync-big mono">${it.available}</div>
        <div class="sync-status">${translate("可用计数")} ${tag}</div>`;
    }
    if (it.kind === "Semaphore") {
      return `
        <div class="sync-big mono">${it.current}<span class="sync-max">/${it.maximum}</span></div>
        <div class="sync-status">${translate("当前计数")} · ${translate("上限")} ${it.maximum}</div>`;
    }
    const tag = it.signaled
      ? `<span class="sync-tag on">signaled</span>`
      : `<span class="sync-tag off">nonsignaled</span>`;
    return `
      <div class="sync-status sync-event-type">${it.type === "manual"
        ? translate("手动重置") : translate("自动重置")} ${tag}</div>`;
  }

  function renderCards(data) {
    cardsEl.innerHTML = data.items.map((it) => `
      <div class="sync-card">
        <div class="sync-card-head">
          <span class="sync-kind mono k-${KIND_CLASS[it.kind] || "other"}">${it.kind}</span>
          <span class="sync-name mono">${esc(it.name)}</span>
        </div>
        ${cardStatus(it)}
        <div class="sync-ops">${cardButtons(it)}</div>
        <div class="sync-desc">${esc(translate(LAB_DESCS[it.key] ?? it.desc))}</div>
      </div>`).join("");
    cardsEl.querySelectorAll(".sync-op").forEach((b) => {
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          renderCards(await apiPost("/api/sync/lab/op", { key: b.dataset.key, op: b.dataset.op }));
        } catch (err) {
          renderCardsError(err);
        }
      });
    });
  }

  function renderCardsError(err) {
    cardsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
  }

  async function loadLab() {
    try {
      renderCards(await apiGet("/api/sync/lab"));
    } catch (err) {
      renderCardsError(err);
    }
  }
  labRefresh.addEventListener("click", loadLab);
  await loadLab();

  /* ================= 系统枚举（深扫） ================= */

  function passFilter(p) {
    if (typeFilter && !(p.counts[typeFilter] > 0)) return false;
    if (!procQuery) return true;
    if (/^\d+$/.test(procQuery)) return String(p.pid).startsWith(procQuery);
    return p.name.toLowerCase().includes(procQuery);
  }

  function renderChips() {
    const counts = scanData?.types ?? {};
    const chip = (key, label, n) => `
      <button type="button" class="sync-chip${typeFilter === key ? " on" : ""}" data-type="${key}">
        ${label}${n !== undefined ? ` <b class="mono">${n.toLocaleString()}</b>` : ""}
      </button>`;
    chipsEl.innerHTML = chip("", translate("全部")) +
      Object.entries(counts).map(([t, n]) => chip(t, t, n)).join("");
    chipsEl.querySelectorAll(".sync-chip").forEach((c) => {
      c.addEventListener("click", () => {
        typeFilter = c.dataset.type;
        renderChips();
        renderProcs();
      });
    });
  }

  function handleRow(h) {
    const open = handleDetail?.key === `${h.handle}@${h.type}` ? " open" : "";
    return `
      <div class="sync-hrow${open}" data-h="${h.handle}" data-t="${h.type}">
        <span class="mono sync-h">${h.handle}</span>
        <span class="sync-htype mono">${h.type}</span>
        <span class="sync-haccess mono">${h.access.join(" | ")}</span>
      </div>
      ${open ? detailRowHtml() : ""}`;
  }

  function detailRowHtml() {
    const d = handleDetail.data;
    const state = d.state
      ? `<span class="mono">${esc(JSON.stringify(d.state))}</span>`
      : `<span class="dim">${translate("状态不可查询")}${d.stateError ? ` — ${esc(d.stateError)}` : ""}</span>`;
    return `
      <div class="sync-hdetail">
        <div class="insp-rows">
          <div class="insp-row"><span class="k">${translate("对象名")}</span>
            <span class="v mono">${d.name ? esc(d.name) : `<span class="dim">${translate("(未命名)")}</span>`}</span></div>
          <div class="insp-row"><span class="k">${translate("状态")}</span><span class="v">${state}</span></div>
        </div>
      </div>`;
  }

  function renderProcs() {
    if (!scanData) return;
    const shown = scanData.procs.filter(passFilter);
    const types = Object.keys(scanData.types);
    let html = `<div class="proc-head">
      <span>${translate("进程")}</span>
      <span class="num">${translate("总计")}</span>
      ${types.map((t) => `<span class="num">${t}</span>`).join("")}
    </div>`;
    html += shown.map((p) => {
      const open = expandedPid === p.pid;
      return `
      <div class="proc-row sync-prow${open ? " on" : ""}" data-pid="${p.pid}">
        <span class="nm mono">${esc(p.name)} <span class="dim">${p.pid}</span></span>
        <span class="mono num">${p.total.toLocaleString()}</span>
        ${types.map((t) => `<span class="mono num${p.counts[t] ? "" : " dim"}">${(p.counts[t] ?? 0).toLocaleString()}</span>`).join("")}
      </div>
      ${open ? `<div class="sync-hwrap" data-hwrap="${p.pid}"><div class="loading-row">${translate("加载中…")}</div></div>` : ""}`;
    }).join("");
    if (!shown.length) html += `<div class="sync-placeholder">${translate("无匹配进程")}</div>`;
    procsEl.innerHTML = html;
    procsEl.querySelectorAll(".sync-prow").forEach((row) => {
      row.addEventListener("click", () => toggleProc(Number(row.dataset.pid)));
    });
    bindHandleRows();
  }

  async function toggleProc(pid) {
    if (expandedPid === pid) {
      expandedPid = null;
      renderProcs();
      return;
    }
    expandedPid = pid;
    handleDetail = null;
    renderProcs();
    const wrap = procsEl.querySelector(`[data-hwrap="${pid}"]`);
    try {
      const d = await apiGet(`/api/sync/proc-handles?pid=${pid}`);
      if (expandedPid !== pid || !wrap) return;
      wrap.innerHTML = d.items.map(handleRow).join("") +
        (d.truncated ? `<div class="sync-more">${translate("已截断，仅显示前 500 条")}</div>` : "") +
        (d.items.length ? "" : `<div class="sync-more">${translate("无同步句柄")}</div>`);
      bindHandleRows();
    } catch (err) {
      wrap.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  async function toggleHandle(pid, hrow) {
    const key = `${hrow.dataset.h}@${hrow.dataset.t}`;
    if (handleDetail?.key === key) {
      handleDetail = null;
      renderProcs();
      return;
    }
    handleDetail = { key, data: null };
    const wrap = procsEl.querySelector(`[data-hwrap="${pid}"]`);
    hrow.classList.add("open");
    hrow.insertAdjacentHTML("afterend", `<div class="sync-hdetail"><div class="loading-row">${translate("加载中…")}</div></div>`);
    try {
      const d = await apiGet(`/api/sync/handle?pid=${pid}&handle=${encodeURIComponent(hrow.dataset.h)}`);
      if (handleDetail?.key !== key) return;
      handleDetail = { key, data: d };
      const holder = procsEl.querySelector(`.sync-hdetail`);
      if (holder) holder.outerHTML = detailRowHtml();
    } catch (err) {
      handleDetail = null;
      const holder = procsEl.querySelector(`.sync-hdetail`);
      if (holder) holder.outerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  function bindHandleRows() {
    procsEl.querySelectorAll(".sync-hrow").forEach((hrow) => {
      hrow.addEventListener("click", () => toggleHandle(expandedPid, hrow));
    });
  }

  async function doScan() {
    if (scanning) return;
    scanning = true;
    openSection("scan");   // 扫描时确保枚举区展开可见
    scanBtn.disabled = true;
    scanBtn.textContent = translate("扫描中…");
    try {
      scanData = await apiGet("/api/sync/scan?force=true");
      expandedPid = null;
      handleDetail = null;
      renderChips();
      renderProcs();
      const at = new Date(scanData.at * 1000).toLocaleTimeString();
      scanMeta.textContent = `${scanData.total.toLocaleString()} · ${scanData.elapsed}s · ${at}`;
      appear(procsEl);
    } catch (err) {
      procsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    } finally {
      scanning = false;
      scanBtn.disabled = false;
      scanBtn.textContent = translate("扫描");
    }
  }
  scanBtn.addEventListener("click", doScan);

  searchEl.addEventListener("input", () => {
    procQuery = searchEl.value.trim().toLowerCase();
    renderProcs();
  });

  // 入场：实验台卡片拼装（手风琴互斥切换时对新展开区整块快速淡入上浮）
  assembleOnce(el.querySelector("#sync-sec-lab .sync-cards"), ":scope > *");
}
