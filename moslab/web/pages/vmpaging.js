/* vmpaging — virtual memory & paging (MOS 3.3 + 3.5.3 + 3.7, live + sim mix).
 *
 * Sections:
 * - x64 four-level translation walk (3.3.4): a typed (or handed-over) virtual
 *   address splits into PML4/PDPT/PD/PT/offset bit ranges and walks level by
 *   level. Real VAs from the address space work; the page table contents are
 *   synthesized (user mode cannot read the real tables — this is a structure
 *   demo from the MMU's point of view, complementary to addressspace's OS view).
 * - TLB speedup lab (3.3.3): one access stream drives two policies (with TLB
 *   LRU / always walk), the curve compares running effective access time.
 * - Page size facts (3.5.3): GetSystemInfo + GetLargePageMinimum + a neutral
 *   SeLockMemoryPrivilege probe (live, millisecond-scale).
 * - WOW64 segment descriptors (3.7): x64 native mode has flat segments; the
 *   32-bit view is shown through a suspended SysWOW64 child's descriptors
 *   (explicit deep-scan button, short cache).
 * Controls follow the ipc paradigm; i18n literals per the usual discipline.
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { claim } from "../handoff.js";
import { assembleOnce } from "../motion.js";
import "../vendor/components/ui-slider/ui-slider.js";

const SPEEDS = { slow: 700, normal: 320, fast: 110 };

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* deterministic table content for the walk demo (same VA, same walk) */
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hex(n, w) {
  return "0x" + n.toString(16).toUpperCase().padStart(w, "0");
}

function kvRow(label, val, tip = "", mono = false, inspect = "") {
  /* Standing user rule: multi-field data renders as a key-value table,
     never as loose inline chips. */
  const attr = inspect ? ` data-inspect="${inspect}"` : "";
  return `<div class="kv-row"${tip ? ` title="${esc(tip)}"` : ""}>`
    + `<span class="k">${esc(label)}</span><span class="v${mono ? " mono" : ""}"${attr}><b>${esc(val)}</b></span></div>`;
}

