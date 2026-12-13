/* armsched — disk-arm scheduling + I/O method cost models (MOS 5.4.3 + 5.2.2-5.2.4).
 *
 * Pure-frontend simulation (amber sim page, no backend interaction).
 * Zone 1 arm scheduling: one shared request queue (fixed seed per request
 * pattern, so every run of a pattern reproduces the same workload) served
 * simultaneously by five algorithms on identical pending copies — FCFS,
 * SSTF, SCAN, C-SCAN, LOOK — as parallel lane walks with incremental DOM
 * updates (fixed lane nodes, head pin moves via CSS transition; the fatsim
 * lesson: never rebuild the lane DOM per tick or the transitions die).
 * Hot-zone mode + continuous injection keeps feeding requests near the hot
 * band while one far-edge request waits, making SSTF starvation countable
 * (the wait column per algorithm is the exploratory hook).
 * Zone 2 I/O method cost model: programmed I/O (polling) / interrupt-driven
 * / DMA CPU-occupancy against transfer size, log-log chart with the
 * crossover points marked and a readout at the cursor size.
 * Compute discipline: paused by default, started explicitly; the sim stops
 * when its section collapses (hidden sections don't advance).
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

/* deterministic PRNG — fixed seed per request pattern keeps runs comparable */
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MODE_SEEDS = { seq: 0x11d2, rand: 0x2e4c, hot: 0x3a7f, ends: 0x4c19 };
const INJECT_SEED = 0x5e3a;

const MODES = [
  { key: "seq", label: "顺序突发", tip: "几段连续爬升的柱面段，模拟顺序读写的到达模式" },
  { key: "rand", label: "随机", tip: "全盘均匀分布的请求" },
  { key: "hot", label: "热区集中", tip: "多数请求落在盘中部热区，另有一个远端请求作为饥饿探针" },
  { key: "ends", label: "两端夹击", tip: "多数请求集中在盘两端，磁头必须反复横穿" },
];

