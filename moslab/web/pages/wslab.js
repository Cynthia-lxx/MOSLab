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
        <button id="wsv-refresh" type="button" class="as-btn" data-tip="${translate("重新加载目标进程与系统侧数据")}">${translate("刷新")}</button>
      </div>
    </div>
    <div class="wlb-wrap" style="display:none">
      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("目标进程")}</h3>
          <span id="wlb-meta" class="table-meta"></span>
        </div>
        <div id="wlb-stats" class="kv-table"></div>
        <div class="wlb-spark-row">
          <span class="k">${translate("缺页速率")}</span>
          <div id="wlb-curve" class="pr-curve-wrap">
            <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
              <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
              <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
              <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
              <path class="pr-area c0" d="" pathLength="1"></path>
              <path class="pr-line c0" d="" pathLength="1"></path>
            </svg>
            <div class="pr-cross" hidden></div>
            <div class="pr-dot c0" hidden></div>
            <span class="pr-axis" style="top: 8.3%" data-ax="hi"></span>
            <span class="pr-axis" style="top: 52.1%" data-ax="mid"></span>
            <span class="pr-axis" style="top: 95.8%">0</span>
            <div class="pr-curve-tip" hidden></div>
          </div>
        </div>
        <div class="wlb-actions">
          <button id="wlb-trim" type="button" class="as-btn risk-mid" data-tip="${translate("EmptyWorkingSet，把目标进程的工作集页面交还给系统")}">${translate("修剪工作集")}</button>
        </div>
        <div id="wlb-log" class="wlb-log"></div>
      </section>
      <section class="panel wlb-sec">
        <div class="wlb-sec-head"><h3>${translate("工作集上下限")}</h3><span class="table-meta">${translate("软性配额，对锁定页计数生效")}</span></div>
        <div class="wlb-limits">
          <label>${translate("下限 MB")}<input id="wlb-min" type="number" min="1" step="1"></label>
          <label>${translate("上限 MB")}<input id="wlb-max" type="number" min="1" step="1"></label>
          <button id="wlb-apply" type="button" class="as-btn risk-mid" data-tip="${translate("把输入的上下限写为目标进程的工作集配额")}">${translate("应用")}</button>
          <button id="wlb-restore" type="button" class="as-btn" data-tip="${translate("把目标进程工作集配额恢复为初始值")}">${translate("恢复初始")}</button>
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
  const curveWrap = el.querySelector("#wlb-curve");
  const linePath = curveWrap.querySelector(".pr-line");
  const areaPath = curveWrap.querySelector(".pr-area");
  const headDot = curveWrap.querySelector(".pr-dot");
  const crossEl = curveWrap.querySelector(".pr-cross");
  const tipEl = curveWrap.querySelector(".pr-curve-tip");
  const axHi = curveWrap.querySelector('[data-ax="hi"]');
  const axMid = curveWrap.querySelector('[data-ax="mid"]');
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
      scaleTo = null;   // fresh window adopts its scale without a cross-target tween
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

  /* ---- fault-rate curve: pr-chart style (Catmull-Rom + area + crosshair tip),
         sliding-window tween like the other line charts ---- */
  const VB_W = 600, VB_H = 120, AX_TOP = 10, AX_BOT = 115;
  const SHIFT_MS = 180;
  const SCALE_MS = 160;   // axis rescale tween (same ease family as the slide)
  let sparkShiftAt = null;   // push that started the current slide (null = settled)
  let sparkRaf = 0;
  let hoverIdx = -1;
  let hadLine = false;   // whether a line is on screen (draw-in replays when it returns)
  let scaleFrom = 10, scaleTo = null, scaleAt = null;   // displayed axis max tween
  let dispMax = 10;   // axis max currently on screen (curve maps against this)

  function motionScale() {
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
    return Number.isFinite(v) ? v : 1;
  }

  function smoothPath(pts, close) {
    if (!pts.length) return "";
    if (pts.length === 1) return `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      d += `C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(2)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(2)}`
        + ` ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(2)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(2)}`
        + ` ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`;
    }
    if (close) d += `L${pts[pts.length - 1][0].toFixed(2)},${VB_H}L${pts[0][0].toFixed(2)},${VB_H}Z`;
    return d;
  }

  function yScaleMax() {
    // robust Y scale: a real burst (trim recovery) must not pin the axis and
    // flatten the rest of the window — scale to a high quantile, bursts clip
    // at the ceiling; the true window peak shows in the hover bubble
    const sorted = [...spark].sort((a, b) => a - b);
    const q = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.93))];
    return Math.max(10, q * 1.25);
  }

  function drawSpark() {
    if (spark.length < 2) {
      linePath.setAttribute("d", "");
      areaPath.setAttribute("d", "");
      headDot.hidden = true;
      axHi.textContent = "";
      axMid.textContent = "";
      scaleTo = null;
      hadLine = false;
      return;
    }
    if (!hadLine) {   // fresh line after a target switch: replay the draw-in
      curveWrap.classList.remove("draw");
      void curveWrap.offsetWidth;
      curveWrap.classList.add("draw");
      hadLine = true;
    }
    // axis rescale: ease the displayed max toward the robust target instead of
    // snapping — a burst landing mid-window morphs the curve and axis numbers
    const targetMax = yScaleMax();
    if (scaleTo === null) {   // fresh window: adopt without tween
      scaleFrom = scaleTo = targetMax;
      dispMax = targetMax;
    } else if (Math.abs(targetMax - scaleTo) > 0.5) {
      scaleFrom = dispMax;
      scaleTo = targetMax;
      scaleAt = performance.now();
    }
    let animating = false;
    if (scaleAt !== null) {
      const k = Math.min(1, (performance.now() - scaleAt) / (SCALE_MS * motionScale()));
      dispMax = scaleFrom + (scaleTo - scaleFrom) * (1 - Math.pow(1 - k, 2));
      if (k < 1) animating = true; else scaleAt = null;
    } else {
      dispMax = scaleTo;
    }
    axHi.textContent = String(Math.round(dispMax));
    axMid.textContent = String(Math.round(dispMax / 2));
    const max = dispMax;
    const step = VB_W / (SPARK_N - 1);
    // pagereplace-style growth: sparse windows spread from the LEFT edge and
    // the head glides rightward; only a full window slides leftward per push
    const full = spark.length >= SPARK_N;
    let shift = 0;
    let eased = 1;
    if (sparkShiftAt !== null) {
      const k = Math.min(1, (performance.now() - sparkShiftAt) / (SHIFT_MS * motionScale()));
      eased = 1 - Math.pow(1 - k, 2);
      if (full) shift = (1 - eased) * step;   // old slot -> new slot, values shifted by one
      if (k < 1) animating = true; else sparkShiftAt = null;
    }
    if (animating) {   // keep ticking while either tween is in flight
      cancelAnimationFrame(sparkRaf);
      sparkRaf = requestAnimationFrame(drawSpark);
    }
    const yOf = (v) => AX_BOT - (Math.min(v, max) / max) * (AX_BOT - AX_TOP);
    const pts = spark.map((v, i) => [i * step + shift, yOf(v)]);
    // the head point grows out of the previous one (x and y) while moving in
    if (sparkShiftAt !== null && pts.length >= 2) {
      const head = pts[pts.length - 1], prev = pts[pts.length - 2];
      if (!full) head[0] = prev[0] + (head[0] - prev[0]) * eased;
      head[1] = prev[1] + (head[1] - prev[1]) * eased;
    }
    linePath.setAttribute("d", smoothPath(pts, false));
    areaPath.setAttribute("d", smoothPath(pts, true));
    const last = pts[pts.length - 1];
    headDot.hidden = false;
    headDot.style.left = (last[0] / VB_W) * 100 + "%";
    headDot.style.top = (last[1] / VB_H) * 100 + "%";
    // keep an active crosshair glued to its sample while the window slides
    if (hoverIdx >= 0 && hoverIdx < spark.length) {
      crossEl.hidden = false;
      crossEl.style.left = (hoverIdx * step + shift) / VB_W * 100 + "%";
    }
  }

  function currentPeak() {
    return spark.length ? Math.round(Math.max(...spark)) : 0;
  }

  /* refresh the bubble content whenever the data moves (called from mousemove
     and every push, so the caption never goes stale while the window slides) */
  function updateTip() {
    if (tipEl.hidden || hoverIdx < 0 || hoverIdx >= spark.length) return;
    const age = spark.length - 1 - hoverIdx;
    tipEl.innerHTML = `<div class="tt-row tt-cap mono">${age ? translate("{n} 秒前", { n: age }) : translate("最新样本")}`
      + ` · ${translate("窗口峰值 {n}", { n: currentPeak() })}</div>`
      + `<div class="tt-row"><span class="tt-dot c0"></span>`
      + `<span class="tt-name">${translate("缺页速率")}</span>`
      + `<span class="tt-val">${translate("{n} 缺页/秒", { n: Math.round(spark[hoverIdx]) })}</span></div>`;
    const rect = curveWrap.getBoundingClientRect();
    const px = (parseFloat(crossEl.style.left) / 100) * rect.width;
    if (px > rect.width * 0.62) {
      tipEl.style.left = "auto";
      tipEl.style.right = (rect.width - px + 10) + "px";
    } else {
      tipEl.style.right = "auto";
      tipEl.style.left = (px + 10) + "px";
    }
  }

  curveWrap.addEventListener("mousemove", (e) => {
    if (spark.length < 2) return;
    const rect = curveWrap.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const idx = Math.max(0, Math.min(spark.length - 1, Math.round(frac * (SPARK_N - 1))));
    hoverIdx = idx;
    tipEl.hidden = false;
    drawSpark();
    updateTip();
  });
  curveWrap.addEventListener("mouseleave", () => {
    hoverIdx = -1;
    crossEl.hidden = true;
    tipEl.hidden = true;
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
        while (spark.length > SPARK_N) {
          spark.shift();
          if (hoverIdx >= 0) hoverIdx = Math.max(0, hoverIdx - 1);   // indices slid left
        }
        sparkShiftAt = performance.now();   // slide the window one slot left
      }
    }
    lastFaults = f;
    lastFaultsAt = now;
    drawSpark();
    updateTip();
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
    // values roll on poll; the key-value skeleton is built once per target
    // (rebuilding would replay entrance animations every second)
    if (statsBuiltFor !== targetPid) {
      statsEl.innerHTML = [
        `<div class="kv-row"><span class="k">${esc(translate("工作集"))}</span><span class="v"><b data-k="ws"></b></span></div>`,
        `<div class="kv-row"><span class="k">${esc(translate("峰值"))}</span><span class="v"><b data-k="peak"></b></span></div>`,
        `<div class="kv-row"><span class="k">${esc(translate("累计缺页"))}</span><span class="v"><b data-k="faults"></b></span></div>`,
        `<div class="kv-row"><span class="k">${esc(translate("下限"))}</span><span class="v"><b data-k="min"></b></span></div>`,
        `<div class="kv-row"><span class="k">${esc(translate("上限"))}</span><span class="v"><b data-k="max"></b></span></div>`,
      ].join("");
      statsBuiltFor = targetPid;
    }
    const mbFmt = (v) => `${v.toFixed(1)} MB`;
    tweenNumber(statsEl.querySelector('b[data-k="ws"]'), s.ws_bytes / 1048576, mbFmt);
    tweenNumber(statsEl.querySelector('b[data-k="peak"]'), s.ws_peak_bytes / 1048576, mbFmt);
    tweenNumber(statsEl.querySelector('b[data-k="faults"]'), s.page_faults, (v) => String(Math.round(v)));
    tweenNumber(statsEl.querySelector('b[data-k="min"]'), s.limits.min_bytes / 1048576, mbFmt, { flash: true });
    tweenNumber(statsEl.querySelector('b[data-k="max"]'), s.limits.max_bytes / 1048576, mbFmt, { flash: true });
    // inspect payloads track the rolled targets in raw bytes (s) / count (n)
    const setK = (k, type, val) => {
      const b = statsEl.querySelector(`b[data-k="${k}"]`);
      if (b) b.dataset.inspect = `${type}:${val}`;
    };
    setK("ws", "s", Math.round(s.ws_bytes));
    setK("peak", "s", Math.round(s.ws_peak_bytes));
    setK("faults", "n", s.page_faults);
    setK("min", "s", Math.round(s.limits.min_bytes));
    setK("max", "s", Math.round(s.limits.max_bytes));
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
        <span>${translate("已提交 {a} / {b}", { a: `<span data-inspect="s:${sy.commit_total_h}">${sy.commit_total_h}</span>`, b: `<span data-inspect="s:${sy.commit_limit_h}">${sy.commit_limit_h}</span>` })} · <span data-inspect="n:${pct}">${pct}</span>%</span>
        <span>${translate("峰值 {a}", { a: `<span data-inspect="s:${sy.commit_peak_h}">${sy.commit_peak_h}</span>` })}</span>
        <span>${translate("物理可用 {a} / {b}", { a: `<span data-inspect="s:${sy.phys_avail_h}">${sy.phys_avail_h}</span>`, b: `<span data-inspect="s:${sy.phys_total_h}">${sy.phys_total_h}</span>` })}</span>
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
        tr.innerHTML = `<td class="mono"><span data-inspect="p:${esc(p.name)}">${esc(p.name)}</span></td>`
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
      cells.total.dataset.inspect = `s:${p.total}`;
      cells.in_use.dataset.inspect = `s:${p.in_use}`;
      cells.peak.dataset.inspect = `s:${p.peak}`;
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
        <button id="wlb-lock-btn" type="button" class="as-btn" data-tip="${translate("在服务进程内分配一块内存并锁定进工作集")}">${translate("分配并锁定")}</button>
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
      stateEl.innerHTML = `${translate("锁定中 {p} 页", { p: `<span data-inspect="n:${st.pages}">${st.pages}</span>` })} · <span class="mono" data-inspect="a:${esc(st.base)}">${esc(st.base)}</span> · <span data-inspect="s:${esc(st.size_h)}">${esc(st.size_h)}</span>`
        + ` · ${translate("在工作集检视运行深度扫描可见锁定标记")}`;
      btn.textContent = translate("解锁并释放");
      btn.dataset.tip = translate("解锁并释放已锁定的内存块");
      btn.dataset.mode = "free";
      lockBodyEl.querySelector("#wlb-lock-size")?.setAttribute("disabled", "");
    } else {
      stateEl.textContent = "";
      btn.textContent = translate("分配并锁定");
      btn.dataset.tip = translate("在服务进程内分配一块内存并锁定进工作集");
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
