/* Scheduling section (MOS 2.4): Windows priority levels and scheduling behavior.
 *
 * Per-core usage (fast tier): SystemProcessorPerformanceInformation deltas,
 *   millisecond-level; loaded at mount and auto-differenced every 2 seconds
 *   (low frequency, low cost, honoring the compute-scheduling discipline).
 * Priority lab (read/write, targets this service's process by default, switchable
 *   via the process picker): PriorityClass / dynamic boost / processor affinity /
 *   per-thread relative priority — really calls into the kernel and reads back.
 * Scheduling delta (deep scan, manually triggered + backend cache): CPU-time
 *   delta ranking between two whole-system thread snapshots — the live dimension
 *   of "who is competing for the CPU".
 * Division of labor vs the processes section: static priority enumeration lives
 *   there; this page does dynamic behavior and hands-on operations.
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";
import { createProcPicker } from "../procPicker.js";
import { claim } from "../handoff.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;
  el.classList.add("sc-appear");
}

const CLASS_LABEL = { idle: "Idle", below_normal: "Below normal", normal: "Normal",
                      above_normal: "Above normal", high: "High", realtime: "Realtime" };

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("调度")}</h1>
      <p>${translate("Windows 优先级层级与调度行为。")}</p>
    </div>
    <section class="sched-base">
      <div class="sync-sec-head sched-base-head">
        <h2>${translate("每核占用")}</h2>
        <span class="sync-sec-hint" id="sched-topo-meta"></span>
        <button id="sched-topo-refresh" type="button" class="as-btn"
                data-tip="${translate("每 2 秒自动差分一次")}">${translate("刷新")}</button>
      </div>
      <div class="sched-cores" id="sched-cores"></div>
    </section>
    <section class="sync-sec open" id="sched-sec-lab">
      <div class="sync-sec-head" data-sec="lab">
        <span class="sync-chevron"></span>
        <h2>${translate("优先级实验台")}</h2>
        <span class="sync-sec-hint" id="sched-lab-hint">${translate("作用于本服务进程")}</span>
        <span id="sched-pick-host"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="sched-lab" id="sched-lab">
          <div class="loading-row">${translate("加载中…")}</div>
        </div>
      </div></div>
    </section>
    <section class="sync-sec" id="sched-sec-scan">
      <div class="sync-sec-head" data-sec="scan">
        <span class="sync-chevron"></span>
        <h2>${translate("调度差分")}</h2>
        <span class="sync-sec-hint">${translate("两次快照的 CPU 时间差分")}</span>
        <span class="sync-scan-meta mono" id="sched-scan-meta"></span>
        <button id="sched-scan-btn" type="button" class="as-btn"
                data-tip="${translate("采样窗口约 1 秒，结果缓存")}">${translate("采样")}</button>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="sched-scan" id="sched-scan">
          <div class="sync-placeholder">${translate("点击采样按钮查看窗口内的调度实况")}</div>
        </div>
      </div></div>
    </section>`;

  const coresEl = el.querySelector("#sched-cores");
  const topoMeta = el.querySelector("#sched-topo-meta");
  const labEl = el.querySelector("#sched-lab");
  const scanEl = el.querySelector("#sched-scan");
  const scanMeta = el.querySelector("#sched-scan-meta");
  const scanBtn = el.querySelector("#sched-scan-btn");

  /* ---- Accordion (same as syncobjects: header toggles, buttons inside the section don't trigger toggling) ---- */
  const secLab = el.querySelector("#sched-sec-lab");
  const secScan = el.querySelector("#sched-sec-scan");
  function setSection(name, open) {
    const sec = name === "lab" ? secLab : secScan;
    const wasOpen = sec.classList.contains("open");
    secLab.classList.toggle("open", name === "lab" && open);
    secScan.classList.toggle("open", name === "scan" && open);
    if (wasOpen !== open) appear(sec.querySelector(".sync-sec-inner"));
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  el.querySelectorAll(".sync-sec-head").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.parentElement;
      setSection(head.dataset.sec, !sec.classList.contains("open"));
    });
    head.querySelectorAll("button, input").forEach((ctl) => {
      ctl.addEventListener("click", (e) => e.stopPropagation());
    });
  });

  /* ---- Per-core usage (fast tier; 2s auto-delta, stops when the elements are removed) ---- */
  let coreRows = null;
  function buildCores(cores) {
    coresEl.innerHTML = cores.map((c) => `
      <div class="sched-core" title="CPU ${c.i}">
        <div class="sched-core-bar">
          <div class="sched-core-fill" style="height:0%"></div>
        </div>
        <div class="sched-core-label mono">—</div>
        <div class="sched-core-i mono">${c.i}</div>
      </div>`).join("");
    coreRows = [...coresEl.querySelectorAll(".sched-core")].map((row) => ({
      bar: row.querySelector(".sched-core-bar"),
      fill: row.querySelector(".sched-core-fill"),
      label: row.querySelector(".sched-core-label"),
      disp: null,
      raf: 0,
    }));
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  function tweenCore(row, target) {
    cancelAnimationFrame(row.raf);
    if (target === null) {
      row.disp = null;
      row.fill.style.height = "0%";
      row.label.textContent = "—";
      delete row.label.dataset.inspect;
      return;
    }
    row.label.dataset.inspect = `n:${target}`;
    const scale = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale")) || 1;
    const from = row.disp;
    if (from === null || from === target || scale === 0) {
      row.disp = target;
      row.fill.style.height = target + "%";
      row.label.textContent = String(target);
      return;
    }
    const dur = 500 * scale;
    const t0 = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      const v = Math.round(from + (target - from) * e);
      row.disp = v;
      row.label.textContent = String(v);
      if (k < 1) row.raf = requestAnimationFrame(step);
    };
    row.raf = requestAnimationFrame(step);
  }
  function renderTopo(t) {
    topoMeta.textContent = `${t.nproc} LP`;
    if (!coreRows || coreRows.length !== t.cores.length) buildCores(t.cores);
    t.cores.forEach((c, idx) => {
      const row = coreRows[idx];
      row.bar.classList.toggle("na", c.busy === null);
      tweenCore(row, c.busy === null ? null : Math.round(Math.min(100, c.busy)));
    });
  }
  async function loadTopo() {
    try { renderTopo(await apiGet("/api/sched/topo")); } catch { /* fast tier failure stays silent, retry at next refresh */ }
  }
  const topoTimer = setInterval(() => {
    if (!coresEl.isConnected) { clearInterval(topoTimer); return; }
    loadTopo();
  }, 2000);
  el.querySelector("#sched-topo-refresh").addEventListener("click", loadTopo);
  await loadTopo();

  /* ---- Priority lab (target process: this service's process by default, switchable via picker or handoff) ---- */
  // Handoff claim: process objects delivered by senders like Processes are consumed here
  // (TTL-expired ones are silently dropped)
  const handed = claim("scheduling");
  let labPid = (handed?.type === "process" && handed.payload?.pid) || null;   // null = this service's process
  const labHint = el.querySelector("#sched-lab-hint");
  const picker = createProcPicker({
    host: el.querySelector("#sched-pick-host"),
    lazy: true,   // no whole-system process enumeration at mount; the list is fetched when the popup first expands
    alignRight: true,   // picker sits at the section header's right edge; the popup opens leftward to prevent whole-page horizontal shift
    onPick: (pid) => {
      labPid = pid;
      loadLab();
    },
  });
  function renderLab(s) {
    labHint.textContent = s.self ? translate("作用于本服务进程") : `PID ${s.pid} · ${s.name}`;
    const classChips = Object.keys(CLASS_LABEL).map((k) => `
      <button type="button" class="sched-class${s.priorityClass === k ? " on" : ""}${k === "realtime" ? " rt risk-high" : " risk-mid"}"
              data-class="${k}" data-tip="${translate("写目标进程的优先级类")}">${CLASS_LABEL[k]}</button>`).join("");
    const coreCells = [];
    for (let i = 0; i < 64; i++) {
      const bit = 1 << i;
      if (!(s.systemMask & bit)) break;
      const on = !!(s.affinity & bit);
      coreCells.push(`
        <button type="button" class="sched-core-cell risk-mid${on ? " on" : ""}" data-bit="${bit}"
                data-tip="CPU ${i} · ${translate("切换该核亲和位")}">${i}</button>`);
    }
    const threadRows = s.threads.map((t) => `
      <tr>
        <td class="mono"><span data-inspect="n:${t.tid}">${t.tid}</span></td>
        <td class="mono num">${t.priority}</td>
        <td class="mono num" data-tid="${t.tid}">
          <button type="button" class="sched-tstep risk-mid" data-d="-1" data-tip="${translate("线程相对优先级降 1 级")}">−</button>
          <b>${t.relPriority ?? "—"}</b>
          <button type="button" class="sched-tstep risk-mid" data-d="1" data-tip="${translate("线程相对优先级升 1 级")}">+</button>
        </td>
      </tr>`).join("");
    labEl.innerHTML = `
      <div class="sched-lab-row">
        <span class="sched-lab-label">${translate("优先级类")}</span>
        <div class="sched-classes">${classChips}</div>
      </div>
      <div class="sched-lab-row">
        <span class="sched-lab-label">${translate("动态提升")}
          <span class="sched-q" data-tip="${esc(translate("系统按需临时抬升线程优先级的行为"))}">?</span></span>
        <button type="button" class="as-btn sched-boost risk-mid${s.boostDisabled ? "" : " on"}"
                data-tip="${translate("切换目标进程的优先级动态提升")}">
          ${s.boostDisabled ? translate("关") : translate("开")}</button>
      </div>
      <div class="sched-lab-row">
        <span class="sched-lab-label">${translate("处理器亲和性")}</span>
        <div class="sched-affinity">${coreCells.join("")}</div>
      </div>
      <div class="sched-lab-row">
        <span class="sched-lab-label">${translate("线程")}</span>
        <div class="sched-threads">
          <table class="proc-table mono">
            <thead><tr><th>${translate("TID")}</th><th>${translate("内核优先级")}</th>
              <th>${translate("相对优先级")}</th></tr></thead>
            <tbody>${threadRows}</tbody>
          </table>
        </div>
      </div>`;
    labEl.querySelectorAll(".sched-class").forEach((b) => {
      b.addEventListener("click", () => applyOp({ target: "proc", op: "class", value: b.dataset.class }));
    });
    labEl.querySelector(".sched-boost").addEventListener("click", () => {
      applyOp({ target: "proc", op: "boost", value: !s.boostDisabled });
    });
    labEl.querySelectorAll(".sched-core-cell").forEach((b) => {
      b.addEventListener("click", () => {
        const next = b.classList.contains("on") ? s.affinity & ~Number(b.dataset.bit)
                                                : s.affinity | Number(b.dataset.bit);
        applyOp({ target: "proc", op: "affinity", value: next });
      });
    });
    labEl.querySelectorAll(".sched-tstep").forEach((b) => {
      b.addEventListener("click", () => {
        const cell = b.closest("[data-tid]");
        const rel = Number(cell.querySelector("b").textContent);
        applyOp({ target: "thread", op: "priority", key: Number(cell.dataset.tid), value: rel + Number(b.dataset.d) });
      });
    });
    appear(labEl);
  }

  async function applyOp(body) {
    try {
      renderLab(await apiPost("/api/sched/proc/op", { pid: labPid, ...body }));
    } catch (err) {
      labEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }
  async function loadLab() {
    try {
      const s = await apiGet(`/api/sched/proc${labPid === null ? "" : `?pid=${labPid}`}`);
      renderLab(s);
      picker.setTarget(s.pid, s.name);
    } catch (err) {
      labEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }
  await loadLab();

  /* ---- Scheduling delta (deep scan, manually triggered) ---- */
  let scanning = false;
  async function doScan() {
    if (scanning) return;
    scanning = true;
    setSection("scan", true);
    scanBtn.disabled = true;
    scanBtn.textContent = translate("采样中…");
    try {
      const d = await apiGet("/api/sched/snapshot?force=true");
      scanMeta.textContent = `${d.window}s · ${d.active} threads`;
      scanEl.innerHTML = `
        <div class="sched-scan-meta-row">
          <span>${translate("窗口")} <b class="mono">${d.window}s</b></span>
          <span>${translate("调度总时间")} <b class="mono">${d.totalMs.toLocaleString()} ms</b></span>
          <span>${translate("活跃线程")} <b class="mono">${d.active}</b></span>
        </div>
        <table class="proc-table mono">
          <thead><tr><th>${translate("进程")}</th><th>${translate("TID")}</th>
            <th>${translate("CPU 时间")}</th><th>${translate("占比")}</th></tr></thead>
          <tbody>${d.threads.length ? d.threads.map((r) => `
            <tr>
              <td>${esc(r.name)} <span class="dim">${r.pid}</span></td>
              <td class="mono"><span data-inspect="n:${r.tid}">${r.tid}</span></td>
              <td class="mono num"><span data-inspect="d:${r.cpuMs}">${r.cpuMs.toFixed(1)} ms</span></td>
              <td class="mono num">${r.share}%</td>
            </tr>`).join("") : `<tr><td colspan="4" class="sched-empty">${translate("无运行数据")}</td></tr>`}
          </tbody>
        </table>`;
      appear(scanEl);
    } catch (err) {
      scanEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    } finally {
      scanning = false;
      scanBtn.disabled = false;
      scanBtn.textContent = translate("采样");
    }
  }
  scanBtn.addEventListener("click", doScan);

  assembleOnce(el.querySelector(".sched-base"), ":scope > *");
}