const ALGOS = [
  { key: "fcfs", label: "FCFS", tip: "先来先服务，按到达顺序走" },
  { key: "sstf", label: "SSTF", tip: "每步选距磁头最近的请求，远端请求可能长期等待" },
  { key: "scan", label: "SCAN", tip: "电梯算法，扫到盘端才折返" },
  { key: "cscan", label: "C-SCAN", tip: "单向扫掠，到端后回到另一端，始终朝一个方向服务" },
  { key: "look", label: "LOOK", tip: "类 SCAN，但走到最远请求即折返，不去盘端" },
];

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("磁盘臂调度")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("区一把同一请求队列交给五种调度算法并行服务，对比总寻道与等待；区二按参数画出三种 I/O 方式的 CPU 占用曲线与交叉点，数值为模型推演不代表真实系统。"))}">?</span></h1>
      <p>${translate("五种磁盘臂调度算法并行走表，与三种 I/O 方式的成本模型对照。")}</p>
    </div>
    <section class="sync-sec sim open" data-size="lg" data-sec="arm" id="ar-sec-arm">
      <div class="sync-sec-head" data-sec="arm">
        <span class="sync-chevron"></span>
        <h2>${translate("臂调度")}</h2>
        <span class="sync-sec-hint">${translate("同一请求队列，五种算法并行服务")}</span>
        <span class="sync-scan-meta mono" id="ar-arm-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div id="ar-arm"></div>
      </div></div>
    </section>
    <section class="sync-sec sim" data-size="sm" data-sec="io" id="ar-sec-io">
      <div class="sync-sec-head" data-sec="io">
        <span class="sync-chevron"></span>
        <h2>${translate("I/O 方式对照")}</h2>
        <span class="sync-sec-hint">${translate("轮询、中断、DMA 的 CPU 占用模型")}</span>
        <span class="sync-scan-meta mono" id="ar-io-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div id="ar-io"></div>
      </div></div>
    </section>`;

  /* ---- smart accordion (fatsim rules): lg open collapses everything into
          the merge bar; a sm section opening collapses the lg one ---- */
  const sections = {};
  el.querySelectorAll(".sync-sec[data-sec]").forEach((sec) => { sections[sec.dataset.sec] = sec; });
  const armSec = sections.arm;

  function registerSection(sec) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) {
          if (s === sec) continue;
          if (sec.dataset.size === "lg" || s.dataset.size === "lg") s.classList.remove("open");
        }
      }
      sec.classList.toggle("open", !wasOpen);
      applyAccordion();
      if (sec === armSec && !sec.classList.contains("open")) armCtl?.stop();
      appear(sec.querySelector(".sync-sec-inner"));
    });
  }

  function applyAccordion() {
    el.querySelector(".ft-collapse-bar")?.remove();
    for (const s of Object.values(sections)) s.style.display = "";
    const anyLgOpen = Object.values(sections).some((s) => s.dataset.size === "lg" && s.classList.contains("open"));
    if (!anyLgOpen) return;
    const closed = Object.values(sections).filter((s) => !s.classList.contains("open"));
    for (const s of closed) s.style.display = "none";
    const bar = document.createElement("div");
    bar.className = "ft-collapse-bar";
    bar.innerHTML = `<span class="ft-cb-label">${esc(translate("收起分区"))}</span>` +
      closed.map((s) => `<button type="button" data-open="${s.dataset.sec}">${esc(s.querySelector("h2").textContent)}</button>`).join("");
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-open]");
      if (!b) return;
      for (const s of Object.values(sections)) s.classList.remove("open");
      sections[b.dataset.open].classList.add("open");
      applyAccordion();
      appear(sections[b.dataset.open].querySelector(".sync-sec-inner"));
    });
    el.querySelector(".page-head").after(bar);
  }

  /* ================================================================ zone 1 */
  let armCtl = null;

  for (const s of Object.values(sections)) registerSection(s);

  function mountArm() {
    const host = el.querySelector("#ar-arm");
    const meta = el.querySelector("#ar-arm-meta");
    let mode = "seq";
    let inject = false;
    let dirStart = 1;
    let queue = [];        // workload: [{cyl, arrived, far}] — one shared workload
    let lanes = [];        // per-algorithm run state over identical pending copies
    let laneNodes = [];    // per-lane { dotsEl, pin, seekEl }
    let tableCells = [];   // per-lane { seek, avg, wait }
    let chipsEl = null;
    let step = 0;
    let done = false;

    const ctl = (armCtl = {
      running: false,
      timer: null,
      speed: "normal",
      playEl: null,
      start() {
        if (this.running || done) return;
        this.running = true;
        this.playEl.textContent = translate("暂停");
        this.timer = setInterval(() => {
          if (!host.isConnected || !armSec.classList.contains("open")) { this.stop(); return; }
          tick();
        }, SPEEDS[this.speed]);
      },
      stop() {
        this.running = false;
        if (this.playEl) this.playEl.textContent = translate("开始");
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
      },
    });

    /* ---- controls ---- */
    const head = document.createElement("div");
    head.className = "ipc-controls";
    head.innerHTML = `
      <button type="button" class="as-btn ar-play" data-tip="${esc(translate("推进或暂停模拟"))}">${translate("开始")}</button>
      <button type="button" class="as-btn ar-step" data-tip="${esc(translate("推进一步（暂停时可用）"))}">${translate("单步")}</button>
      <button type="button" class="as-btn ar-reset" data-tip="${esc(translate("回到初始状态；模式、柱面数、队列长度、方向、起始柱面与注入在复位时应用"))}">${translate("复位")}</button>
      <select class="ipc-speed" title="${translate("每步间隔")}">
        <option value="slow">${translate("慢")}</option>
        <option value="normal" selected>${translate("中")}</option>
        <option value="fast">${translate("快")}</option>
      </select>
      <span class="ipc-strat-label">${translate("请求模式")}</span>
      <div class="ipc-strategies">${MODES.map((m) => `
        <button type="button" class="ipc-strat${m.key === mode ? " on" : ""}" data-m="${m.key}"
                data-tip="${esc(translate(m.tip))}">${translate(m.label)}</button>`).join("")}
      </div>
      <span class="ipc-strat-label">${translate("初始方向")}</span>
      <div class="ipc-strategies">
        <button type="button" class="ipc-strat on" data-d="1">${translate("向高位")}</button>
        <button type="button" class="ipc-strat" data-d="-1">${translate("向低位")}</button>
      </div>
      <button type="button" class="ipc-strat ar-inject" data-inject="1" data-tip="${esc(translate("热区集中模式下持续注入热区请求，观察远端请求在 SSTF 下的等待计数"))}">${translate("持续注入")}</button>`;
    const params = document.createElement("div");
    params.className = "ipc-params";
    params.innerHTML = `
      <span class="ipc-strat-label">${translate("参数")}</span>
      <label class="ipc-param" title="${esc(translate("盘面柱面总数，复位后生效"))}">
        <span>${translate("柱面数")}</span>
        <ui-slider data-p="cyl" min="5" max="9" value="7"></ui-slider>
        <b class="mono" data-inspect="n:128">128</b>
      </label>
      <label class="ipc-param" title="${esc(translate("初始请求队列长度，复位后生效"))}">
        <span>${translate("队列长度")}</span>
        <ui-slider data-p="len" min="8" max="28" value="16"></ui-slider>
        <b class="mono" data-inspect="n:16">16</b>
      </label>
      <label class="ipc-param" title="${esc(translate("磁头起始柱面占全盘比例，复位后生效"))}">
        <span>${translate("起始柱面")}</span>
        <ui-slider data-p="start" min="0" max="100" value="50"></ui-slider>
        <b class="mono" data-inspect="n:50%">50%</b>
      </label>`;
    const stage = document.createElement("div");
    stage.className = "ar-stage";
    stage.innerHTML = `
      <div class="ar-queue-line"><span class="ipc-strat-label">${translate("请求队列")}</span><div class="ar-chips"></div></div>
      <div class="ar-lanes"></div>
      <div class="ar-table"></div>`;
    host.append(head, params, stage);
    ctl.playEl = head.querySelector(".ar-play");
    chipsEl = stage.querySelector(".ar-chips");
    const lanesEl = stage.querySelector(".ar-lanes");
    const tableEl = stage.querySelector(".ar-table");

    const sliderVal = (key) => Number(params.querySelector(`ui-slider[data-p="${key}"]`).value);
    const cylParam = () => 1 << sliderVal("cyl");
    const lenParam = () => sliderVal("len");
    const startParam = () => sliderVal("start") / 100;

    params.querySelectorAll(".ipc-param ui-slider").forEach((sl) => {
      sl.addEventListener("ui-change", () => {
        const b = sl.parentElement.querySelector("b");
        const v = Number(sl.value);
        if (sl.dataset.p === "cyl") { b.textContent = 1 << v; b.dataset.inspect = `n:${1 << v}`; }
        else if (sl.dataset.p === "start") { b.textContent = v + "%"; b.dataset.inspect = `n:${v}%`; }
        else { b.textContent = v; b.dataset.inspect = `n:${v}`; }
      });
    });

    head.querySelectorAll("[data-m], [data-d]").forEach((b) => {
      b.addEventListener("click", () => {
        b.parentElement.querySelectorAll(".ipc-strat").forEach((x) => x.classList.toggle("on", x === b));
        if (b.dataset.m) mode = b.dataset.m; else dirStart = Number(b.dataset.d);
        const was = ctl.running;
        ctl.stop();
        reset();
        if (was) ctl.start();
      });
    });
    head.querySelector(".ar-inject").addEventListener("click", (e) => {
      inject = !inject;
      e.target.classList.toggle("on", inject);
      const was = ctl.running;
      ctl.stop();
      reset();
      if (was) ctl.start();
    });
    head.querySelector(".ar-play").addEventListener("click", () => ctl.running ? ctl.stop() : ctl.start());
    head.querySelector(".ar-step").addEventListener("click", () => { if (!ctl.running && !done) tick(); });
    head.querySelector(".ar-reset").addEventListener("click", () => { ctl.stop(); reset(); });
    head.querySelector(".ipc-speed").addEventListener("change", (e) => {
      ctl.speed = e.target.value;
      if (ctl.running) { ctl.stop(); ctl.start(); }
    });

    /* ---- workload generation (fixed seed per pattern) ---- */
    function genQueue() {
      const max = cylParam();
      const len = lenParam();
      const rng = mulberry32(MODE_SEEDS[mode]);
      const out = [];
      if (mode === "seq") {
        const bursts = Math.max(2, Math.round(len / 6));
        for (let b = 0; b < bursts && out.length < len; b++) {
          const s = Math.floor(rng() * Math.max(1, max - 8));
          const n = Math.max(2, Math.round(len / bursts));
          for (let i = 0; i < n && out.length < len; i++) out.push(Math.min(max - 1, s + i));
        }
        while (out.length < len) out.push(Math.floor(rng() * max));   // top up short bursts
      } else if (mode === "hot") {
        const lo = Math.floor(max * 0.4), hi = Math.floor(max * 0.6);
        for (let i = 0; i < len - 1; i++) {
          out.push(rng() < 0.75 ? lo + Math.floor(rng() * (hi - lo + 1)) : Math.floor(rng() * max));
        }
      } else if (mode === "ends") {
        const edge = Math.max(2, Math.floor(max * 0.08));
        for (let i = 0; i < len; i++) {
          out.push(rng() < 0.65
            ? (rng() < 0.5 ? Math.floor(rng() * edge) : max - 1 - Math.floor(rng() * edge))
            : Math.floor(rng() * max));
        }
      } else {
        for (let i = 0; i < len; i++) out.push(Math.floor(rng() * max));
      }
      return out.map((c) => ({ cyl: c, arrived: 0, far: false }));
    }

    function buildLanes() {
      const max = cylParam();
      const startCyl = Math.max(0, Math.min(max - 1, Math.round(startParam() * (max - 1))));
      lanes = ALGOS.map((a) => ({
        algo: a.key,
        pending: queue.map((r) => ({ ...r })),
        head: startCyl,
        dir: dirStart,
        seek: 0,
        served: 0,
        maxWait: 0,
      }));
      lanesEl.innerHTML = ALGOS.map((a, i) => `
        <div class="ar-lane" data-i="${i}">
          <span class="ar-lane-name" title="${esc(translate(a.tip))}">${a.label}</span>
          <div class="ar-track">
            <div class="ar-track-line"></div>
            <div class="ar-dots"></div>
            <div class="ar-pin"></div>
          </div>
          <span class="ar-lane-seek mono" title="${translate("累计寻道柱面数")}"></span>
        </div>`).join("");
      laneNodes = [...lanesEl.querySelectorAll(".ar-lane")].map((row) => ({
        dotsEl: row.querySelector(".ar-dots"),
        pin: row.querySelector(".ar-pin"),
        seekEl: row.querySelector(".ar-lane-seek"),
      }));
      tableEl.innerHTML = `
        <div class="fa-thead ar-mono4 mono"><span>${translate("算法")}</span><span>${translate("总寻道")}</span><span>${translate("平均寻道")}</span><span>${translate("最久等待")}</span></div>` +
        ALGOS.map((a) => `
        <div class="fa-tr ar-mono4 mono">
          <span>${a.label}</span>
          <span data-c="seek"></span>
          <span data-c="avg"></span>
          <span data-c="wait"></span>
        </div>`).join("");
      tableCells = [...tableEl.querySelectorAll(".fa-tr")].map((row) => ({
        seek: row.querySelector('[data-c="seek"]'),
        avg: row.querySelector('[data-c="avg"]'),
        wait: row.querySelector('[data-c="wait"]'),
      }));
    }

    function buildChips() {
      chipsEl.replaceChildren();
      for (const r of queue) {
        const c = document.createElement("span");
        c.className = "ar-chip mono" + (r.far ? " far" : "");
        c.textContent = r.cyl;
        if (r.far) c.title = translate("远端请求（饥饿探针）");
        chipsEl.appendChild(c);
      }
    }

    function metaText(text) {
      meta.textContent = text;
    }

    const maxWaitOf = (lane) => {
      // longest wait so far, counting the oldest still-pending request live
      let w = lane.maxWait;
      for (const r of lane.pending) w = Math.max(w, step - r.arrived);
      return w;
    };

    function paintLane(i) {
      const lane = lanes[i];
      const n = laneNodes[i];
      const max = cylParam();
      n.pin.style.left = (lane.head / Math.max(1, max - 1)) * 100 + "%";
      n.seekEl.textContent = `${translate("寻道")} ${lane.seek} · ${lane.served}/${lane.pending.length + lane.served}`;
      const c = tableCells[i];
      c.seek.textContent = String(lane.seek);
      c.avg.textContent = lane.served ? (lane.seek / lane.served).toFixed(1) : "—";
      c.wait.textContent = String(maxWaitOf(lane));
    }

    function paintAll() {
      for (let i = 0; i < lanes.length; i++) paintLane(i);
    }

    /* ---- one algorithm step: pick the next move, serve or sweep ---- */
    function stepLane(lane) {
      const p = lane.pending;
      const max = cylParam();
      if (!p.length) return;
      let serveIdx = -1;
      let target = lane.head;
      if (lane.algo === "fcfs") {
        serveIdx = 0;
        target = p[0].cyl;
      } else if (lane.algo === "sstf") {
        let best = 0;
        for (let i = 1; i < p.length; i++) {
          if (Math.abs(p[i].cyl - lane.head) < Math.abs(p[best].cyl - lane.head)) best = i;
        }
        serveIdx = best;
        target = p[best].cyl;
      } else if (lane.algo === "scan" || lane.algo === "look") {
        const ahead = [];
        for (let i = 0; i < p.length; i++) if ((p[i].cyl - lane.head) * lane.dir >= 0) ahead.push(i);
        if (ahead.length) {
          ahead.sort((a, b) => Math.abs(p[a].cyl - lane.head) - Math.abs(p[b].cyl - lane.head));
          serveIdx = ahead[0];
          target = p[serveIdx].cyl;
        } else if (lane.algo === "look") {
          lane.dir = -lane.dir;
          return stepLane(lane);
        } else {
          const end = lane.dir > 0 ? max - 1 : 0;
          if (lane.head !== end) {
            lane.seek += Math.abs(end - lane.head);
            lane.head = end;
            return;   // sweep step without serving
          }
          lane.dir = -lane.dir;
          return stepLane(lane);
        }
      } else { // cscan — always serves sweeping up
        const above = [];
        for (let i = 0; i < p.length; i++) if (p[i].cyl > lane.head) above.push(i);
        if (above.length) {
          above.sort((a, b) => (p[a].cyl - lane.head) - (p[b].cyl - lane.head));
          serveIdx = above[0];
          target = p[serveIdx].cyl;
        } else {
          const end = max - 1;
          if (lane.head !== end) {
            lane.seek += Math.abs(end - lane.head);
            lane.head = end;
            return;
          }
          lane.seek += end;   // wrap jump back to cylinder 0
          lane.head = 0;
          return;
        }
      }
      const r = p[serveIdx];
      lane.seek += Math.abs(target - lane.head);
      lane.head = target;
      lane.served++;
      lane.maxWait = Math.max(lane.maxWait, step - r.arrived);
      p.splice(serveIdx, 1);
      const dot = document.createElement("span");
      dot.className = "ar-dot" + (r.far ? " far" : "");
      dot.style.left = (target / Math.max(1, max - 1)) * 100 + "%";
      laneNodes[ALGOS.findIndex((a) => a.key === lane.algo)].dotsEl.appendChild(dot);
    }

    function tick() {
      step++;
      // continuous injection in hot mode (same arrival for every lane);
      // one request per step matches the service rate, so SSTF/LOOK never
      // catch up and the far request starves
      if (inject && mode === "hot") {
        const max = cylParam();
        const rng = mulberry32(INJECT_SEED + step);
        if (queue.length < 80) {
          const lo = Math.floor(max * 0.4), hi = Math.floor(max * 0.6);
          const r = { cyl: lo + Math.floor(rng() * (hi - lo + 1)), arrived: step, far: false };
          queue.push(r);
          const c = document.createElement("span");
          c.className = "ar-chip mono row-in";
          c.textContent = r.cyl;
          chipsEl.appendChild(c);
          for (const lane of lanes) lane.pending.push({ ...r });
        }
      }
      for (const lane of lanes) stepLane(lane);
      paintAll();
      const allDone = lanes.every((l) => l.pending.length === 0);
      if (allDone) {
        done = true;
        ctl.stop();
        metaText(translate("全部请求已服务，{n} 步", { n: step }));
      } else if (step > 400) {
        done = true;
        ctl.stop();
        metaText(translate("已终止，步数达到上限（{n} 步）", { n: step }));
      } else {
        metaText(`${translate("第 {n} 步", { n: step })} · ${translate("未服务 {m}", { m: lanes.reduce((s, l) => s + l.pending.length, 0) })}`);
      }
    }

    function reset() {
      step = 0;
      done = false;
      queue = genQueue();
      if (inject && mode === "hot") {
        // starvation probe: one far-edge request joins at step 2
        queue.push({ cyl: Math.floor(cylParam() * 0.03), arrived: 2, far: true });
      }
      buildChips();
      buildLanes();
      paintAll();
      metaText(translate("就绪，{n} 个请求", { n: queue.length }));
    }

    reset();
  }

  mountArm();

  /* ================================================================ zone 2 */
  function mountIo() {    const host = el.querySelector("#ar-io");
    const meta = el.querySelector("#ar-io-meta");
    const params = document.createElement("div");
    params.className = "ipc-params";
    params.innerHTML = `
      <span class="ipc-strat-label">${translate("参数")}</span>
      <label class="ipc-param" title="${esc(translate("本次传输的数据量，图中游标位置"))}">
        <span>${translate("传输量")}</span>
        <ui-slider data-p="k" min="10" max="26" value="14"></ui-slider>
        <b class="mono" data-inspect="n:16KB">16 KB</b>
      </label>
      <label class="ipc-param" title="${esc(translate("设备数据速率"))}">
        <span>${translate("设备速率")}</span>
        <ui-slider data-p="d" min="1" max="10" value="4"></ui-slider>
        <b class="mono" data-inspect="n:4">4 MB/s</b>
      </label>
      <label class="ipc-param" title="${esc(translate("中断驱动下每块产生一次中断"))}">
        <span>${translate("块大小")}</span>
        <ui-slider data-p="b" min="1" max="8" value="4"></ui-slider>
        <b class="mono" data-inspect="n:4">4 KB</b>
      </label>
      <label class="ipc-param" title="${esc(translate("每次中断进入与退出内核的代价"))}">
        <span>${translate("中断开销")}</span>
        <ui-slider data-p="ci" min="1" max="40" value="10"></ui-slider>
        <b class="mono" data-inspect="n:10">10 µs</b>
      </label>
      <label class="ipc-param" title="${esc(translate("轮询期间 CPU 被占用的时间比例"))}">
        <span>${translate("轮询占用")}</span>
        <ui-slider data-p="pp" min="5" max="100" value="60"></ui-slider>
        <b class="mono" data-inspect="n:60%">60%</b>
      </label>
      <label class="ipc-param" title="${esc(translate("DMA 只在启动与完成时占用 CPU"))}">
        <span>${translate("DMA 启动开销")}</span>
        <ui-slider data-p="cd" min="10" max="500" value="100"></ui-slider>
        <b class="mono" data-inspect="n:100">100 µs</b>
      </label>`;

    const wrap = document.createElement("div");
    wrap.className = "ar-chart-wrap";
    // log-log plot: x = 1 KB .. 64 MB, y = 10 µs .. 10 s
    const W = 640, H = 240;
    const X0 = 10, X1 = W - 14, Y0 = 14, Y1 = H - 26;
    const KMIN = 1, KMAX = 65536;             // KB
    const YMIN = 10, YMAX = 1e7;              // µs
    const xOf = (kb) => X0 + (Math.log2(kb) - Math.log2(KMIN)) / (Math.log2(KMAX) - Math.log2(KMIN)) * (X1 - X0);
    const yOf = (us) => Y1 - (Math.log10(Math.max(YMIN, us)) - Math.log10(YMIN)) / (Math.log10(YMAX) - Math.log10(YMIN)) * (Y1 - Y0);
    wrap.innerHTML = `
      <svg class="ar-chart" viewBox="0 0 ${W} ${H}">
        <rect x="${X0}" y="${Y0}" width="${X1 - X0}" height="${Y1 - Y0}" class="ar-plot-bg"></rect>
        ${[1, 2, 3, 4, 5].map((i) => `<line x1="${X0}" y1="${(Y1 - i * (Y1 - Y0) / 6).toFixed(1)}" x2="${X1}" y2="${(Y1 - i * (Y1 - Y0) / 6).toFixed(1)}" class="ar-grid"></line>`).join("")}
        ${[10, 100, 1024, 4096, 16384, 65536].map((kb) => `<line x1="${xOf(kb).toFixed(1)}" y1="${Y0}" x2="${xOf(kb).toFixed(1)}" y2="${Y1}" class="ar-grid"></line>`).join("")}
        <line x1="${X0}" y1="${Y1}" x2="${X1}" y2="${Y1}" class="ar-axis"></line>
        <line x1="${X0}" y1="${Y0}" x2="${X0}" y2="${Y1}" class="ar-axis"></line>
        <path class="ar-line c-poll" d=""></path>
        <path class="ar-line c-int" d=""></path>
        <path class="ar-line c-dma" d=""></path>
        <line class="ar-cursor" y1="${Y0}" y2="${Y1}" x1="0" x2="0"></line>
        <circle class="ar-pt c-poll" r="3.5"></circle>
        <circle class="ar-pt c-int" r="3.5"></circle>
        <circle class="ar-pt c-dma" r="3.5"></circle>
        <g class="ar-xings"></g>
        <text x="${X1}" y="${H - 6}" class="ar-ax-label" text-anchor="end">64 MB</text>
        <text x="${X0}" y="${H - 6}" class="ar-ax-label">1 KB</text>
        <text x="${X0 + 6}" y="${Y0 + 12}" class="ar-ax-label">10 s</text>
        <text x="${X0 + 6}" y="${Y1 - 6}" class="ar-ax-label">10 µs</text>
      </svg>
      <div class="ar-legend">
        <span class="ar-lg c-poll">${translate("轮询")}</span>
        <span class="ar-lg c-int">${translate("中断驱动")}</span>
        <span class="ar-lg c-dma">DMA</span>
      </div>`;
    const table = document.createElement("div");
    table.className = "ar-io-table";
    table.innerHTML = `
      <div class="fa-thead ar-io4 mono"><span>${translate("方式")}</span><span>${translate("CPU 占用")}</span><span>${translate("中断次数")}</span><span>${translate("设备忙")}</span></div>
      <div class="fa-tr ar-io4 mono"><span>${translate("轮询")}</span><span data-m="poll"></span><span>—</span><span data-m="pollbusy"></span></div>
      <div class="fa-tr ar-io4 mono"><span>${translate("中断驱动")}</span><span data-m="int"></span><span data-m="intn"></span><span data-m="intbusy"></span></div>
      <div class="fa-tr ar-io4 mono"><span>DMA</span><span data-m="dma"></span><span data-m="dman"></span><span data-m="dmabusy"></span></div>`;
    host.append(params, wrap, table);

    const fmtKB = (kb) => kb >= 1024 ? (kb / 1024).toFixed(kb % 1024 ? 1 : 0) + " MB" : kb + " KB";
    const fmtUs = (us) => us >= 1e6 ? (us / 1e6).toFixed(2) + " s" : us >= 1000 ? (us / 1000).toFixed(1) + " ms" : Math.round(us) + " µs";

    /* cost models (µs of CPU occupancy for a K KB transfer)
     * poll: the CPU is tied up for the whole transfer at the occupancy ratio
     * interrupt: one interrupt per block, CPU pays the per-interrupt cost
     * DMA: setup cost plus one completion interrupt */
    const costs = () => {
      const k = 1 << sliderVal2(params, "k");
      const d = sliderVal2(params, "d");
      const b = sliderVal2(params, "b");
      const ci = sliderVal2(params, "ci");
      const pp = sliderVal2(params, "pp") / 100;
      const cd = sliderVal2(params, "cd");
      const busy = (kb) => kb * 1000 / d;                       // device time in µs
      return {
        k, d, b, ci, pp, cd,
        poll: (kb) => busy(kb) * pp,
        int: (kb) => (kb / b) * ci,
        dma: () => cd + ci,
        busy,
        intn: (kb) => Math.ceil(kb / b),
      };
    };

    function paint() {
      const c = costs();
      const pts = [];
      for (let i = 0; i <= 120; i++) pts.push(KMIN * Math.pow(KMAX / KMIN, i / 120));
      const path = (f) => pts.map((kb, i) => `${i ? "L" : "M"}${xOf(kb).toFixed(1)},${yOf(f(kb)).toFixed(1)}`).join(" ");
      wrap.querySelector(".c-poll.ar-line").setAttribute("d", path(c.poll));
      wrap.querySelector(".c-int.ar-line").setAttribute("d", path(c.int));
      wrap.querySelector(".c-dma.ar-line").setAttribute("d", path(c.dma));
      // cursor + points at the slider size
      const cur = wrap.querySelector(".ar-cursor");
      cur.setAttribute("x1", xOf(c.k).toFixed(1)); cur.setAttribute("x2", xOf(c.k).toFixed(1));
      for (const [m, f] of [["poll", c.poll], ["int", c.int], ["dma", c.dma]]) {
        const pt = wrap.querySelector(`.ar-pt.c-${m}`);
        pt.setAttribute("cx", xOf(c.k).toFixed(1));
        pt.setAttribute("cy", yOf(f(c.k)).toFixed(1));
      }
      // crossover markers (verticals where two methods cost the same)
      const xings = [];
      const kDI = c.b * (c.cd + c.ci) / c.ci;                   // DMA vs interrupt
      if (kDI > KMIN && kDI < KMAX) xings.push({ kb: kDI });
      const kDP = (c.cd + c.ci) / (1000 * c.pp / c.d);          // DMA vs polling
      if (kDP > KMIN && kDP < KMAX) xings.push({ kb: kDP });
      const g = wrap.querySelector(".ar-xings");
      g.innerHTML = xings.map((x) => `
        <line x1="${xOf(x.kb).toFixed(1)}" y1="${Y0}" x2="${xOf(x.kb).toFixed(1)}" y2="${Y1}" class="ar-xing"></line>
        <circle cx="${xOf(x.kb).toFixed(1)}" cy="${yOf(c.cd + c.ci).toFixed(1)}" r="3.5" class="ar-xing-pt"></circle>
        <text x="${xOf(x.kb).toFixed(1)}" y="${Y0 + 12}" class="ar-ax-label" text-anchor="middle">${fmtKB(Math.round(x.kb))}</text>`).join("");
      // readout table
      const set = (m, v) => table.querySelector(`[data-m="${m}"]`).textContent = v;
      set("poll", fmtUs(c.poll(c.k)));
      set("pollbusy", fmtUs(c.busy(c.k)));
      set("int", fmtUs(c.int(c.k)));
      set("intn", String(c.intn(c.k)));
      set("intbusy", fmtUs(c.busy(c.k)));
      set("dma", fmtUs(c.dma()));
      set("dman", "1");
      set("dmabusy", fmtUs(c.busy(c.k)));
      const bEl = params.querySelector('ui-slider[data-p="k"]').parentElement.querySelector("b");
      bEl.textContent = fmtKB(c.k);
      bEl.dataset.inspect = `n:${bEl.textContent}`;
      meta.textContent = translate("传输 {k} · 设备忙 {b}，三种方式相同，差别只在 CPU 占用",
        { k: fmtKB(c.k), b: fmtUs(c.busy(c.k)) });
    }

    params.querySelectorAll(".ipc-param ui-slider").forEach((sl) => {
      sl.addEventListener("ui-change", paint);
    });
    paint();
  }

  function sliderVal2(root, key) {
    return Number(root.querySelector(`ui-slider[data-p="${key}"]`).value);
  }

  mountIo();
  applyAccordion();
}
