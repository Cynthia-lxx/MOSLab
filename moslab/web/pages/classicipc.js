/* 经典 IPC 问题（MOS 2.5）：哲学家进餐、读者-写者、睡眠理发师。
 *
 * 纯前端 tick 模拟（毫秒级低耗，无后端交互）：
 * - 哲学家进餐：三种取用策略（先左后右可成环等待 / 按序取用 / 一次取齐），
 *   环形等待检测横幅。
 * - 读者-写者：三种准入策略（读者优先 / 写者优先 / 先到先得），实体级动画。
 * - 睡眠理发师：等候座位与理发师状态，满员离开计数。
 * 算力纪律：默认暂停，显式开始；隐藏区不推进（tick 前查 isConnected）。
 */
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";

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

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("经典 IPC 问题")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("本页三个场景模拟并发行为的时序与结果；实体数量与到达间隔由页面生成，数值不代表真实系统"))}">?</span></h1>
      <p>${translate("哲学家就餐、读者-写者与睡眠理发师。")}</p>
    </div>
    <section class="sync-sec open" id="ipc-sec-phil">
      <div class="sync-sec-head" data-sec="phil">
        <span class="sync-chevron"></span>
        <h2>${translate("哲学家进餐")}</h2>
        <span class="sync-sec-hint">${translate("五支筷子的取用顺序决定能否共存")}</span>
        <span class="sync-scan-meta mono" id="ipc-phil-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="ipc-body" id="ipc-phil"></div>
      </div></div>
    </section>
    <section class="sync-sec" id="ipc-sec-rw">
      <div class="sync-sec-head" data-sec="rw">
        <span class="sync-chevron"></span>
        <h2>${translate("读者-写者")}</h2>
        <span class="sync-sec-hint">${translate("准入顺序决定谁在等待")}</span>
        <span class="sync-scan-meta mono" id="ipc-rw-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="ipc-body" id="ipc-rw"></div>
      </div></div>
    </section>
    <section class="sync-sec" id="ipc-sec-barber">
      <div class="sync-sec-head" data-sec="barber">
        <span class="sync-chevron"></span>
        <h2>${translate("睡眠理发师")}</h2>
        <span class="sync-sec-hint">${translate("等候座位有限，满员离开")}</span>
        <span class="sync-scan-meta mono" id="ipc-barber-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="ipc-body" id="ipc-barber"></div>
      </div></div>
    </section>`;

  /* ---- 手风琴（同 scheduling：头部 toggle，区内控件不触发切换） ---- */
  const sections = { phil: el.querySelector("#ipc-sec-phil"), rw: el.querySelector("#ipc-sec-rw"), barber: el.querySelector("#ipc-sec-barber") };
  function setSection(name, open) {
    const sec = sections[name];
    const wasOpen = sec.classList.contains("open");
    sec.classList.toggle("open", open);
    if (wasOpen !== open) appear(sec.querySelector(".sync-sec-inner"));
    if (open && !wasOpen) onFirstOpen(name);
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  el.querySelectorAll(".sync-sec-head").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.parentElement;
      const name = head.dataset.sec;
      setSection(name, !sec.classList.contains("open"));
    });
    head.querySelectorAll("button, input, select").forEach((ctl) => {
      ctl.addEventListener("click", (e) => e.stopPropagation());
    });
  });

  /* ---- 公共控制条 ---- */
  function controls(host, strategies, onStrategy, onSpeed) {
    host.innerHTML = `
      <div class="ipc-controls">
        <button type="button" class="as-btn ipc-play" title="${translate("推进或暂停模拟")}">${translate("开始")}</button>
        <button type="button" class="as-btn ipc-reset" title="${translate("回到初始状态")}">${translate("复位")}</button>
        <select class="ipc-speed" title="${translate("每步间隔")}">
          <option value="slow">${translate("慢")}</option>
          <option value="normal" selected>${translate("中")}</option>
          <option value="fast">${translate("快")}</option>
        </select>
        <span class="ipc-strat-label">${strategies.length ? translate("策略") : ""}</span>
        ${strategies.length ? `<div class="ipc-strategies">${strategies.map((s) => `
          <button type="button" class="ipc-strat${s.def ? " on" : ""}" data-s="${s.key}"
                  title="${esc(s.tip)}">${s.label}</button>`).join("")}
        </div>` : ""}
      </div>
      <div class="ipc-stage-wrap"></div>`;
    const play = host.querySelector(".ipc-play");
    let timer = null;
    let speed = "normal";
    const api = {
      playBtn: play,
      wrap: host.querySelector(".ipc-stage-wrap"),
      running: false,
      start() {
        if (this.running) return;
        this.running = true;
        play.textContent = translate("暂停");
        timer = setInterval(() => {
          if (!host.isConnected) { this.stop(); return; }
          onTick();
        }, SPEEDS[speed]);
      },
      stop() {
        this.running = false;
        play.textContent = translate("开始");
        if (timer) { clearInterval(timer); timer = null; }
      },
    };
    play.addEventListener("click", () => api.running ? api.stop() : api.start());
    host.querySelector(".ipc-reset").addEventListener("click", () => {
      const was = api.running;
      api.stop();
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
    let onTick = () => {};
    let onReset = () => {};
    api.setHandlers = (t, r) => { onTick = t; onReset = r; };
    return api;
  }

  /* ================= 哲学家进餐 ================= */
  function mountPhil() {
    const host = el.querySelector("#ipc-phil");
    const meta = el.querySelector("#ipc-phil-meta");
    const STRATS = {
      left: { label: translate("先左后右"), tip: translate("先取左侧再取右侧：五人同时持有一支时会互相等待") },
      ordered: { label: translate("按序取用"), tip: translate("先取编号较小的一支：等待只朝一个方向发生") },
      both: { label: translate("一次取齐"), tip: translate("两支同时可用才取用：取用期间不可被打断") },
    };
    let strat = "left";
    const N = 5;
    let ph, forks, deadlockEver, frozen;

    const ctl = controls(host, [
      { key: "left", ...STRATS.left, def: true },
      { key: "ordered", ...STRATS.ordered },
      { key: "both", ...STRATS.both },
    ], (s) => { strat = s; reset(); }, () => {});

    // 环形舞台
    ctl.wrap.innerHTML = `
      <div class="ipc-phil-stage">
        ${ph_HTML()}
        <div class="ipc-deadlock" hidden>${translate("检测到循环等待")}</div>
      </div>`;
    const stage = ctl.wrap.querySelector(".ipc-phil-stage");
    const banner = stage.querySelector(".ipc-deadlock");
    const nodes = [...stage.querySelectorAll(".ipc-phil")];
    const forkEls = [...stage.querySelectorAll(".ipc-fork")];

    function ph_HTML() {
      let html = "";
      for (let i = 0; i < N; i++) {
        const a = (-90 + i * 72) * Math.PI / 180;
        const x = 150 + 118 * Math.cos(a) - 34;
        const y = 128 + 88 * Math.sin(a) - 34;
        html += `<div class="ipc-phil" data-i="${i}" title="${translate("哲学家 {n}", { n: i })}"
                   style="left:${x}px;top:${y}px"><b>${i}</b><span class="ipc-phil-state"></span></div>`;
        const fa = (-90 + (i + 0.5) * 72) * Math.PI / 180;
        const fx = 150 + 82 * Math.cos(fa) - 14;
        const fy = 128 + 62 * Math.sin(fa) - 14;
        html += `<div class="ipc-fork" data-i="${i}" title="${translate("筷子 {n}", { n: i })}"
                   style="left:${fx}px;top:${fy}px"></div>`;
      }
      return html + `<div class="ipc-phil-center"></div>`;
    }

    function reset() {
      ph = Array.from({ length: N }, () => ({ state: "think", left: rand(2, 8), holdL: false, holdR: false }));
      forks = Array(N).fill(null);
      deadlockEver = false;
      frozen = false;
      banner.hidden = true;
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
      if (p.holdL && p.holdR) { p.state = "eat"; p.left = rand(3, 7); }
    }
    function tick() {
      if (frozen) return;
      for (let i = 0; i < N; i++) {
        const p = ph[i];
        if (p.state === "think") {
          if (--p.left <= 0) { p.state = "hungry"; tryGrab(i); }
        } else if (p.state === "hungry") {
          tryGrab(i);
        } else {
          if (--p.left <= 0) {
            const L = i, R = (i + 1) % N;
            forks[L] = null; forks[R] = null;
            p.holdL = p.holdR = false;
            p.state = "think"; p.left = rand(2, 8);
          }
        }
      }
      const allHungry = ph.every((p) => p.state === "hungry");
      const allHeld = forks.every((f) => f !== null);
      if (allHungry && allHeld && !deadlockEver) {
        deadlockEver = true;
        frozen = true;
        banner.hidden = false;
        appear(banner);
      }
      render();
    }
    function render() {
      ph.forEach((p, i) => {
        const n = nodes[i];
        n.className = `ipc-phil ${p.state}`;
        n.querySelector(".ipc-phil-state").textContent =
          translate(p.state === "think" ? "思考中" : p.state === "hungry" ? "饥饿" : "进餐中");
      });
      forks.forEach((holder, i) => {
        forkEls[i].className = `ipc-fork${holder !== null ? " held" : ""}`;
      });
      meta.textContent = deadlockEver ? translate("死锁 1 次") : "";
    }
    ctl.setHandlers(tick, reset);
    reset();
    return ctl;
  }

  /* ================= 读者-写者 ================= */
  function mountRW() {
    const host = el.querySelector("#ipc-rw");
    const meta = el.querySelector("#ipc-rw-meta");
    const STRATS = {
      reader: { label: translate("读者优先"), tip: translate("读者进入不被阻挡，写者可能持续等待") },
      writer: { label: translate("写者优先"), tip: translate("有写者等待时，新读者排队") },
      fair: { label: translate("先到先得"), tip: translate("按到达顺序准入") },
    };
    let strat = "reader";
    let uid = 0;
    let active, waitingR, waitingW, done;

    const ctl = controls(host, [
      { key: "reader", ...STRATS.reader, def: true },
      { key: "writer", ...STRATS.writer },
      { key: "fair", ...STRATS.fair },
    ], (s) => { strat = s; reset(); }, () => {});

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
      render();
    }
    function tick() {
      if (Math.random() < 0.4) waitingR.push({ id: ++uid, kind: "r", left: rand(3, 7) });
      if (Math.random() < 0.22) waitingW.push({ id: ++uid, kind: "w", left: rand(3, 6) });
      // 准入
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
        // fair：按到达顺序（两队列合并取队首）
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
      // 推进
      for (const e of active) if (--e.left <= 0) { done++; remove(e); }
      active = active.filter((e) => e.left > 0);
      render();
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
      // 已完成的移出
      for (const list of [lists.ar, lists.aw, lists.wr, lists.ww]) {
        [...list.children].forEach((d) => {
          const key = d.textContent;
          const alive = [...active, ...waitingR, ...waitingW].some((e) =>
            `${e.kind === "r" ? "R" : "W"}${e.id}` === key);
          if (!alive && !d.classList.contains("out")) { d.classList.add("out"); setTimeout(() => d.remove(), 130); }
        });
      }
      doneEl.textContent = String(done);
      meta.textContent = strat === "reader" && waitingW.length >= 4 ? translate("写者长期等待") : "";
    }
    ctl.setHandlers(tick, reset);
    reset();
    return ctl;
  }

  /* ================= 睡眠理发师 ================= */
  function mountBarber() {
    const host = el.querySelector("#ipc-barber");
    const meta = el.querySelector("#ipc-barber-meta");
    let uid = 0;
    let seats, barber, arrived, served, left;

    const ctl = controls(host, [], () => {}, () => {});
    ctl.wrap.innerHTML = `
      <div class="ipc-barber">
        <div class="ipc-barber-node"><span class="ipc-barber-state"></span></div>
        <div class="ipc-seats">
          ${Array.from({ length: 5 }, () => `<div class="ipc-seat"></div>`).join("")}
        </div>
        <div class="ipc-barber-meta">
          <span>${translate("到达")} <b class="mono">0</b></span>
          <span>${translate("已服务")} <b class="mono">0</b></span>
          <span>${translate("满员离开")} <b class="mono">0</b></span>
        </div>
      </div>`;
    const bNode = ctl.wrap.querySelector(".ipc-barber-node");
    const bState = ctl.wrap.querySelector(".ipc-barber-state");
    const seatEls = [...ctl.wrap.querySelectorAll(".ipc-seat")];
    const [arrEl, srvEl, leftEl] = [...ctl.wrap.querySelectorAll(".ipc-barber-meta b")];

    function reset() {
      seats = Array(5).fill(null);
      barber = { state: "sleep", left: 0, customer: null };
      arrived = served = left = 0;
      render();
    }
    function tick() {
      if (Math.random() < 0.45) {
        arrived++;
        const i = seats.indexOf(null);
        if (i === -1) left++;
        else seats[i] = { id: ++uid, el: null };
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
          barber.left = rand(3, 6);
        }
      }
      render();
    }
    function removeSeatEl(c) {
      if (!c?.el) return;
      c.el.classList.add("out");
      const node = c.el;
      setTimeout(() => node.remove(), 130);
      c.el = null;
    }
    function render() {
      bNode.className = `ipc-barber-node ${barber.state}`;
      bState.textContent = barber.state === "cut" ? translate("理发中") : translate("睡眠");
      seats.forEach((c, i) => {
        const el = seatEls[i];
        if (c && !c.el) { c.el = document.createElement("span"); c.el.className = "ipc-chip r"; c.el.textContent = `C${c.id}`; el.appendChild(c.el); }
        if (!c && el.firstChild && !el.firstChild.classList.contains("out")) {
          const node = el.firstChild;
          node.classList.add("out");
          setTimeout(() => node.remove(), 130);
        }
      });
      arrEl.textContent = String(arrived);
      srvEl.textContent = String(served);
      leftEl.textContent = String(left);
      meta.textContent = "";
    }
    ctl.setHandlers(tick, reset);
    reset();
    return ctl;
  }

  /* ---- 首次展开自动推进（默认暂停，显式开始也随时可用） ---- */
  const sims = { phil: mountPhil(), rw: mountRW(), barber: mountBarber() };
  function onFirstOpen(name) {
    sims[name]?.start();
  }
  sims.phil.start();   // 首屏区自动推进

  assembleOnce(el.querySelector("#ipc-sec-phil"), ":scope > *");
}
