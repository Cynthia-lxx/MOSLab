/* fatsim — FAT file system lab (MOS 4.5.1 + 4.3.4 comparison, pure simulation
 * plus on-disk dirent structure dissection).
 *
 * Section 1 — FAT12/16/32 volume model: boot/reserved/FAT copies/root dir
 *   (FAT12/16) /data-area strip, a cluster grid driven by one op stream
 *   (create/append/truncate/delete with first-free allocation), the FAT table
 *   rendered as its own view (free / in-chain / EOC / deleted residue), and a
 *   per-file chain walk animation counting jumps across the cluster chain.
 *   Deleting keeps the FAT chain and only flags the dirent 0xE5 — the classic
 *   "deleted files are recoverable until overwritten" behaviour.
 * Section 2 — dirent dissection: a long file name is turned into the 8.3
 *   short name (tildes, case rules) plus the LFN entry sequence (13 UTF-16
 *   chars per entry, checksum, ordinal order on disk), every 32-byte entry
 *   painted as a hex view with per-field highlighting.
 * Section 3 — FAT vs i-node head-to-head: the same op (create/append/random
 *   read/hard link/delete) runs on a FAT chain model and an i-node model so
 *   the structural differences (O(n) chain walk vs level walks, no link
 *   metadata vs nlink, dangling chains vs reference counting) show up as
 *   side-by-side results.
 * Pure simulation — no OS calls at all.
 */
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";
import { icon } from "../icons.js";
import { apiPost, pickPath } from "../api.js";
import "../vendor/components/ui-slider/ui-slider.js";

const SPEEDS = { slow: 700, normal: 320, fast: 110 };
const MAX_OPS = 100000;
const ROOT_MAX = 64;            /* root dirent slots shown (model cap) */
const DIR_BYTES = 32;           /* one on-disk dirent */
const ROOT_SECTORS = 32;        /* 512 entries * 32B / 512B per sector (FAT12/16) */
const COLORS = ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7"];

const FAT_SPEC = {
  fat12: { eoc: 0xfff, bad: 0xff7, bits: 12, resv: 1, rootFixed: true, label: "FAT12" },
  fat16: { eoc: 0xffff, bad: 0xfff7, bits: 16, resv: 1, rootFixed: true, label: "FAT16" },
  fat32: { eoc: 0xfffffff, bad: 0xffffff7, bits: 32, resv: 32, rootFixed: false, label: "FAT32" },
};

/* deterministic pseudo-random for op streams (same seed, same stream) */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function hex(n, w) { return n.toString(16).toUpperCase().padStart(w, "0"); }

