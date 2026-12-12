/* Page replacement algorithms (MOS 3.4): FIFO / second chance / clock / LRU /
 * aging / working set / WSClock / OPT compared in parallel on a shared string.
 *
 * Pure-frontend tick simulation (millisecond-level, no backend interaction) —
 * the whole page is marked amber (.sync-sec.sim and the "Simulation" badge).
 * One reference per tick feeds every enabled algorithm; each algorithm renders
 * its own frame grid and cumulative fault rate into a shared curve.
 * Controllability: frame count / string length / locality / τ (ui-slider),
 * single-step, termination conditions (end of string, step limit). Structural
 * params (frames, length) and the algorithm set take effect after reset.
 * Reference strings come from a locality generator or manual input.
 * A second section replays the classic Belady anomaly (FIFO at 3 vs 4 frames).
 */
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";
/* osu! RoundedSliderBar port (self-drawn shadow DOM): the feel of the parameter sliders */
import "../vendor/components/ui-slider/ui-slider.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;
  el.classList.add("sc-appear");
}

const SPEEDS = { slow: 520, normal: 280, fast: 130 };
const MANUAL_MAX = 200;

const minBy = (arr, fn) => arr.reduce((a, b) => (fn(b) < fn(a) ? b : a));
const maxBy = (arr, fn) => arr.reduce((a, b) => (fn(b) > fn(a) ? b : a));

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("页面置换")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("多种算法并行处理同一引用串，逐步对比缺页与命中"))}">?</span></h1>
      <p>${translate("一个模拟多种页面置换算法的界面。")}</p>
    </div>
    <section class="sync-sec sim open" id="pr-sec-lab">
      <div class="sync-sec-head" data-sec="lab">
        <span class="sync-chevron"></span>
        <h2>${translate("置换实验台")}</h2>
        <span class="sync-sec-hint">${translate("多种算法并行处理同一引用串，逐步对比缺页与命中")}</span>
        <span class="sync-scan-meta mono" id="pr-lab-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="pr-body" id="pr-lab"></div>
      </div></div>
    </section>
    <section class="sync-sec sim" id="pr-sec-belady">
      <div class="sync-sec-head" data-sec="belady">
        <span class="sync-chevron"></span>
        <h2>${translate("Belady 异常")}</h2>
        <span class="sync-sec-hint">${translate("经典引用串上，FIFO 的缺页数随页框增加反而上升")}</span>
        <span class="sync-scan-meta mono" id="pr-belady-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="pr-body" id="pr-belady"></div>
      </div></div>
    </section>`;

  /* ---- Accordion: exclusive — opening one section collapses the others;
          a collapsed section stops its sim (hidden sections don't advance) ---- */
  const sections = { lab: el.querySelector("#pr-sec-lab"), belady: el.querySelector("#pr-sec-belady") };
  function setSection(name, open) {
    for (const [key, sec] of Object.entries(sections)) {
      const target = key === name ? open : false;
      const wasOpen = sec.classList.contains("open");
      sec.classList.toggle("open", target);
      if (wasOpen !== target) {
        appear(sec.querySelector(".sync-sec-inner"));
        if (target) onFirstOpen(key);
        else sims[key]?.stop();
      }
    }
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  el.querySelectorAll(".sync-sec-head").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.parentElement;
      setSection(head.dataset.sec, !sec.classList.contains("open"));
    });
    head.querySelectorAll("button, input, select").forEach((ctl) => {
      ctl.addEventListener("click", (e) => e.stopPropagation());
    });
  });

  /* ---- Shared control bar (ipc paradigm, minus strategies): start/step/reset/speed/params/termination ---- */
  function controls(host, { params = [], terms = [] }) {
    host.innerHTML = `
      <div class="ipc-controls">
        <button type="button" class="as-btn ipc-play" data-tip="${translate("推进或暂停模拟")}">${translate("开始")}</button>
        <button type="button" class="as-btn ipc-step" data-tip="${translate("推进一步（暂停时可用）")}">${translate("单步")}</button>
        <button type="button" class="as-btn ipc-reset" data-tip="${translate("回到串首并清空各算法状态；页框数等结构性参数在复位时应用")}">${translate("复位")}</button>
        <select class="ipc-speed" title="${translate("每步间隔")}">
          <option value="slow">${translate("慢")}</option>
          <option value="normal" selected>${translate("中")}</option>
          <option value="fast">${translate("快")}</option>
        </select>
        ${terms.length ? `
        <span class="ipc-strat-label">${translate("终止条件")}</span>
        <select class="ipc-term" title="${translate("满足条件时停止推进")}">
          ${terms.map((t) => `<option value="${t.key}"${t.def ? " selected" : ""}>${t.label}</option>`).join("")}
        </select>
        <input type="number" class="ipc-term-n mono" value="200" min="1" max="100000"
               title="${translate("终止条件的数值")}">
        ` : ""}
      </div>
      ${params.length ? `
      <div class="ipc-params pr-params">
        <span class="ipc-strat-label">${translate("参数")}</span>
        ${params.map((p) => `
          <label class="ipc-param" title="${esc(p.tip ?? "")}">
            <span>${p.label}</span>
            <ui-slider data-p="${p.key}" min="${p.min}" max="${p.max}" value="${p.val}"></ui-slider>
            <b class="mono" data-inspect="n:${p.val}">${p.fmt ? p.fmt(p.val) : p.val}</b>
          </label>`).join("")}
      </div>` : ""}
      <div class="pr-stage-wrap"></div>`;

    const play = host.querySelector(".ipc-play");
    const termSel = host.querySelector(".ipc-term");
    const termN = host.querySelector(".ipc-term-n");
    if (termN && !terms.some((t) => t.needN)) termN.style.display = "none";
    let timer = null;
    let speed = "normal";
    let steps = 0;
    let onTick = () => {};
    let onReset = () => {};
    let metaEl = null;

    const api = {
      wrap: host.querySelector(".pr-stage-wrap"),
      running: false,
      param(key) {
        const slider = host.querySelector(`ui-slider[data-p="${key}"]`);
        return slider ? Number(slider.value) : null;
      },
      term() {
        return termSel ? { key: termSel.value, n: Number(termN?.value || 200) } : { key: "none", n: 0 };
      },
      setMetaEl(m) { metaEl = m; },
      meta(text) { if (metaEl) metaEl.textContent = text ?? ""; },
      start() {
        if (this.running) return;
        this.running = true;
        play.textContent = translate("暂停");
        timer = setInterval(() => {
          if (!host.isConnected) { this.stop(); return; }
          this.step();
        }, SPEEDS[speed]);
      },
      stop() {
        this.running = false;
        play.textContent = translate("开始");
        if (timer) { clearInterval(timer); timer = null; }
      },
      step() {
        const reason = onTick(++steps);
        if (reason) {
          this.stop();
          const r = translate("已终止，{r}（{n} 步）", { r: reason, n: steps });
          this.meta(r);
          steps = 0;
        }
      },
    };
    play.addEventListener("click", () => api.running ? api.stop() : api.start());
    host.querySelectorAll(".ipc-param ui-slider").forEach((sl) => {
      sl.addEventListener("ui-change", () => {
        const p = params.find((x) => x.key === sl.dataset.p);
        const b = sl.parentElement.querySelector("b");
        b.textContent = p.fmt ? p.fmt(Number(sl.value)) : sl.value;
        b.dataset.inspect = `n:${sl.value}`;
      });
    });
    host.querySelector(".ipc-step").addEventListener("click", () => {
      if (!api.running) api.step();
    });
    host.querySelector(".ipc-reset").addEventListener("click", () => {
      const was = api.running;
      api.stop();
      steps = 0;
      onReset();
      if (was) api.start();
    });
    host.querySelector(".ipc-speed").addEventListener("change", (e) => {
      speed = e.target.value;
      if (api.running) { api.stop(); api.start(); }
    });
    api.setHandlers = (t, r) => { onTick = t; onReset = r; };
    return api;
  }

  /* ================= Replacement algorithm mechanics ================= */

  /* Locality generator: keep a small working set, most references stay inside
     it, occasional jumps outside and slow drift of the working set itself. */
  function genString(len, locality) {
    const out = [];
    let ws = [0, 1, 2];
    for (let i = 0; i < len; i++) {
      if (Math.random() * 100 < locality) out.push(ws[Math.floor(Math.random() * ws.length)]);
      else out.push(Math.floor(Math.random() * 10));
      if (Math.random() < 0.12) ws[Math.floor(Math.random() * ws.length)] = Math.floor(Math.random() * 10);
    }
    return out;
  }

  function nextUse(page, now, refs) {
    for (let i = now + 1; i < refs.length; i++) if (refs[i] === page) return i - now;
    return Infinity;
  }

  function makeState(key, F) {
    return { key, F, frames: Array(F).fill(null), hand: 0, order: [],
             faults: 0, hits: 0, hist: [], lastEvict: -1, lastHit: -1, badge: "" };
  }

  /* WSClock sweep: skip R=1 (clearing it), evict on R=0 && age > τ; a full
     circle without a victim falls back to the oldest resident page. */
  function sweepWSClock(st, now, tau) {
    let idx = st.hand;
    for (let k = 0; k < st.F; k++) {
      const f = st.frames[idx];
      if (f.R) { f.R = false; idx = (idx + 1) % st.F; continue; }
      if (now - f.last > tau) return idx;
      idx = (idx + 1) % st.F;
    }
    return st.frames.indexOf(maxBy(st.frames, (f) => now - f.last));
  }

  /* Consume one reference. now is the index of this reference in the string. */
  function stepRun(st, ref, now, refs, tau) {
    st.lastEvict = st.lastHit = -1;
    st.badge = "";
    const idx = st.frames.findIndex((f) => f && f.page === ref);
    if (idx >= 0) {
      st.hits++;
      st.frames[idx].last = now;
      st.frames[idx].R = true;
      st.lastHit = idx;
      st.badge = "hit";
    } else {
      st.faults++;
      st.badge = "fault";
      const empty = st.frames.findIndex((f) => !f);
      let ev;
      if (empty >= 0) {
        ev = empty;
      } else {
        switch (st.key) {
          /* minBy/maxBy return the frame object — map back to the slot index */
          case "fifo": ev = st.frames.indexOf(minBy(st.frames, (f) => f.loaded)); break;
          case "lru": ev = st.frames.indexOf(minBy(st.frames, (f) => f.last)); break;
          case "opt": ev = st.frames.indexOf(maxBy(st.frames, (f) => nextUse(f.page, now, refs))); break;
          case "sc": {
            while (st.frames[st.order[0]].R) {
              st.frames[st.order[0]].R = false;
              st.order.push(st.order.shift());
            }
            ev = st.order[0];
            break;
          }
          case "clock": {
            while (st.frames[st.hand].R) {
              st.frames[st.hand].R = false;
              st.hand = (st.hand + 1) % st.F;
            }
            ev = st.hand;
            break;
          }
          case "aging": ev = st.frames.indexOf(minBy(st.frames, (f) => f.ctr)); break;
          case "ws": {
            const cand = st.frames
              .map((f, i) => ({ i, age: now - f.last }))
              .filter((x) => x.age > tau);
            const pool = cand.length ? cand : st.frames.map((f, i) => ({ i, age: now - f.last }));
            ev = maxBy(pool, (x) => x.age).i;
            break;
          }
          case "wsclock": ev = sweepWSClock(st, now, tau); break;
        }
      }
      st.lastEvict = ev;
      st.frames[ev] = { page: ref, loaded: now, last: now, R: true, ctr: 0 };
      if (st.key === "sc") st.order.push(ev);
      if (st.key === "clock" || st.key === "wsclock") st.hand = (ev + 1) % st.F;
    }
    /* Aging counters shift every reference, folding in this step's R bit */
    if (st.key === "aging") {
      for (const f of st.frames) {
        if (!f) continue;
        f.ctr = ((f.ctr >>> 1) | (f.R ? 0x8000 : 0)) & 0xffff;
        f.R = false;
      }
    }
    st.hist.push(st.faults);
  }

  function metric(st, f, now, refs) {
    switch (st.key) {
      case "fifo": return "";
      case "sc": case "clock": return f.R ? "R" : "";
      case "lru": case "ws": case "wsclock": return String(now - f.last);
      case "aging": return String(f.ctr);
      case "opt": {
        const d = nextUse(f.page, now, refs);
        return d === Infinity ? "∞" : String(d);
      }
    }
  }

  /* ================= Lab section ================= */

  const ALGOS = [
    { key: "fifo",    cls: "c0", label: translate("FIFO"),      tip: translate("换出最早装入的页"), on: true },
    { key: "sc",      cls: "c1", label: translate("第二次机会"), tip: translate("引用位为 1 的页获得豁免，清位后重新排队"), on: true },
    { key: "clock",   cls: "c2", label: translate("时钟"),      tip: translate("环形扫描引用位，遇 0 换出"), on: false },
    { key: "lru",     cls: "c3", label: translate("LRU"),       tip: translate("换出最久未引用的页"), on: true },
    { key: "aging",   cls: "c4", label: translate("老化计数"),  tip: translate("每步右移计数器并入引用位，换出计数最小者"), on: false },
    { key: "ws",      cls: "c5", label: translate("工作集"),    tip: translate("换出超过 τ 步未被引用的页"), on: false },
    { key: "wsclock", cls: "c6", label: translate("工作集时钟"), tip: translate("时钟扫描叠加 τ 窗口判断"), on: false },
    { key: "opt",     cls: "c7", label: translate("OPT"),       tip: translate("换出未来最久不再使用的页，作对照基线"), on: true },
  ];

  function mountLab() {
    const host = el.querySelector("#pr-lab");
    const meta = el.querySelector("#pr-lab-meta");
    let source = "gen";          // "gen" | "manual"
    let refs = [];
    let cursor = 0;
    let runs = [];
    let nodes = [];              // per-run { row, cells, badge, faultsEl, rateEl }

    const ctl = controls(host, {
      params: [
        { key: "frames", label: translate("页框数"), min: 3, max: 8, val: 4, tip: translate("复位后生效") },
        { key: "len", label: translate("串长"), min: 16, max: 120, val: 40, tip: translate("复位后生效") },
        { key: "loc", label: translate("局部性"), min: 10, max: 90, val: 60, fmt: (v) => v + "%", tip: translate("引用落在当前工作集内的概率") },
        { key: "tau", label: translate("窗口 τ"), min: 2, max: 20, val: 6, tip: translate("超过 τ 步未被引用的页可被换出") },
      ],
      terms: [
        { key: "end", label: translate("串结束时"), def: true },
        { key: "steps", label: translate("步数达到上限"), needN: true },
      ],
    });
    ctl.setMetaEl(meta);

    /* Algorithm toggles (multi-select) + reference string row */
    const algoRow = document.createElement("div");
    algoRow.className = "ipc-params";
    algoRow.innerHTML = `
      <span class="ipc-strat-label">${translate("算法")}</span>
      <div class="pr-algos">${ALGOS.map((a) => `
        <button type="button" class="ipc-strat pr-algo${a.on ? " on" : ""}" data-k="${a.key}"
                data-tip="${esc(a.tip)}">${a.label}</button>`).join("")}
      </div>`;
    const stringRow = document.createElement("div");
    stringRow.className = "ipc-params";
    stringRow.innerHTML = `
      <span class="ipc-strat-label">${translate("引用串")}</span>
      <div class="pr-strip"></div>
      <input type="text" class="pr-manual mono" spellcheck="false"
             placeholder="${translate("页号以空格分隔")}" title="${translate("应用手输的引用串并复位")}">
      <button type="button" class="as-btn pr-apply" data-tip="${translate("应用手输的引用串并复位")}">${translate("应用")}</button>
      <button type="button" class="as-btn pr-regen" data-tip="${translate("按当前参数重新生成引用串并复位")}">${translate("重新生成")}</button>`;
    ctl.wrap.before(algoRow, stringRow);

    algoRow.querySelectorAll(".pr-algo").forEach((b) => {
      b.addEventListener("click", () => {
        const def = ALGOS.find((a) => a.key === b.dataset.k);
        def.on = !def.on;
        b.classList.toggle("on", def.on);
        const was = ctl.running;
        ctl.stop();
        rebuild();
        if (was) ctl.start();
      });
    });
    stringRow.querySelector(".pr-apply").addEventListener("click", () => {
      const parsed = stringRow.querySelector(".pr-manual").value
        .split(/[\s,]+/).map((x) => Number(x))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 99)
        .slice(0, MANUAL_MAX);
      if (!parsed.length) return;
      source = "manual";
      refs = parsed;
      const was = ctl.running;
      ctl.stop();
      rebuild();
      if (was) ctl.start();
    });
    stringRow.querySelector(".pr-regen").addEventListener("click", () => {
      source = "gen";
      const was = ctl.running;
      ctl.stop();
      reset();
      if (was) ctl.start();
    });

    ctl.wrap.innerHTML = `
      <div class="pr-stage">
        <div class="pr-curve-wrap">
          <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
            <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
            <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
            <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
            ${ALGOS.map((a) => `
              <path class="pr-area ${a.cls}" d="" pathLength="1"></path>
              <path class="pr-line ${a.cls}" d="" pathLength="1"></path>`).join("")}
          </svg>
          <div class="pr-cross" hidden></div>
          ${ALGOS.map((a) => `<div class="pr-dot ${a.cls}" hidden></div>`).join("")}
          <span class="pr-axis" style="top: 8.3%">100%</span>
          <span class="pr-axis" style="top: 52.1%">50%</span>
          <span class="pr-axis" style="top: 95.8%">0%</span>
          <div class="pr-curve-tip" hidden></div>
        </div>
        <div class="pr-rows"></div>
      </div>`;
    const rowsEl = ctl.wrap.querySelector(".pr-rows");
    const curveWrap = ctl.wrap.querySelector(".pr-curve-wrap");
    const linePaths = [...ctl.wrap.querySelectorAll(".pr-line")];
    const areaPaths = [...ctl.wrap.querySelectorAll(".pr-area")];
    const dots = [...ctl.wrap.querySelectorAll(".pr-dot")];
    const crossEl = ctl.wrap.querySelector(".pr-cross");
    const tipEl = ctl.wrap.querySelector(".pr-curve-tip");
    const stripEl = stringRow.querySelector(".pr-strip");

    /* ---- Curve: Catmull-Rom smoothing + rAF tween toward the latest rates ---- */
    let disp = ALGOS.map(() => []);        // displayed [x, y] points per algorithm
    let lineAnims = ALGOS.map(() => null); // { from: y[], target, t0 } while tweening
    let rafId = 0;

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
      if (close) d += `L${pts[pts.length - 1][0].toFixed(2)},120L${pts[0][0].toFixed(2)},120Z`;
      return d;
    }

    function paintLine(li) {
      const pts = disp[li];
      linePaths[li].setAttribute("d", smoothPath(pts, false));
      areaPaths[li].setAttribute("d", smoothPath(pts, true));
      const dot = dots[li];
      const last = pts[pts.length - 1];
      if (last) {
        dot.hidden = false;
        dot.style.left = (last[0] / 600) * 100 + "%";
        dot.style.top = (last[1] / 120) * 100 + "%";
      } else {
        dot.hidden = true;
      }
    }

    function tickLines() {
      rafId = 0;
      const scale = Math.max(Number(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale")) || 1, 0.001);
      const now = performance.now();
      let active = false;
      lineAnims.forEach((a, li) => {
        if (!a) return;
        const p = Math.min(1, (now - a.t0) / (280 * scale));
        const e = 1 - Math.pow(1 - p, 3);
        disp[li] = a.target.map((pt, i) => [pt[0], a.from[i] + (pt[1] - a.from[i]) * e]);
        paintLine(li);
        if (p < 1) active = true;
        else lineAnims[li] = null;
      });
      if (active) rafId = requestAnimationFrame(tickLines);
    }

    function setLineTarget(li, target) {
      if (!target.length) { disp[li] = []; lineAnims[li] = null; paintLine(li); return; }
      if (!disp[li].length) { disp[li] = target; paintLine(li); return; }   // fresh line: CSS draw-in handles the entrance
      const from = target.map((_, i) =>
        disp[li][i] ? disp[li][i][1] : disp[li][disp[li].length - 1][1]);
      lineAnims[li] = { from, target, t0: performance.now() };
      if (!rafId) rafId = requestAnimationFrame(tickLines);
    }

    function buildRows() {
      rowsEl.innerHTML = runs.map((r) => `
        <div class="pr-row ${r.def.cls}">
          <span class="pr-algo-name">${r.def.label}</span>
          <div class="pr-cells">${r.state.frames.map(() => `
            <div class="pr-cell empty"><span class="pr-pg">—</span><span class="pr-m"></span></div>`).join("")}
          </div>
          <span class="pr-badge"></span>
          <span class="pr-stats"><i>${translate("缺页")}</i><b class="mono">0</b><i>${translate("缺页率")}</i><b class="mono">0%</b></span>
        </div>`).join("");
      nodes = runs.map((r) => {
        const row = [...rowsEl.children][runs.indexOf(r)];
        row.addEventListener("mouseenter", () => hoverLine(r.def.cls));
        row.addEventListener("mouseleave", () => hoverLine(null));
        return {
          row,
          cells: [...row.querySelectorAll(".pr-cell")],
          badge: row.querySelector(".pr-badge"),
          faultsEl: row.querySelectorAll(".pr-stats b")[0],
          rateEl: row.querySelectorAll(".pr-stats b")[1],
        };
      });
    }

    /* Row hover: dim every other algorithm's line/area/dot */
    function hoverLine(cls) {
      linePaths.forEach((p) => p.classList.toggle("dim", !!cls && !p.classList.contains(cls)));
      areaPaths.forEach((p) => p.classList.toggle("dim", !!cls && !p.classList.contains(cls)));
      dots.forEach((p) => p.classList.toggle("dim", !!cls && !p.classList.contains(cls)));
    }

    function buildStrip() {
      const strip = stringRow.querySelector(".pr-strip");
      strip.replaceChildren(...refs.map((p) => {
        const c = document.createElement("span");
        c.className = "pr-chip mono";
        c.textContent = p;
        return c;
      }));
    }

    function rebuild() {
      const F = ctl.param("frames") || 4;
      runs = ALGOS.filter((a) => a.on).map((a) => ({ def: a, state: makeState(a.key, F) }));
      cursor = 0;
      buildRows();
      buildStrip();
      disp = ALGOS.map(() => []);
      lineAnims = ALGOS.map(() => null);
      linePaths.forEach((p) => p.setAttribute("d", ""));
      areaPaths.forEach((p) => p.setAttribute("d", ""));
      dots.forEach((d) => { d.hidden = true; });
      curveWrap.classList.remove("draw");
      void curveWrap.offsetWidth;
      curveWrap.classList.add("draw");   // fresh draw-in for every line
      [...stringRow.querySelector(".pr-strip").children].forEach((c) => c.classList.remove("cur"));
      render();
    }

    function reset() {
      if (source === "gen") refs = genString(ctl.param("len") || 40, ctl.param("loc") || 60);
      rebuild();
      ctl.meta("");
    }

    function tick(stepNo) {
      if (cursor >= refs.length) return translate("串已走完");
      const ref = refs[cursor];
      for (const r of runs) stepRun(r.state, ref, cursor, refs, ctl.param("tau") || 6);
      cursor++;
      render();
      const t = ctl.term();
      if (t.key === "end" && cursor >= refs.length) return translate("串已走完");
      if (t.key === "steps" && stepNo >= t.n) return translate("达到步数上限");
      return null;
    }

    function render() {
      const now = Math.max(0, cursor - 1);
      const consumed = Math.min(cursor, refs.length);
      [...stringRow.querySelector(".pr-strip").children].forEach((c, i) => {
        c.classList.toggle("cur", i === cursor - 1);
        c.classList.toggle("past", i < cursor);
      });
      runs.forEach((r, ri) => {
        const st = r.state, node = nodes[ri];
        st.frames.forEach((f, i) => {
          const c = node.cells[i];
          c.className = "pr-cell" + (f ? "" : " empty");
          if (f && i === st.lastEvict && st.badge === "fault") c.classList.add("in");
          if (f && i === st.lastHit && st.badge === "hit") c.classList.add("hitcell");
          if (f && (st.key === "clock" || st.key === "wsclock") && i === st.hand) c.classList.add("hand");
          c.querySelector(".pr-pg").textContent = f ? f.page : "—";
          c.querySelector(".pr-m").textContent = f ? metric(st, f, now, refs) : "";
        });
        node.badge.className = "pr-badge" + (st.badge ? " " + st.badge : "");
        node.badge.textContent = st.badge === "fault" ? translate("缺页") : st.badge === "hit" ? translate("命中") : "";
        node.faultsEl.textContent = String(st.faults);
        node.faultsEl.dataset.inspect = `n:${st.faults}`;
        node.rateEl.textContent = Math.round((st.faults / Math.max(1, consumed)) * 100) + "%";
        node.rateEl.dataset.inspect = `n:${Math.round((st.faults / Math.max(1, consumed)) * 100)}`;
        setLineTarget(ALGOS.indexOf(r.def), st.hist.map((f, i) => [
          ((i + 1) / refs.length) * 600,
          115 - (f / (i + 1)) * 105,
        ]));
      });
      ctl.meta(consumed === 0 ? "" : `${consumed} / ${refs.length}`);
    }

    /* ---- Curve hover: crosshair + per-algorithm rate bubble + strip linkage ---- */
    curveWrap.addEventListener("mousemove", (e) => {
      const consumed = Math.min(cursor, refs.length);
      if (!consumed) return;
      const rect = curveWrap.getBoundingClientRect();
      const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const idx = Math.max(1, Math.min(consumed, Math.round(frac * consumed)));
      const xPct = (idx / refs.length) * 100;
      crossEl.hidden = false;
      crossEl.style.left = xPct + "%";
      tipEl.hidden = false;
      tipEl.innerHTML = `<div class="tt-row tt-cap mono">${idx} / ${refs.length}</div>`
        + runs.map((r) => {
          const rate = r.state.hist[idx - 1] / idx;
          return `<div class="tt-row"><span class="tt-dot ${r.def.cls}"></span>`
            + `<span class="tt-name">${r.def.label}</span>`
            + `<span class="tt-val">${Math.round(rate * 100)}%</span></div>`;
        }).join("");
      const px = (xPct / 100) * rect.width;
      if (px > rect.width * 0.62) {
        tipEl.style.left = "auto";
        tipEl.style.right = (rect.width - px + 10) + "px";
      } else {
        tipEl.style.right = "auto";
        tipEl.style.left = (px + 10) + "px";
      }
      [...stripEl.children].forEach((c, i) => c.classList.toggle("lit", i === idx - 1));
    });
    curveWrap.addEventListener("mouseleave", () => {
      crossEl.hidden = true;
      tipEl.hidden = true;
      [...stripEl.children].forEach((c) => c.classList.remove("lit"));
    });

    ctl.setHandlers(tick, reset);
    reset();
    return ctl;
  }

  /* ================= Belady anomaly section ================= */

  const BELADY_STRING = [1, 2, 3, 4, 1, 2, 5, 1, 2, 3, 4, 5];

  function mountBelady() {
    const host = el.querySelector("#pr-belady");
    const meta = el.querySelector("#pr-belady-meta");
    let cursor = 0;
    let done = false;
    const runs = [
      { def: { key: "fifo", cls: "c0", label: "FIFO ×3" }, state: makeState("fifo", 3) },
      { def: { key: "fifo", cls: "c1", label: "FIFO ×4" }, state: makeState("fifo", 4) },
    ];

    const ctl = controls(host, {
      terms: [
        { key: "end", label: translate("串结束时"), def: true },
        { key: "steps", label: translate("步数达到上限"), needN: true },
      ],
    });
    ctl.setMetaEl(meta);

    ctl.wrap.innerHTML = `
      <div class="pr-stage">
        <div class="pr-strip pr-strip-fixed mono"></div>
        <div class="pr-verdict" hidden></div>
        <div class="pr-rows"></div>
      </div>`;
    const rowsEl = ctl.wrap.querySelector(".pr-rows");
    const verdict = ctl.wrap.querySelector(".pr-verdict");

    function buildRows() {
      rowsEl.innerHTML = runs.map((r) => `
        <div class="pr-row">
          <span class="pr-algo-name"></span>
          <div class="pr-cells">${r.state.frames.map(() => `
            <div class="pr-cell empty"><span class="pr-pg">—</span><span class="pr-m"></span></div>`).join("")}
          </div>
          <span class="pr-badge"></span>
          <span class="pr-stats"><i>${translate("缺页")}</i><b class="mono">0</b><i>${translate("缺页率")}</i><b class="mono">0%</b></span>
        </div>`).join("");
    }
    buildRows();
    const nodes = runs.map((r, ri) => {
      const row = rowsEl.children[ri];
      row.querySelector(".pr-algo-name").textContent = r.def.label;
      return {
        row,
        cells: [...row.querySelectorAll(".pr-cell")],
        badge: row.querySelector(".pr-badge"),
        faultsEl: row.querySelectorAll(".pr-stats b")[0],
        rateEl: row.querySelectorAll(".pr-stats b")[1],
      };
    });
    const stripEl = ctl.wrap.querySelector(".pr-strip-fixed");
    stripEl.replaceChildren(...BELADY_STRING.map((p) => {
      const c = document.createElement("span");
      c.className = "pr-chip mono";
      c.textContent = p;
      return c;
    }));

    function reset() {
      runs[0].state = makeState("fifo", 3);
      runs[1].state = makeState("fifo", 4);
      cursor = 0;
      done = false;
      verdict.hidden = true;
      ctl.meta("");
      render();
    }

    function tick(stepNo) {
      if (cursor >= BELADY_STRING.length) return translate("串已走完");
      for (const r of runs) stepRun(r.state, BELADY_STRING[cursor], cursor, BELADY_STRING, 6);
      cursor++;
      render();
      if (cursor >= BELADY_STRING.length) finish();
      const t = ctl.term();
      if (t.key === "end" && cursor >= BELADY_STRING.length) return translate("串已走完");
      if (t.key === "steps" && stepNo >= t.n) return translate("达到步数上限");
      return null;
    }

    function finish() {
      const [a, b] = runs.map((r) => r.state.faults);
      verdict.hidden = false;
      verdict.innerHTML = `
        <span>${translate("页框 3 缺页 {a} 次，页框 4 缺页 {b} 次", { a, b })}</span>
        <b>${translate(b > a ? "页框更多，缺页反而更多" : "页框更多，缺页未上升")}</b>`;
      appear(verdict);
    }

    function render() {
      const now = Math.max(0, cursor - 1);
      [...stripEl.children].forEach((c, i) => {
        c.classList.toggle("cur", i === cursor - 1);
        c.classList.toggle("past", i < cursor);
      });
      runs.forEach((r, ri) => {
        const st = r.state, node = nodes[ri];
        st.frames.forEach((f, i) => {
          const c = node.cells[i];
          c.className = "pr-cell" + (f ? "" : " empty");
          if (f && i === st.lastEvict && st.badge === "fault") c.classList.add("in");
          if (f && i === st.lastHit && st.badge === "hit") c.classList.add("hitcell");
          c.querySelector(".pr-pg").textContent = f ? f.page : "—";
          c.querySelector(".pr-m").textContent = f ? metric(st, f, now, BELADY_STRING) : "";
        });
        node.badge.className = "pr-badge" + (st.badge ? " " + st.badge : "");
        node.badge.textContent = st.badge === "fault" ? translate("缺页") : st.badge === "hit" ? translate("命中") : "";
        node.faultsEl.textContent = String(st.faults);
        node.faultsEl.dataset.inspect = `n:${st.faults}`;
        node.rateEl.textContent = Math.round((st.faults / Math.max(1, Math.min(cursor, BELADY_STRING.length))) * 100) + "%";
        node.rateEl.dataset.inspect = `n:${Math.round((st.faults / Math.max(1, Math.min(cursor, BELADY_STRING.length))) * 100)}`;
      });
      ctl.meta(cursor === 0 ? "" : `${cursor} / ${BELADY_STRING.length}`);
    }

    ctl.setHandlers(tick, reset);
    reset();
    return ctl;
  }

  /* ---- Auto-advance on first expansion (paused by default; explicit start remains available anytime) ---- */
  const sims = { lab: mountLab(), belady: mountBelady() };
  function onFirstOpen(name) {
    sims[name]?.start();
  }
  sims.lab.start();   // the first-screen section auto-advances

  assembleOnce(sections.lab, ":scope > *");
}
