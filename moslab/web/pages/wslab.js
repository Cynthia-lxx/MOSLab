/* wslab — working-set behavior lab (live experiments on a chosen target).
 *
 * Layout (follows wsview conventions):
 * - Header: title + hint + shared process picker + auto-poll toggle.
 * - Target panel: WS now / peak / page faults + limits + fault-rate sparkline
 *   (1s differential sampling of PageFaultCount, only while the page is visible
 *   — compute discipline: quick layer only).
 * - Experiments: trim (EmptyWorkingSet, before/after log), WS min/max limits
 *   (inputs + apply / restore captured defaults), page locking (self process
 *   only — no cross-process VirtualLock exists; other targets disable the
 *   section with a neutral note), backing store (commit charge + pagefiles).
 * - Write actions act only on the explicitly picked target (writability is
 *   probed by the server; disabled buttons carry a neutral tooltip).
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { installInspector } from "../inspector.js";
import { createProcPicker } from "../procPicker.js";
import { claim } from "../handoff.js";
import { assembleOnce } from "../motion.js";
import "../vendor/components/ui-spinner/ui-spinner.js";
import "../vendor/components/ui-slider/ui-slider.js";

const POLL_MS = 1000;
const SPARK_N = 90;

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function mb(bytes) {
  return (bytes / 1048576).toFixed(1);
}

export async function mount(el) {
  const handed = claim("wslab");
  const deepPid = (handed?.type === "process" && handed.payload?.pid)
    || Number(query().get("pid") || 0) || null;
  let targetPid = null;
  let targetName = "";
  let timer = null;
  let lastFaults = null;          // differential sampling state
  let lastFaultsAt = null;        // timestamp of the last sample (real dt per sample)
  let lastSnap = null;            // latest /snapshot payload (restore defaults etc.)
  const spark = [];               // fault-rate samples (faults/s)
  const logs = [];                // experiment log rows (newest first)
  const pfRows = new Map();       // pagefile name -> tweened value cells

  installInspector();

  /* ---- Page skeleton ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("工作集实验台")}<span class="page-hint" title="${esc(translate("工作集行为的实况实验台；写操作仅作用于明确选择的目标进程，锁定页实验仅本进程可用。"))}">?</span></h1>
      <div class="page-head-actions">
        <div id="wlb-picker"></div>
        <button id="wsv-refresh" type="button" class="as-btn" title="${translate("重新加载目标进程与系统侧数据")}">${translate("刷新")}</button>
      </div>
    </div>
    <div class="wlb-wrap" style="display:none">
      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("目标进程")}</h3>
          <span id="wlb-meta" class="table-meta"></span>
        </div>
        <div id="wlb-stats" class="wsv-stats"></div>
        <div class="wlb-spark-row">
          <span class="k">${translate("缺页速率")}</span>
          <canvas id="wlb-spark" width="360" height="44"></canvas>
          <span id="wlb-spark-now" class="table-meta"></span>
        </div>
        <div class="wlb-actions">
          <button id="wlb-trim" type="button" class="as-btn" title="${translate("EmptyWorkingSet，把目标进程的工作集页面交还给系统")}">${translate("修剪工作集")}</button>
        </div>
        <div id="wlb-log" class="wlb-log"></div>
      </section>
      <section class="panel wlb-sec">
        <div class="wlb-sec-head"><h3>${translate("工作集上下限")}</h3><span class="table-meta">${translate("软性配额，对锁定页计数生效")}</span></div>
        <div class="wlb-limits">
          <label>${translate("下限 MB")}<input id="wlb-min" type="number" min="1" step="1"></label>
          <label>${translate("上限 MB")}<input id="wlb-max" type="number" min="1" step="1"></label>
          <button id="wlb-apply" type="button" class="as-btn">${translate("应用")}</button>
          <button id="wlb-restore" type="button" class="as-btn">${translate("恢复初始")}</button>
        </div>
      </section>
      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("锁定页")}</h3>
          <span id="wlb-lock-note" class="table-meta"></span>
        </div>
        <div id="wlb-lock-body" class="wlb-lock"></div>
      </section>
      <section class="panel wlb-sec">
        <div class="wlb-sec-head"><h3>${translate("后备存储与系统负载")}</h3></div>
        <div id="wlb-commit" class="wlb-commit"></div>
        <div id="wlb-pagefiles"></div>
      </section>
    </div>
    <div id="wlb-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;

  const wrapEl = el.querySelector(".wlb-wrap");
  const statsEl = el.querySelector("#wlb-stats");
  const metaEl = el.querySelector("#wlb-meta");
  const sparkEl = el.querySelector("#wlb-spark");
  const sparkNowEl = el.querySelector("#wlb-spark-now");
  const trimBtn = el.querySelector("#wlb-trim");
  const logEl = el.querySelector("#wlb-log");
  const minIn = el.querySelector("#wlb-min");
  const maxIn = el.querySelector("#wlb-max");
  const applyBtn = el.querySelector("#wlb-apply");
  const restoreBtn = el.querySelector("#wlb-restore");
  const lockBodyEl = el.querySelector("#wlb-lock-body");
  const lockNoteEl = el.querySelector("#wlb-lock-note");
  const commitEl = el.querySelector("#wlb-commit");
  const pagefilesEl = el.querySelector("#wlb-pagefiles");

  const picker = createProcPicker({
    host: el.querySelector("#wlb-picker"),
    defaultPid: deepPid,
    onPick: (pid, name) => {
      targetPid = pid;
      targetName = name;
      lastFaults = null;
      lastFaultsAt = null;
      spark.length = 0;
      sparkShiftAt = null;
      cancelAnimationFrame(sparkRaf);
      statsBuiltFor = null;   // rebuild chips for the new target (no cross-process tween)
      loadAll(true);
    },
    onLoaded: () => {
      const t = picker.getTarget();
      targetPid = t.pid;
      targetName = t.name;
      loadAll();
    },
  });

  /* ---- sparkline: differential of PageFaultCount over real elapsed time ---- */
  // Live-chart motion: each pushed sample slides the whole line one slot left
  // (the newest point glides in from beyond the right edge), matching the
  // tweened behavior of the other line charts. Duration honors --motion-scale.
  const SHIFT_MS = 180;
  let sparkShiftAt = null;   // push that started the current slide (null = settled)
  let sparkRaf = 0;
  let hoverIdx = -1;

  function motionScale() {
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
    return Number.isFinite(v) ? v : 1;
  }

  function drawSpark() {
    const ctx = sparkEl.getContext("2d");
    const w = sparkEl.width, h = sparkEl.height;
    ctx.clearRect(0, 0, w, h);
    if (spark.length < 2) return;
    // robust Y scale: a real burst (trim recovery) must not pin the axis and
    // flatten the rest of the window — scale to a high quantile, bursts clip
    // at the ceiling; the true window peak stays on the canvas tooltip
    const sorted = [...spark].sort((a, b) => a - b);
    const q = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.93))];
    const max = Math.max(10, q * 1.25);
    const step = w / (SPARK_N - 1);
    const off = SPARK_N - spark.length;
    let shift = 0;
    if (sparkShiftAt !== null) {
      const k = Math.min(1, (performance.now() - sparkShiftAt) / (SHIFT_MS * motionScale()));
      shift = (1 - k * (2 - k)) * step;   // ease-out quad: old slot -> new slot
      if (k < 1) {
        cancelAnimationFrame(sparkRaf);
        sparkRaf = requestAnimationFrame(drawSpark);
      } else {
        sparkShiftAt = null;
      }
    }
    ctx.beginPath();
    spark.forEach((v, i) => {
      const x = (off + i) * step + shift;
      const y = h - 3 - (Math.min(v, max) / max) * (h - 8);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--ui-accent") || "#66ccff";
    ctx.strokeStyle = accent.trim();
    ctx.lineWidth = 1.6;
    ctx.stroke();
    ctx.lineTo(w + shift, h);
    ctx.lineTo(off * step + shift, h);
    ctx.closePath();
    ctx.fillStyle = "rgba(102, 204, 255, 0.10)";
    ctx.fill();
    // hover crosshair: nearest sample value with a marker dot
    if (hoverIdx >= 0 && hoverIdx < spark.length) {
      const x = (off + hoverIdx) * step + shift;
      const y = h - 3 - (Math.min(spark[hoverIdx], max) / max) * (h - 8);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.25)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 2);
      ctx.lineTo(x, h - 2);
      ctx.stroke();
      ctx.fillStyle = accent.trim();
      ctx.beginPath();
      ctx.arc(x, y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(232, 232, 232, 0.95)";
      ctx.font = "11px " + getComputedStyle(document.body).getPropertyValue("--moslab-font-mono, monospace");
      const label = String(Math.round(spark[hoverIdx]));
      ctx.fillText(label, Math.min(x + 5, w - 24), Math.max(11, y - 6));
    }
  }

  sparkEl.addEventListener("mousemove", (e) => {
    const rect = sparkEl.getBoundingClientRect();
    const off = SPARK_N - spark.length;
    const idx = Math.round((e.clientX - rect.left) / (sparkEl.width / (SPARK_N - 1)) - off);
    const next = Math.max(0, Math.min(spark.length - 1, idx));
    if (next !== hoverIdx) {
      hoverIdx = next;
      drawSpark();
    }
  });
  sparkEl.addEventListener("mouseleave", () => {
    hoverIdx = -1;
    drawSpark();
  });

  function pushFaultRate(snap) {
    const f = snap.page_faults;
    const now = performance.now();
    if (lastFaults !== null && lastFaultsAt !== null) {
      const dt = now - lastFaultsAt;
      // samples spanning a visibility/switch gap are not a per-second rate —
      // drop the interval instead of dividing a minutes-long delta by 1s
      if (dt <= POLL_MS * 2.5) {
        spark.push(Math.max(0, (f - lastFaults) / dt * 1000));
        while (spark.length > SPARK_N) spark.shift();
        sparkShiftAt = performance.now();   // slide the window one slot left
      }
    }
    lastFaults = f;
    lastFaultsAt = now;
    sparkNowEl.textContent = spark.length
      ? translate("{n} 缺页/秒", { n: Math.round(spark[spark.length - 1]) }) : "";
    const peak = spark.length ? Math.round(Math.max(...spark)) : 0;
    sparkEl.title = spark.length > 2 && peak > 0
      ? translate("窗口峰值 {n} 缺页/秒", { n: peak }) : "";
    drawSpark();
  }

  /* ---- number tween: roll to the target instead of re-render replays ---- */
  function tweenNumber(el, target, fmt, { flash = false } = {}) {
    if (!el) return;
    const from = el.dataset.v === undefined ? target : Number(el.dataset.v);
    el.dataset.v = String(target);
    if (flash && Math.abs(target - from) > 1e-9) {
      el.classList.remove("wlb-changed");
      void el.offsetWidth;   // restart the animation
      el.classList.add("wlb-changed");
    }
    cancelAnimationFrame(el._tweenRaf);
    if (Math.abs(target - from) < 1e-9) {
      el.textContent = fmt(target);
      return;
    }
    const t0 = performance.now();
    const dur = 300;
    const step = (t) => {
      const k = Math.min(1, (t - t0) / dur);
      const v = from + (target - from) * (1 - Math.pow(1 - k, 2));   // ease-out quad
      el.textContent = fmt(k < 1 ? v : target);
      if (k < 1) el._tweenRaf = requestAnimationFrame(step);
    };
    el._tweenRaf = requestAnimationFrame(step);
  }

  /* ---- rendering ---- */

  let statsBuiltFor = null;   // pid whose chip skeleton is on screen
  function renderTarget(s) {
    lastSnap = s;
    targetName = s.name;
    picker.setTarget(targetPid, s.name);
    metaEl.textContent = s.writable ? "" : translate("目标进程不接受工作集写入");
    // chips roll to their new values on poll; the skeleton is built once per
    // target (rebuilding would replay entrance animations every second)
    if (statsBuiltFor !== targetPid) {
      statsEl.innerHTML = [
        `<span class="wsv-stat"><i>${esc(translate("工作集"))}</i><b data-k="ws"></b></span>`,
        `<span class="wsv-stat"><i>${esc(translate("峰值"))}</i><b data-k="peak"></b></span>`,
        `<span class="wsv-stat"><i>${esc(translate("累计缺页"))}</i><b data-k="faults"></b></span>`,
        `<span class="wsv-stat"><i>${esc(translate("下限"))}</i><b data-k="min"></b></span>`,
        `<span class="wsv-stat"><i>${esc(translate("上限"))}</i><b data-k="max"></b></span>`,
      ].join("");
      statsBuiltFor = targetPid;
    }
    const mbFmt = (v) => `${v.toFixed(1)} MB`;
    tweenNumber(statsEl.querySelector('b[data-k="ws"]'), s.ws_bytes / 1048576, mbFmt);
    tweenNumber(statsEl.querySelector('b[data-k="peak"]'), s.ws_peak_bytes / 1048576, mbFmt);
    tweenNumber(statsEl.querySelector('b[data-k="faults"]'), s.page_faults, (v) => String(Math.round(v)));
    tweenNumber(statsEl.querySelector('b[data-k="min"]'), s.limits.min_bytes / 1048576, mbFmt, { flash: true });
    tweenNumber(statsEl.querySelector('b[data-k="max"]'), s.limits.max_bytes / 1048576, mbFmt, { flash: true });
    if (document.activeElement !== minIn) minIn.value = String(Math.max(1, Math.round(s.limits.min_bytes / 1048576)));
    if (document.activeElement !== maxIn) maxIn.value = String(Math.max(1, Math.round(s.limits.max_bytes / 1048576)));
    const dis = !s.writable;
    trimBtn.disabled = dis;
    applyBtn.disabled = dis;
    restoreBtn.disabled = dis;
    // locking is a self-process experiment; it does not depend on the target
  }

  function renderCommit(sy) {
    const pct = Math.round((sy.commit_total / Math.max(1, sy.commit_limit)) * 100);
    commitEl.innerHTML = `
      <div class="wsv-split-bar">
        <span class="wlb-commit-fill" style="width:${pct}%"></span>
      </div>
      <div class="wsv-split-legend">
        <span>${translate("已提交 {a} / {b}", { a: sy.commit_total_h, b: sy.commit_limit_h })} · ${pct}%</span>
        <span>${translate("峰值 {a}", { a: sy.commit_peak_h })}</span>
        <span>${translate("物理可用 {a} / {b}", { a: sy.phys_avail_h, b: sy.phys_total_h })}</span>
      </div>`;
    // pagefile rows: skeleton built once per name-set, cells roll to targets
    // (re-innerHTML on every poll would replay row entrance animations)
    const list = sy.pagefiles || [];
    const sig = list.map((p) => p.name).join("|");
    if (!list.length) {
      pagefilesEl.innerHTML = `<p class="table-meta">${translate("未列出页面文件")}</p>`;
      pfRows.clear();
      pagefilesEl.dataset.sig = "";
      return;
    }
    if (pagefilesEl.dataset.sig !== sig) {
      pagefilesEl.innerHTML = `
        <table class="as-table wsv-tbl">
          <thead><tr>
            <th>${translate("页面文件")}</th><th>${translate("总量")}</th>
            <th>${translate("使用中")}</th><th>${translate("峰值")}</th>
          </tr></thead>
          <tbody></tbody>
        </table>`;
      const tbody = pagefilesEl.querySelector("tbody");
      pfRows.clear();
      for (const p of list) {
        const tr = document.createElement("tr");
        tr.innerHTML = `<td class="mono">${esc(p.name)}</td>`
          + `<td class="num"><b data-k="total"></b></td>`
          + `<td class="num"><b data-k="in_use"></b></td>`
          + `<td class="num"><b data-k="peak"></b></td>`;
        tbody.appendChild(tr);
        const cells = {};
        for (const k of ["total", "in_use", "peak"]) cells[k] = tr.querySelector(`b[data-k="${k}"]`);
        pfRows.set(p.name, cells);
      }
      pagefilesEl.dataset.sig = sig;
    }
    const mbFmt = (v) => `${v.toFixed(1)} MB`;
    for (const p of list) {
      const cells = pfRows.get(p.name);
      if (!cells) continue;
      tweenNumber(cells.total, p.total / 1048576, mbFmt);
      tweenNumber(cells.in_use, p.in_use / 1048576, mbFmt, { flash: true });
      tweenNumber(cells.peak, p.peak / 1048576, mbFmt, { flash: true });
    }
  }

  function renderLog() {
    logEl.innerHTML = logs.slice(0, 8).map((r) => `
      <div class="wlb-log-row">${esc(r)}</div>`).join("");
  }

  function addLog(text) {
    const ts = new Date().toTimeString().slice(0, 8);
    logs.unshift(`${ts} · ${text}`);
    renderLog();
  }

  /* ---- locking section (self-process experiment; target-independent) ---- */
  let lockSizeMb = 8;

  function setupLockSection() {
    lockBodyEl.innerHTML = `
      <div class="wlb-lock-controls">
        <label>${translate("块大小 MB")}<ui-slider id="wlb-lock-size" min="2" max="32" step="2" value="8"></ui-slider></label>
        <button id="wlb-lock-btn" type="button" class="as-btn">${translate("分配并锁定")}</button>
      </div>
      <div id="wlb-lock-state" class="wlb-lock-state table-meta"></div>`;
    const slider = lockBodyEl.querySelector("#wlb-lock-size");
    lockSizeMb = Number(slider.value) || 8;
    slider.addEventListener("input", () => { lockSizeMb = Number(slider.value) || 8; });
    lockBodyEl.querySelector("#wlb-lock-btn").addEventListener("click", onLockBtn);
    refreshLockState();
  }

  function renderLockState(st) {
    const stateEl = lockBodyEl.querySelector("#wlb-lock-state");
    const btn = lockBodyEl.querySelector("#wlb-lock-btn");
    if (!stateEl) return;
    if (st.active) {
      stateEl.innerHTML = `${translate("锁定中 {p} 页", { p: st.pages })} · <span class="mono">${esc(st.base)}</span> · ${esc(st.size_h)}`
        + ` · ${translate("在工作集检视运行深度扫描可见锁定标记")}`;
      btn.textContent = translate("解锁并释放");
      btn.dataset.mode = "free";
      lockBodyEl.querySelector("#wlb-lock-size")?.setAttribute("disabled", "");
    } else {
      stateEl.textContent = "";
      btn.textContent = translate("分配并锁定");
      btn.dataset.mode = "alloc";
      lockBodyEl.querySelector("#wlb-lock-size")?.removeAttribute("disabled");
    }
  }

  async function refreshLockState() {
    try {
      renderLockState(await apiGet("/api/mm/wslab/lock"));
    } catch { /* best-effort */ }
  }

  async function onLockBtn() {
    const btn = lockBodyEl.querySelector("#wlb-lock-btn");
    const mode = btn?.dataset.mode || "alloc";
    btn.disabled = true;
    try {
      const st = mode === "alloc"
        ? await apiPost(`/api/mm/wslab/lock?action=alloc&size_mb=${lockSizeMb}`)
        : await apiPost("/api/mm/wslab/lock?action=free");
      renderLockState(st);
      loadSnapshot();   // WS / limits changed alongside the lock
      if (mode === "alloc") addLog(translate("锁定 {p} 页", { p: st.pages }));
      else addLog(translate("锁定块已释放"));
    } catch (err) {
      lockNoteEl.textContent = err.message ?? String(err);
    } finally {
      btn.disabled = false;
    }
  }

  /* ---- data loading ---- */
  async function loadSnapshot() {
    if (!targetPid) return;
    try {
      const s = await apiGet(`/api/mm/wslab/snapshot?pid=${targetPid}`);
      renderTarget(s);
      pushFaultRate(s);
    } catch (err) {
      statsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
      sparkNowEl.textContent = "";
      // unreadable target: freeze write actions with a neutral note instead of
      // leaving the previous target's enabled state around
      metaEl.textContent = translate("目标进程不可读取");
      trimBtn.disabled = true;
      applyBtn.disabled = true;
      restoreBtn.disabled = true;
    }
  }

  async function loadSystem() {
    try {
      renderCommit(await apiGet("/api/mm/wslab/system"));
    } catch (err) {
      commitEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  function loadAll(reset = true) {
    if (!targetPid) return;
    wrapEl.style.display = "";
    el.querySelector("#wlb-loading").style.display = "none";
    if (reset) assembleOnce(wrapEl, ":scope > *");
    loadSnapshot();
    loadSystem();
  }

  trimBtn.addEventListener("click", async () => {
    trimBtn.disabled = true;
    try {
      const r = await apiPost(`/api/mm/wslab/trim?pid=${targetPid}`);
      const before = mb(r.before.ws_bytes), after = mb(r.after.ws_bytes);
      addLog(translate("修剪 {a} MB → {b} MB", { a: before, b: after }));
      loadSnapshot();
    } catch (err) {
      addLog(`${translate("修剪失败")} · ${err.message ?? err}`);
    } finally {
      trimBtn.disabled = false;
    }
  });

  applyBtn.addEventListener("click", async () => {
    const minMb = Number(minIn.value) || 0, maxMb = Number(maxIn.value) || 0;
    if (minMb < 1 || maxMb < 1 || minMb > maxMb) return;
    applyBtn.disabled = true;
    try {
      await apiPost(`/api/mm/wslab/limits?pid=${targetPid}&min_bytes=${minMb * 1048576}&max_bytes=${maxMb * 1048576}`);
      addLog(translate("上下限 {a} / {b} MB", { a: minMb, b: maxMb }));
      loadSnapshot();
    } catch (err) {
      addLog(`${translate("设置失败")} · ${err.message ?? err}`);
    } finally {
      applyBtn.disabled = false;
    }
  });

  restoreBtn.addEventListener("click", async () => {
    if (!lastSnap?.limits?.initial) return;
    restoreBtn.disabled = true;
    try {
      const ini = lastSnap.limits.initial;
      await apiPost(`/api/mm/wslab/limits?pid=${targetPid}&min_bytes=${ini.min_bytes}&max_bytes=${ini.max_bytes}`);
      addLog(translate("已恢复初始上下限"));
      loadSnapshot();
    } catch (err) {
      addLog(`${translate("设置失败")} · ${err.message ?? err}`);
    } finally {
      restoreBtn.disabled = false;
    }
  });

  /* visible-page-only polling: interval self-cleans when swapped out */
  el.querySelector("#wsv-refresh").addEventListener("click", () => loadAll(true));
  timer = setInterval(() => {
    if (!el.isConnected) { clearInterval(timer); timer = null; return; }
    if (document.visibilityState !== "visible") return;
    loadSnapshot();
    loadSystem();
  }, POLL_MS);

  if (deepPid) {
    targetPid = deepPid;
    loadAll();
  }
  setupLockSection();   // self-process experiment; independent of the target
}
