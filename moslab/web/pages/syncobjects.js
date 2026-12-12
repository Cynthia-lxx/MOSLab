/* Synchronization objects: hands-on with semaphores, mutexes and events
   (Modern Operating Systems 2.3, synchronization).
 *
 * Lab bench (fast tier): named objects created inside the service process
 *   (mutant/semaphore/auto- and manual-reset events), loaded at mount;
 *   acquire/release/set/reset/wait manipulate them in real time and read back
 *   kernel state (NtQuery*) — side effects confined to the service process.
 * System enumeration (deep scan): scans the whole-system handle table for sync
 *   objects, triggered by an explicit button (backend cache + TTL, honoring the
 *   compute-scheduling discipline), aggregated per process; rows expand to handle
 *   details, handle rows expand to a single-handle inspection (object name + type state).
 * Kernel terms (Mutant/Semaphore/Event/Timer, signaled) stay in English, untranslated.
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { claim } from "../handoff.js";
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

const KIND_CLASS = { Mutant: "mutant", Semaphore: "semaphore", Event: "event", Timer: "timer" };

/* Teaching descriptions live in the frontend i18n (the desc returned by core is the Chinese fallback) */
const LAB_DESCS = {
  "mutex": "互斥体 Local\\MOSLabLabMutex，同一时刻至多一个持有者",
  "semaphore": "信号量 Local\\MOSLabLabSemaphore，计数 [0,5]，初始 2",
  "event-auto": "自动重置事件 Local\\MOSLabLabEventAuto，唤醒单个等待者后自动复位",
  "event-manual": "手动重置事件 Local\\MOSLabLabEventManual，保持 signaled 直至手动复位",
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
        <button id="sync-lab-refresh" type="button" class="as-btn" data-tip="${translate("重新读回全部实验台对象状态")}">${translate("刷新")}</button>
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
        <span class="sync-sec-hint">${translate("全系统句柄表扫描")}</span>
        <span class="sync-scan-meta mono" id="sync-scan-meta"></span>
        <button id="sync-scan-btn" type="button" class="as-btn" data-tip="${translate("全量扫描系统句柄表并按类型聚合")}">${translate("扫描")}</button>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="sync-typebar">
          <div class="sync-chips" id="sync-chips"></div>
          <input id="sync-proc-search" class="dbg-input" spellcheck="false"
                 title="${translate("支持正则表达式，无效时按普通文本过滤")}"
                 placeholder="${translate("搜索进程名或 PID")}">
        </div>
        <div class="sync-procs" id="sync-procs">
          <div class="sync-placeholder">${translate("点击扫描按钮枚举全系统同步对象")}</div>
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

  /* ---- Accordion: header click toggles (open sections collapse, all can collapse); buttons inside sections don't trigger toggling ---- */
  const secLab = el.querySelector("#sync-sec-lab");
  const secScan = el.querySelector("#sync-sec-scan");
  function setSection(name, open) {
    const sec = name === "lab" ? secLab : secScan;
    const wasOpen = sec.classList.contains("open");
    secLab.classList.toggle("open", name === "lab" && open);
    secScan.classList.toggle("open", name === "scan" && open);
    if (wasOpen !== open) {
      // Newly expanded section fades in and floats up as a whole (part of the soft switch)
      appear(sec.querySelector(".sync-sec-inner"));
    }
    // Recompute layout after switching the visible section (table sticky headers/strips depend on size)
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  function openSection(name) { setSection(name, true); }   // used by doScan: ensure expanded
  el.querySelectorAll(".sync-sec-head").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.parentElement;
      setSection(head.dataset.sec, !sec.classList.contains("open"));
    });
    head.querySelectorAll("button, input").forEach((ctl) => {
      ctl.addEventListener("click", (e) => e.stopPropagation());
    });
  });

  let scanData = null;        // aggregated data from the most recent scan
  let typeFilter = "";        // "" = all
  let procQuery = "";
  let expandedPid = null;
  let handleDetail = null;    // { key, data } expanded handle detail
  let scanning = false;

  /* Handoff claim: a process sent from Processes (or others) prefills the scan
     filter; the deep scan itself stays a manual trigger */
  const handed = claim("syncobjects");
  if (handed?.type === "process" && handed.payload) {
    const q = String(handed.payload.name || handed.payload.pid || "");
    searchEl.value = q;
    procQuery = q.trim();
  }

  /* ================= Lab bench ================= */

  function cardButtons(it) {
    const btn = (op, label, tip) =>
      `<button type="button" class="as-btn sync-op" data-key="${it.key}" data-op="${op}" data-tip="${tip}">${label}</button>`;
    if (it.kind === "Mutant") return btn("acquire", translate("获取"), translate("立即等待一次，成功则持有")) + btn("release", translate("释放"), translate("释放一次持有"));
    if (it.kind === "Semaphore") return btn("acquire", translate("获取"), translate("立即等待一次，成功则持有")) + btn("release", translate("释放"), translate("释放一次持有"));
    return btn("wait", translate("等待"), translate("立即等待一次信号")) + btn("set", translate("置位"), translate("把事件置为有信号")) + btn("reset", translate("复位"), translate("把事件置为无信号"));
  }

  function cardStatus(it) {
    if (it.kind === "Mutant") {
      const tag = it.ownedByCaller
        ? `<span class="sync-tag on">${translate("已持有")}</span>`
        : (it.available > 0 ? `<span class="sync-tag">${translate("可用")}</span>`
                            : `<span class="sync-tag off">${translate("被其他线程持有")}</span>`);
      return `
        <div class="sync-big mono" data-inspect="n:${it.available}">${it.available}</div>
        <div class="sync-status">${translate("可用计数")} ${tag}</div>`;
    }
    if (it.kind === "Semaphore") {
      return `
        <div class="sync-big mono"><span data-inspect="n:${it.current}">${it.current}</span><span class="sync-max" data-inspect="n:${it.maximum}">/${it.maximum}</span></div>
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
          <span class="sync-name mono" data-inspect="b:${esc(it.name)}">${esc(it.name)}</span>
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

  /* ================= System enumeration (deep scan) ================= */

  function passFilter(p) {
    if (typeFilter && !(p.counts[typeFilter] > 0)) return false;
    if (!procQuery) return true;
    if (/^\d+$/.test(procQuery)) return String(p.pid).startsWith(procQuery);
    return makeMatcher(procQuery)(p.name);
  }

  function renderChips() {
    const counts = scanData?.types ?? {};
    const chip = (key, label, n) => `
      <button type="button" class="sync-chip${typeFilter === key ? " on" : ""}" data-type="${key}" data-tip="${translate("按对象类型过滤扫描结果")}">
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
      const sendAttr = esc(JSON.stringify({ type: "process", payload: { pid: p.pid, name: p.name } }));
      return `
      <div class="proc-row sync-prow${open ? " on" : ""}" data-pid="${p.pid}" data-handoff="${sendAttr}">
        <span class="nm mono"><span data-inspect="f:${p.pid}">${esc(p.name)}</span> <span class="dim" data-inspect="n:${p.pid}">${p.pid}</span></span>
        <span class="mono num" data-inspect="n:${p.total}">${p.total.toLocaleString()}</span>
        ${types.map((t) => `<span class="mono num${p.counts[t] ? "" : " dim"}" data-inspect="n:${p.counts[t] ?? 0}">${(p.counts[t] ?? 0).toLocaleString()}</span>`).join("")}
        <button type="button" class="handoff-btn" data-send="${sendAttr}"
                data-tip="${translate("发送到其他功能")}">⇒</button>
      </div>
      ${open ? `<div class="sync-hwrap" data-hwrap="${p.pid}"><div class="loading-row">${translate("加载中…")}</div></div>` : ""}`;
    }).join("");
    if (!shown.length) html += `<div class="sync-placeholder">${translate("无匹配进程")}</div>`;
    procsEl.innerHTML = html;
    procsEl.querySelectorAll(".sync-prow").forEach((row) => {
      row.addEventListener("click", (ev) => {
        if (ev.target.closest("[data-send]")) return;   // handoff clicks don't expand the process
        toggleProc(Number(row.dataset.pid));
      });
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
    openSection("scan");   // ensure the enumeration section is expanded and visible when scanning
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
    procQuery = searchEl.value.trim();
    renderProcs();
  });

  // Entrance: lab bench cards assemble in (accordion exclusive switching makes newly expanded sections fade in and float up as a whole)
  assembleOnce(el.querySelector("#sync-sec-lab .sync-cards"), ":scope > *");
}
