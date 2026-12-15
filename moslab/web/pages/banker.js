/* banker — safe state & banker's algorithm (MOS 6.5, sim, pure frontend).
 *
 * Three sections, independent toggles (sm, no accordion mutex):
 * - Resource trajectory (6.5.1): two processes, one resource type, the 2-D
 *   allocation plane with the infeasible bands and the over-commit zone
 *   painted; a request sequence replays step by step, the trajectory dot
 *   walks the plane, rejected requests flash their cell with the reason.
 * - Single-resource banker (6.5.2/6.5.3): editable alloc/max table, the
 *   safety search runs as a stepped animation, and a request verdict shows
 *   the safety-edge sensitivity (a grant that only breaks safety is refused).
 * - Multi-resource banker vs detection (6.5.4 + 6.4.2): the same request
 *   takes two paths side by side — the banker refuses it up front when it
 *   breaks safety, the detection algorithm lets it through and names the
 *   deadlocked set afterwards.
 */
import { t as translate } from "../i18n.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

const CELL = 26;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------------- region 1 */
function region1(body) {
  const st = {
    total: 10, need1: 6, need2: 5,
    pos: { p1: 0, p2: 0 },
    path: [{ p1: 0, p2: 0 }],
    seq: [{ p: 1, n: 2 }, { p: 2, n: 2 }, { p: 1, n: 2 }, { p: 2, n: 4 }, { p: 1, n: 2 }],
    idx: 0,
    busy: false,
  };

  body.innerHTML = `
    <div class="bk-plane-row">
      <div class="bk-plane-wrap"><svg id="bk-plane" role="img"></svg></div>
      <div class="bk-plane-side">
        <div class="dl-cfg-group dl-gap">
          <span class="fa-dim">${esc(translate("资源总量"))}</span>
          <input type="range" class="bk-n" min="4" max="16" step="1" value="${st.total}">
          <span class="mono bk-n-val">${st.total}</span>
        </div>
        <div class="dl-cfg-group dl-gap">
          <span class="fa-dim">P1 ${esc(translate("需求上限"))}</span>
          <input type="range" class="bk-need1" min="1" max="16" step="1" value="${st.need1}">
          <span class="mono bk-need1-val">${st.need1}</span>
        </div>
        <div class="dl-cfg-group dl-gap">
          <span class="fa-dim">P2 ${esc(translate("需求上限"))}</span>
          <input type="range" class="bk-need2" min="1" max="16" step="1" value="${st.need2}">
          <span class="mono bk-need2-val">${st.need2}</span>
        </div>
        <div class="dl-cfg-group dl-gap">
          <span class="fa-dim">${esc(translate("请求进程"))}</span>
          <button type="button" class="as-btn bk-pick active" data-p="1">P1</button>
          <button type="button" class="as-btn bk-pick" data-p="2">P2</button>
          <input type="number" class="bk-amt mono" min="1" max="16" value="2">
          <button type="button" class="as-btn bk-add">${esc(translate("追加请求"))}</button>
        </div>
        <div class="dl-cfg">
          <button type="button" class="as-btn bk-play">${esc(translate("回放"))}</button>
          <button type="button" class="as-btn bk-step">${esc(translate("单步"))}</button>
          <button type="button" class="as-btn bk-reset">${esc(translate("重置"))}</button>
        </div>
        <div class="bk-seq mono"></div>
        <div class="dl-verdict bk-verdict"></div>
      </div>
    </div>`;

  const svg = body.querySelector("#bk-plane");
  const seqEl = body.querySelector(".bk-seq");
  const verdictEl = body.querySelector(".bk-verdict");

  const region = (x, y) => {
    if (x > st.need1) return "over1";
    if (y > st.need2) return "over2";
    if (x + y > st.total) return "over";
    return "ok";
  };

  function draw() {
    const n = st.total;
    const w = (n + 2) * CELL;
    svg.setAttribute("viewBox", `0 0 ${w} ${w}`);
    svg.style.width = `${w}px`;
    svg.style.height = `${w}px`;
    let cells = "";
    for (let y = 0; y <= n; y++) {
      for (let x = 0; x <= n; x++) {
        const r = region(x, y);
        cells += `<rect x="${(x + 1) * CELL}" y="${(n - y + 0.5) * CELL}" width="${CELL - 2}" height="${CELL - 2}" class="bk-cell bk-${r}"></rect>`;
      }
    }
    const px = (st.pos.p1 + 1.5) * CELL;
    const py = (n - st.pos.p2 + 1) * CELL;
    const poly = st.path.map((p) => `${(p.p1 + 1.5) * CELL},${(n - p.p2 + 1) * CELL}`).join(" ");
    svg.innerHTML = `
      <text x="${(n + 1.2) * CELL}" y="${w - 6}" class="bk-axis mono">P1</text>
      <text x="2" y="${CELL}" class="bk-axis mono">P2</text>
      ${cells}
      <polyline points="${poly}" class="bk-path"></polyline>
      <circle cx="${px}" cy="${py}" r="6" class="bk-dot"></circle>`;
  }

  function drawSeq() {
    seqEl.innerHTML = st.seq.map((r, i) =>
      `<span class="bk-seq-item${i < st.idx ? " bk-seq-done" : ""}${i === st.idx ? " bk-seq-cur" : ""}" data-i="${i}" title="${esc(translate("点击移除"))}">P${r.p}+${r.n}</span>`).join("");
    seqEl.querySelectorAll(".bk-seq-item").forEach((el) => el.addEventListener("click", () => {
      if (st.busy) return;
      st.seq.splice(Number(el.dataset.i), 1);
      drawSeq();
    }));
  }

  function verdict(text, cls) {
    verdictEl.innerHTML = cls
      ? `<span class="iv-kbadge ${cls}">${esc(text)}</span>`
      : `<span class="fa-dim">${esc(text)}</span>`;
  }

  function stepOnce() {
    const req = st.seq[st.idx];
    if (!req) {
      verdict(translate("序列已走完, 追加请求或重置"), "");
      return false;
    }
    const np = { p1: st.pos.p1, p2: st.pos.p2 };
    if (req.p === 1) np.p1 += req.n; else np.p2 += req.n;
    const r = region(np.p1, np.p2);
    st.idx++;
    if (r !== "ok") {
      const why = r === "over1" ? translate("超出 P1 需求上限")
        : r === "over2" ? translate("超出 P2 需求上限")
          : translate("两进程合计超出资源总量");
      verdict(`${translate("拒绝")} P${req.p} +${req.n} · ${why}`, "iv-k-mem");
      drawSeq();
      return true;
    }
    st.pos = np;
    st.path.push({ ...np });
    draw();
    drawSeq();
    verdict(`${translate("接受")} P${req.p} +${req.n} → (${np.p1}, ${np.p2})`, "iv-k-irq");
    return true;
  }

  async function play() {
    if (st.busy) return;
    st.busy = true;
    while (st.busy && st.idx < st.seq.length) {
      if (!stepOnce()) break;
      await sleep(420);
    }
    st.busy = false;
  }

  function reset() {
    st.pos = { p1: 0, p2: 0 };
    st.path = [{ p1: 0, p2: 0 }];
    st.idx = 0;
    verdict(translate("轨迹已回到原点"), "");
    draw();
    drawSeq();
  }

  body.querySelector(".bk-play").addEventListener("click", play);
  body.querySelector(".bk-step").addEventListener("click", () => { if (!st.busy) stepOnce(); });
  body.querySelector(".bk-reset").addEventListener("click", reset);
  body.querySelectorAll(".bk-pick").forEach((btn) => btn.addEventListener("click", () => {
    body.querySelectorAll(".bk-pick").forEach((b) => b.classList.toggle("active", b === btn));
  }));
  body.querySelector(".bk-add").addEventListener("click", () => {
    const p = Number(body.querySelector(".bk-pick.active").dataset.p);
    const n = Math.max(1, Math.min(16, Number(body.querySelector(".bk-amt").value) || 1));
    st.seq.push({ p, n });
    drawSeq();
  });
  const syncRange = (sel, valSel, key) => {
    body.querySelector(sel).addEventListener("input", (ev) => {
      st[key] = Number(ev.target.value);
      body.querySelector(valSel).textContent = `${st[key]}`;
      st.pos = { p1: Math.min(st.pos.p1, st.need1), p2: Math.min(st.pos.p2, st.need2) };
      draw();
    });
  };
  syncRange(".bk-n", ".bk-n-val", "total");
  syncRange(".bk-need1", ".bk-need1-val", "need1");
  syncRange(".bk-need2", ".bk-need2-val", "need2");

  draw();
  drawSeq();
  verdict(translate("涂色区中的请求都会被拒绝, 白区可行"), "");
}

