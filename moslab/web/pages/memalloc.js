/* memalloc — free-memory allocator lab (MOS 3.1 / 3.2.3, pure simulation).
 *
 * One shared request stream drives four allocators side by side:
 * first fit / best fit / worst fit (bitmap + sorted hole list, the 3.2.3
 * sequential-fit structures) and the buddy system (power-of-2 split/merge,
 * order buckets). Every step shows the allocation happening in the bitmap,
 * hole shrinking / merging in the list, buddy splits and coalesces in the
 * buckets; the external-fragmentation curve compares the policies on the
 * same sequence (the chapter's classic conclusion, made interactive).
 * Controls follow the ipc paradigm: play / step / reset / speed / params /
 * step-count termination. Pure simulation — no OS calls at all.
 */
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";
import "../vendor/components/ui-slider/ui-slider.js";

const SPEEDS = { slow: 700, normal: 320, fast: 110 };
const MAX_OPS = 100000;

const STRATS = [
  { key: "first", cls: "c0", label: "首次适配",
    tip: "扫描空闲链表，取第一个装得下的空洞" },
  { key: "best", cls: "c2", label: "最佳适配",
    tip: "取装得下的最小空洞，留下的是碎片化的小洞" },
  { key: "worst", cls: "c1", label: "最差适配",
    tip: "取最大的空洞，剩下的仍够下次使用" },
  { key: "buddy", cls: "c3", label: "伙伴系统",
    tip: "按 2 的幂分裂与合并；请求向上对齐，会产生内部碎片" },
];

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export async function mount(el) {
  /* ---- Page skeleton ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("空闲内存分配器实验室")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("同一请求序列驱动四种策略并排运行，位图与空闲链表逐帧可见，伙伴系统按 2 的幂分裂合并并产生内部碎片。"))}">?</span></h1>
    </div>
    <div class="wlb-wrap" style="display:none">
      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("分配回收模拟")}</h3>
          <span class="table-meta">${translate("四种策略消费同一请求序列")}</span>
        </div>
        <div class="ipc-controls">
          <button type="button" class="as-btn ipc-play" data-tip="${translate("推进或暂停模拟")}">${translate("开始")}</button>
          <button type="button" class="as-btn ipc-step" data-tip="${translate("推进一步（暂停时可用）")}">${translate("单步")}</button>
          <button type="button" class="as-btn ipc-reset" data-tip="${translate("清空四种策略并重新生成请求序列；总内存等结构性参数在复位时应用")}">${translate("复位")}</button>
          <select class="ipc-speed" title="${translate("每步间隔")}">
            <option value="slow">${translate("慢")}</option>
            <option value="normal" selected>${translate("中")}</option>
            <option value="fast">${translate("快")}</option>
          </select>
          <span class="ipc-strat-label">${translate("终止条件")}</span>
          <input type="number" class="ipc-term mono" value="200" min="10" max="10000" step="10"
                 title="${translate("满足步数后停止推进")}">
        </div>
        <div class="ipc-params pr-params cols-3">
          <label class="ipc-param" title="${translate("总内存按 2 的幂对齐（伙伴系统的要求）")}">
            <span>${translate("总内存")}</span>
            <ui-slider data-p="total" min="5" max="8" value="7"></ui-slider>
            <b class="mono" data-total></b>
          </label>
          <label class="ipc-param" title="${translate("单次请求的最大单元数")}">
            <span>${translate("尺寸上限")}</span>
            <ui-slider data-p="cap" min="2" max="32" value="14"></ui-slider>
            <b class="mono" data-cap></b>
          </label>
          <label class="ipc-param" title="${translate("请求尺寸的分布形态")}">
            <span>${translate("序列模式")}</span>
            <select class="ma-mode">
              <option value="random">${translate("随机")}</option>
              <option value="spike">${translate("尖峰")}</option>
              <option value="biased">${translate("尺寸偏置")}</option>
            </select>
          </label>
        </div>
        <div class="pr-stage">
          <div class="pr-rows ma-rows"></div>
          <div class="ma-curve-head">${translate("外部碎片率")}</div>
          <div class="pr-curve-wrap">
            <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
              <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
              <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
              <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
              ${STRATS.map((a) => `
                <path class="pr-line ${a.cls}" d="" pathLength="1"></path>`).join("")}
            </svg>
            <div class="pr-cross" hidden></div>
            ${STRATS.map((a) => `<div class="pr-dot ${a.cls}" hidden></div>`).join("")}
            <span class="pr-axis" style="top: 8.3%">100%</span>
            <span class="pr-axis" style="top: 52.1%">50%</span>
            <span class="pr-axis" style="top: 95.8%">0%</span>
            <div class="pr-curve-tip" hidden></div>
          </div>
        </div>
      </section>
      <section class="panel wlb-sec">
        <div class="wlb-sec-head"><h3>${translate("操作日志")}</h3></div>
        <div id="ma-log" class="wlb-log"></div>
      </section>
    </div>`;

  const wrapEl = el.querySelector(".wlb-wrap");
  const rowsEl = el.querySelector(".ma-rows");
  const logEl = el.querySelector("#ma-log");
  const curveWrap = el.querySelector(".pr-curve-wrap");
  const linePaths = [...el.querySelectorAll(".pr-line")];
  const dots = [...el.querySelectorAll(".pr-dot")];
  const crossEl = el.querySelector(".pr-cross");
  const tipEl = el.querySelector(".pr-curve-tip");

  /* ---- state ---- */
  let totalPow = 7, total = 1 << totalPow;
  let cap = 14, mode = "random";
  let termN = 200, steps = 0, allocOps = 0;
  let gen = null;
  const logs = [];
  let states = [];

  /* ---- request stream: identical for every strategy ---- */
  function makeGen() {
    let allocs = 0;
    return function next() {
      if (allocs >= 4 && Math.random() < 0.38) {
        return { t: "f", k: 1 + Math.floor(Math.random() * allocs) };
      }
      allocs++;
      let n;
      if (mode === "spike") {
        n = Math.random() < 0.8
          ? 1 + Math.floor(Math.random() * Math.max(1, Math.ceil(cap / 4)))
          : Math.ceil(cap * 0.5) + Math.floor(Math.random() * Math.ceil(cap / 2));
      } else if (mode === "biased") {
        n = Math.max(1, Math.round(cap * Math.pow(Math.random(), 3)));
      } else {
        n = 1 + Math.floor(Math.random() * cap);
      }
      return { t: "a", n };
    };
  }

  /* ---- allocator mechanics ---- */
  function makeState(key) {
    const st = { key, holes: [], free: [], live: new Map(), nextOrd: 0,
                 hist: [], allocs: 0, fails: 0, merges: 0, splits: 0,
                 internal: 0, badge: "", hitRange: null };
    if (key === "buddy") {
      st.free = Array.from({ length: totalPow + 1 }, () => []);
      st.free[totalPow].push(0);
    } else {
      st.holes = [{ start: 0, size: total }];
    }
    return st;
  }

  function fragOf(st) {
    let freeTotal = 0, freeMax = 0;
    if (st.key === "buddy") {
      for (let o = 0; o <= totalPow; o++) {
        for (const addr of st.free[o]) {
          const sz = 1 << o;
          freeTotal += sz;
          if (sz > freeMax) freeMax = sz;
        }
      }
    } else {
      for (const h of st.holes) {
        freeTotal += h.size;
        if (h.size > freeMax) freeMax = h.size;
      }
    }
    if (!freeTotal) return 0;
    return 1 - freeMax / freeTotal;
  }

  function allocSeqFit(st, n) {
    let idx = -1;
    if (st.key === "first") {
      idx = st.holes.findIndex((h) => h.size >= n);
    } else {
      let bestSz = st.key === "best" ? Infinity : -Infinity;
      for (let i = 0; i < st.holes.length; i++) {
        const h = st.holes[i];
        if (h.size < n) continue;
        if (st.key === "best" ? h.size < bestSz : h.size > bestSz) {
          bestSz = h.size; idx = i;
        }
      }
    }
    if (idx < 0) return { ok: false };
    const h = st.holes[idx];
    const block = { start: h.start, size: n };
    h.start += n; h.size -= n;
    if (h.size === 0) st.holes.splice(idx, 1);
    st.live.set(st.nextOrd, block);
    return { ok: true, ord: st.nextOrd++, block };
  }

  function freeSeqFit(st, ord) {
    const b = st.live.get(ord);
    if (!b) return { ok: false, skip: true };
    st.live.delete(ord);
    let i = st.holes.findIndex((h) => h.start > b.start);
    if (i < 0) i = st.holes.length;
    st.holes.splice(i, 0, { start: b.start, size: b.size });
    let merged = 0;
    while (i + 1 < st.holes.length && st.holes[i].start + st.holes[i].size === st.holes[i + 1].start) {
      st.holes[i].size += st.holes[i + 1].size;
      st.holes.splice(i + 1, 1);
      merged++;
    }
    while (i > 0 && st.holes[i - 1].start + st.holes[i - 1].size === st.holes[i].start) {
      st.holes[i - 1].size += st.holes[i].size;
      st.holes.splice(i, 1);
      i--;
      merged++;
    }
    return { ok: true, block: b, merged };
  }

  function allocBuddy(st, n) {
    let need = 0;
    while ((1 << need) < n) need++;
    let o = need;
    while (o <= totalPow && st.free[o].length === 0) o++;
    if (o > totalPow) return { ok: false };
    let addr = st.free[o].shift();
    let splits = 0;
    while (o > need) {
      o--;
      st.free[o].push(addr + (1 << o));   // keep the lower half, free the upper
      splits++;
    }
    const block = { addr, size: 1 << need, req: n, order: need };
    st.live.set(st.nextOrd, block);
    st.internal += block.size - n;
    return { ok: true, ord: st.nextOrd++, block, splits };
  }

  function freeBuddy(st, ord) {
    const b = st.live.get(ord);
    if (!b) return { ok: false, skip: true };
    st.live.delete(ord);
    let addr = b.addr, o = b.order, merged = 0;
    st.internal -= b.size - b.req;
    while (o < totalPow) {
      const buddy = addr ^ (1 << o);
      const lst = st.free[o];
      const bi = lst.indexOf(buddy);
      if (bi < 0) break;
      lst.splice(bi, 1);
      addr = Math.min(addr, buddy);
      o++;
      merged++;
    }
    st.free[o].push(addr);
    return { ok: true, block: b, merged };
  }

  /* ---- rendering: bitmap strips + hole/bucket chips + badges ---- */
  const rows = STRATS.map((def) => {
    const row = document.createElement("div");
    row.className = `pr-row ${def.cls}`;
    row.title = translate(def.tip);
    row.innerHTML = `
      <span class="pr-algo-name">${translate(def.label)}</span>
      <div class="ma-cells"></div>
      <span class="pr-badge"></span>
      <span class="pr-stats"><i>${translate("已分配")}</i><b class="mono">0</b><i>${translate("碎片率")}</i><b class="mono">0%</b><i class="ma-int">${translate("内部碎片")}</i><b class="mono ma-int-v">0</b></span>`;
    rowsEl.appendChild(row);
    const holes = document.createElement("div");
    holes.className = "ma-holes mono";
    rowsEl.appendChild(holes);
    return {
      def, row, holesEl: holes,
      cellsEl: row.querySelector(".ma-cells"),
      badge: row.querySelector(".pr-badge"),
      allocEl: row.querySelectorAll(".pr-stats b")[0],
      fragEl: row.querySelectorAll(".pr-stats b")[1],
      intEl: row.querySelector(".ma-int-v"),
      intLabel: row.querySelector(".ma-int"),
    };
  });

  function buildCells() {
    for (const r of rows) {
      r.cellsEl.replaceChildren(...Array.from({ length: total }, (_, i) => {
        const c = document.createElement("div");
        c.className = "ma-cell";
        c.dataset.i = i;
        return c;
      }));
      r.cellNodes = [...r.cellsEl.children];
    }
  }

  function paintStrip(r, st) {
    const used = new Array(total).fill(null);
    for (const [ord, b] of st.live) {
      const cls = `alloc c${ord % 8}`;
      const bStart = st.key === "buddy" ? b.addr : b.start;
      for (let i = bStart; i < bStart + b.size && i < total; i++) used[i] = cls;
      if (st.key === "buddy") {
        for (let i = b.addr + b.req; i < b.addr + b.size; i++) used[i] = `alloc waste ${cls}`;
      }
    }
    r.cellNodes.forEach((c, i) => {
      const want = used[i] || "";
      const cur = c.dataset.state || "";
      if (cur !== want) { c.className = "ma-cell" + (want ? " " + want : ""); c.dataset.state = want; }
    });
    // brief flash over the range touched by the last op
    if (st.hitRange) {
      for (let i = st.hitRange[0]; i < st.hitRange[1] && i < total; i++) {
        const c = r.cellNodes[i];
        if (c) { c.classList.remove("hit"); void c.offsetWidth; c.classList.add("hit"); }
      }
      st.hitRange = null;
    }
  }

  function paintHoles(r, st) {
    // keyed chip list, reconciled in place so unchanged chips never replay animation
    const want = [];
    if (st.key === "buddy") {
      for (let o = 0; o <= totalPow; o++) {
        if (st.free[o].length) {
          want.push({ key: `b${o}`, cls: "ma-hole", label: `2^${o} × ${st.free[o].length}` });
        }
      }
    } else {
      for (const h of st.holes) {
        want.push({ key: `h${h.start}x${h.size}`, cls: "ma-hole", label: `${h.start}×${h.size}` });
      }
    }
    if (!want.length) want.push({ key: "none", cls: "ma-hole dim", label: translate("无空闲块") });

    // live chips only; ones already animating out are treated as gone
    const live = new Map();
    for (const el of [...r.holesEl.children]) {
      if (!el.classList.contains("out")) live.set(el.dataset.key, el);
    }
    const seen = new Set();
    for (const w of want) {
      seen.add(w.key);
      let el = live.get(w.key);
      if (!el) {
        el = document.createElement("span");
        el.className = `${w.cls} enter`;
        el.dataset.key = w.key;
        el.textContent = w.label;
        setTimeout(() => el.classList.remove("enter"), 160);
        r.holesEl.appendChild(el);
      } else if (el.textContent !== w.label) {
        el.textContent = w.label;
      }
      r.holesEl.appendChild(el); // keeps chips in address order
    }
    for (const el of live.values()) {
      if (seen.has(el.dataset.key)) continue;
      el.classList.add("out");
      setTimeout(() => el.remove(), 150);
    }
  }

  function paintRow(r, st) {
    paintStrip(r, st);
    paintHoles(r, st);
    let usedUnits = 0;
    for (const [, b] of st.live) usedUnits += b.size;
    const frag = Math.round(fragOf(st) * 100);
    r.allocEl.textContent = String(usedUnits);
    r.allocEl.dataset.inspect = `n:${usedUnits}`;
    r.fragEl.textContent = frag + "%";
    r.fragEl.dataset.inspect = `n:${frag}`;
    r.fragEl.classList.remove("wlb-changed"); void r.fragEl.offsetWidth; r.fragEl.classList.add("wlb-changed");
    const isBuddy = st.key === "buddy";
    // Internal-frag segment stays in place (visibility, not display) so all four
    // stats groups are equal width and their columns line up across rows
    r.intLabel.style.visibility = isBuddy ? "" : "hidden";
    r.intEl.style.visibility = isBuddy ? "" : "hidden";
    if (isBuddy) {
      r.intEl.textContent = String(st.internal);
      r.intEl.dataset.inspect = `n:${st.internal}`;
    }
    r.badge.textContent = st.badge;
    r.badge.className = `pr-badge ${st.badgeCls || ""}`;
  }

  /* ---- multi-line curve (same family as pagereplace, y = frag% per op) ---- */
  let disp = STRATS.map(() => []);
  let rafId = 0;

  function smoothPath(pts) {
    if (!pts.length) return "";
    if (pts.length === 1) return `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    let d = `M${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      d += `C${(p1[0] + (p2[0] - p0[0]) / 6).toFixed(2)},${(p1[1] + (p2[1] - p0[1]) / 6).toFixed(2)}`
        + ` ${(p2[0] - (p3[0] - p1[0]) / 6).toFixed(2)},${(p2[1] - (p3[1] - p1[1]) / 6).toFixed(2)}`
        + ` ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`;
    }
    return d;
  }

  function targetPts(st) {
    const n = st.hist.length;
    const span = Math.max(1, termN - 1);
    return st.hist.map((v, i) => [ (i / span) * 600, 115 - v * 105 ]);
  }

  function paintLine(li) {
    linePaths[li].setAttribute("d", smoothPath(disp[li]));
    const dot = dots[li];
    const last = disp[li][disp[li].length - 1];
    if (last) {
      dot.hidden = false;
      dot.style.left = (last[0] / 600) * 100 + "%";
      dot.style.top = (last[1] / 120) * 100 + "%";
    } else dot.hidden = true;
  }

  function tickLines() {
    rafId = 0;
    const scale = Math.max(Number(getComputedStyle(document.documentElement)
      .getPropertyValue("--motion-scale")) || 1, 0.001);
    const now = performance.now();
    let active = false;
    disp.forEach((pts, li) => {
      const st = states[li];
      const target = targetPts(st);
      if (!target.length) { disp[li] = []; paintLine(li); return; }
      const from = pts.length ? pts[pts.length - 1][1] : target[target.length - 1][1];
      const k = Math.min(1, (now - (st._t0 || now)) / (200 * scale));
      const e = 1 - Math.pow(1 - k, 3);
      disp[li] = target.map((pt, i) => [pt[0], i === target.length - 1 ? from + (pt[1] - from) * e : pt[1]]);
      paintLine(li);
      if (k < 1) active = true; else st._t0 = null;
    });
    if (active) rafId = requestAnimationFrame(tickLines);
  }

  function pushCurve() {
    for (const st of states) st._t0 = performance.now();
    if (!rafId) rafId = requestAnimationFrame(tickLines);
  }

  /* row hover: dim the other lines */
  rows.forEach((r, li) => {
    r.row.addEventListener("mouseenter", () => {
      linePaths.forEach((p) => p.classList.toggle("dim", !p.classList.contains(r.def.cls)));
      dots.forEach((p) => p.classList.toggle("dim", !p.classList.contains(r.def.cls)));
    });
    r.row.addEventListener("mouseleave", () => {
      linePaths.forEach((p) => p.classList.remove("dim"));
      dots.forEach((p) => p.classList.remove("dim"));
    });
  });

  /* ---- log ---- */
  function pushLog(text) {
    logs.unshift(text);
    if (logs.length > 30) logs.pop();
    logEl.innerHTML = logs.map((x) => `<div class="wlb-log-row">${x}</div>`).join("");
  }

  /* ---- one simulation step: one op, four allocators ---- */
  function badgeFor(st, res, op) {
    if (op.t === "a") {
      if (!res.ok) { st.badgeCls = "fault"; return translate("无法满足"); }
      st.badgeCls = "";
      return st.key === "buddy" && res.splits
        ? `${translate("分裂")}×${res.splits}`
        : translate("分配");
    }
    if (res.skip) { st.badgeCls = ""; return "—"; }
    if (res.merged) { st.badgeCls = ""; return `${translate("合并")}×${res.merged}`; }
    st.badgeCls = "";
    return translate("回收");
  }

  function doStep() {
    if (steps >= termN) return translate("已达步数上限");
    const op = gen();
    steps++;
    const parts = [];
    STRATS.forEach((def, li) => {
      const st = states[li];
      let res;
      if (op.t === "a") {
        res = st.key === "buddy" ? allocBuddy(st, op.n) : allocSeqFit(st, op.n);
        if (res.ok) {
          st.allocs++;
          const bStart = st.key === "buddy" ? res.block.addr : res.block.start;
          st.hitRange = [bStart, bStart + res.block.size];
        } else st.fails++;
      } else {
        res = st.key === "buddy" ? freeBuddy(st, op.k) : freeSeqFit(st, op.k);
        if (res.ok && !res.skip) {
          const bStart = st.key === "buddy" ? res.block.addr : res.block.start;
          st.hitRange = [bStart, bStart + res.block.size];
        }
        if (res.merged) st.merges += res.merged;
      }
      st.badge = badgeFor(st, res, op);
      st.hist.push(fragOf(st));
      paintRow(rows[li], st);
      parts.push(`<span class="${def.cls}" data-line="${li}">${translate(def.label).slice(0, 2)}${res.ok && !res.skip ? "✓" : (res.skip ? "—" : "✕")}</span>`);
    });
    pushCurve();
    const opText = op.t === "a"
      ? `${translate("分配")} ${op.n} ${translate("单元")}`
      : `${translate("回收")} #${op.k}`;
    pushLog(`<span class="mono">#${steps}</span> ${esc(opText)}，${parts.join(" · ")}`);
    if (steps >= termN) return translate("已达步数上限");
    return "";
  }

  /* ---- curve hover: crosshair + tip showing per-strategy frag at that op ---- */
  curveWrap.addEventListener("mousemove", (e) => {
    if (!states[0].hist.length) return;
    const rect = curveWrap.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const idx = Math.min(states[0].hist.length - 1, Math.max(0, Math.round(frac * (termN - 1))));
    crossEl.hidden = false;
    crossEl.style.left = (idx / Math.max(1, termN - 1)) * 100 + "%";
    const vals = states.map((st, li) =>
      `<div class="tt-row"><span class="tt-dot ${STRATS[li].cls}"></span>`
      + `<span class="tt-name">${translate(STRATS[li].label)}</span>`
      + `<span class="tt-val">${Math.round(st.hist[idx] * 100)}%</span></div>`).join("");
    tipEl.innerHTML = `<div class="tt-row tt-cap mono">#${idx + 1}</div>${vals}`;
    tipEl.hidden = false;
    tipEl.style.left = (frac > 0.62 ? "" : "") + Math.min(frac * 100, 78) + "%";
    dots.forEach((d, li) => {
      d.hidden = false;
      d.style.left = (idx / Math.max(1, termN - 1)) * 100 + "%";
      d.style.top = (115 - states[li].hist[idx] * 105) / 120 * 100 + "%";
    });
  });
  curveWrap.addEventListener("mouseleave", () => {
    crossEl.hidden = true;
    tipEl.hidden = true;
    dots.forEach((d) => { d.hidden = true; });
    states.forEach((st, li) => paintLine(li));
  });

  /* ---- controls (ipc paradigm) ---- */
  const playBtn = el.querySelector(".ipc-play");
  const stepBtn = el.querySelector(".ipc-step");
  const resetBtn = el.querySelector(".ipc-reset");
  const speedSel = el.querySelector(".ipc-speed");
  const termIn = el.querySelector(".ipc-term");
  const modeSel = el.querySelector(".ma-mode");
  let timer = null;
  let speed = "normal";

  function resetAll({ freshLog = true } = {}) {
    for (const r of rows) r.cellNodes = [];
    states = STRATS.map((s) => makeState(s.key));
    gen = makeGen();
    steps = 0;
    allocOps = 0;
    disp = STRATS.map(() => []);
    linePaths.forEach((p) => p.setAttribute("d", ""));
    dots.forEach((d) => { d.hidden = true; });
    crossEl.hidden = true;
    tipEl.hidden = true;
    buildCells();
    states.forEach((st, li) => paintRow(rows[li], st));
    curveWrap.classList.remove("draw");
    void curveWrap.offsetWidth;
    curveWrap.classList.add("draw");
    if (freshLog) { logs.length = 0; logEl.innerHTML = ""; }
  }

  playBtn.addEventListener("click", () => {
    if (timer) {
      clearInterval(timer); timer = null;
      playBtn.textContent = translate("开始");
      return;
    }
    playBtn.textContent = translate("暂停");
    timer = setInterval(() => {
      if (!el.isConnected) { clearInterval(timer); timer = null; return; }
      const reason = doStep();
      if (reason) {
        clearInterval(timer); timer = null;
        playBtn.textContent = translate("开始");
        pushLog(`<span class="mono">${esc(translate("已终止"))}</span> ${esc(reason)}`);
      }
    }, SPEEDS[speed]);
  });
  stepBtn.addEventListener("click", () => {
    if (!timer) {
      const reason = doStep();
      if (reason) pushLog(`<span class="mono">${esc(translate("已终止"))}</span> ${esc(reason)}`);
    }
  });
  resetBtn.addEventListener("click", () => {
    const was = !!timer;
    if (timer) { clearInterval(timer); timer = null; playBtn.textContent = translate("开始"); }
    resetAll();
    if (was) playBtn.click();
  });
  speedSel.addEventListener("change", () => {
    speed = speedSel.value;
    if (timer) { clearInterval(timer); timer = null; playBtn.click(); }
  });
  termIn.addEventListener("change", () => {
    termN = Math.max(10, Math.min(10000, Number(termIn.value) || 200));
    termIn.value = termN;
  });
  modeSel.addEventListener("change", () => {
    mode = modeSel.value;
    resetAll();
  });

  function applyParams() {
    totalPow = Number(el.querySelector('ui-slider[data-p="total"]').value);
    total = 1 << totalPow;
    cap = Number(el.querySelector('ui-slider[data-p="cap"]').value);
    el.querySelector("[data-total]").textContent = `${total} ${translate("单元")}`;
    el.querySelector("[data-total]").dataset.inspect = `n:${total}`;
    el.querySelector("[data-cap]").textContent = `${cap} ${translate("单元")}`;
    el.querySelector("[data-cap]").dataset.inspect = `n:${cap}`;
  }
  el.querySelectorAll(".ipc-param ui-slider").forEach((sl) => {
    sl.addEventListener("ui-change", () => { applyParams(); resetAll(); });
  });

  /* ---- mount ---- */
  wrapEl.style.display = "";
  applyParams();
  resetAll();
  assembleOnce(wrapEl, ":scope > .panel");
  pushLog(`<span class="mono">${esc(translate("页面就绪"))}</span>`);
}
