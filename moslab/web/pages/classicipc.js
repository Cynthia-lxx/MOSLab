/* Classic IPC problems (MOS 2.5): dining philosophers, readers-writers, sleeping barber.
 *
 * Pure-frontend tick simulation (millisecond-level, low cost, no backend interaction) —
 * the whole page is marked amber (.sync-sec.sim and the "Simulation" badge in the page
 * header) to distinguish it from sections with real kernel calls.
 * Controllability: member count / arrival rate / durations / strategy / simulation speed /
 * single-step / termination conditions (never terminating is itself one of the termination
 * conditions); structural params (member count, seat count) take effect after reset,
 * probability and duration params take effect immediately.
 * Compute discipline: paused by default, started explicitly; hidden sections don't advance
 * (isConnected checked before each tick).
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
const rand = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
const jit = (avg) => rand(Math.max(1, avg - 1), avg + 1);   // jitter of ±1 around the mean

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("经典 IPC 问题")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("三个场景模拟并发行为的时序与结果；参数与策略由面板控制，数值不代表真实系统"))}">?</span></h1>
      <p>${translate("一个模拟三大基本 IPC 问题的界面。")}</p>
    </div>
    <section class="sync-sec sim open" id="ipc-sec-phil">
      <div class="sync-sec-head" data-sec="phil">
        <span class="sync-chevron"></span>
        <h2>${translate("哲学家进餐")}</h2>
        <span class="sync-sec-hint">${translate("围桌争用筷子，互斥与死锁如何发生")}</span>
        <span class="sync-scan-meta mono" id="ipc-phil-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="ipc-body" id="ipc-phil"></div>
      </div></div>
    </section>
    <section class="sync-sec sim" id="ipc-sec-rw">
      <div class="sync-sec-head" data-sec="rw">
        <span class="sync-chevron"></span>
        <h2>${translate("读者-写者")}</h2>
        <span class="sync-sec-hint">${translate("多人读、独占写，准入顺序影响等待")}</span>
        <span class="sync-scan-meta mono" id="ipc-rw-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="ipc-body" id="ipc-rw"></div>
      </div></div>
    </section>
    <section class="sync-sec sim" id="ipc-sec-barber">
      <div class="sync-sec-head" data-sec="barber">
        <span class="sync-chevron"></span>
        <h2>${translate("睡眠理发师")}</h2>
        <span class="sync-sec-hint">${translate("座位有限，排队、服务与满员离开")}</span>
        <span class="sync-scan-meta mono" id="ipc-barber-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="ipc-body" id="ipc-barber"></div>
      </div></div>
    </section>`;

  /* ---- Accordion: exclusive — opening one section collapses the others;
          a collapsed section stops its sim (hidden sections don't advance) ---- */
  const sections = { phil: el.querySelector("#ipc-sec-phil"), rw: el.querySelector("#ipc-sec-rw"), barber: el.querySelector("#ipc-sec-barber") };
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

  /* ---- Shared control bar: start/step/reset/speed/strategy/params/termination conditions ---- */
  function controls(host, { strategies = [], params = [], terms = [] }) {
    host.innerHTML = `
      <div class="ipc-controls">
        <button type="button" class="as-btn ipc-play" data-tip="${translate("推进或暂停模拟")}">${translate("开始")}</button>
        <button type="button" class="as-btn ipc-step" data-tip="${translate("推进一步（暂停时可用）")}">${translate("单步")}</button>
        <button type="button" class="as-btn ipc-reset" data-tip="${translate("回到初始状态；人数、座位数等结构性参数在复位时应用")}">${translate("复位")}</button>
        <select class="ipc-speed" title="${translate("每步间隔")}">
          <option value="slow">${translate("慢")}</option>
          <option value="normal" selected>${translate("中")}</option>
          <option value="fast">${translate("快")}</option>
        </select>
        ${strategies.length ? `
        <span class="ipc-strat-label">${translate("策略")}</span>
        <div class="ipc-strategies">${strategies.map((s) => `
          <button type="button" class="ipc-strat${s.def ? " on" : ""}" data-s="${s.key}"
                  data-tip="${esc(s.tip)}">${s.label}</button>`).join("")}
        </div>` : ""}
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
      <div class="ipc-params">
        <span class="ipc-strat-label">${translate("参数")}</span>
        ${params.map((p) => `
          <label class="ipc-param" title="${esc(p.tip ?? "")}">
            <span>${p.label}</span>
            <ui-slider data-p="${p.key}" min="${p.min}" max="${p.max}" value="${p.val}"></ui-slider>
            <b class="mono" data-inspect="n:${p.val}">${p.fmt ? p.fmt(p.val) : p.val}</b>
          </label>`).join("")}
      </div>` : ""}
      <div class="ipc-stage-wrap"></div>`;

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
      wrap: host.querySelector(".ipc-stage-wrap"),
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
        const reason = onTick(++steps);   // pass the current step number; the tick does its own step-count termination check
        if (reason) {
          this.stop();
          const r = translate("已终止，{r}（{n} 步）", { r: reason, n: steps });
          this.meta(r);
          steps = 0;
        }
      },
    };
    play.addEventListener("click", () => api.running ? api.stop() : api.start());
    // Linked numeric display for the parameter sliders (ui-slider's ui-change fires on drag/keyboard/double-click reset)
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
    host.querySelectorAll(".ipc-strat").forEach((b) => {
      b.addEventListener("click", () => {
        host.querySelectorAll(".ipc-strat").forEach((x) => x.classList.toggle("on", x === b));
        const was = api.running;
        api.stop();
        onStrategy(b.dataset.s);
        if (was) api.start();
      });
    });
    let onStrategy = () => {};
    api.setStrategyHandler = (f) => { onStrategy = f; };
    api.setHandlers = (t, r) => { onTick = t; onReset = r; };
    return api;
  }

  /* ================= Dining philosophers ================= */
  function mountPhil() {
    const host = el.querySelector("#ipc-phil");
    const meta = el.querySelector("#ipc-phil-meta");
    let strat = "left";
    let N = 5, ph, forks, frozen, stageNodes;

    const ctl = controls(host, {
      strategies: [
        { key: "left", label: translate("先左后右"), tip: translate("先取左侧再取右侧，全员同时持有一支时会互相等待"), def: true },
        { key: "ordered", label: translate("按序取用"), tip: translate("先取编号较小的一支，等待只朝一个方向发生") },
        { key: "both", label: translate("一次取齐"), tip: translate("两支同时可用才取用，取用期间不可被打断") },
      ],
      params: [
        { key: "count", label: translate("人数"), min: 3, max: 9, val: 5, tip: translate("复位后生效") },
        { key: "hungerP", label: translate("饥饿概率"), min: 5, max: 90, val: 35, fmt: (v) => v + "%", tip: translate("每次推进时思考者转为饥饿的概率") },
        { key: "eatLen", label: translate("进餐时长"), min: 2, max: 8, val: 4, tip: translate("一次进餐的平均步数（±1 抖动）") },
      ],
      terms: [
        { key: "none", label: translate("不终止"), def: true },
        { key: "deadlock", label: translate("循环等待时") },
        { key: "steps", label: translate("步数达到上限"), needN: true },
      ],
    });
    ctl.setMetaEl(meta);
    ctl.setStrategyHandler((s) => { strat = s; reset(); });

    function buildStage() {
      ctl.wrap.innerHTML = `
        <div class="ipc-phil-stage">
          ${ph_HTML()}
          <div class="ipc-deadlock" hidden>${translate("检测到循环等待")}</div>
        </div>`;
      stageNodes = {
        root: ctl.wrap.querySelector(".ipc-phil-stage"),
        banner: ctl.wrap.querySelector(".ipc-deadlock"),
        nodes: [...ctl.wrap.querySelectorAll(".ipc-phil")],
        forkEls: [...ctl.wrap.querySelectorAll(".ipc-fork")],
      };
    }
    function ph_HTML() {
      let html = "";
      for (let i = 0; i < N; i++) {
        const a = (-90 + (i * 360) / N) * Math.PI / 180;
        const x = 150 + 118 * Math.cos(a) - 34;
        const y = 128 + 88 * Math.sin(a) - 34;
        html += `<div class="ipc-phil" data-i="${i}" title="${translate("哲学家 {n}", { n: i })}"
                   style="left:${x}px;top:${y}px"><b>${i}</b><span class="ipc-phil-state"></span></div>`;
        const fa = (-90 + ((i + 0.5) * 360) / N) * Math.PI / 180;
        const fx = 150 + 82 * Math.cos(fa) - 14;
        const fy = 128 + 62 * Math.sin(fa) - 14;
        html += `<div class="ipc-fork" data-i="${i}" title="${translate("筷子 {n}", { n: i })}"
                   style="left:${fx}px;top:${fy}px"></div>`;
      }
      return html + `<div class="ipc-phil-center"></div>`;
    }

    function reset() {
      const n = ctl.param("count");
      if (n && n !== N) { N = n; buildStage(); }
      ph = Array.from({ length: N }, () => ({ state: "think", left: 0, holdL: false, holdR: false }));
      forks = Array(N).fill(null);
      frozen = false;
      stageNodes.banner.hidden = true;
      ctl.meta("");
      render();
    }
    function tryGrab(i) {
      const p = ph[i], L = i, R = (i + 1) % N;
      const take = (f) => { forks[f] = i; };
      if (strat === "both") {
        if (forks[L] === null && forks[R] === null) { take(L); take(R); p.holdL = p.holdR = true; }
      } else {
        const pair = strat === "ordered" ? [Math.min(L, R), Math.max(L, R)] : [L, R];
        for (const f of pair) {
          if (f === L && !p.holdL && forks[f] === null) { take(f); p.holdL = true; }
          if (f === R && !p.holdR && forks[f] === null) { take(f); p.holdR = true; }
        }
      }
      if (p.holdL && p.holdR) { p.state = "eat"; p.left = jit(ctl.param("eatLen") || 4); }
    }
    function tick(stepNo) {
      if (frozen) return translate("检测到循环等待");
      for (let i = 0; i < N; i++) {
        const p = ph[i];
        if (p.state === "think") {
          if (Math.random() * 100 < (ctl.param("hungerP") || 35)) { p.state = "hungry"; tryGrab(i); }
        } else if (p.state === "hungry") {
          tryGrab(i);
        } else {
          if (--p.left <= 0) {
            forks[i] = null;
            forks[(i + 1) % N] = null;
            p.holdL = p.holdR = false;
            p.state = "think";
          }
        }
      }
      const allHungry = ph.every((p) => p.state === "hungry");
      const allHeld = forks.every((f) => f !== null);
      if (allHungry && allHeld) {
        frozen = true;
        stageNodes.banner.hidden = false;
        appear(stageNodes.banner);
        const t = ctl.term();
        if (t.key === "deadlock") return translate("检测到循环等待");
      }
      render();
      const t = ctl.term();
      if (t.key === "steps" && stepNo >= t.n) return translate("达到步数上限");
      return null;
    }
    function render() {
      ph.forEach((p, i) => {
        const n = stageNodes.nodes[i];
        n.className = `ipc-phil ${p.state}`;
        n.querySelector(".ipc-phil-state").textContent =
          translate(p.state === "think" ? "思考中" : p.state === "hungry" ? "饥饿" : "进餐中");
      });
      forks.forEach((holder, i) => {
        stageNodes.forkEls[i].className = `ipc-fork${holder !== null ? " held" : ""}`;
      });
    }
    ctl.setHandlers(tick, reset);
    buildStage();
    reset();
    return ctl;
  }

  /* ================= Readers-writers ================= */
  function mountRW() {
    const host = el.querySelector("#ipc-rw");
    const meta = el.querySelector("#ipc-rw-meta");
    let strat = "reader";
    let uid = 0;
    let active, waitingR, waitingW, done;

    const ctl = controls(host, {
      strategies: [
        { key: "reader", label: translate("读者优先"), tip: translate("读者进入不被阻挡，写者可能持续等待"), def: true },
        { key: "writer", label: translate("写者优先"), tip: translate("有写者等待时，新读者排队") },
        { key: "fair", label: translate("先到先得"), tip: translate("按到达顺序准入") },
      ],
      params: [
        { key: "rArr", label: translate("读者到达"), min: 5, max: 90, val: 40, fmt: (v) => v + "%", tip: translate("每次推进有读者到达的概率") },
        { key: "wArr", label: translate("写者到达"), min: 5, max: 60, val: 22, fmt: (v) => v + "%", tip: translate("每次推进有写者到达的概率") },
        { key: "rLen", label: translate("读取时长"), min: 2, max: 8, val: 4, tip: translate("一次读取的平均步数（±1 抖动）") },
        { key: "wLen", label: translate("写入时长"), min: 2, max: 8, val: 3, tip: translate("一次写入的平均步数（±1 抖动）") },
      ],
      terms: [
        { key: "none", label: translate("不终止"), def: true },
        { key: "starve", label: translate("等待超限时"), needN: true },
        { key: "steps", label: translate("步数达到上限"), needN: true },
      ],
    });
    ctl.setMetaEl(meta);
    ctl.setStrategyHandler((s) => { strat = s; reset(); });

    ctl.wrap.innerHTML = `
      <div class="ipc-rw">
        <div class="ipc-rw-res"><span class="ipc-rw-res-state"></span></div>
        <div class="ipc-rw-row"><span class="ipc-rw-k">${translate("活跃读者")}</span><div class="ipc-rw-list active-r"></div></div>
        <div class="ipc-rw-row"><span class="ipc-rw-k">${translate("写入者")}</span><div class="ipc-rw-list active-w"></div></div>
        <div class="ipc-rw-row"><span class="ipc-rw-k">${translate("等待读者")}</span><div class="ipc-rw-list wait-r"></div></div>
        <div class="ipc-rw-row"><span class="ipc-rw-k">${translate("等待写者")}</span><div class="ipc-rw-list wait-w"></div></div>
        <div class="ipc-rw-meta"><span>${translate("已完成")} <b class="mono">0</b></span></div>
      </div>`;
    const resState = ctl.wrap.querySelector(".ipc-rw-res-state");
    const lists = {
      ar: ctl.wrap.querySelector(".active-r"), aw: ctl.wrap.querySelector(".active-w"),
      wr: ctl.wrap.querySelector(".wait-r"), ww: ctl.wrap.querySelector(".wait-w"),
    };
    const doneEl = ctl.wrap.querySelector(".ipc-rw-meta b");

    function chip(e) {
      const d = document.createElement("span");
      d.className = `ipc-chip ${e.kind}`;
      d.textContent = `${e.kind === "r" ? "R" : "W"}${e.id}`;
      d.title = e.kind === "r" ? translate("读者 {n}", { n: e.id }) : translate("写者 {n}", { n: e.id });
      return d;
    }
    function move(list, e) { const d = chip(e); e.el = d; list.appendChild(d); }
    function remove(e) {
      if (!e.el) return;
      e.el.classList.add("out");
      const node = e.el;
      setTimeout(() => node.remove(), 130);
      e.el = null;
    }
    function refill(list, entities) {
      for (const e of entities) if (!e.el) move(list, e);
    }

    function reset() {
      active?.forEach(remove); waitingR?.forEach(remove); waitingW?.forEach(remove);
      active = []; waitingR = []; waitingW = []; done = 0;
      ctl.meta("");
      render();
    }
    function tick(stepNo) {
      if (Math.random() * 100 < (ctl.param("rArr") || 40)) waitingR.push({ id: ++uid, kind: "r", left: jit(ctl.param("rLen") || 4), wait: 0 });
      if (Math.random() * 100 < (ctl.param("wArr") || 22)) waitingW.push({ id: ++uid, kind: "w", left: jit(ctl.param("wLen") || 3), wait: 0 });
      // Admission
      if (strat === "reader") {
        while (waitingR.length && !active.some((e) => e.kind === "w")) {
          const e = waitingR.shift(); active.push(e);
        }
        if (!active.length && !waitingR.length && waitingW.length) {
          const e = waitingW.shift(); active.push(e);
        }
      } else if (strat === "writer") {
        if (!active.some((e) => e.kind === "w") && waitingW.length && !active.length) {
          const e = waitingW.shift(); active.push(e);
        }
        if (!active.some((e) => e.kind === "w") && !waitingW.length) {
          while (waitingR.length) { const e = waitingR.shift(); active.push(e); }
        }
      } else {
        while (true) {
          const r = waitingR[0], w = waitingW[0];
          if (!r && !w) break;
          if (r && (!w || r.id < w.id)) {
            if (active.some((e) => e.kind === "w")) break;
            waitingR.shift(); active.push(r);
          } else {
            if (active.length) break;
            waitingW.shift(); active.push(w);
          }
        }
      }
      for (const e of active) if (--e.left <= 0) { done++; remove(e); }
      active = active.filter((e) => e.left > 0);
      for (const e of [...waitingR, ...waitingW]) e.wait++;
      render();
      // Termination check
      const t = ctl.term();
      if (t.key === "starve") {
        const worst = Math.max(0, ...waitingR.map((e) => e.wait), ...waitingW.map((e) => e.wait));
        if (worst > t.n) return translate("有实体等待超过 {n} 步", { n: t.n });
      }
      if (t.key === "steps" && stepNo >= t.n) return translate("达到步数上限");
      return null;
    }
    function render() {
      const w = active.find((e) => e.kind === "w");
      const rc = active.filter((e) => e.kind === "r").length;
      resState.textContent = w ? translate("写入中") : rc ? translate("读取中 ×{n}", { n: rc }) : translate("空闲");
      resState.className = `ipc-rw-res-state${w ? " writing" : rc ? " reading" : ""}`;
      refill(lists.ar, active.filter((e) => e.kind === "r"));
      refill(lists.aw, active.filter((e) => e.kind === "w"));
      refill(lists.wr, waitingR);
      refill(lists.ww, waitingW);
      for (const list of [lists.ar, lists.aw, lists.wr, lists.ww]) {
        [...list.children].forEach((d) => {
          const key = d.textContent;
          const alive = [...active, ...waitingR, ...waitingW].some((e) =>
            `${e.kind === "r" ? "R" : "W"}${e.id}` === key);
          if (!alive && !d.classList.contains("out")) { d.classList.add("out"); const node = d; setTimeout(() => node.remove(), 130); }
        });
      }
      doneEl.textContent = String(done);
      doneEl.dataset.inspect = `n:${done}`;
    }
    ctl.setHandlers(tick, reset);
    reset();
    return ctl;
  }

  /* ================= Sleeping barber ================= */
  function mountBarber() {
    const host = el.querySelector("#ipc-barber");
    const meta = el.querySelector("#ipc-barber-meta");
    let uid = 0;
    let strat = "reject";
    let seats, barber, arrived, served, left, seatEls;

    const ctl = controls(host, {
      strategies: [
        { key: "reject", label: translate("满员离开"), tip: translate("座位满时到达的顾客直接离开"), def: true },
        { key: "queue", label: translate("原地等待"), tip: translate("座位满时顾客站着等空位，不会离开") },
      ],
      params: [
        { key: "arr", label: translate("顾客到达"), min: 5, max: 90, val: 45, fmt: (v) => v + "%", tip: translate("每次推进有顾客到达的概率") },
        { key: "seats", label: translate("座位数"), min: 1, max: 8, val: 5, tip: translate("复位后生效") },
        { key: "cutLen", label: translate("理发时长"), min: 2, max: 8, val: 4, tip: translate("一次理发的平均步数（±1 抖动）") },
      ],
      terms: [
        { key: "none", label: translate("不终止"), def: true },
        { key: "leftN", label: translate("满员离开 N 人时"), needN: true },
        { key: "steps", label: translate("步数达到上限"), needN: true },
      ],
    });
    ctl.setMetaEl(meta);
    ctl.setStrategyHandler((s) => { strat = s; reset(); });

    function buildSeats() {
      const n = ctl.param("seats") || 5;
      ctl.wrap.querySelector(".ipc-seats").innerHTML =
        Array.from({ length: n }, () => `<div class="ipc-seat"></div>`).join("");
      seatEls = [...ctl.wrap.querySelectorAll(".ipc-seat")];
    }
    ctl.wrap.innerHTML = `
      <div class="ipc-barber">
        <div class="ipc-barber-node"><span class="ipc-barber-state"></span></div>
        <div class="ipc-seats"></div>
        <div class="ipc-barber-meta">
          <span>${translate("到达")} <b class="mono">0</b></span>
          <span>${translate("已服务")} <b class="mono">0</b></span>
          <span>${translate("满员离开")} <b class="mono">0</b></span>
          <span>${translate("站立等候")} <b class="mono">0</b></span>
        </div>
      </div>`;
    const bNode = ctl.wrap.querySelector(".ipc-barber-node");
    const bState = ctl.wrap.querySelector(".ipc-barber-state");
    const [arrEl, srvEl, leftEl, standEl] = [...ctl.wrap.querySelectorAll(".ipc-barber-meta b")];

    function reset() {
      const n = ctl.param("seats") || 5;
      if (!seatEls || seatEls.length !== n) buildSeats();
      seats?.forEach(removeSeatEl);
      seats = Array(n).fill(null);
      barber = { state: "sleep", left: 0, customer: null };
      arrived = served = left = standing = 0;
      ctl.meta("");
      render();
    }
    let standing = 0;
    const standQ = [];
    function removeSeatEl(c) {
      if (!c?.el) return;
      c.el.classList.add("out");
      const node = c.el;
      setTimeout(() => node.remove(), 130);
      c.el = null;
    }
    function tick(stepNo) {
      if (Math.random() * 100 < (ctl.param("arr") || 45)) {
        arrived++;
        const i = seats.indexOf(null);
        if (i === -1) {
          if (strat === "reject") left++;
          else { standing++; standQ.push({ id: ++uid, el: null }); }
        } else {
          seats[i] = { id: ++uid, el: null };
        }
      }
      if (barber.state === "cut") {
        if (--barber.left <= 0) {
          served++;
          removeSeatEl(barber.customer);
          barber.customer = null;
          barber.state = "sleep";
        }
      }
      if (barber.state === "sleep") {
        const i = seats.findIndex((s) => s !== null);
        if (i !== -1) {
          barber.customer = seats[i];
          seats[i] = null;
          barber.state = "cut";
          barber.left = jit(ctl.param("cutLen") || 4);
        } else if (strat === "queue" && standQ.length) {
          const i2 = seats.indexOf(null);
          if (i2 !== -1) {
            seats[i2] = standQ.shift();
            standing--;
          }
        }
      }
      render();
      const t = ctl.term();
      if (t.key === "leftN" && left >= t.n) return translate("满员离开累计 {n} 人", { n: t.n });
      if (t.key === "steps" && stepNo >= t.n) return translate("达到步数上限");
      return null;
    }
    function render() {
      bNode.className = `ipc-barber-node ${barber.state}`;
      bState.textContent = barber.state === "cut" ? translate("理发中") : translate("睡眠");
      seats.forEach((c, i) => {
        const el = seatEls[i];
        if (!el) return;
        if (c && !c.el) { c.el = document.createElement("span"); c.el.className = "ipc-chip r"; c.el.textContent = `C${c.id}`; el.appendChild(c.el); }
        if (!c && el.firstChild && !el.firstChild.classList.contains("out")) {
          const node = el.firstChild;
          node.classList.add("out");
          setTimeout(() => node.remove(), 130);
        }
      });
      arrEl.textContent = String(arrived);
      arrEl.dataset.inspect = `n:${arrived}`;
      srvEl.textContent = String(served);
      srvEl.dataset.inspect = `n:${served}`;
      leftEl.textContent = String(left);
      leftEl.dataset.inspect = `n:${left}`;
      standEl.textContent = String(standing);
      standEl.dataset.inspect = `n:${standing}`;
    }
    ctl.setHandlers(tick, reset);
    buildSeats();
    reset();
    return ctl;
  }

  /* ---- Auto-advance on first expansion (paused by default; explicit start remains available anytime) ---- */
  const sims = { phil: mountPhil(), rw: mountRW(), barber: mountBarber() };
  function onFirstOpen(name) {
    sims[name]?.start();
  }
  sims.phil.start();   // the first-screen section auto-advances

  assembleOnce(el.querySelector("#ipc-sec-phil"), ":scope > *");
}