/* ---------------------------------------------------------------- region 2 */
function region2(body) {
  const st = {
    total: 10,
    alloc: [3, 2, 2, 0],
    max: [9, 4, 7, 5],
    busy: false,
  };

  body.innerHTML = `
    <div class="dl-cfg">
      <div class="dl-cfg-group dl-gap">
        <span class="fa-dim">${esc(translate("资源总量"))}</span>
        <input type="number" class="bk2-total mono" min="1" max="99" value="${st.total}">
      </div>
      <button type="button" class="as-btn bk2-safe">${esc(translate("安全序列搜索"))}</button>
    </div>
    <div class="bk2-table"></div>
    <div class="dl-verdict bk2-verdict"></div>
    <div class="dl-cfg">
      <span class="fa-dim">${esc(translate("请求判定"))}</span>
      <select class="bk2-req-proc mono"></select>
      <input type="number" class="bk2-req-amt mono" min="0" value="1">
      <button type="button" class="as-btn bk2-req">${esc(translate("提交请求"))}</button>
    </div>
    <div class="dl-verdict bk2-req-verdict"></div>`;

  const tableEl = body.querySelector(".bk2-table");
  const verdictEl = body.querySelector(".bk2-verdict");
  const reqVerdict = body.querySelector(".bk2-req-verdict");

  const need = (i) => st.max[i] - st.alloc[i];
  const avail = () => st.total - st.alloc.reduce((a, b) => a + b, 0);

  function drawTable(highlight = -1) {
    const rows = st.alloc.map((a, i) => `
      <div class="fa-tr cols5 bk2-row mono${i === highlight ? " bk2-hl" : ""}" data-i="${i}">
        <span>P${i + 1}</span>
        <span><input type="number" min="0" value="${a}" data-k="alloc" data-i="${i}" class="bk2-in"></span>
        <span><input type="number" min="0" value="${st.max[i]}" data-k="max" data-i="${i}" class="bk2-in"></span>
        <span>${need(i)}</span>
        <span class="bk2-fin" data-i="${i}"></span>
      </div>`).join("");
    tableEl.innerHTML = `
      <div class="fa-thead cols5 bk2-row mono"><span>${translate("进程")}</span><span>${translate("已分配")}</span><span>${translate("最大需求")}</span><span>${translate("剩余需求")}</span><span>${translate("完成")}</span></div>
      ${rows}
      <div class="fa-tr cols5 bk2-row mono"><span class="fa-dim">${esc(translate("可用"))}</span><span>${avail()}</span><span></span><span></span><span></span></div>`;
    tableEl.querySelectorAll(".bk2-in").forEach((inp) => inp.addEventListener("change", () => {
      const i = Number(inp.dataset.i);
      st[inp.dataset.k][i] = Math.max(0, Number(inp.value) || 0);
      resetAnim();
      drawTable();
      drawReqProc();
    }));
  }

  function drawReqProc() {
    const sel = body.querySelector(".bk2-req-proc");
    sel.innerHTML = st.alloc.map((_, i) => `<option value="${i}">P${i + 1}</option>`).join("");
  }

  function resetAnim() {
    tableEl.querySelectorAll(".bk2-fin").forEach((el) => (el.textContent = ""));
    tableEl.querySelectorAll(".bk2-hl").forEach((el) => el.classList.remove("bk2-hl"));
  }

  function safety(alloc, max, free) {
    const n = alloc.length;
    let w = free;
    const done = Array(n).fill(false);
    const steps = [];
    while (true) {
      let picked = -1;
      for (let i = 0; i < n; i++) {
        if (!done[i] && max[i] - alloc[i] <= w) { picked = i; break; }
      }
      if (picked < 0) break;
      done[picked] = true;
      w += alloc[picked];
      steps.push({ pid: picked, work: w });
    }
    return { safe: steps.length === n, seq: steps.map((s) => s.pid), steps };
  }

  async function runSafety() {
    if (st.busy) return;
    st.busy = true;
    resetAnim();
    const r = safety(st.alloc, st.max, avail());
    for (const s of r.steps) {
      if (!st.busy) return;
      const row = tableEl.querySelector(`.bk2-row[data-i="${s.pid}"]`);
      if (row) row.classList.add("bk2-hl");
      const fin = tableEl.querySelector(`.bk2-fin[data-i="${s.pid}"]`);
      if (fin) fin.textContent = `→ work ${s.work}`;
      await sleep(300);
    }
    verdictEl.innerHTML = r.safe
      ? `<span class="iv-kbadge iv-k-irq">${esc(translate("安全状态, 安全序列"))} ${r.seq.map((p) => `P${p + 1}`).join(" → ")}</span>`
      : `<span class="iv-kbadge iv-k-mem">${esc(translate("无安全序列, 不安全状态"))}</span>`;
    st.busy = false;
  }

  function judgeRequest() {
    const i = Number(body.querySelector(".bk2-req-proc").value);
    const n = Math.max(0, Number(body.querySelector(".bk2-req-amt").value) || 0);
    if (n > need(i)) {
      reqVerdict.innerHTML = `<span class="iv-kbadge iv-k-mem">${esc(translate("拒绝, 超出该进程声明的最大需求"))}</span>`;
      return;
    }
    if (n > avail()) {
      reqVerdict.innerHTML = `<span class="iv-kbadge iv-k-mem">${esc(translate("拒绝, 可用量不足"))}</span>`;
      return;
    }
    const trial = [...st.alloc];
    trial[i] += n;
    const r = safety(trial, st.max, st.total - trial.reduce((a, b) => a + b, 0));
    reqVerdict.innerHTML = r.safe
      ? `<span class="iv-kbadge iv-k-irq">${esc(translate("接受, 试分配后仍安全"))} · ${r.seq.map((p) => `P${p + 1}`).join(" → ")}</span>`
      : `<span class="iv-kbadge iv-k-mem">${esc(translate("拒绝, 试分配后无安全序列, 请求落在安全边缘之外"))}</span>`;
  }

  body.querySelector(".bk2-safe").addEventListener("click", runSafety);
  body.querySelector(".bk2-req").addEventListener("click", judgeRequest);
  body.querySelector(".bk2-total").addEventListener("change", (ev) => {
    st.total = Math.max(1, Number(ev.target.value) || 1);
    resetAnim();
    drawTable();
  });

  drawTable();
  drawReqProc();
}