export async function mount(el) {
  const handed = claim("vmpaging");
  const handedAddr = handed?.type === "vaddr" ? String(handed.payload?.addr || "") : "";

  /* ---- Page skeleton ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("虚拟内存与分页")}<span class="page-hint" title="${esc(translate("四级走表按 x64 结构合成演示，TLB 对比与页面大小实况互相独立；真实虚拟地址可以从地址空间发送过来。"))}">?</span></h1>
    </div>
    <div class="wlb-wrap" style="display:none">

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("x64 四级翻译走表")}</h3>
          <span class="table-meta">${translate("PML4 / PDPT / PD / PT / 页内偏移")}</span>
        </div>
        <div class="vmp-va-row">
          <input id="vmp-va" class="mono" type="text" spellcheck="false" maxlength="18"
                 placeholder="${translate("输入 48 位以内的虚拟地址")}"
                 title="${translate("接受 0x 前缀的十六进制虚拟地址，地址空间页的区域基址可以直接发送过来")}">
          <button id="vmp-walk-btn" type="button" class="as-btn" data-tip="${translate("按位段拆分并逐级走表")}">${translate("走表")}</button>
          <span id="vmp-va-err" class="vmp-err"></span>
        </div>
        <div id="vmp-bits" class="vmp-bits"></div>
        <div id="vmp-walk" class="vmp-walk"></div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("TLB 加速对比")}</h3>
          <span class="table-meta">${translate("同一访问流，有 TLB 与无 TLB 两种策略")}</span>
        </div>
        <div class="ipc-controls">
          <button type="button" class="as-btn ipc-play" data-tip="${translate("推进或暂停模拟")}">${translate("开始")}</button>
          <button type="button" class="as-btn ipc-step" data-tip="${translate("推进一步（暂停时可用）")}">${translate("单步")}</button>
          <button type="button" class="as-btn ipc-reset" data-tip="${translate("清空两条曲线并重新生成访问流，TLB 条数等参数在复位时应用")}">${translate("复位")}</button>
          <select class="ipc-speed" title="${translate("每步间隔")}">
            <option value="slow">${translate("慢")}</option>
            <option value="normal" selected>${translate("中")}</option>
            <option value="fast">${translate("快")}</option>
          </select>
          <span class="ipc-strat-label">${translate("终止条件")}</span>
          <input type="number" class="ipc-term mono" value="400" min="10" max="10000" step="10"
                 title="${translate("满足步数后停止推进")}">
        </div>
        <div class="ipc-params pr-params cols-3">
          <label class="ipc-param" title="${translate("TLB 全相联条目数，超出即按 LRU 淘汰")}">
            <span>${translate("TLB 条数")}</span>
            <ui-slider data-p="tlb" min="1" max="64" value="16"></ui-slider>
            <b class="mono" data-tlb></b>
          </label>
          <label class="ipc-param" title="${translate("访问流随机取页的范围大小，越小局部性越强")}">
            <span>${translate("工作集页数")}</span>
            <ui-slider data-p="ws" min="16" max="1024" value="128"></ui-slider>
            <b class="mono" data-ws></b>
          </label>
          <label class="ipc-param" title="${translate("落入热页子集（前 10% 页面）的访问占比")}">
            <span>${translate("热点集中度")}</span>
            <ui-slider data-p="hot" min="0" max="95" value="80"></ui-slider>
            <b class="mono" data-hot></b>
          </label>
        </div>
        <div class="kv-table" id="vmp-tlb-stats"></div>
        <div class="pr-stage">
          <div class="pr-curve-wrap">
            <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
              <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
              <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
              <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
              <path class="pr-line c0" d="" pathLength="1"></path>
              <path class="pr-line c2" d="" pathLength="1"></path>
            </svg>
            <span class="pr-axis" style="top: 8.3%">500ns</span>
            <span class="pr-axis" style="top: 52.1%">250ns</span>
            <span class="pr-axis" style="top: 95.8%">0</span>
            <div class="pr-curve-tip" hidden></div>
          </div>
          <div class="pr-rows">
            <div class="pr-row c0" title="${translate("TLB 命中只需一次页表查询之外的额外延迟，未命中按四级逐内存访问计费")}">
              <span class="pr-algo-name">${translate("有 TLB")}</span>
              <span class="pr-badge"></span>
              <span class="pr-stats"><i>${translate("命中率")}</i><b class="mono" data-hr>—</b><i>${translate("有效访存")}</i><b class="mono" data-eat>—</b></span>
            </div>
            <div class="pr-row c2" title="${translate("无 TLB 的对照组，每次访问都完整走四级页表")}">
              <span class="pr-algo-name">${translate("无 TLB")}</span>
              <span class="pr-badge"></span>
              <span class="pr-stats"><i>${translate("有效访存")}</i><b class="mono" data-eat-off>—</b></span>
            </div>
          </div>
        </div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("页面大小实况")}</h3>
        </div>
        <div id="vmp-ps" class="kv-table"></div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("WOW64 段描述符")}</h3>
          <span class="table-meta">${translate("x64 原生段已展平，32 位视图经 SysWOW64 子进程呈现")}</span>
          <button id="vmp-wow64" type="button" class="as-btn risk-mid" data-tip="${translate("启动一个挂起的 32 位子进程读取其段描述符，随后立即结束它")}">${translate("深扫")}</button>
        </div>
        <div id="vmp-sel-out"></div>
      </section>
    </div>
    <div id="vmp-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;

  const wrapEl = el.querySelector(".wlb-wrap");
  const vaIn = el.querySelector("#vmp-va");
  const vaErr = el.querySelector("#vmp-va-err");
  const bitsEl = el.querySelector("#vmp-bits");
  const walkEl = el.querySelector("#vmp-walk");

  /* ---- 1. four-level translation walk ---- */
  const LEVELS = [
    { key: "pml4", label: "PML4", hi: 47, lo: 39 },
    { key: "pdpt", label: "PDPT", hi: 38, lo: 30 },
    { key: "pd", label: "PD", hi: 29, lo: 21 },
    { key: "pt", label: "PT", hi: 20, lo: 12 },
  ];

  let walkTimers = [];

  function clearWalkAnim() {
    for (const t of walkTimers) clearTimeout(t);
    walkTimers = [];
  }

  function motionScale() {
    return Math.max(Number(getComputedStyle(document.documentElement)
      .getPropertyValue("--motion-scale")) || 1, 0.001);
  }

  function renderBits(va) {
    const segs = [
      ...LEVELS.map((l) => ({
        label: l.label, bits: l.hi - l.lo + 1, range: `${l.hi}:${l.lo}`,
        val: Number((va >> BigInt(l.lo)) & 0x1FFn),
      })),
      { label: translate("页内偏移"), bits: 12, range: "11:0", val: Number(va & 0xFFFn) },
    ];
    bitsEl.innerHTML = segs.map((s) => `
      <div class="vmp-bit" style="--w:${(s.bits / 48) * 100}%">
        <span class="vmp-bit-name">${esc(s.label)}</span>
        <b class="mono" data-inspect="n:${s.val}">${s.val}</b>
        <span class="vmp-bit-range mono">[${s.range}]</span>
      </div>`).join("");
  }

  function renderWalk(va) {
    clearWalkAnim();
    const rng = mulberry32(Number(va & 0xFFFFFFFFn) ^ Number(va >> 32n));
    // synthesize the four tables: each level's entry holds the next table's frame
    const frames = LEVELS.map(() => 0x1000n + BigInt(Math.floor(rng() * 0xFFFFF)));
    const finalFrame = 0x1000n + BigInt(Math.floor(rng() * 0xFFFFF));
    const offset = va & 0xFFFn;
    const phys = (finalFrame << 12n) | offset;
    const pml4Base = 0x1000n + BigInt(Math.floor(rng() * 0xFFFFF));   // synthesized CR3
    const rows = LEVELS.map((l, i) => {
      const idx = Number((va >> BigInt(l.lo)) & 0x1FFn);
      const tableBase = i === 0 ? pml4Base : frames[i - 1];
      return { ...l, idx, i,
        tableBase: hex(Number(tableBase) * 4096, 12),
        entry: hex(Number(frames[i]), 6),
        nextBase: hex(Number(frames[i]) * 4096, 12) };
    });
    const attrs = { rw: Math.floor(rng() * 2), nx: Math.floor(rng() * 2) };

    walkEl.innerHTML = rows.map((r) => `
      <div class="vmp-walk-row">
        <span class="vmp-lvl">${esc(r.label)}[${r.range ?? r.hi + ":" + r.lo}]</span>
        <span class="mono vmp-idx" data-inspect="n:${r.idx}">${translate("索引")} ${r.idx} (${hex(r.idx, 3)})</span>
        <span class="mono vmp-tb" data-inspect="a:${r.tableBase}">${translate("表基址")} ${r.tableBase}</span>
        <span class="mono vmp-ent">${r.i < 3 ? translate("表项指向") + ` <span data-inspect="a:${r.nextBase}">${r.nextBase}</span>` : `${translate("页表项")} <span data-inspect="a:${r.entry}">${r.entry}</span>`}</span>
      </div>`).join("") + `
      <div class="vmp-walk-row vmp-final">
        <span class="vmp-lvl">${translate("物理地址")}</span>
        <span class="mono vmp-phys" data-inspect="a:${hex(Number(phys), 12)}">${hex(Number(phys), 12)}</span>
        <span class="mono vmp-attr">${translate("页帧")} <span data-inspect="a:${hex(Number(finalFrame), 6)}">${hex(Number(finalFrame), 6)}</span> · 4KB · ${attrs.rw ? "RW" : "RO"} · ${attrs.nx ? "NX" : "X"}</span>
      </div>`;

    // step-by-step reveal (Animate Everything, motion-scale aware)
    const scale = motionScale();
    const step = Math.max(90, 150 * scale);
    const rowsAll = [...walkEl.children];
    rowsAll.forEach((r) => r.classList.add("wait"));
    rowsAll.forEach((r, i) => {
      walkTimers.push(setTimeout(() => {
        r.classList.remove("wait");
        r.classList.add("in");
      }, i * step + 60));
    });
  }

  function doWalk() {
    const raw = vaIn.value.trim().replace(/^0x/i, "").replace(/\s+/g, "");
    if (!raw || !/^[0-9a-f]+$/i.test(raw)) {
      vaErr.textContent = translate("无效的十六进制地址");
      return;
    }
    const va = BigInt("0x" + raw);
    if (va > 0xFFFFFFFFFFFFn || va === 0n) {
      vaErr.textContent = translate("超出 48 位用户空间范围");
      return;
    }
    vaErr.textContent = "";
    renderBits(va);
    renderWalk(va);
  }
  el.querySelector("#vmp-walk-btn").addEventListener("click", doWalk);
  vaIn.addEventListener("keydown", (e) => { if (e.key === "Enter") doWalk(); });
  if (handedAddr) { vaIn.value = handedAddr; }

  /* ---- 2. TLB speedup lab ---- */
  const TLB_LAT = 1, MEM = 100, LEVELS_N = 4;   // ns-scale model constants
  const HIT_EAT = TLB_LAT + MEM;                // 101ns
  const MISS_EAT = TLB_LAT + LEVELS_N * MEM + MEM;  // 501ns

  let tlbN = 16, wsPages = 128, hotPct = 80;
  let termN = 400, steps = 0, hits = 0, sumOn = 0, sumOff = 0;
  let histOn = [], histOff = [];
  let dispOn = [], dispOff = [];
  let tlbMap = new Map();   // vpn -> true, insertion order = LRU
  let gen = null;
  let rafId = 0;

  const statsEl = el.querySelector("#vmp-tlb-stats");
  const linePaths = [...el.querySelectorAll(".pr-line")];
  const curveWrap = el.querySelector(".pr-curve-wrap");
  const tipEl = el.querySelector(".pr-curve-tip");
  const playBtn = el.querySelector(".ipc-play");
  const stepBtn = el.querySelector(".ipc-step");
  const resetBtn = el.querySelector(".ipc-reset");
  const speedSel = el.querySelector(".ipc-speed");
  const termIn = el.querySelector(".ipc-term");
  let timer = null;
  let speed = "normal";

  function makeGen() {
    const hotCount = Math.max(1, Math.round(wsPages * 0.1));
    return () => {
      if (Math.random() * 100 < hotPct) return Math.floor(Math.random() * hotCount);
      return hotCount + Math.floor(Math.random() * (wsPages - hotCount));
    };
  }

  function renderStats() {
    const hrRaw = steps ? (hits / steps * 100).toFixed(1) : "";
    const hr = steps ? hrRaw + "%" : "—";
    const eatOnRaw = steps ? (sumOn / steps).toFixed(0) : "";
    const eatOn = steps ? eatOnRaw + "ns" : "—";
    const eatOffRaw = steps ? (sumOff / steps).toFixed(0) : "";
    const eatOff = steps ? eatOffRaw + "ns" : "—";
    const spdRaw = steps && sumOn ? (sumOff / sumOn).toFixed(2) : "";
    statsEl.innerHTML = [
      kvRow(translate("访问数"), String(steps), "", false, steps ? `n:${steps}` : ""),
      kvRow(translate("命中率"), hr, translate("TLB 命中的访问占比，随热点集中度上升"), true, hrRaw ? `d:${hrRaw}` : ""),
      kvRow(translate("有效访存（有 TLB）"), eatOn, "", true, eatOnRaw ? `d:${eatOnRaw}` : ""),
      kvRow(translate("有效访存（无 TLB）"), eatOff, "", true, eatOffRaw ? `d:${eatOffRaw}` : ""),
      kvRow(translate("加速比"), spdRaw ? spdRaw + "×" : "—",
        translate("无 TLB 与有 TLB 的平均有效访存时间之比"), true, spdRaw ? `d:${spdRaw}` : ""),
    ].join("");
    el.querySelector("[data-hr]").textContent = hr;
    el.querySelector("[data-eat]").textContent = eatOn;
    el.querySelector("[data-eat-off]").textContent = eatOff;
    if (steps) {
      el.querySelector("[data-hr]").dataset.inspect = `d:${hrRaw}`;
      el.querySelector("[data-eat]").dataset.inspect = `d:${eatOnRaw}`;
      el.querySelector("[data-eat-off]").dataset.inspect = `d:${eatOffRaw}`;
    }
    el.querySelectorAll("#vmp-tlb-stats b").forEach((b) => {
      b.classList.remove("wlb-changed"); void b.offsetWidth; b.classList.add("wlb-changed");
    });
  }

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

  const Y_MAX = 550;   // ns scale of the curve area (miss cost 501 fits below the top grid)

  function ptsFor(hist) {
    const span = Math.max(1, termN - 1);
    return hist.map((v, i) => [(i / span) * 600, 115 - (v / Y_MAX) * 105]);
  }

  function paintLines() {
    linePaths[0].setAttribute("d", smoothPath(dispOn));
    linePaths[1].setAttribute("d", smoothPath(dispOff));
  }

  function tickLines() {
    rafId = 0;
    const scale = motionScale();
    const now = performance.now();
    const tOn = ptsFor(histOn), tOff = ptsFor(histOff);
    const k = Math.min(1, (now - (tickLines._t0 || now)) / (200 * scale));
    const e = 1 - Math.pow(1 - k, 3);
    const morph = (disp, tgt) => {
      if (!tgt.length) return [];
      const from = disp.length ? disp[disp.length - 1][1] : tgt[tgt.length - 1][1];
      return tgt.map((pt, i) => [pt[0], i === tgt.length - 1 ? from + (pt[1] - from) * e : pt[1]]);
    };
    dispOn = morph(dispOn, tOn);
    dispOff = morph(dispOff, tOff);
    paintLines();
    if (k < 1) { rafId = requestAnimationFrame(tickLines); } else { tickLines._t0 = null; }
  }

  function pushCurve() {
    tickLines._t0 = performance.now();
    if (!rafId) rafId = requestAnimationFrame(tickLines);
  }

  function doStep() {
    if (steps >= termN) return translate("已达步数上限");
    const vpn = gen();
    steps++;
    // policy A: TLB (LRU)
    let hit = tlbMap.has(vpn);
    if (hit) {
      tlbMap.delete(vpn);
      tlbMap.set(vpn, true);
      hits++;
      sumOn += HIT_EAT;
    } else {
      sumOn += MISS_EAT;
      tlbMap.set(vpn, true);
      if (tlbMap.size > tlbN) tlbMap.delete(tlbMap.keys().next().value);
    }
    // policy B: always walk
    sumOff += MISS_EAT;
    histOn.push(sumOn / steps);
    histOff.push(sumOff / steps);
    el.querySelector(".pr-row.c0 .pr-badge").textContent = hit ? translate("命中") : translate("缺失");
    el.querySelector(".pr-row.c0 .pr-badge").className = `pr-badge ${hit ? "" : "fault"}`;
    renderStats();
    pushCurve();
    if (steps >= termN) return translate("已达步数上限");
    return "";
  }

  function resetSim() {
    steps = 0; hits = 0; sumOn = 0; sumOff = 0;
    histOn = []; histOff = []; dispOn = []; dispOff = [];
    tlbMap = new Map();
    gen = makeGen();
    paintLines();
    renderStats();
    el.querySelector(".pr-row.c0 .pr-badge").textContent = "";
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
      }
    }, SPEEDS[speed]);
  });
  stepBtn.addEventListener("click", () => { if (!timer) doStep(); });
  resetBtn.addEventListener("click", () => {
    const was = !!timer;
    if (timer) { clearInterval(timer); timer = null; playBtn.textContent = translate("开始"); }
    resetSim();
    if (was) playBtn.click();
  });
  speedSel.addEventListener("change", () => {
    speed = speedSel.value;
    if (timer) { clearInterval(timer); timer = null; playBtn.click(); }
  });
  termIn.addEventListener("change", () => {
    termN = Math.max(10, Math.min(10000, Number(termIn.value) || 400));
    termIn.value = termN;
  });

  function applyParams() {
    tlbN = Number(el.querySelector('ui-slider[data-p="tlb"]').value);
    wsPages = Number(el.querySelector('ui-slider[data-p="ws"]').value);
    hotPct = Number(el.querySelector('ui-slider[data-p="hot"]').value);
    el.querySelector("[data-tlb]").textContent = String(tlbN);
    el.querySelector("[data-ws]").textContent = String(wsPages);
    el.querySelector("[data-hot]").textContent = hotPct + "%";
    el.querySelector("[data-tlb]").dataset.inspect = `n:${tlbN}`;
    el.querySelector("[data-ws]").dataset.inspect = `n:${wsPages}`;
    el.querySelector("[data-hot]").dataset.inspect = `n:${hotPct}`;
  }
  el.querySelectorAll(".ipc-param ui-slider").forEach((sl) => {
    sl.addEventListener("ui-change", () => { applyParams(); resetSim(); });
  });

  /* ---- 3. page size facts + 4. WOW64 deep scan ---- */
  const psEl = el.querySelector("#vmp-ps");
  const selOut = el.querySelector("#vmp-sel-out");
  const wowBtn = el.querySelector("#vmp-wow64");

  async function loadPagesizes() {
    try {
      const d = await apiGet("/api/mm/vmpaging/pagesizes");
      const lp = d.lock_privilege || {};
      psEl.innerHTML = [
        kvRow(translate("页大小"), `${d.page_size} B`, translate("GetSystemInfo dwPageSize，页粒度数据的基本单位"), true, `s:${d.page_size}`),
        kvRow(translate("分配粒度"), `${d.alloc_granularity} B`, translate("VirtualAlloc 区域对齐的最小单位"), true, `s:${d.alloc_granularity}`),
        kvRow(translate("大页最小值"), d.large_page_min ? `${d.large_page_min} B (${d.large_page_min_pages} ${translate("页")})` : "—", "", true, d.large_page_min ? `s:${d.large_page_min}` : ""),
        kvRow(translate("用户空间范围"), `0x10000 … ${d.max_app_addr.replace(/^0x0+/, "0x")}`,
          `${translate("GetSystemInfo 应用地址范围")} ${d.min_app_addr} – ${d.max_app_addr}`, true, `a:${d.max_app_addr}`),
        kvRow(translate("大页特权"), lp.present ? (lp.enabled ? translate("已启用") : translate("已持有未启用")) : translate("未持有"),
          translate("SeLockMemoryPrivilege 的中性探测，本页不做任何提权操作")),
      ].join("");
    } catch (err) {
      psEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }
  }

  async function loadWow64(refresh) {
    wowBtn.disabled = true;
    wowBtn.textContent = translate("扫描中…");
    try {
      const d = await apiGet(`/api/mm/vmpaging/wow64${refresh ? "?refresh=true" : ""}`);
      selOut.innerHTML = `
        <table class="as-table wsv-tbl">
          <thead><tr>
            <th>${translate("段")}</th><th>${translate("选择器")}</th><th>${translate("存在")}</th>
            <th>${translate("基址")}</th><th>${translate("界限")}</th><th>${translate("粒度")}</th>
            <th>${translate("DPL")}</th><th>${translate("类型")}</th>
          </tr></thead>
          <tbody>${d.items.map((s) => {
            const ins = (t, v) => (s.queried && v != null ? ` data-inspect="${t}:${v}"` : "");
            return `
            <tr>
              <td><b>${esc(s.name)}</b></td>
              <td class="mono"${ins("n", s.sel)}>${s.sel}</td>
              <td>${s.queried ? (s.present ? "✓" : "✕") : `<span class="dim">${translate("不可查询")}</span>`}</td>
              <td class="mono"${ins("a", s.base)}>${s.base}</td>
              <td class="mono"${ins("s", s.limit)}>${s.limit}</td>
              <td>${s.queried ? (s.granularity ? "4KB" : "1B") : "—"}</td>
              <td class="mono"${ins("n", s.dpl)}>${s.queried ? s.dpl : "—"}</td>
              <td class="mono"${ins("n", `0x${s.type.toString(16)}`)}>${s.queried ? "0x" + s.type.toString(16) : "—"}</td>
            </tr>`;
          }).join("")}</tbody>
        </table>
        <div class="wsv-split-legend">${translate("CS 与 SS/DS/ES 为 32 位平铺段，基址 0 界限 4GB，FS 指向 32 位 TEB；GS 的 32 位视图不可见")}</div>`;
      wowBtn.textContent = translate("重新扫描");
      wowBtn.title = translate("丢弃缓存并重新执行");
      wowBtn.dataset.cached = "1";
    } catch (err) {
      selOut.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
      wowBtn.textContent = translate("深扫");
    } finally {
      wowBtn.disabled = false;
    }
  }
  wowBtn.addEventListener("click", () => loadWow64(wowBtn.dataset.cached === "1"));

  /* ---- mount ---- */
  wrapEl.style.display = "";
  el.querySelector("#vmp-loading").style.display = "none";
  applyParams();
  resetSim();
  if (handedAddr) doWalk();   // a handed-over VA walks right away (cheap, no compute)
  assembleOnce(wrapEl, ":scope > .wlb-sec");
  loadPagesizes();
}