export async function mount(el) {
  /* ---- Page skeleton ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("FAT 文件系统实验室")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("卷布局与簇链区按 FAT12/16/32 三种位宽模拟建删增长与链走表；目录项区把长文件名拆成 8.3 短名与 LFN 目录项并逐字节剖析；对比区用同一操作在 FAT 链与 i-node 两种结构上并排演化。"))}">?</span></h1>
    </div>
    <div class="wlb-wrap" style="display:none">

      <section data-size="lg" class="sync-sec open" id="ft-sec-volume">
        <div class="sync-sec-head" data-sec="volume">
          <h2>${translate("卷布局与簇链")}</h2>
          <span class="sync-sec-hint">${translate("建删增长共享一条操作流，FAT 链走表可逐簇回放")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="ipc-controls">
            <button type="button" class="as-btn ft-play" data-tip="${translate("推进或暂停操作流")}">${translate("开始")}</button>
            <button type="button" class="as-btn ft-step" data-tip="${translate("推进一步（暂停时可用）")}">${translate("单步")}</button>
            <button type="button" class="as-btn ft-reset" data-tip="${translate("清空卷并重新生成操作流；簇数等结构性参数在复位时应用")}">${translate("复位")}</button>
            <select class="ipc-speed" title="${translate("每步间隔")}">
              <option value="slow">${translate("慢")}</option>
              <option value="normal" selected>${translate("中")}</option>
              <option value="fast">${translate("快")}</option>
            </select>
            <select class="ft-kind" title="${translate("FAT 条目位宽决定 EOC 值与最大簇数，三者按簇数划界")}">
              <option value="fat12">${translate("FAT12")}</option>
              <option value="fat16" selected>${translate("FAT16")}</option>
              <option value="fat32">${translate("FAT32")}</option>
            </select>
            <span class="ipc-strat-label">${translate("终止条件")}</span>
            <input type="number" class="ft-term mono" value="120" min="10" max="2000" step="10"
                   title="${translate("满足步数后停止推进")}">
          </div>
          <div class="ipc-params ft-params cols-3">
            <label class="ipc-param" title="${translate("数据区簇数，按 2 的幂取值")}">
              <span>${translate("簇数")}</span>
              <ui-slider data-p="clusters" min="5" max="9" value="7"></ui-slider>
              <b class="mono" data-clusters></b>
            </label>
            <label class="ipc-param" title="${translate("单簇覆盖的字节数，决定簇内零头的浪费量")}">
              <span>${translate("簇大小")}</span>
              <ui-slider data-p="spc" min="0" max="3" value="1"></ui-slider>
              <b class="mono" data-spc></b>
            </label>
            <label class="ipc-param" title="${translate("单次建文件或追加的最大簇数")}">
              <span>${translate("簇数上限")}</span>
              <ui-slider data-p="cap" min="2" max="8" value="4"></ui-slider>
              <b class="mono" data-cap></b>
            </label>
          </div>
          <div class="ft-strip" title="${translate("按扇区比例排列的卷布局，扇区数随簇数位宽与簇大小重算")}"></div>
          <div class="ft-grids">
            <div class="ft-grid-wrap">
              <span class="ft-grid-label">${translate("数据区")}</span>
              <div class="ft-clusters"></div>
            </div>
            <div class="ft-grid-wrap">
              <span class="ft-grid-label">${translate("FAT 表")}</span>
              <div class="ft-fatview"></div>
            </div>
          </div>
          <div class="ft-chips"></div>
          <div class="ft-walkline" hidden></div>
          <div class="ft-dir">
            <div class="ft-dir-head"><span>${translate("根目录")}</span><b class="mono" data-dircount></b></div>
            <div class="kv-table ft-dirlist"></div>
          </div>
        </div></div>
      </section>

      <section data-size="sm" class="sync-sec" id="ft-sec-dirent">
        <div class="sync-sec-head" data-sec="dirent">
          <h2>${translate("目录项与长文件名")}</h2>
          <span class="sync-sec-hint">${translate("短名推导，LFN 目录项与 32 字节逐字段剖析")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="ipc-controls">
            <input type="text" class="ft-lfn mono" value="Quarterly Report 2026.final.xlsx"
                   title="${translate("任意长文件名，生成短名与 LFN 目录项序列")}">
            <button type="button" class="as-btn ft-lfn-btn" data-tip="${translate("按 FAT 规则生成 8.3 短名与 LFN 目录项")}">${translate("生成目录项")}</button>
          </div>
          <div class="ft-sfn-row"></div>
          <div class="ft-dirents"></div>
        </div></div>
      </section>

      <section data-size="lg" class="sync-sec" id="ft-sec-vs">
        <div class="sync-sec-head" data-sec="vs">
          <h2>${translate("FAT 与 i-node 对比")}</h2>
          <span class="sync-sec-hint">${translate("同一操作在两种结构上并排演化")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="ipc-controls">
            <label class="ipc-param" title="${translate("随机访问的字节偏移，两个模型各自给出需要的读取次数")}">
              <span>${translate("访问偏移")}</span>
              <input type="number" class="ft-vs-off mono" value="20480" min="0" step="1024">
            </label>
            <button type="button" class="as-btn ft-vs-create" data-tip="${translate("两模型各建一个 24KB 文件")}">${translate("建文件")}</button>
            <button type="button" class="as-btn ft-vs-append" data-tip="${translate("两模型的文件各追加 8KB")}">${translate("追加")}</button>
            <button type="button" class="as-btn ft-vs-read" data-tip="${translate("按偏移读一字节，显示两种结构的寻址成本")}">${translate("随机访问")}</button>
            <button type="button" class="as-btn ft-vs-link" data-tip="${translate("为两个文件各建一个硬链接，观察链接元数据的差异")}">${translate("建硬链接")}</button>
            <button type="button" class="as-btn ft-vs-unlink" data-tip="${translate("各删一个链接名，对比簇释放与引用计数")}">${translate("删链接")}</button>
            <button type="button" class="as-btn ft-vs-clear" data-tip="${translate("清空对比区状态与结果行")}">${translate("复位")}</button>
          </div>
          <div class="ft-vs">
            <div class="ft-vs-col">
              <div class="ft-vs-title">FAT${translate("（簇链）")}</div>
              <div class="ft-vs-cells ft-fat-grid"></div>
              <div class="ft-vs-note" data-fat-note></div>
            </div>
            <div class="ft-vs-col">
              <div class="ft-vs-title">i-node${translate("（12 直接 + 一级间接）")}</div>
              <div class="ft-vs-cells ft-inode-grid"></div>
              <div class="ft-vs-note" data-inode-note></div>
            </div>
          </div>
          <div class="ft-vs-log"></div>
        </div></div>
      </section>

      <section data-size="lg" class="sync-sec" id="ft-sec-iso">
        <div class="sync-sec-head" data-sec="iso">
          <h2>${translate("ISO 9660 实况解析")}</h2>
          <span class="sync-sec-hint">${translate("真实镜像的 PVD 与目录记录逐字段")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="ipc-controls">
            <button type="button" class="as-btn ft-iso-pick" data-tip="${translate("选择本地 .iso 文件，只读解析（上限 2GB）")}">${translate("选择 .iso")}</button>
            <span class="ft-iso-name mono"></span>
          </div>
          <div class="ft-iso-err"></div>
          <div class="ft-iso" hidden>
            <div class="ft-iso-pvd">
              <div class="ft-iso-sub">${translate("主卷描述符 PVD")} <span class="mono">${translate("扇区 16")}</span></div>
              <div class="kv-table ft-iso-scalars"></div>
              <div class="ft-iso-hex"></div>
              <div class="ft-iso-legend"></div>
            </div>
            <div class="ft-iso-right">
              <div class="ft-iso-sub">${translate("目录树")}</div>
              <div class="ft-iso-tree"></div>
              <div class="ft-iso-sub">${translate("目录记录剖析")}</div>
              <div class="ft-iso-rec"></div>
            </div>
          </div>
        </div></div>
      </section>

    </div>

    <button type="button" id="ft-logbtn" class="fl-logbtn" data-tip="${translate("操作日志")}">
      ${icon("history")}<b id="ft-logcount" class="mono">0</b>
    </button>
    <div id="ft-logpop" class="fl-logpop" role="dialog" aria-label="${translate("操作日志")}">
      <div class="fl-logpop-head">
        <h3>${translate("操作日志")}</h3>
        <button type="button" class="fl-logpop-x" data-tip="${translate("关闭")}" aria-label="${translate("关闭")}">×</button>
      </div>
      <div id="ft-log" class="wlb-log"></div>
    </div>`;

  const wrapEl = el.querySelector(".wlb-wrap");
  const logEl = el.querySelector("#ft-log");
  const logBtn = el.querySelector("#ft-logbtn");
  const logPop = el.querySelector("#ft-logpop");
  const logCount = el.querySelector("#ft-logcount");
  el.querySelector(".fl-logpop-x").addEventListener("click", () => toggleLog(false));
  logBtn.addEventListener("click", () => toggleLog());
  function toggleLog(open = !logPop.classList.contains("on")) {
    logPop.classList.toggle("on", open);
    logBtn.classList.toggle("on", open);
  }
  function pushLog(html) {
    logs.unshift(`<span class="mono">#${String(logN++).padStart(3, "0")}</span> ${html}`);
    if (logs.length > 80) logs.pop();
    logEl.innerHTML = logs.map((l) => `<div class="wlb-log-row">${l}</div>`).join("");
    logCount.textContent = logN - 1;
  }
  const $ = (sel) => el.querySelector(sel);

  /* =====================================================================
   * Section 1 — volume model + op stream + chain walk
   * ===================================================================== */
  let kind = "fat16", spec = FAT_SPEC[kind];
  let clusters = 128, spcPow = 1, cap = 4, termN = 120;
  let steps = 0, logN = 1;
  const logs = [];
  let fat = new Uint32Array(0);
  let freeList = [];              /* logical free clusters (2-based, ascending) */
  let dirEntries = [];            /* root dir view: {name, cls, deleted, first, size} */
  let active = new Map();         /* name -> {first, clusters, cls, size} */
  let deleted = [];               /* residue: {name, first, cls, clusters} snapshot */
  let nextFile = 1, nextColor = 0;
  let timer = null, gen = null;
  let lastTouched = null;           /* clusters touched by the last applied op (flash mark) */
  let prevChipNames = new Set(), prevDirNames = new Set();   /* enter-animation diff */

  function chainFrom(start) {
    const out = [];
    let c = start;
    while (c >= 2 && c < fat.length + 2) {
      const v = fat[c - 2];
      out.push(c);
      if (v >= spec.bad || v === 0) break;
      c = v - 2;
    }
    return out;
  }

  function allocChain(n) {
    if (freeList.length < n) return null;
    const got = freeList.splice(0, n);   /* first-free order → natural fragmentation */
    for (let i = 0; i < got.length - 1; i++) fat[got[i] - 2] = got[i + 1];
    fat[got[got.length - 1] - 2] = spec.eoc;
    pruneResidue(got);
    return got;
  }

  function releaseClusters(list) {
    freeList = [...freeList, ...list].sort((a, b) => a - b);
  }

  /* FAT semantics: a deleted chain's values stay on disk until reused.
     When an allocated cluster lands on a residue chain, the recoverable
     part of that chain ends there. */
  function pruneResidue(got) {
    for (const d of deleted) {
      const hit = d.clusters.findIndex((c) => got.includes(c));
      if (hit >= 0) {
        d.clusters = d.clusters.slice(0, hit);
        if (!d.clusters.length) deleted.splice(deleted.indexOf(d), 1);
      }
    }
  }

  function opGen() {
    const rnd = mulberry32(0xf57a);
    return function () {
      const r = rnd();
      const names = [...active.keys()];
      if (r < 0.35 || names.length === 0) {
        return { t: "create", n: 1 + Math.floor(rnd() * cap) };
      }
      const name = names[Math.floor(rnd() * names.length)];
      if (r < 0.65) return { t: "append", name, n: 1 + Math.floor(rnd() * cap) };
      if (r < 0.8) return { t: "truncate", name, n: 1 + Math.floor(rnd() * cap) };
      return { t: "delete", name };
    };
  }

  function opApply(op) {
    const color = COLORS[nextColor % COLORS.length];
    if (op.t === "create") {
      const name = `FILE${String(nextFile).padStart(2, "0")}`;
      if (dirEntries.length >= ROOT_MAX) return { ok: false, note: translate("根目录已满") };
      const got = allocChain(op.n);
      if (!got) return { ok: false, note: translate("卷空间不足") };
      nextFile++; nextColor++;
      active.set(name, { first: got[0], clusters: got, cls: color, size: op.n });
      dirEntries.push({ name, cls: color, deleted: false, first: got[0], size: op.n });
      lastTouched = new Set(got);
      pushLog(`<span class="mono">${esc(name)}</span> ${esc(translate("建文件"))} ${op.n} ${esc(translate("簇"))} <span class="ft-logdot ${color}"></span>${esc(translate("首簇"))} <span class="mono">${got[0]}</span>`);
      return { ok: true, note: translate("建文件"), name, color };
    }
    const f = active.get(op.name);
    if (!f) return { ok: false, note: translate("文件不存在") };
    if (op.t === "append") {
      const oldTail = f.clusters[f.clusters.length - 1];
      const got = allocChain(op.n);
      if (!got) return { ok: false, note: translate("卷空间不足") };
      fat[oldTail - 2] = got[0];
      f.clusters.push(...got);
      f.size += op.n;
      const d = dirEntries.find((d) => d.name === op.name);
      if (d) d.size = f.size;
      lastTouched = new Set([oldTail, ...got]);
      pushLog(`<span class="mono">${esc(op.name)}</span> ${esc(translate("追加"))} ${op.n} ${esc(translate("簇"))} → <span class="mono">${got.join(", ")}</span>`);
      return { ok: true, note: translate("追加"), name: op.name, color: f.cls };
    }
    if (op.t === "truncate") {
      if (f.clusters.length <= op.n) return { ok: false, note: translate("截断量超过文件") };
      const drop = f.clusters.splice(f.clusters.length - op.n, op.n);
      fat[f.clusters[f.clusters.length - 1] - 2] = spec.eoc;
      releaseClusters(drop);      /* FAT keeps the freed entries' values on disk */
      f.size -= op.n;
      const d = dirEntries.find((d) => d.name === op.name);
      if (d) d.size = f.size;
      lastTouched = new Set([f.clusters[f.clusters.length - 1], ...drop]);
      pushLog(`<span class="mono">${esc(op.name)}</span> ${esc(translate("截断"))} ${op.n} ${esc(translate("簇"))} → ${esc(translate("释放"))} <span class="mono">${drop.join(", ")}</span>`);
      return { ok: true, note: translate("截断"), name: op.name, color: f.cls };
    }
    if (op.t === "delete") {
      /* FAT reality: the dirent's first byte becomes 0xE5 and the clusters
         are handed back, but the FAT chain values stay on disk — recoverable
         until reused. The residue stays visible until overwritten. */
      const d = dirEntries.find((d) => d.name === op.name);
      if (d) d.deleted = true;
      deleted.push({ name: op.name, first: f.first, cls: f.cls, clusters: [...f.clusters] });
      active.delete(op.name);
      releaseClusters(f.clusters);
      lastTouched = new Set(f.clusters);
      pushLog(`<span class="mono">${esc(op.name)}</span> ${esc(translate("删除"))} · ${esc(translate("目录项 0xE5，链值留在盘上"))}`);
      return { ok: true, note: translate("删除"), name: op.name, color: f.cls };
    }
    return { ok: false, note: "?" };
  }

  function step() {
    if (steps >= termN) return false;
    if (!gen) gen = opGen();
    const op = gen();
    const r = opApply(op);
    const touched = r.ok ? lastTouched : null;
    lastTouched = null;
    steps++;
    renderVolume(touched);
    return true;
  }

  function reset() {
    stopPlay();
    spec = FAT_SPEC[kind];
    fat = new Uint32Array(clusters);
    freeList = Array.from({ length: clusters }, (_, i) => i + 2);
    dirEntries = []; active = new Map(); deleted = [];
    nextFile = 1; nextColor = 0; steps = 0; gen = null;
    walkChain = null; walkIdx = 0;
    prevChipNames = new Set(); prevDirNames = new Set();
    buildGrids();
    renderVolume();
    pushLog(`${esc(translate("复位"))} · ${esc(spec.label)} ${clusters} ${esc(translate("簇"))}`);
  }

  /* fixed cell DOM, built once per volume size: renderVolume then only
     updates classes/text, which is what makes the color transitions run */
  function buildGrids() {
    gridEl.innerHTML = Array.from({ length: clusters }, (_, i) =>
      `<i class="ft-cell" data-c="${i + 2}"></i>`).join("");
    fatEl.innerHTML = Array.from({ length: clusters }, (_, i) =>
      `<i class="ft-cell free" data-c="${i + 2}">0</i>`).join("");
  }

  let playing = false;
  function startPlay() {
    playing = !playing;
    $(".ft-play").textContent = playing ? translate("暂停") : translate("开始");
    if (playing) {
      timer = setInterval(() => {
        if (!step() || steps >= termN) stopPlay();
      }, SPEEDS[$(".ipc-speed").value] ?? SPEEDS.normal);
    } else clearInterval(timer);
  }
  function stopPlay() {
    playing = false;
    const b = el.querySelector(".ft-play");
    if (b) b.textContent = translate("开始");
    if (timer) clearInterval(timer);
    timer = null;
  }

  /* ---- rendering ---- */
  const stripEl = el.querySelector(".ft-strip");
  const gridEl = el.querySelector(".ft-clusters");
  const fatEl = el.querySelector(".ft-fatview");
  const chipsEl = el.querySelector(".ft-chips");
  const walkEl = el.querySelector(".ft-walkline");

  function renderStrip() {
    const spc = 1 << spcPow;
    const fatSecs = Math.ceil((clusters + 2) * spec.bits / 8 / 512);
    const parts = [
      { key: "boot", label: translate("引导扇区"), secs: 1 },
      { key: "resv", label: translate("保留区"), secs: spec.resv - 1 },
      { key: "fat", label: "FAT#1 + FAT#2", secs: fatSecs * 2 },
    ];
    if (spec.rootFixed) parts.push({ key: "root", label: translate("根目录区"), secs: ROOT_SECTORS });
    parts.push({ key: "data", label: translate("数据区"), secs: clusters * spc });
    const total = parts.reduce((s, p) => s + p.secs, 0);
    let acc = 0;
    stripEl.innerHTML = parts.filter((p) => p.secs > 0).map((p) => {
      const from = acc; acc += p.secs;
      return `<div class="ft-strip-part ${p.key}" style="flex: ${p.secs} 1 14px"
        title="${esc(p.label)} · ${esc(translate("扇区"))} ${from}–${acc - 1} (${p.secs})">
        <span class="fl-v7-lb">${esc(p.label)}</span><span class="mono ft-strip-n">${p.secs}</span></div>`;
    }).join("");
    let note = el.querySelector(".ft-strip-note");
    if (!note) {
      note = document.createElement("div");
      note.className = "ft-strip-note";
      stripEl.after(note);
    }
    note.innerHTML = `<span class="mono">${total}</span> ${esc(translate("扇区"))} × 512 B · ${esc(translate("簇"))} = <span class="mono">${spc * 512} B</span>`;
  }

  function renderVolume(touched = null) {
    renderStrip();
    /* cluster grid: one cell per cluster, colored by owning file.
       The DOM is built once and only classes/text update per step, so the
       color transition (Animate Everything) actually animates. */
    const owner = new Map();          /* cluster -> {cls, deleted} */
    for (const [name, f] of active) {
      for (const c of f.clusters) owner.set(c - 2, { cls: f.cls, del: false, name });
    }
    for (const d of deleted) {
      for (const c of d.clusters) owner.set(c - 2, { cls: d.cls, del: true, name: d.name });
    }
    for (let i = 0; i < clusters; i++) {
      const cell = gridEl.children[i];
      const o = owner.get(i);
      const cls = `ft-cell${o ? ` filled ${o.cls}${o.del ? " del" : ""}` : ""}${touched?.has(i + 2) ? " just" : ""}`;
      const title = o ? `${o.name} · ${translate("簇")} ${i + 2}` : `${translate("空闲簇")} ${i + 2}`;
      if (cell.className !== cls) cell.className = cls;
      const t = ` ${title}`;
      if (cell.getAttribute("title") !== t) cell.setAttribute("title", t);
    }
    /* FAT view: value semantics, same in-place update */
    for (let i = 0; i < clusters; i++) {
      const cell = fatEl.children[i];
      const v = fat[i];
      let cls = "free", txt = "0";
      if (v === 0x1) { const o = owner.get(i); if (o && !o.del) { cls = o.cls; } txt = "…"; }
      else if (v === spec.eoc) { const o = owner.get(i); cls = o ? `${o.cls} eoc` : "eoc"; txt = "EOC"; }
      else if (v >= spec.bad) { cls = "bad"; txt = "BAD"; }
      else if (v >= 2) { const o = owner.get(v - 2); cls = o ? `${o.cls}${o.del ? " residue" : ""}` : "residue"; txt = String(v); }
      if (touched?.has(i + 2)) cls += " just";
      if (cell.className !== cls) cell.className = `ft-cell ${cls}`;
      if (cell.textContent !== txt) cell.textContent = txt;
    }
    /* chips + dir list + stats, with enter animations on new rows */
    const used = [...owner.values()].filter((o) => !o.del).length;
    const frag = fragRatio();
    const prevChips = prevChipNames;
    prevChipNames = new Set(active.keys());
    chipsEl.innerHTML = [...active.entries()].map(([name, f]) => {
      const jumps = chainJumps(f.clusters);
      const fresh = !prevChips.has(name) && prevChips.size > 0 ? " in" : "";
      return `<button type="button" class="ft-chip${fresh}" data-walk="${esc(name)}"
        title="${esc(translate("走这条簇链，逐簇回放跳转"))}">
        <i class="ft-logdot ${f.cls}"></i>${esc(name)} <b class="mono">${f.clusters.length}</b>
        <span class="mono ft-chip-j">${jumps} ${esc(translate("跳"))}</span></button>`;
    }).join("") + deleted.map((d) => `
      <span class="ft-chip del"><i class="ft-logdot ${d.cls}"></i>${esc(d.name)} <b class="mono">0xE5</b></span>`).join("");
    const dirList = el.querySelector(".ft-dirlist");
    const prevDirs = prevDirNames;
    prevDirNames = new Set(dirEntries.map((d) => d.name));
    const dirRows = dirEntries.map((d) => `
      <div class="kv-row${d.deleted ? " ft-dir-deleted" : ""}${!prevDirs.has(d.name) && prevDirs.size > 0 ? " row-in" : ""}">
        <span class="mono">${d.deleted ? "E5" : esc(d.name)}</span>
        <span class="mono">${esc(translate("首簇"))} ${d.first}</span>
        <span class="mono">${d.size} ${esc(translate("簇"))}</span>
        <span>${d.deleted ? esc(translate("已删除（链仍在）")) : esc(translate("在用"))}</span>
      </div>`).join("");
    dirList.innerHTML = dirRows || `<div class="kv-row"><span>${esc(translate("空目录"))}</span></div>`;
    el.querySelector("[data-dircount]").textContent = `${dirEntries.filter((d) => !d.deleted).length}/${ROOT_MAX}`;
    renderStats(used, frag);
  }

  function fragRatio() {
    /* fraction of chain links that are not physically adjacent */
    let links = 0, adj = 0;
    const collect = (chains) => { for (const ch of chains) {
      for (let i = 0; i < ch.length - 1; i++) { links++; if (ch[i + 1] === ch[i] + 1) adj++; }
    } };
    collect([...active.values()].map((f) => f.clusters));
    return links ? 1 - adj / links : 0;
  }

  function chainJumps(ch) {
    let j = 0;
    for (let i = 0; i < ch.length - 1; i++) if (ch[i + 1] !== ch[i] + 1) j++;
    return j;
  }

  function renderStats(used, frag) {
    let bar = el.querySelector(".ft-stats");
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "ft-stats";
      el.querySelector(".ft-grids").after(bar);
    }
    const usedTxt = `${used}/${clusters}`, fragTxt = `${Math.round(frag * 100)}%`;
    const usedB = bar.querySelector("[data-used]"), fragB = bar.querySelector("[data-frag]");
    if (!usedB) {
      bar.innerHTML = `
        <span>${esc(translate("已用簇"))} <b class="mono" data-used>${usedTxt}</b></span>
        <span>${esc(translate("碎片率"))} <b class="mono" data-frag>${fragTxt}</b></span>
        <span class="ft-stats-hint" title="${esc(translate("碎片率为链中非相邻跳的比例，顺序首个空闲分配在删增交错后必然碎片化"))}">?</span>`;
      return;
    }
    if (usedB.textContent !== usedTxt) {
      usedB.textContent = usedTxt;
      usedB.classList.remove("bump");
      void usedB.offsetWidth;      /* restart the animation on every change */
      usedB.classList.add("bump");
    }
    if (fragB.textContent !== fragTxt) {
      fragB.textContent = fragTxt;
      fragB.classList.remove("bump");
      void fragB.offsetWidth;
      fragB.classList.add("bump");
    }
  }

  /* ---- chain walk animation ---- */
  let walkChain = null, walkIdx = 0, walkTimer = null;
  chipsEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-walk]");
    if (!btn) return;
    const f = active.get(btn.dataset.walk);
    if (!f) return;
    startWalk(f.clusters, f.cls, btn.dataset.walk);
  });

  function startWalk(chain, cls, name) {
    stopWalk();
    walkChain = chain; walkIdx = 0;
    walkEl.hidden = false;
    walkEl.innerHTML = `<span class="ft-walk-name"><i class="ft-logdot ${cls}"></i>${esc(name)}</span><span class="ft-walk-path mono"></span>`;
    const pathEl = walkEl.querySelector(".ft-walk-path");
    const tick = () => {
      if (walkIdx >= walkChain.length) { stopWalk(); return; }
      const c = walkChain[walkIdx];
      pathEl.innerHTML += `<span class="ft-walk-step on" data-c="${c}">${c}</span>` +
        (walkIdx < walkChain.length - 1 ? `<span class="ft-walk-arrow">→</span>` : `<span class="ft-walk-arrow">EOC</span>`);
      gridEl.querySelectorAll(".ft-cell.on").forEach((x) => x.classList.remove("on"));
      fatEl.querySelectorAll(".ft-cell.on").forEach((x) => x.classList.remove("on"));
      gridEl.querySelector(`[data-c="${c}"]`)?.classList.add("on");
      fatEl.querySelector(`[data-c="${c}"]`)?.classList.add("on");
      walkIdx++;
    };
    tick();
    walkTimer = setInterval(tick, SPEEDS[$(".ipc-speed").value] ?? SPEEDS.normal);
  }
  function stopWalk() {
    if (walkTimer) clearInterval(walkTimer);
    walkTimer = null;
    walkEl.querySelectorAll(".ft-walk-step").forEach((s) => s.classList.remove("on"));
  }

  /* ---- controls wiring ---- */
  $(".ft-play").addEventListener("click", startPlay);
  $(".ft-step").addEventListener("click", () => { if (!playing) step(); });
  $(".ft-reset").addEventListener("click", reset);
  $(".ft-kind").addEventListener("change", (e) => { kind = e.target.value; spec = FAT_SPEC[kind]; reset(); });
  el.querySelector(".ft-term").addEventListener("change", (e) => {
    termN = Math.max(10, Math.min(2000, Number(e.target.value) || 120));
    e.target.value = termN;
  });
  function applyParams() {
    clusters = 2 ** Number($('ui-slider[data-p="clusters"]').value);
    cap = Number($('ui-slider[data-p="cap"]').value);
    spcPow = Number($('ui-slider[data-p="spc"]').value);
    $('[data-clusters]').textContent = clusters;
    $('[data-spc]').textContent = ["512 B", "1 KB", "2 KB", "4 KB"][spcPow];
    $('[data-cap]').textContent = cap;
  }
  el.querySelectorAll('.ipc-param ui-slider').forEach((sl) => {
    sl.addEventListener("ui-change", () => { applyParams(); reset(); });
  });

  /* =====================================================================
   * Section 2 — 8.3 short name + LFN dirent dissection
   * ===================================================================== */
  const lfnIn = el.querySelector(".ft-lfn");
  const takenShort = new Set();   /* short names generated this session feed the ~N dedup */
  function lfnChecksum(name) {
    let sum = 0;
    for (let i = 0; i < 11; i++) sum = (((sum & 1) << 7) + (sum >> 1) + name.charCodeAt(i)) & 0xff;
    return sum;
  }
  function shortName(lfn, taken) {
    const dot = lfn.lastIndexOf(".");
    let base = (dot > 0 ? lfn.slice(0, dot) : lfn).toUpperCase().replace(/[ .]/g, "");
    let ext = (dot > 0 ? lfn.slice(dot + 1) : "").toUpperCase().replace(/[ .]/g, "").slice(0, 3);
    if (!base) base = "___";
    const stem = base.slice(0, 6);
    let n = 1, sfn;
    do {
      sfn = stem + "~" + n + (ext ? "." + ext : "");
      n++;
    } while (taken.has(sfn));
    return sfn;
  }
  function lfnParts(lfn) {
    const chars = [...lfn];
    const parts = [];
    for (let i = 0; i < chars.length; i += 13) {
      let seg = chars.slice(i, i + 13).map((c) => c.charCodeAt(0));
      if (chars.length <= i + 13) seg.push(0x0000);
      while (seg.length < 13) seg.push(0xffff);
      parts.push(seg);
    }
    return parts;
  }
  function direntBytes(fields) {
    /* fields: [ {off, len, val} ... ] painted into 32 bytes */
    const b = new Array(32).fill(0);
    for (const f of fields) {
      if (f.val instanceof Array) {
        for (let i = 0; i < f.len; i++) b[f.off + i] = (f.val[i] ?? 0xffff) & 0xff;
        for (let i = 0; i < f.len; i += 2) {
          const u = f.val[i / 2] ?? 0xffff;
          b[f.off + i] = u & 0xff; b[f.off + i + 1] = (u >> 8) & 0xff;
        }
      } else {
        for (let i = 0; i < f.len; i++) b[f.off + i] = (f.val >> (8 * i)) & 0xff;
      }
    }
    return b;
  }
  function paintHex(b, fields) {
    /* ImHex-style lines: offset + two 8-byte groups + ASCII column; byte
       spans carry the field class, tooltip and the number inspector */
    const rows = Math.ceil(b.length / 16);
    const lines = [];
    for (let r = 0; r < rows; r++) {
      const hexCells = [];
      const ascCells = [];
      for (let i = 0; i < 16; i++) {
        const off = r * 16 + i;
        if (off >= b.length) break;
        const fld = fields.find((f) => off >= f.off && off < f.off + f.len);
        hexCells.push(`<span class="ft-hexb${b[off] === 0 ? " z" : ""} ${fld ? "f-" + fld.cls : ""}" data-inspect="n:${b[off]}"
          title="${fld ? esc(translate(fld.name) + " · " + fld.tip) : ""}">${hex(b[off], 2)}</span>`);
        if (i === 7) hexCells.push(" ");
        const ch = b[off] >= 32 && b[off] < 127 ? String.fromCharCode(b[off]) : ".";
        ascCells.push(`<span data-inspect="c:${b[off]}"${b[off] === 0 ? ' class="z"' : ""}>${esc(ch)}</span>`);
      }
      const offTxt = `0x${hex(r * 16, 2)}`;
      lines.push(`<div class="ft-hexline"><span class="ft-hexoff" data-inspect="n:${offTxt}">${offTxt}</span>  ${hexCells.join(" ")}  <span class="ft-hexasc">${ascCells.join("")}</span></div>`);
    }
    return `<div class="ft-hex">${lines.join("")}</div>`;
  }
  function fieldLegend(fields) {
    return `<div class="ft-legend kv-table">` + fields.map((f) => `
      <div class="kv-row"><span class="ft-legend-dot f-${f.cls}">${esc(translate(f.name))}</span>
      <span class="mono">${f.off}+${f.len}</span><span>${esc(f.tip)}</span></div>`).join("") + `</div>`;
  }

  const SFN_FIELDS = (clsMap) => [
    { off: 0, len: 8, cls: "name", name: "DIR_Name", tip: translate("短名主体，空格补齐") },
    { off: 8, len: 3, cls: "ext", name: "DIR_Ext", tip: translate("扩展名，无点存储") },
    { off: 11, len: 1, cls: "attr", name: "DIR_Attr", tip: translate("属性位，0x20 归档") },
    { off: 12, len: 1, cls: "rsv", name: "NT 保留", tip: translate("大小写保留标记（NT 系统）") },
    { off: 13, len: 1, cls: "cts", name: "DIR_CrtTimeTenth", tip: translate("创建时间 10ms 位") },
    { off: 14, len: 10, cls: "time", name: "时间戳组", tip: translate("创建/访问/修改时间与日期") },
    { off: 22, len: 4, cls: "time", name: "时间戳组", tip: translate("访问/修改日期") },
    { off: 26, len: 2, cls: "clus", name: "DIR_FstClusLO", tip: translate("首簇号低 16 位") },
    { off: 28, len: 4, cls: "size", name: "DIR_FileSize", tip: translate("文件字节数（目录为 0）") },
  ];
  const LFN_FIELDS = (chk) => [
    { off: 0, len: 1, cls: "ord", name: "LDIR_Ord", tip: translate("序号，末项带 0x40 标志") },
    { off: 1, len: 10, cls: "name1", name: "LDIR_Name1", tip: translate("名片段 1，5 个 UTF-16 字符") },
    { off: 11, len: 1, cls: "attr", name: "LDIR_Attr", tip: translate("固定 0x0F，标识 LFN 项") },
    { off: 12, len: 1, cls: "type", name: "LDIR_Type", tip: translate("固定 0") },
    { off: 13, len: 1, cls: "chk", name: "LDIR_Chksum", tip: translate(`短名检验和 0x${hex(chk, 2)}`) },
    { off: 14, len: 12, cls: "name2", name: "LDIR_Name2", tip: translate("名片段 2，6 个 UTF-16 字符") },
    { off: 26, len: 2, cls: "rsv", name: "LDIR_FstClusLO", tip: translate("LFN 项固定 0") },
    { off: 28, len: 4, cls: "name3", name: "LDIR_Name3", tip: translate("名片段 3，2 个 UTF-16 字符") },
  ];

  function doLfn() {
    const lfn = lfnIn.value.trim() || lfnIn.value;
    if (!lfn) return;
    const sfn = shortName(lfn, takenShort);
    takenShort.add(sfn);
    const base11 = sfn.replace(".", "").padEnd(11, " ").slice(0, 11);
    const chk = lfnChecksum(base11);
    const parts = lfnParts(lfn);
    const sfnBytes = direntBytes([
      { off: 0, len: 8, cls: "name", val: base11.slice(0, 8) },
      { off: 8, len: 3, cls: "ext", val: (sfn.split(".")[1] ?? "").padEnd(3) },
      { off: 11, len: 1, cls: "attr", val: 0x20 },
      { off: 12, len: 1, cls: "rsv", val: 0x18 },
      { off: 13, len: 1, cls: "cts", val: 50 },
      { off: 14, len: 2, cls: "time", val: 0x6000 },
      { off: 16, len: 2, cls: "time", val: 0x6d4d },
      { off: 18, len: 2, cls: "time", val: 0x6d4d },
      { off: 20, len: 2, cls: "time", val: 0x5ae1 },
      { off: 22, len: 2, cls: "time", val: 0x6d4d },
      { off: 24, len: 2, cls: "time", val: 0x5ae1 },
      { off: 26, len: 2, cls: "clus", val: 7 },
      { off: 28, len: 4, cls: "size", val: 524288 },
    ]);
    const lfnBlocks = parts.map((seg, idx) => {
      const ord = parts.length - idx;         /* stored last-part-first */
      const first = idx === parts.length - 1;
      const b = direntBytes([
        { off: 0, len: 1, cls: "ord", val: ord | (first ? 0x40 : 0) },
        { off: 1, len: 10, cls: "name1", val: seg.slice(0, 5) },
        { off: 11, len: 1, cls: "attr", val: 0x0f },
        { off: 12, len: 1, cls: "type", val: 0 },
        { off: 13, len: 1, cls: "chk", val: chk },
        { off: 14, len: 12, cls: "name2", val: seg.slice(5, 11) },
        { off: 26, len: 2, cls: "rsv", val: 0 },
        { off: 28, len: 4, cls: "name3", val: seg.slice(11, 13) },
      ]);
      const chars = seg.map((u) => (u === 0xffff ? "" : u === 0 ? "" : String.fromCharCode(u))).join("");
      return { ord, first, bytes: b, chars, fields: LFN_FIELDS(chk) };
    });
    el.querySelector(".ft-sfn-row").innerHTML = `
      <div class="kv-table">
        <div class="kv-row"><span>${esc(translate("长文件名"))}</span><span class="mono">${esc(lfn)}</span></div>
        <div class="kv-row"><span>8.3 ${esc(translate("短名"))}</span><span class="mono">${esc(sfn)}</span><span>${esc(translate("主体截 6 字符加序号，扩展名截 3"))}</span></div>
        <div class="kv-row"><span>${esc(translate("检验和"))}</span><span class="mono">0x${hex(chk, 2)}</span><span>${esc(translate("短名逐字节循环右移累加，LFN 项用它绑定归属"))}</span></div>
      </div>`;
    const sfnFields = SFN_FIELDS();
    el.querySelector(".ft-dirents").innerHTML =
      `<div class="ft-dirent"><div class="ft-dirent-tag mono">${esc(translate("短名目录项"))} · ${esc(sfn)}</div>${paintHex(sfnBytes, sfnFields)}${fieldLegend(sfnFields)}</div>` +
      lfnBlocks.map((b) => `
        <div class="ft-dirent"><div class="ft-dirent-tag mono">LFN #${b.ord}${b.first ? ` ${esc(translate("末项 0x40"))}` : ""} · ${esc(b.chars || "…")}</div>${paintHex(b.bytes, b.fields)}</div>`).join("") +
      `<div class="ft-dir-note">${esc(translate("LFN 项按末项在前存放，紧跟短名项；短名项的首簇与大小才是真身"))}</div>`;
    pushLog(`<span class="mono">${esc(translate("目录项"))}</span> ${esc(lfn)} → ${esc(sfn)} · LFN×${lfnBlocks.length}`);
  }
  $(".ft-lfn-btn").addEventListener("click", doLfn);
  lfnIn.addEventListener("keydown", (e) => { if (e.key === "Enter") doLfn(); });

  /* =====================================================================
   * Section 3 — FAT vs i-node head-to-head
   * ===================================================================== */
  const VS_CLUSTERS = 64, VS_BLOCK = 1024, VS_DIRECT = 12, VS_INDENT = 64;
  let fatSide, inoSide;
  const fatGridEl = el.querySelector(".ft-fat-grid");
  const inoGridEl = el.querySelector(".ft-inode-grid");
  const fatNoteEl = el.querySelector("[data-fat-note]");
  const inoNoteEl = el.querySelector("[data-inode-note]");
  const vsLogEl = el.querySelector(".ft-vs-log");

  function vsReset() {
    fatSide = { free: Array.from({ length: VS_CLUSTERS }, (_, i) => i + 2), files: new Map(), next: 1 };
    inoSide = { free: Array.from({ length: VS_CLUSTERS }, (_, i) => i), inode: { nlink: 0, blocks: [], ind: [] }, next: 1 };
    vsLogEl.innerHTML = "";
    vsRender();
    vsRow(translate("就绪"), "—", "—");
  }

  function vsRender() {
    const own = new Map();
    for (const [name, f] of fatSide.files) for (const c of f) own.set(c, name);
    fatGridEl.innerHTML = Array.from({ length: VS_CLUSTERS }, (_, i) => {
      const o = own.get(i + 2);
      return `<i class="ft-cell ${o ? "filled c0" : ""}" title="${esc(translate("簇"))} ${i + 2}"></i>`;
    }).join("");
    const iown = new Set(inoSide.inode.blocks);
    inoGridEl.innerHTML = Array.from({ length: VS_CLUSTERS }, (_, i) => {
      return `<i class="ft-cell ${iown.has(i) ? "filled c3" : ""}" title="${esc(translate("块"))} ${i}"></i>`;
    }).join("");
    const fl = fatSide.files.get("A");
    fatNoteEl.innerHTML = fl
      ? `<span class="mono">${esc("A: " + fl.join("→") + "→EOC")}</span>`
      : `<span class="mono">—</span>`;
    const il = inoSide.inode;
    inoNoteEl.innerHTML = `<span class="mono">nlink=${il.nlink} · ${esc(translate("直接"))} ${Math.min(il.blocks.length, VS_DIRECT)} · ${esc(translate("间接"))} ${Math.max(0, il.blocks.length - VS_DIRECT)}</span>`;
  }

  function vsRow(op, fatMsg, inoMsg) {
    vsLogEl.innerHTML += `<div class="ft-vs-row">
      <span class="ft-vs-op">${esc(op)}</span>
      <span class="mono">${fatMsg}</span>
      <span class="mono">${inoMsg}</span></div>`;
  }

  function vsCreate() {
    const n = 24 * 1024 / VS_BLOCK;    /* 24 KB = 24 clusters/blocks */
    if (fatSide.free.length < n) return vsRow(translate("建文件"), translate("空间不足"), "—");
    const got = fatSide.free.splice(0, n);
    fatSide.files.set("A", got);
    if (inoSide.free.length < n) return vsRow(translate("建文件"), "—", translate("空间不足"));
    inoSide.inode.blocks = inoSide.free.splice(0, n);
    inoSide.inode.nlink = 1;
    inoSide.inode.ind = inoSide.inode.blocks.slice(VS_DIRECT);
    vsRender();
    vsRow(translate("建文件"), `${translate("首簇")} ${got[0]} → … · ${translate("共")} ${n} ${translate("簇")}`,
      `${translate("直接")} ${Math.min(n, VS_DIRECT)} + ${translate("间接")} ${Math.max(0, n - VS_DIRECT)}`);
  }

  function vsAppend() {
    const n = 8 * 1024 / VS_BLOCK;
    const f = fatSide.files.get("A");
    if (!f || inoSide.inode.blocks.length === 0) return vsRow(translate("追加"), translate("先建文件"), translate("先建文件"));
    if (fatSide.free.length < n || inoSide.free.length < n) return vsRow(translate("追加"), translate("空间不足"), translate("空间不足"));
    const more = fatSide.free.splice(0, n);
    f.push(...more);
    const moreI = inoSide.free.splice(0, n);
    inoSide.inode.blocks.push(...moreI);
    inoSide.inode.ind = inoSide.inode.blocks.slice(VS_DIRECT);
    vsRender();
    vsRow(translate("追加"), `+${n} · ${translate("旧尾簇的 FAT 值改指新簇")}`, `+${n} · ${translate("间接表扩一项")}`);
  }

  function vsRead() {
    const off = Math.max(0, Number(el.querySelector(".ft-vs-off").value) || 0);
    const f = fatSide.files.get("A");
    if (!f || inoSide.inode.blocks.length === 0) return vsRow(translate("随机访问"), translate("先建文件"), translate("先建文件"));
    const idx = Math.floor(off / VS_BLOCK);
    const hops = Math.min(idx, f.length - 1);
    let hopsActual = 0;
    for (let i = 0; i < hops; i++) if (f[i + 1] !== f[i] + 1) hopsActual++;
    const levels = idx < VS_DIRECT ? 0 : 1;
    vsRow(`${translate("随机访问")} @${off}`,
      `${translate("沿链走")} ${hops} ${translate("簇")} · ${translate("其中跳跃")} ${hopsActual}`,
      `${translate("级数")} ${levels} · ${translate("读块")} ${idx < VS_DIRECT ? VS_DIRECT : VS_INDENT + 1}`);
  }

  function vsLink() {
    if (!fatSide.files.get("A")) return vsRow(translate("建硬链接"), translate("先建文件"), translate("先建文件"));
    fatSide.files.set("B", [...fatSide.files.get("A")]);
    inoSide.inode.nlink++;
    vsRender();
    vsRow(translate("建硬链接"),
      `${translate("目录项复制，两名字同首簇；无链接计数，删一名即释放簇链，另一名悬空")}`,
      `nlink ${inoSide.inode.nlink - 1}→${inoSide.inode.nlink} · ${translate("数据本体不动")}`);
  }

  function vsUnlink() {
    const hasB = fatSide.files.delete("B");
    const was = inoSide.inode.nlink;
    if (was > 1) inoSide.inode.nlink--;
    else if (was === 1) { inoSide.inode.nlink = 0; inoSide.free.push(...inoSide.inode.blocks); inoSide.inode.blocks = []; }
    vsRender();
    vsRow(translate("删链接"),
      hasB ? translate("B 的目录项清掉，簇链原样释放，A 成悬空名") : translate("没有可删的链接名"),
      was > 1 ? `nlink ${was}→${inoSide.inode.nlink}` : translate("nlink 归零，块释放"));
  }

  $(".ft-vs-create").addEventListener("click", vsCreate);
  $(".ft-vs-append").addEventListener("click", vsAppend);
  $(".ft-vs-read").addEventListener("click", vsRead);
  $(".ft-vs-link").addEventListener("click", vsLink);
  $(".ft-vs-unlink").addEventListener("click", vsUnlink);
  $(".ft-vs-clear").addEventListener("click", vsReset);

  /* =====================================================================
   * Section 4 — ISO 9660 live parsing (MOS 4.5.3)
   * ===================================================================== */
  const isoNameEl = el.querySelector(".ft-iso-name");
  const isoErrEl = el.querySelector(".ft-iso-err");
  const isoWrapEl = el.querySelector(".ft-iso");
  const isoTreeEl = el.querySelector(".ft-iso-tree");
  const isoRecEl = el.querySelector(".ft-iso-rec");
  const isoPickBtn = el.querySelector(".ft-iso-pick");
  let isoPath = null, isoData = null;
  const isoExpanded = new Map();      /* lbn -> entries */
  let isoSelectedLbn = -1, isoSelectedName = "";

  async function isoLoad(path) {
    isoPickBtn.disabled = true;
    isoErrEl.textContent = "";
    try {
      isoPath = path;
      isoData = await apiPost("/api/fs/iso/parse", { path });
      isoExpanded.clear();
      isoExpanded.set(isoData.rootLbn, isoData.root);
      isoNameEl.textContent = `${isoData.path.split(/[\\/]/).pop()} · ${isoData.block} B/${translate("块")}`;
      renderIsoScalars();
      renderIsoPvd();
      renderIsoTree();
      isoRecEl.innerHTML = `<span class="ft-dir-note">${esc(translate("点击树行查看其目录记录"))}</span>`;
      isoWrapEl.hidden = false;
      pushLog(`<span class="mono">${esc(translate("ISO 解析"))}</span> ${esc(path.split(/[\\/]/).pop())} · ${isoData.root.length - 2} ${esc(translate("项"))}`);
    } catch (err) {
      isoErrEl.textContent = String(err?.message ?? err);
      isoWrapEl.hidden = true;
    } finally {
      isoPickBtn.disabled = false;
    }
  }

  function renderIsoScalars() {
    const d = isoData;
    const quoted = (f) => (d.pvd.fields.find((x) => x.name === f)?.tip ?? "").match(/^'([^']*)'/)?.[1] ?? "";
    const rows = [
      [translate("镜像大小"), `${d.sizeBytes} B`],
      [translate("逻辑块大小"), `${d.block} B`],
      [translate("根目录 LBN"), d.rootLbn],
      [translate("卷标识"), quoted("Volume Identifier")],
      [translate("系统标识"), quoted("System Identifier")],
    ];
    el.querySelector(".ft-iso-scalars").innerHTML =
      rows.map((r) => `<div class="kv-row"><span>${esc(r[0])}</span><span class="mono">${esc(String(r[1]))}</span></div>`).join("");
  }

  function renderIsoPvd() {
    const p = isoData.pvd;
    el.querySelector(".ft-iso-hex").innerHTML = paintHex(p.hexBytes, p.fields);
    el.querySelector(".ft-iso-legend").innerHTML = fieldLegend(p.fields);
  }

  function isoRow(entry, level) {
    const open = entry.isDir && isoExpanded.has(entry.lbn);
    const caret = entry.isDir
      ? `<span class="ft-iso-caret">${open ? "▾" : "▸"}</span>`
      : `<span class="ft-iso-caret sp"></span>`;
    const dotCls = entry.name === "." || entry.name === ".." ? "" : (entry.isDir ? "c3" : "c0");
    return `<div class="ft-iso-row${entry.isDir ? " dir" : ""}${entry.name === "." || entry.name === ".." ? " special" : ""}${isoSelectedLbn === entry.lbn && isoSelectedName === entry.name ? " sel" : ""}"
      data-lbn="${entry.lbn}" data-name="${esc(entry.name)}" data-dir="${entry.isDir ? 1 : 0}"
      style="padding-left: ${8 + level * 18}px" title="${esc(entry.name)} · LBN ${entry.lbn}">
      ${caret}<i class="ft-logdot ${dotCls}"></i>
      <span class="ft-iso-nm">${esc(entry.name)}</span>
      <span class="mono ft-iso-meta">${entry.isDir ? esc(translate("目录")) : `${entry.size} B`} · LBN ${entry.lbn}</span>
    </div>`;
  }

  function renderIsoTree() {
    /* depth-first over expanded directories; dot entries stay hidden */
    let html = "";
    const walk = (lbn, level) => {
      for (const e of (isoExpanded.get(lbn) ?? [])) {
        if (e.name === "." || e.name === "..") continue;
        html += isoRow(e, level);
        if (e.isDir && isoExpanded.has(e.lbn)) walk(e.lbn, level + 1);
      }
    };
    if (isoData) walk(isoData.rootLbn, 0);
    isoTreeEl.innerHTML = html || `<span class="ft-dir-note">${esc(translate("空目录"))}</span>`;
  }

  isoTreeEl.addEventListener("click", async (e) => {
    const row = e.target.closest(".ft-iso-row");
    if (!row || !isoData) return;
    const lbn = Number(row.dataset.lbn);
    const isDir = row.dataset.dir === "1";
    const name = row.dataset.name;
    isoSelectedLbn = lbn; isoSelectedName = name;
    /* the clicked entry's dissected record comes from the cached list */
    let entry = null;
    const findIn = (l) => { for (const x of (isoExpanded.get(l) ?? [])) {
      if (x.name === "." || x.name === "..") continue;   /* dot entries point back up the tree */
      if (x.name === name && x.lbn === lbn) entry = x;
      if (isoExpanded.has(x.lbn) && x.isDir) findIn(x.lbn);
    } };
    findIn(isoData.rootLbn);
    if (isDir && !isoExpanded.has(lbn) && entry) {
      try {
        const sub = await apiPost("/api/fs/iso/ls", { path: isoPath, lbn });
        isoExpanded.set(lbn, sub.entries);
        pushLog(`<span class="mono">${esc(translate("目录展开"))}</span> ${esc(name)} · ${sub.entries.length - 2} ${esc(translate("项"))}`);
      } catch (err) {
        isoErrEl.textContent = String(err?.message ?? err);
      }
    } else if (isDir && isoExpanded.has(lbn)) {
      isoExpanded.delete(lbn);      /* collapse */
    }
    renderIsoTree();
    if (entry && entry.name !== "." && entry.name !== "..") {
      isoRecEl.innerHTML = `<div class="ft-dirent-tag mono">LBN ${entry.lbn} · ${esc(entry.name)}</div>` +
        paintHex(entry.recBytes, entry.recFields) + fieldLegend(entry.recFields);
    }
  });

  isoPickBtn.addEventListener("click", async () => {
    const p = await pickPath("file");
    if (p) isoLoad(p);
  });

  /* ---- smart accordion ----
   * Sections carry data-size="lg|sm". Opening an lg section collapses all
   * the others and merges every closed one into a single collapsed bar (one
   * row with a button per section), freeing the vertical space the large
   * body needs. Opening a small section only collapses the lg ones — small
   * closed sections keep their own bars, nothing merges. */
  const sections = { volume: $("#ft-sec-volume"), dirent: $("#ft-sec-dirent"), vs: $("#ft-sec-vs"), iso: $("#ft-sec-iso") };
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
      closed.map((s) => `<button type="button" data-open="${s.id}">${esc(s.querySelector("h2").textContent)}</button>`).join("");
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-open]");
      if (!b) return;
      for (const s of Object.values(sections)) s.classList.remove("open");
      sections[b.dataset.open.replace("ft-sec-", "")].classList.add("open");
      applyAccordion();
    });
    el.querySelector(".wlb-wrap").appendChild(bar);
  }
  el.querySelectorAll(".sync-sec-head[data-sec]").forEach((head) => {
    head.addEventListener("click", () => {
      const sec = head.closest(".sync-sec");
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) {
          if (s === sec) continue;
          /* opening an lg section closes everything; a small one only
             collapses the lg sections, other small ones stay as they are */
          if (sec.dataset.size === "lg" || s.dataset.size === "lg") s.classList.remove("open");
        }
      }
      sec.classList.toggle("open", !wasOpen);
      applyAccordion();
    });
  });

  /* ---- mount ---- */
  wrapEl.style.display = "";
  applyParams();
  reset();
  doLfn();
  vsReset();
  applyAccordion();
  assembleOnce(wrapEl, ":scope > .sync-sec, :scope > .panel");
  pushLog(`<span class="mono">${esc(translate("页面就绪"))}</span>`);
}