/* ---------------------------------------------------------------- region 3 */
function region3(body) {
  const st = {
    E: [7, 5, 8],
    C: [[2, 1, 1], [1, 1, 2], [2, 1, 0]],
    R: [[1, 0, 1], [0, 1, 1], [2, 1, 0]],
  };

  body.innerHTML = `
    <div class="dl-cfg">
      <button type="button" class="as-btn bk3-detect">${esc(translate("运行检测算法"))}</button>
      <button type="button" class="as-btn bk3-banker">${esc(translate("运行银行家判定"))}</button>
    </div>
    <div class="bk3-grid">
      <div class="bk3-mat" id="bk3-e"></div>
      <div class="bk3-mat" id="bk3-a"></div>
      <div class="bk3-mat" id="bk3-c"></div>
      <div class="bk3-mat" id="bk3-r"></div>
    </div>
    <div class="dl-verdict bk3-verdict"></div>
    <div class="dl-cfg">
      <span class="fa-dim">${esc(translate("同一请求的两条路径"))}</span>
      <select class="bk3-req-proc mono"></select>
      <span class="mono">[</span><input type="number" class="bk3-req-v mono" value="1" min="0" style="width:44px"><span class="mono">,</span><input type="number" class="bk3-req-v mono" value="0" min="0" style="width:44px"><span class="mono">,</span><input type="number" class="bk3-req-v mono" value="1" min="0" style="width:44px"><span class="mono">]</span>
      <button type="button" class="as-btn bk3-req">${esc(translate("双路径判定"))}</button>
    </div>
    <div class="bk3-paths">
      <div class="bk3-path" id="bk3-path-banker"></div>
      <div class="bk3-path" id="bk3-path-detect"></div>
    </div>`;

  const verdictEl = body.querySelector(".bk3-verdict");
  const aOf = () => st.E.map((e, j) => e - st.C.reduce((s, row) => s + row[j], 0));

  function fillMat(id, title, mat, kind, editable) {
    const el = body.querySelector(id);
    el.dataset.kind = kind;
    el.innerHTML = `<div class="fa-dim bk3-mat-title">${esc(title)}</div>` + mat.map((row, i) => `
      <div class="fa-tr bk3-row mono"><span class="fa-dim">P${i + 1}</span>${row.map((v, j) =>
        `<input type="number" min="0" value="${v}" data-r="${i}" data-c="${j}" class="bk3-in"${editable ? "" : " disabled"}></div>`).join("")}`).join("");
    if (!editable) return;
    el.querySelectorAll(".bk3-in").forEach((inp) => inp.addEventListener("change", () => {
      const r = Number(inp.dataset.r), c = Number(inp.dataset.c);
      st[kind][r][c] = Math.max(0, Number(inp.value) || 0);
      drawAll();
    }));
  }

  function drawAll() {
    fillMat("#bk3-e", translate("现有总量"), [st.E], "E", false);
    fillMat("#bk3-a", translate("可用"), [aOf()], "A", false);
    fillMat("#bk3-c", translate("当前分配"), st.C, "C", true);
    fillMat("#bk3-r", translate("请求"), st.R, "R", true);
    const sel = body.querySelector(".bk3-req-proc");
    const cur = sel.value;
    sel.innerHTML = st.C.map((_, i) => `<option value="${i}">P${i + 1}</option>`).join("");
    if (cur) sel.value = cur;
  }

  function detection(C, R, A) {
    const n = C.length;
    const work = [...A];
    const done = Array(n).fill(false);
    const steps = [];
    while (true) {
      let picked = -1;
      for (let i = 0; i < n; i++) {
        if (!done[i] && R[i].every((v, j) => v <= work[j])) { picked = i; break; }
      }
      if (picked < 0) break;
      done[picked] = true;
      for (let j = 0; j < work.length; j++) work[j] += C[picked][j];
      steps.push({ pid: picked, work: [...work] });
    }
    const dead = [...Array(n).keys()].filter((i) => !done[i]);
    return { steps, dead, deadlock: dead.length > 0 };
  }

  body.querySelector(".bk3-detect").addEventListener("click", () => {
    const r = detection(st.C, st.R, aOf());
    verdictEl.innerHTML = r.deadlock
      ? `<span class="iv-kbadge iv-k-mem">${esc(translate("检测出死锁集合"))} { ${r.dead.map((p) => `P${p + 1}`).join(", ")} }</span>`
      : `<span class="iv-kbadge iv-k-irq">${esc(translate("无死锁, 全部进程可完成"))}</span>`;
  });

  body.querySelector(".bk3-banker").addEventListener("click", () => {
    const r = detection(st.C, st.R, aOf());
    verdictEl.innerHTML = r.deadlock
      ? `<span class="iv-kbadge iv-k-mem">${esc(translate("不安全状态, 银行家会事前拒绝引发此态的请求"))}</span>`
      : `<span class="iv-kbadge iv-k-irq">${esc(translate("安全状态, 序列"))} ${r.steps.map((s) => `P${s.pid + 1}`).join(" → ")}</span>`;
  });

  body.querySelector(".bk3-req").addEventListener("click", () => {
    const p = Number(body.querySelector(".bk3-req-proc").value);
    const req = [...body.querySelectorAll(".bk3-req-v")].map((inp) => Math.max(0, Number(inp.value) || 0));
    const over = req.some((v, j) => v > st.R[p][j]);
    const grantC = st.C.map((row) => [...row]);
    for (let j = 0; j < st.E.length; j++) grantC[p][j] += req[j];
    const grantA = st.E.map((e, j) => e - grantC.reduce((s, row) => s + row[j], 0));
    const feasible = grantA.every((v) => v >= 0);

    const det = feasible ? detection(grantC, st.R, grantA) : null;
    const bankerR = st.R.map((r) => [...r]);
    bankerR[p] = bankerR[p].map((v, j) => v - req[j]);
    const bank = feasible ? detection(grantC, bankerR, grantA) : null;

    const bankerOk = !over && feasible && bank && bank.deadlock === false;
    const detectOk = !over && feasible && det && det.deadlock === false;

    body.querySelector("#bk3-path-banker").innerHTML = `
      <div class="fa-dim bk3-mat-title">${esc(translate("避免路径, 事前拒绝"))}</div>
      <span class="iv-kbadge ${bankerOk ? "iv-k-irq" : "iv-k-mem"}">${bankerOk ? esc(translate("接受")) : over ? esc(translate("拒绝, 超出声明的请求")) : !feasible ? esc(translate("拒绝, 分配后现有总量不足")) : esc(translate("拒绝, 试分配后不安全"))}</span>
      ${bank && bank.deadlock === false ? `<div class="mono fa-dim">${esc(translate("序列"))} ${bank.steps.map((s) => `P${s.pid + 1}`).join(" → ")}</div>` : ""}`;

    body.querySelector("#bk3-path-detect").innerHTML = `
      <div class="fa-dim bk3-mat-title">${esc(translate("检测路径, 放行后计量"))}</div>
      <span class="iv-kbadge ${detectOk ? "iv-k-irq" : "iv-k-mem"}">${detectOk ? esc(translate("放行, 无死锁")) : over ? esc(translate("超出声明的请求, 系统层拒绝")) : !feasible ? esc(translate("分配后现有总量不足, 放行即失败")) : esc(translate("放行进入死锁"))}</span>
      ${det && det.deadlock ? `<div class="mono fa-dim">${esc(translate("死锁集合"))} { ${det.dead.map((q) => `P${q + 1}`).join(", ")} }</div>` : ""}`;
  });

  drawAll();
}

/* ---------------------------------------------------------------- mount */
export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("安全状态与银行家算法")}<span class="page-hint" title="${esc(translate("全部为页内模拟, 不读取系统状态。"))}">?</span></h1>
      <p>${translate("资源轨迹、安全序列搜索与多资源银行家的模拟。")}</p>
    </div>
    <div class="pw-wrap">
      <div id="bk-cards"></div>
    </div>`;
  const cards = el.querySelector("#bk-cards");

  function registerSection(sec) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      sec.classList.toggle("open");
    });
  }
  function makeSection(id, name, title, open) {
    const sec = document.createElement("section");
    sec.className = "sync-sec" + (open ? " open" : "");
    sec.dataset.size = "sm";
    sec.id = id;
    sec.dataset.sec = name;
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="${name}">
        <span class="sync-chevron"></span>
        <h2>${esc(title)}</h2>
        <span class="sync-sec-hint"></span>
        <span class="sync-sec-meta mono"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner"></div></div>`;
    cards.appendChild(sec);
    registerSection(sec);
    return sec.querySelector(".sync-sec-inner");
  }

  region1(makeSection("bk-sec-traj", "traj", translate("资源轨迹图"), true));
  region2(makeSection("bk-sec-single", "single", translate("单资源银行家"), true));
  region3(makeSection("bk-sec-multi", "multi", translate("多资源银行家与检测对照"), true));
}
