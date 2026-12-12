/* fslayout — file allocation structure lab (MOS 4.3.2 / 4.3.5 / 4.4.1 / 4.5.2, pure simulation).
 *
 * Section 1 — five file implementations side by side on one op stream:
 *   contiguous / linked / indexed / i-node (multilevel) / log-structured (LFS).
 *   Every create / append / truncate / delete op paints all five bitmaps and
 *   the per-file pointer structures; the stats row shows occupied blocks,
 *   external fragmentation (only contiguous pays it) and each implementation's
 *   metadata cost, with the free structure (4.4.1) embedded per row.
 * Section 2 — LFS in depth (4.3.5): user writes buffer up and land in the log
 *   one full segment at a time; rewrites stale old blocks in place in the log;
 *   the cleaner drains low-usage segments (cost/benefit (1-u)/(1+u), age
 *   weighting, threshold slider); write amplification tracks the ~1/(1-u)
 *   model live; a checkpoint + forced crash replays the log back into a
 *   consistent state. The same math runs SSD FTLs (append / GC / WA / TRIM).
 * Section 3 — V7 i-node walk (4.5.2, vmpaging walk paradigm): byte offset →
 *   LBN → 12 direct + one/two/three indirect → physical block, with the max
 *   file size derivation and a V7 layout strip (boot / super / i-node / data).
 * Pure simulation — no OS calls at all.
 */
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";
import { icon } from "../icons.js";
import "../vendor/components/ui-slider/ui-slider.js";

const SPEEDS = { slow: 700, normal: 320, fast: 110 };
const MAX_OPS = 100000;

const FORMS = [
  { key: "contig", cls: "c0", label: "连续分配",
    tip: "文件占一段连续块，创建时找连续空闲区；文件增长可能要整体搬移，反复分配回收留下外部碎片" },
  { key: "linked", cls: "c1", label: "链接分配",
    tip: "每块末尾存下一块的指针，沿链走表；任意空闲块都能用，无外部碎片，但随机访问要逐块跳" },
  { key: "indexed", cls: "c2", label: "索引分配",
    tip: "每个文件带一个索引块登记全部数据块号；索引块本身占一块空间，条目数上限约束文件大小" },
  { key: "inode", cls: "c3", label: "i-node 多级",
    tip: "i-node 内 12 个直接项 + 一/二/三级间接块；小文件零间接开销，大文件逐级扩展" },
  { key: "lfs", cls: "c4", label: "日志结构",
    tip: "所有写入顺序追加进日志尾部，删除不动旧块只标记陈旧；空间回收交给清理器（下一区）" },
];

/* deterministic pseudo-random for the i-node walk (same inode, same walk) */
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

export async function mount(el) {
  /* ---- Page skeleton ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("文件分配结构实验室")}<span class="ipc-sim-tag" title="${esc(translate("本页为行为模拟，不访问操作系统；其余版块的实验台为真实调用"))}">${translate("模拟")}</span><span class="page-hint" title="${esc(translate("文件实现消费同一操作流并排运行，块位图与指针结构逐帧可见；LFS 区带清理器、写放大与崩溃恢复；i-node 区按 V7 布局走表。"))}">?</span></h1>
    </div>
    <div class="wlb-wrap" style="display:none">

      <section class="sync-sec open" id="fl-sec-five">
        <div class="sync-sec-head" data-sec="five">
          <h2>${translate("文件实现对比")}</h2>
          <span class="sync-sec-hint">${translate("同一操作流驱动全部文件实现")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="ipc-controls">
            <button type="button" class="as-btn ipc-play" data-tip="${translate("推进或暂停模拟")}">${translate("开始")}</button>
            <button type="button" class="as-btn ipc-step" data-tip="${translate("推进一步（暂停时可用）")}">${translate("单步")}</button>
            <button type="button" class="as-btn ipc-reset" data-tip="${translate("清空全部实现并重新生成操作流；磁盘块数等结构性参数在复位时应用")}">${translate("复位")}</button>
            <select class="ipc-speed" title="${translate("每步间隔")}">
              <option value="slow">${translate("慢")}</option>
              <option value="normal" selected>${translate("中")}</option>
              <option value="fast">${translate("快")}</option>
            </select>
            <span class="ipc-strat-label">${translate("终止条件")}</span>
            <input type="number" class="ipc-term mono" value="120" min="10" max="2000" step="10"
                   title="${translate("满足步数后停止推进")}">
          </div>
          <div class="ipc-params fl-params cols-3">
            <label class="ipc-param" title="${translate("模拟磁盘的总块数，按 2 的幂取值")}">
              <span>${translate("磁盘块数")}</span>
              <ui-slider data-p="total" min="5" max="7" value="6"></ui-slider>
              <b class="mono" data-total></b>
            </label>
            <label class="ipc-param" title="${translate("单次建文件或追加的最大块数")}">
              <span>${translate("块数上限")}</span>
              <ui-slider data-p="cap" min="2" max="8" value="4"></ui-slider>
              <b class="mono" data-cap></b>
            </label>
          </div>
          <div class="fl-rows"></div>
        </div></div>
      </section>

      <section class="sync-sec" id="fl-sec-lfs">
        <div class="sync-sec-head" data-sec="lfs">
          <h2>${translate("LFS 日志与清理器")}</h2>
          <span class="sync-sec-hint">${translate("写缓冲满段追加，清理器回收陈旧空间")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="ipc-controls">
            <button type="button" class="as-btn lfs-play" data-tip="${translate("推进或暂停写入流")}">${translate("开始")}</button>
            <button type="button" class="as-btn lfs-step" data-tip="${translate("写入一块（暂停时可用）")}">${translate("单步")}</button>
            <button type="button" class="as-btn lfs-reset" data-tip="${translate("重建日志模型")}">${translate("复位")}</button>
            <button type="button" class="as-btn lfs-clean" data-tip="${translate("挑选利用率低于阈值的段，把存活块重写进日志，腾出整段")}">${translate("清理")}</button>
            <button type="button" class="as-btn lfs-crash" data-tip="${translate("从检查点回滚内存状态，日志保留待重放")}">${translate("崩溃")}</button>
            <button type="button" class="as-btn lfs-restore" data-tip="${translate("从检查点起逐块重放日志，重建内存状态")}">${translate("恢复")}</button>
            <select class="ipc-speed" title="${translate("每步间隔")}">
              <option value="slow">${translate("慢")}</option>
              <option value="normal" selected>${translate("中")}</option>
              <option value="fast">${translate("快")}</option>
            </select>
          </div>
          <div class="ipc-params fl-params cols-3">
            <label class="ipc-param" title="${translate("利用率低于此值的段才值得清理，代价收益比 (1-u)/(1+u) 越大越划算")}">
              <span>${translate("清理阈值")}</span>
              <ui-slider data-p="thresh" min="10" max="90" value="40"></ui-slider>
              <b class="mono" data-thresh></b>
            </label>
            <span class="ipc-param fl-ckpt" title="${translate("每追加两个段记一次检查点，崩溃后从这里重放")}">
              <span>${translate("检查点")}</span>
              <b class="mono" data-ckpt>—</b>
            </span>
            <span class="ipc-param fl-wa" title="${translate("物理写入块数与逻辑写入块数之比；LFS 反复重写存活块会放大写入量")}">
              <span>${translate("写放大")}</span>
              <b class="mono" data-wa>1.00</b>
            </span>
          </div>
          <div class="fl-lfs-stage">
            <div class="fl-buf-row">
              <span class="fl-buf-label">${translate("写缓冲")}</span>
              <div class="fl-buf"></div>
              <span class="fl-buf-meta">${translate("满 4 块落一段")}</span>
            </div>
            <div class="fl-segrow"></div>
            <div class="fl-cleaner" hidden></div>
          </div>
          <div class="fl-curve-head">${translate("写放大")}</div>
          <div class="pr-curve-wrap">
            <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
              <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
              <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
              <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
              <path class="pr-line c4" d="" pathLength="1"></path>
              <path class="pr-line c2 fl-wa-model" d="" pathLength="1"></path>
            </svg>
            <span class="pr-axis" style="top: 8.3%">4×</span>
            <span class="pr-axis" style="top: 52.1%">2×</span>
            <span class="pr-axis" style="top: 95.8%">1×</span>
            <div class="pr-curve-tip" hidden></div>
          </div>
          <div class="fl-legend">
            <span><i class="fl-dot c4"></i>${translate("实测写放大")}</span>
            <span><i class="fl-dot c2"></i>${translate("模型 1/(1-u)")}</span>
          </div>
          <div class="fl-ftl">
            <span class="fl-ftl-title">${translate("SSD 固件同一套数学")}</span>
            <div class="kv-table fl-ftl-kv"></div>
          </div>
        </div></div>
      </section>

      <section class="sync-sec" id="fl-sec-inode">
        <div class="sync-sec-head" data-sec="inode">
          <h2>${translate("i-node 走表")}</h2>
          <span class="sync-sec-hint">${translate("V7 布局，偏移到物理块的逐级走表")}</span>
          <span class="sync-chevron" aria-hidden="true"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="fl-v7" title="${translate("引导块、超级块、i-node 区、数据区；块大小 1KB，间接块装 128 项")}"></div>
          <div class="ipc-controls fl-walk-inputs">
            <label class="ipc-param" title="${translate("走表使用的 i-node 号，内容按号确定性生成")}">
              <span>${translate("i-node 号")}</span>
              <input type="number" class="fl-inum mono" value="7" min="1" max="64">
            </label>
            <label class="ipc-param" title="${translate("文件内字节偏移，0 起")}">
              <span>${translate("字节偏移")}</span>
              <input type="number" class="fl-off mono" value="20480" min="0" step="1024">
            </label>
            <button type="button" class="as-btn fl-walk-btn" data-tip="${translate("按位段拆分并逐级走表")}">${translate("走表")}</button>
            <span class="fl-walk-err"></span>
          </div>
          <div class="fl-walk"></div>
          <div class="kv-table fl-maxfile"></div>
        </div></div>
      </section>

    </div>

    <button type="button" id="fl-logbtn" class="fl-logbtn" data-tip="${translate("操作日志")}">
      ${icon("history")}<b id="fl-logcount" class="mono">0</b>
    </button>
    <div id="fl-logpop" class="fl-logpop" role="dialog" aria-label="${translate("操作日志")}">
      <div class="fl-logpop-head">
        <h3>${translate("操作日志")}</h3>
        <button type="button" class="fl-logpop-x" data-tip="${translate("关闭")}" aria-label="${translate("关闭")}">×</button>
      </div>
      <div id="fl-log" class="wlb-log"></div>
    </div>`;

  const wrapEl = el.querySelector(".wlb-wrap");
  const logEl = el.querySelector("#fl-log");
  const logBtn = el.querySelector("#fl-logbtn");
  const logPop = el.querySelector("#fl-logpop");
  const logCount = el.querySelector("#fl-logcount");
  el.querySelector(".fl-logpop-x").addEventListener("click", () => toggleLog(false));
  logBtn.addEventListener("click", () => toggleLog());
  function toggleLog(open = !logPop.classList.contains("on")) {
    logPop.classList.toggle("on", open);
    logBtn.classList.toggle("on", open);
  }

  const $ = (sel) => el.querySelector(sel);

  /* =====================================================================
   * Section 1 — five implementations on one op stream
   * ===================================================================== */
  const rowsEl = el.querySelector(".fl-rows");

  let totalPow = 6, total = 64;
  let cap = 4;
  let termN = 120, steps = 0;
  let gen = null;
  const logs = [];

  const FORM_KEYS = FORMS.map((f) => f.key);

  /* per-form state; blocks[i] = null | {f, kind}  (kind: data | idx | ind | stale) */
  function makeState(key) {
    const st = { key, blocks: new Array(total).fill(null), files: new Map(),
                 used: 0, overhead: 0, frag: 0, badge: "", badgeCls: "",
                 hit: null, nextFile: 1, freeRuns: [], freeList: [] };
    if (key === "contig") st.freeRuns = [{ start: 0, size: total }];
    if (key === "linked") st.freeList = Array.from({ length: total }, (_, i) => i);
    return st;
  }

  const IDX_MAX = 8;      /* indexed: entries per index block */
  const IND_ENT = 8;      /* i-node: entries per indirect block */
  const DIRECT = 12;      /* i-node: direct entries */

  function allocBlock(st, f, kind) {
    if (st.key === "contig") return null;   /* contiguous uses runs, not blocks */
    if (st.key === "linked") {
      const b = st.freeList.shift();
      if (b === undefined) return null;
      st.blocks[b] = { f, kind };
      return b;
    }
    const b = st.blocks.findIndex((x) => x === null);
    if (b < 0) return null;
    st.blocks[b] = { f, kind };
    return b;
  }

  function releaseBlock(st, b) {
    if (b === null || b === undefined) return;
    st.blocks[b] = null;
    if (st.key === "linked") st.freeList.unshift(b);
  }

  /* mark every block of a file stale (LFS) */
  function staleFile(st, file) {
    for (const b of file.blocks) {
      const cell = st.blocks[b];
      if (cell && cell.f === file.name) { cell.kind = "stale"; st.overhead++; }
    }
  }

  function fragContig(st) {
    let free = 0, max = 0;
    for (const r of st.freeRuns) { free += r.size; max = Math.max(max, r.size); }
    return free ? 1 - max / free : 0;
  }

  /* -- op mechanics per form; returns {ok, note} -- */
  function opContig(st, op, file) {
    if (op.t === "create" || (op.t === "append" && file)) {
      let n = op.n;
      if (op.t === "append") {
        /* try to extend in place, else relocate the whole run */
        const end = file.start + file.size;
        const run = st.freeRuns.find((r) => r.start === end && r.size >= n);
        if (run) {
          run.start += n; run.size -= n;
          if (run.size === 0) st.freeRuns.splice(st.freeRuns.indexOf(run), 1);
          for (let i = 0; i < n; i++) st.blocks[end + i] = { f: file.name, kind: "data" };
          file.size += n;
          st.hit = [end, end + n];
          return { ok: true, note: translate("追加") };
        }
        n = file.size + op.n;   /* relocated size */
        const r = st.freeRuns.find((x) => x.size >= n);
        if (!r) return { ok: false, note: translate("无连续空间") };
        const oldStart = file.start;
        for (let i = 0; i < file.size; i++) st.blocks[oldStart + i] = null;
        file.start = r.start;
        file.size = n;
        for (let i = 0; i < n; i++) st.blocks[r.start + i] = { f: file.name, kind: "data" };
        r.start += n; r.size -= n;
        if (r.size === 0) st.freeRuns.splice(st.freeRuns.indexOf(r), 1);
        coalesceRuns(st);
        st.hit = [file.start, file.start + n];
        return { ok: true, note: translate("搬移") };
      }
      if (op.t === "create") {
        const r = st.freeRuns.find((x) => x.size >= op.n);
        if (!r) return { ok: false, note: translate("无连续空间") };
        for (let i = 0; i < op.n; i++) st.blocks[r.start + i] = { f: op.name, kind: "data" };
        st.files.set(op.name, { name: op.name, start: r.start, size: op.n, blocks: [] });
        st.hit = [r.start, r.start + op.n];
        r.start += op.n; r.size -= op.n;
        if (r.size === 0) st.freeRuns.splice(st.freeRuns.indexOf(r), 1);
        return { ok: true, note: translate("分配") };
      }
    }
    if (op.t === "truncate" && file) {
      const keep = Math.min(file.size, op.n);
      for (let i = file.start + keep; i < file.start + file.size; i++) st.blocks[i] = null;
      const freed = file.size - keep;
      if (freed) insertRun(st, file.start + keep, freed);
      file.size = keep;
      st.hit = [file.start + keep, file.start + keep + freed];
      return { ok: true, note: translate("截断") };
    }
    if (op.t === "delete" && file) {
      for (let i = 0; i < file.size; i++) st.blocks[file.start + i] = null;
      insertRun(st, file.start, file.size);
      st.hit = [file.start, file.start + file.size];
      st.files.delete(op.name);
      return { ok: true, note: translate("释放") };
    }
    return { ok: false, note: translate("无此文件") };
  }

  function insertRun(st, start, size) {
    let i = st.freeRuns.findIndex((r) => r.start > start);
    if (i < 0) i = st.freeRuns.length;
    st.freeRuns.splice(i, 0, { start, size });
    coalesceRuns(st);
  }
  function coalesceRuns(st) {
    for (let i = 0; i + 1 < st.freeRuns.length; ) {
      const a = st.freeRuns[i], b = st.freeRuns[i + 1];
      if (a.start + a.size === b.start) { a.size += b.size; st.freeRuns.splice(i + 1, 1); }
      else i++;
    }
  }

  function opLinked(st, op, file) {
    if (op.t === "create") {
      const blocks = [];
      for (let i = 0; i < op.n; i++) {
        const b = allocBlock(st, op.name, "data");
        if (b === null) { for (const x of blocks) releaseBlock(st, x); return { ok: false, note: translate("磁盘满") }; }
        blocks.push(b);
        st.hit = [b, b + 1];
      }
      st.files.set(op.name, { name: op.name, blocks });
      return { ok: true, note: translate("分配") };
    }
    if (op.t === "append" && file) {
      for (let i = 0; i < op.n; i++) {
        const b = allocBlock(st, file.name, "data");
        if (b === null) return { ok: false, note: translate("磁盘满") };
        file.blocks.push(b);
        st.hit = [b, b + 1];
      }
      return { ok: true, note: translate("追加") };
    }
    if (op.t === "truncate" && file) {
      while (file.blocks.length > op.n) {
        const b = file.blocks.pop();
        st.hit = [b, b + 1];
        releaseBlock(st, b);
      }
      return { ok: true, note: translate("截断") };
    }
    if (op.t === "delete" && file) {
      for (const b of file.blocks) { st.hit = [b, b + 1]; releaseBlock(st, b); }
      st.files.delete(op.name);
      return { ok: true, note: translate("释放") };
    }
    return { ok: false, note: translate("无此文件") };
  }

  function opIndexed(st, op, file) {
    if (op.t === "create") {
      if (op.n > IDX_MAX) return { ok: false, note: translate("索引条目不足") };
      const idx = allocBlock(st, op.name, "idx");
      if (idx === null) return { ok: false, note: translate("磁盘满") };
      const data = [];
      for (let i = 0; i < op.n; i++) {
        const b = allocBlock(st, op.name, "data");
        if (b === null) { releaseBlock(st, idx); for (const x of data) releaseBlock(st, x); return { ok: false, note: translate("磁盘满") }; }
        data.push(b);
        st.hit = [b, b + 1];
      }
      st.hit = [idx, idx + 1];
      st.files.set(op.name, { name: op.name, idx, data });
      st.overhead++;
      return { ok: true, note: translate("分配") };
    }
    if (op.t === "append" && file) {
      for (let i = 0; i < op.n; i++) {
        if (file.data.length >= IDX_MAX) return { ok: false, note: translate("索引条目不足") };
        const b = allocBlock(st, file.name, "data");
        if (b === null) return { ok: false, note: translate("磁盘满") };
        file.data.push(b);
        st.hit = [b, b + 1];
      }
      return { ok: true, note: translate("追加") };
    }
    if (op.t === "truncate" && file) {
      while (file.data.length > op.n) { const b = file.data.pop(); st.hit = [b, b + 1]; releaseBlock(st, b); }
      return { ok: true, note: translate("截断") };
    }
    if (op.t === "delete" && file) {
      releaseBlock(st, file.idx);
      st.overhead--;
      for (const b of file.data) releaseBlock(st, b);
      st.files.delete(op.name);
      return { ok: true, note: translate("释放") };
    }
    return { ok: false, note: translate("无此文件") };
  }

  function opInode(st, op, file) {
    const allocData = (f) => {
      const b = allocBlock(st, f, "data");
      if (b !== null) st.hit = [b, b + 1];
      return b;
    };
    const ensureSlot = (f, want) => {
      /* make file.blocks.length reach want, allocating index blocks as needed;
         returns the number of indirect blocks newly allocated */
      let newInd = 0;
      const rec = st.files.get(f);
      const need = (i) => i < DIRECT ? null : (i < DIRECT + IND_ENT ? "i1" : (i < DIRECT + IND_ENT * (1 + IND_ENT) ? "i2" : null));
      while (rec.blocks.length < want) {
        const i = rec.blocks.length;
        if (i < DIRECT) {
          const b = allocData(f);
          if (b === null) return null;
          rec.blocks.push(b);
          continue;
        }
        const lvl = need(i);
        if (!lvl) return null;
        if (lvl === "i1") {
          if (rec.ind1 === null) { const b = allocBlock(st, f, "ind"); if (b === null) return null; rec.ind1 = { blk: b, items: new Array(IND_ENT).fill(null) }; newInd++; st.overhead++; }
          const slot = i - DIRECT;
          const b = allocData(f);
          if (b === null) return null;
          rec.ind1.items[slot] = b;
          rec.blocks.push(b);
        } else {
          const g = Math.floor((i - DIRECT - IND_ENT) / IND_ENT);
          if (rec.ind2 === null) { const b = allocBlock(st, f, "ind"); if (b === null) return null; rec.ind2 = { blk: b, groups: new Array(IND_ENT).fill(null) }; newInd++; st.overhead++; }
          if (rec.ind2.groups[g] === null) { const b = allocBlock(st, f, "ind"); if (b === null) return null; rec.ind2.groups[g] = { blk: b, items: new Array(IND_ENT).fill(null) }; newInd++; st.overhead++; }
          const slot = (i - DIRECT - IND_ENT) % IND_ENT;
          const b = allocData(f);
          if (b === null) return null;
          rec.ind2.groups[g].items[slot] = b;
          rec.blocks.push(b);
        }
      }
      return newInd;
    };
    if (op.t === "create") {
      st.files.set(op.name, { name: op.name, blocks: [], ind1: null, ind2: null });
      const r = ensureSlot(op.name, op.n);
      if (r === null) { opInode(st, { t: "delete", name: op.name }, st.files.get(op.name)); return { ok: false, note: translate("磁盘满") }; }
      return { ok: true, note: r ? translate("分配 +{n} 间接", { n: r }) : translate("分配") };
    }
    if (op.t === "append" && file) {
      const LIMIT = DIRECT + IND_ENT * (1 + IND_ENT);
      if (file.blocks.length + op.n > LIMIT) return { ok: false, note: translate("文件上限") };
      const r = ensureSlot(file.name, file.blocks.length + op.n);
      if (r === null) return { ok: false, note: translate("磁盘满") };
      return { ok: true, note: r ? translate("追加 +{n} 间接", { n: r }) : translate("追加") };
    }
    if (op.t === "truncate" && file) {
      while (file.blocks.length > op.n) {
        const i = file.blocks.length - 1;
        const b = file.blocks.pop();
        st.hit = [b, b + 1];
        releaseBlock(st, b);
        const lvl = i < DIRECT ? null : (i < DIRECT + IND_ENT ? "i1" : "i2");
        if (lvl === "i1" && file.ind1) { file.ind1.items[i - DIRECT] = null; }
        if (lvl === "i2") {
          const g = Math.floor((i - DIRECT - IND_ENT) / IND_ENT);
          const grp = file.ind2?.groups[g];
          if (grp) grp.items[(i - DIRECT - IND_ENT) % IND_ENT] = null;
          if (grp && grp.items.every((x) => x === null)) { releaseBlock(st, grp.blk); file.ind2.groups[g] = null; st.overhead--; }
        }
      }
      if (file.ind1 && file.ind1.items.every((x) => x === null)) { releaseBlock(st, file.ind1.blk); file.ind1 = null; st.overhead--; }
      if (file.ind2 && file.ind2.groups.every((x) => x === null)) { releaseBlock(st, file.ind2.blk); file.ind2 = null; st.overhead--; }
      return { ok: true, note: translate("截断") };
    }
    if (op.t === "delete" && file) {
      for (const b of file.blocks) { st.hit = [b, b + 1]; releaseBlock(st, b); }
      if (file.ind1) { releaseBlock(st, file.ind1.blk); st.overhead--; }
      if (file.ind2) { releaseBlock(st, file.ind2.blk); for (const g of file.ind2.groups) if (g) releaseBlock(st, g.blk); st.overhead--; }
      st.files.delete(op.name);
      return { ok: true, note: translate("释放") };
    }
    return { ok: false, note: translate("无此文件") };
  }

  function opLfs(st, op, file) {
    const writeBlock = (name) => {
      const b = st.blocks.findIndex((x) => x === null);
      if (b < 0) return null;
      st.blocks[b] = { f: name, kind: "data" };
      st.hit = [b, b + 1];
      return b;
    };
    if (op.t === "create") {
      const rec = { name: op.name, blocks: [], seq: 0 };
      for (let i = 0; i < op.n; i++) {
        const b = writeBlock(op.name);
        if (b === null) return { ok: false, note: translate("日志满") };
        rec.blocks.push(b);
      }
      st.files.set(op.name, rec);
      return { ok: true, note: translate("追加进日志") };
    }
    if (op.t === "append" && file) {
      for (let i = 0; i < op.n; i++) {
        const b = writeBlock(file.name);
        if (b === null) return { ok: false, note: translate("日志满") };
        if (file.blocks.length) { const old = st.blocks[file.blocks[file.blocks.length - 1]]; if (old && old.f === file.name) { old.kind = "stale"; st.overhead++; } }
        file.blocks.push(b);
      }
      return { ok: true, note: translate("追加进日志") };
    }
    if (op.t === "truncate" && file) {
      let freed = 0;
      while (file.blocks.length > op.n) {
        const b = file.blocks.pop();
        const cell = st.blocks[b];
        if (cell && cell.f === file.name && cell.kind === "data") { cell.kind = "stale"; st.overhead++; freed++; }
      }
      return { ok: true, note: freed ? translate("标记陈旧") : translate("截断") };
    }
    if (op.t === "delete" && file) {
      for (const b of file.blocks) {
        const cell = st.blocks[b];
        if (cell && cell.f === file.name && cell.kind === "data") { cell.kind = "stale"; st.overhead++; }
      }
      st.files.delete(op.name);
      return { ok: true, note: translate("标记陈旧") };
    }
    return { ok: false, note: translate("无此文件") };
  }

  const OPS = { contig: opContig, linked: opLinked, indexed: opIndexed, inode: opInode, lfs: opLfs };

  /* -- one op for every form -- */
  function badgeFor(st, res) {
    st.badgeCls = res.ok ? "" : "fault";
    return res.note;
  }

  function buildRows() {
    rowsEl.replaceChildren();
    rows.length = 0;
    for (const def of FORMS) {
      const row = document.createElement("div");
      row.className = `pr-row ${def.cls}`;
      row.title = translate(def.tip);
      row.innerHTML = `
        <span class="pr-algo-name">${translate(def.label)}</span>
        <div class="ma-cells"></div>
        <span class="pr-badge"></span>
        <span class="pr-stats"><i>${translate("占用块")}</i><b class="mono">0</b><i>${translate("外碎片")}</i><b class="mono">0%</b><i class="fl-ov">${translate("开销块")}</i><b class="mono fl-ov-v">0</b></span>`;
      const chips = document.createElement("div");
      chips.className = "ma-holes mono fl-chips";
      rowsEl.append(row, chips);
      rows.push({ def, row, chipsEl: chips,
        cellsEl: row.querySelector(".ma-cells"),
        badge: row.querySelector(".pr-badge"),
        usedEl: row.querySelectorAll(".pr-stats b")[0],
        fragEl: row.querySelectorAll(".pr-stats b")[1],
        ovEl: row.querySelector(".fl-ov-v") });
    }
  }

  const rows = [];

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
    const used = new Array(total).fill("");
    for (const [name, file] of st.files) {
      const fIdx = Number(name.slice(1));
      const cls = `alloc c${fIdx % 8}`;
      if (st.key === "contig") {
        for (let i = file.start; i < file.start + file.size; i++) used[i] = cls;
      } else if (st.key === "indexed") {
        used[file.idx] = "alloc meta";
        for (const b of file.data) used[b] = cls;
      } else if (st.key === "inode") {
        for (const b of file.blocks) used[b] = cls;
        if (file.ind1) used[file.ind1.blk] = "alloc meta";
        if (file.ind2) { used[file.ind2.blk] = "alloc meta"; for (const g of file.ind2.groups) if (g) used[g.blk] = "alloc meta"; }
      } else if (st.key === "lfs") {
        /* the log is the blocks array itself: stale cells of deleted files keep
           their place here, so paint from the array, not from live files */
        st.blocks.forEach((cell, i) => {
          if (!cell) return;
          const fIdx = Number(cell.f.slice(1));
          used[i] = `alloc c${fIdx % 8}${cell.kind === "stale" ? " stale" : ""}`;
        });
      } else {   /* linked: blocks list */
        for (const b of file.blocks) used[b] = cls;
      }
    }
    r.cellNodes.forEach((c, i) => {
      const want = used[i];
      const cur = c.dataset.state || "";
      if (cur !== want) { c.className = "ma-cell" + (want ? " " + want : ""); c.dataset.state = want; }
    });
    if (st.hit) {
      for (let i = st.hit[0]; i < st.hit[1] && i < total; i++) {
        const c = r.cellNodes[i];
        if (c) { c.classList.remove("hit"); void c.offsetWidth; c.classList.add("hit"); }
      }
      st.hit = null;
    }
  }

  /* keyed chips: one per live file + one per free run, reconciled in place */
  function paintChips(r, st) {
    const want = [];
    const short = (list) => list.length <= 4 ? list.join("→") : `${list.slice(0, 3).join("→")}→…×${list.length}`;
    for (const [name, file] of st.files) {
      if (st.key === "contig") want.push({ key: `f${name}`, cls: "ma-hole", label: `${name} ${file.start}~${file.start + file.size - 1}` });
      else if (st.key === "linked") want.push({ key: `f${name}`, cls: "ma-hole", label: `${name} ${short(file.blocks)}` });
      else if (st.key === "indexed") want.push({ key: `f${name}`, cls: "ma-hole", label: `${name} i${file.idx}[${short(file.data)}]` });
      else if (st.key === "inode") {
        const bits = [];
        if (file.blocks.length) bits.push(`d×${Math.min(file.blocks.length, DIRECT)}`);
        if (file.ind1) bits.push(`i1#${file.ind1.blk}`);
        if (file.ind2) bits.push(`i2#${file.ind2.blk}`);
        want.push({ key: `f${name}`, cls: "ma-hole", label: `${name} ${bits.join(" ") || "—"}` });
      } else want.push({ key: `f${name}`, cls: "ma-hole", label: `${name} @${file.blocks[file.blocks.length - 1] ?? "—"}` });
    }
    if (st.key === "contig") {
      for (const run of st.freeRuns.slice(0, 8)) want.push({ key: `r${run.start}x${run.size}`, cls: "ma-hole dim", label: `${run.start}×${run.size}` });
    } else if (st.key === "linked") {
      if (st.freeList.length) want.push({ key: "free", cls: "ma-hole dim", label: `${translate("空闲链")} ${short(st.freeList)}` });
      else want.push({ key: "free", cls: "ma-hole dim", label: translate("空闲链空") });
    } else {
      const free = st.blocks.filter((x) => x === null).length;
      want.push({ key: "free", cls: "ma-hole dim", label: translate("空闲 ×{n}", { n: free }) });
    }
    if (!want.length) want.push({ key: "none", cls: "ma-hole dim", label: translate("无空闲块") });

    const live = new Map();
    for (const el of [...r.chipsEl.children]) {
      if (!el.classList.contains("out")) live.set(el.dataset.key, el);
    }
    const seen = new Set();
    for (const w of want) {
      seen.add(w.key);
      let c = live.get(w.key);
      if (!c) {
        c = document.createElement("span");
        c.className = `${w.cls} enter`;
        c.dataset.key = w.key;
        c.textContent = w.label;
        setTimeout(() => c.classList.remove("enter"), 160);
        r.chipsEl.appendChild(c);
      } else if (c.textContent !== w.label) c.textContent = w.label;
      r.chipsEl.appendChild(c);
    }
    for (const c of live.values()) {
      if (seen.has(c.dataset.key)) continue;
      c.classList.add("out");
      setTimeout(() => c.remove(), 150);
    }
  }

  function paintRow(r, st) {
    paintStrip(r, st);
    paintChips(r, st);
    const used = st.blocks.filter((x) => x !== null).length;
    const frag = st.key === "contig" ? Math.round(fragContig(st) * 100) : 0;
    r.usedEl.textContent = String(used);
    r.usedEl.dataset.inspect = `n:${used}`;
    r.fragEl.textContent = frag + "%";
    r.fragEl.dataset.inspect = `n:${frag}`;
    r.fragEl.classList.remove("wlb-changed"); void r.fragEl.offsetWidth; r.fragEl.classList.add("wlb-changed");
    let ov = st.overhead;
    if (st.key === "indexed") ov = [...st.files.values()].length;
    if (st.key === "lfs") ov = st.blocks.filter((x) => x && x.kind === "stale").length;
    if (st.key === "linked" || st.key === "contig") ov = 0;
    r.ovEl.textContent = String(ov);
    r.ovEl.dataset.inspect = `n:${ov}`;
    r.badge.textContent = st.badge;
    r.badge.title = st.badge;
    r.badge.className = `pr-badge ${st.badgeCls || ""}`;
  }

  /* -- op stream -- */
  function makeGen() {
    let created = 0;
    return function next() {
      const liveNames = [...states[0].files.keys()];
      if (liveNames.length < 3) {
        return { t: "create", name: nextName(liveNames), n: 1 + Math.floor(Math.random() * cap) };
      }
      const r = Math.random();
      if (r < 0.34 && liveNames.length < 8) return { t: "create", name: nextName(liveNames), n: 1 + Math.floor(Math.random() * cap) };
      if (r < 0.62) return { t: "append", name: pick(liveNames), n: 1 + Math.floor(Math.random() * 2) };
      if (r < 0.80) {
        const name = pick(liveNames);
        const f = states[0].files.get(name);
        const size = stSize(name);
        const keep = Math.max(0, size - 1 - Math.floor(Math.random() * 2));
        return { t: "truncate", name, n: keep, _size: size };
      }
      return { t: "delete", name: pick(liveNames) };
      function nextName(live) {
        created++;
        let n = `f${((created - 1) % 8) + 1}`;
        let guard = 8;
        while (live.includes(n) && guard--) { created++; n = `f${((created - 1) % 8) + 1}`; }
        return n;
      }
      function pick(list) { return list[Math.floor(Math.random() * list.length)]; }
      function stSize(name) {
        for (const st of states) if (st.key === "contig") { const f = st.files.get(name); return f ? f.size : 1; }
        return 1;
      }
    };
  }

  let states = [];

  function doStep() {
    if (steps >= termN) return translate("已达步数上限");
    const op = gen();
    steps++;
    const parts = [];
    FORMS.forEach((def, li) => {
      const st = states[li];
      const file = st.files.get(op.name);
      const res = OPS[st.key](st, op, file);
      st.badge = badgeFor(st, res);
      paintRow(rows[li], st);
      parts.push(`<span class="${def.cls}" data-line="${li}">${translate(def.label).slice(0, 2)}${res.ok ? "✓" : "✕"}</span>`);
    });
    const opText = {
      create: `${translate("建文件")} ${op.name} ×${op.n}`,
      append: `${translate("追加")} ${op.name} ×${op.n}`,
      truncate: `${translate("截断")} ${op.name} → ${op.n}`,
      delete: `${translate("删除")} ${op.name}`,
    }[op.t];
    pushLog(`<span class="mono">#${steps}</span> ${esc(opText)}，${parts.join(" · ")}`);
    if (steps >= termN) return translate("已达步数上限");
    return "";
  }

  /* ---- log (floating overlay panel, newest first, incremental prepend) ---- */
  function pushLog(text) {
    logs.unshift(text);
    if (logs.length > 30) logs.pop();
    logEl.insertAdjacentHTML("afterbegin", `<div class="wlb-log-row">${text}</div>`);
    if (logEl.children.length > 30) logEl.lastElementChild.remove();
    logCount.textContent = logs.length;
    if (!logPop.classList.contains("on")) {   // closed: flash the FAB badge
      logBtn.classList.remove("ding");
      void logBtn.offsetWidth;
      logBtn.classList.add("ding");
    }
  }

  /* ---- controls (ipc paradigm) ---- */
  const playBtn = $(".ipc-play");
  const stepBtn = $(".ipc-step");
  const resetBtn = $(".ipc-reset");
  const speedSel = $(".ipc-speed");
  const termIn = $(".ipc-term");
  let timer = null;
  let speed = "normal";

  function resetAll({ freshLog = true } = {}) {
    states = FORM_KEYS.map((k) => makeState(k));
    gen = makeGen();
    steps = 0;
    buildCells();
    states.forEach((st, li) => paintRow(rows[li], st));
    if (freshLog) { logs.length = 0; logEl.innerHTML = ""; logCount.textContent = "0"; }
  }

  playBtn.addEventListener("click", () => {
    if (timer) { clearInterval(timer); timer = null; playBtn.textContent = translate("开始"); return; }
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
    termN = Math.max(10, Math.min(2000, Number(termIn.value) || 120));
    termIn.value = termN;
  });

  function applyParams() {
    totalPow = Number($('ui-slider[data-p="total"]').value);
    total = 1 << totalPow;
    cap = Number($('ui-slider[data-p="cap"]').value);
    $("[data-total]").textContent = `${total} ${translate("块")}`;
    $("[data-total]").dataset.inspect = `n:${total}`;
    $("[data-cap]").textContent = `${cap} ${translate("块")}`;
    $("[data-cap]").dataset.inspect = `n:${cap}`;
  }
  el.querySelectorAll('.ipc-param ui-slider').forEach((sl) => {
    sl.addEventListener("ui-change", () => { applyParams(); resetAll(); });
  });

  /* =====================================================================
   * Section 2 — LFS log, cleaner, write amplification, crash recovery
   * ===================================================================== */
  const SEG_SIZE = 4, SEGS = 8;
  const lfsStage = $(".fl-lfs-stage");
  const bufEl = $(".fl-buf");
  const segRowEl = $(".fl-segrow");
  const cleanEl = $(".fl-cleaner");
  const ckptEl = $("[data-ckpt]");
  const waEl = $("[data-wa]");
  const waLine = $(".pr-line.c4");
  const waModel = $(".fl-wa-model");
  const curveTip = $(".pr-curve-tip");

  let lfs = null;
  let lfsHist = [], lfsDisp = [], waHist = [], waDisp = [];
  let lfsRaf = 0;

  function makeLfs() {
    return {
      segs: Array.from({ length: SEGS }, () => new Array(SEG_SIZE).fill(null)),
      buf: [],
      live: new Map(),      /* name -> Map(seq -> {seg, i, t}) */
      physW: 0, logW: 0,    /* physical writes (incl. rewrites) / logical writes */
      flushes: 0,
      cp: null,             /* checkpoint: {seq, live snapshot} */
      crashed: false,
      nextSeq: new Map(),
    };
  }

  function lfsReset({ freshLog = true } = {}) {
    lfs = makeLfs();
    lfsHist = []; lfsDisp = []; waHist = []; waDisp = [];
    waLine.setAttribute("d", ""); waModel.setAttribute("d", "");
    ckptEl.textContent = "—"; waEl.textContent = "1.00";
    cleanEl.hidden = true;
    lfsStage.classList.remove("crashed");
    buildSegRow();
    paintBuf();
    paintWa();
    if (freshLog) { logs.length = 0; logEl.innerHTML = ""; logCount.textContent = "0"; }
  }

  function buildSegRow() {
    segRowEl.replaceChildren();
    for (let s = 0; s < SEGS; s++) {
      const seg = document.createElement("div");
      seg.className = "fl-seg";
      seg.dataset.seg = s;
      seg.innerHTML = `
        <span class="fl-seg-tag mono">S${s}</span>
        <div class="fl-seg-cells">${Array.from({ length: SEG_SIZE }, (_, i) =>
          `<div class="fl-seg-cell" data-cell="${i}"></div>`).join("")}</div>
        <span class="fl-seg-u mono">u 0%</span>`;
      segRowEl.appendChild(seg);
    }
  }

  function segOf(slot) { return Math.floor(slot / SEG_SIZE); }

  function paintBuf() {
    bufEl.replaceChildren(...Array.from({ length: SEG_SIZE }, (_, i) => {
      const d = document.createElement("div");
      d.className = "fl-buf-cell" + (i < lfs.buf.length ? " filled c" + (lfs.buf[i].fIdx) : "");
      if (i < lfs.buf.length) d.textContent = lfs.buf[i].f;
      return d;
    }));
  }

  function paintSegs() {
    const segNodes = [...segRowEl.children];
    const uAll = [];
    for (let s = 0; s < SEGS; s++) {
      const segNode = segNodes[s];
      let liveN = 0, filledN = 0, ageSum = 0;
      for (let i = 0; i < SEG_SIZE; i++) {
        const cellNode = segNode.children[1].children[i];
        const blk = lfs.segs[s][i];
        if (blk) {
          filledN++;
          const stale = !isLive(s, i);
          if (!stale) { liveN++; ageSum += (lfsStepCount - blk.t); }
          cellNode.className = `fl-seg-cell filled c${blk.fIdx}${stale ? " stale" : ""}${lfs.crashed && cpCovers(s, i) ? " unckpt" : ""}`;
          cellNode.textContent = blk.f;
          cellNode.title = translate("写入于第 {n} 步", { n: blk.t });
        } else {
          cellNode.className = "fl-seg-cell";
          cellNode.textContent = "";
          cellNode.title = "";
        }
      }
      const u = filledN ? liveN / filledN : 0;
      uAll.push({ s, u, filledN });
      const uEl = segNode.children[2];
      uEl.textContent = `u ${Math.round(u * 100)}%`;
      uEl.dataset.inspect = `n:${Math.round(u * 100)}`;
      segNode.classList.toggle("full", filledN === SEG_SIZE);
      segNode.classList.toggle("empty", filledN === 0);
    }
    return uAll;
  }

  function isLive(seg, i) {
    const blk = lfs.segs[seg][i];
    if (!blk) return false;
    const m = lfs.live.get(blk.f);
    return m ? [...m.values()].some((p) => p.seg === seg && p.i === i) : false;
  }
  function cpCovers(seg, i) {
    if (!lfs.cp) return false;
    const blk = lfs.segs[seg][i];
    if (!blk) return false;
    return blk.seq >= lfs.cp.seq;
  }

  function markStale(name) {
    const m = lfs.live.get(name);
    if (m) lfs.live.delete(name);   /* old positions simply stop being live; the log keeps them */
  }

  function bufPush(name) {
    lfs.buf.push({ f: name, fIdx: (Number(name.slice(1)) - 1) % 8, t: lfsStepCount });
  }

  function flushBuffer() {
    const appended = [];
    while (lfs.buf.length >= SEG_SIZE) {
      const seg = lfs.segs.findIndex((cells) => cells.every((x) => x === null));
      if (seg < 0) break;
      for (let i = 0; i < SEG_SIZE; i++) {
        const w = lfs.buf.shift();
        w.seq = lfs.physW++;
        lfs.segs[seg][i] = w;
        const m = lfs.live.get(w.f) ?? new Map();
        const seq = (lfs.nextSeq.get(w.f) ?? 0);
        lfs.nextSeq.set(w.f, seq + 1);
        m.set(seq, { seg, i, t: w.t });
        lfs.live.set(w.f, m);
      }
      appended.push(seg);
      lfs.flushes++;
      if (lfs.flushes % 2 === 0) takeCheckpoint();
    }
    return appended;
  }

  function takeCheckpoint() {
    const live = new Map();
    for (const [name, m] of lfs.live) live.set(name, new Map(m));
    lfs.cp = { seq: lfs.physW, live };
    ckptEl.textContent = `#${lfs.cp.seq}`;
  }

  let lfsStepCount = 0;
  function lfsDoStep() {
    if (lfs.crashed) return translate("崩溃状态，先恢复");
    const names = ["f1", "f2", "f3", "f4"];
    const name = names[Math.floor(Math.random() * names.length)];
    lfsStepCount++;
    bufPush(name);
    lfs.logW++;
    const appended = flushBuffer();
    if (lfs.buf.length && appended.length === 0 && lfs.segs.every((c) => c.some((x) => x !== null))) {
      paintBuf(); paintSegs(); paintWa();
      return translate("日志满，运行清理");
    }
    if (appended.length) {
      pushLog(`<span class="mono">LFS</span> ${esc(translate("缓冲满段，落段 {segs}", { segs: appended.map((s) => `S${s}`).join(" ") }))}`);
    }
    paintBuf(); paintSegs(); paintWa(); pushWa();
    return "";
  }

  /* cleaner: pick segments with u below the threshold, rewrite live blocks into
     the buffer, free the drained segments */
  let cleanTimer = [];
  function runCleaner() {
    if (lfs.crashed) return;
    const th = Number($('ui-slider[data-p="thresh"]').value) / 100;
    const cand = [];
    for (let s = 0; s < SEGS; s++) {
      const cells = lfs.segs[s];
      const filled = cells.filter((x) => x !== null).length;
      if (!filled) continue;
      let liveN = 0, ageSum = 0;
      for (let i = 0; i < SEG_SIZE; i++) {
        const blk = cells[i];
        if (!blk) continue;
        if (isLive(s, i)) { liveN++; ageSum += lfsStepCount - blk.t; }
      }
      const u = liveN / filled;
      if (u < th) cand.push({ s, u, cb: (1 - u) / (1 + u), age: liveN ? ageSum / liveN : 0, liveN });
    }
    cand.sort((a, b) => b.cb - a.cb);
    cleanEl.hidden = false;
    cleanEl.innerHTML = cand.length
      ? `<div class="fl-clean-head">${translate("清理收益排序")} <span class="mono">${translate("阈值")} ${Math.round(th * 100)}%</span></div>` +
        `<div class="fl-clean-list">${cand.slice(0, 3).map((c) =>
          `<span class="fl-clean-item mono" data-seg="${c.s}">S${c.s} u ${Math.round(c.u * 100)}% cb ${c.cb.toFixed(2)} ${translate("年龄")} ${Math.round(c.age)}</span>`).join("")}</div>`
      : `<div class="fl-clean-head">${translate("没有低于阈值的段")}</div>`;
    if (!cand.length) return;
    const targets = cand.slice(0, 2).map((c) => c.s);
    for (const s of targets) {
      for (let i = 0; i < SEG_SIZE; i++) {
        const blk = lfs.segs[s][i];
        if (blk && isLive(s, i)) {
          bufPush(blk.f);
          const m = lfs.live.get(blk.f);
          if (m) for (const [seq, p] of m) if (p.seg === s && p.i === i) m.delete(seq);
        }
        lfs.segs[s][i] = null;
      }
    }
    flushBuffer();
    cleanTimer.push(setTimeout(() => { cleanEl.hidden = true; }, 2200));
    paintBuf(); paintSegs(); paintWa(); pushWa();
    pushLog(`<span class="mono">LFS</span> ${esc(translate("清理"))} ${targets.map((s) => `S${s}`).join(" ")}`);
  }

  /* write amplification curve: measured physW/logW vs model 1/(1-u) */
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
  const WA_MAX = 4;   /* y axis 1×..4× */
  function waPts(hist) {
    const n = hist.length;
    return hist.map((v, i) => [ (i / Math.max(1, n - 1)) * 600, 115 - Math.min(v, WA_MAX) / WA_MAX * 105 ]);
  }
  function paintWa() {
    const ratio = lfs.logW ? lfs.physW / lfs.logW : 1;
    waEl.textContent = ratio.toFixed(2);
    waEl.dataset.inspect = `n:${ratio.toFixed(2)}`;
    let liveN = 0;
    for (const [, m] of lfs.live) liveN += m.size;
    const u = liveN / (SEGS * SEG_SIZE);
    lfsHist.push(ratio);
    waHist.push(1 / Math.max(0.25, 1 - u));
  }
  function pushWa() {
    if (lfsRaf) return;
    lfsRaf = requestAnimationFrame(() => {
      lfsRaf = 0;
      waLine.setAttribute("d", smoothPath(waPts(lfsHist)));
      waModel.setAttribute("d", smoothPath(waPts(waHist)));
    });
  }

  /* crash + restore */
  const lfsPlayBtn = $(".lfs-play");
  let lfsTimer = null;
  let restoreTimers = [];

  function stopLfsPlay() {
    if (lfsTimer) { clearInterval(lfsTimer); lfsTimer = null; lfsPlayBtn.textContent = translate("开始"); }
  }
  $(".lfs-play").addEventListener("click", () => {
    if (lfsTimer) { stopLfsPlay(); return; }
    lfsPlayBtn.textContent = translate("暂停");
    lfsTimer = setInterval(() => {
      if (!el.isConnected) { stopLfsPlay(); return; }
      const reason = lfsDoStep();
      if (reason) { stopLfsPlay(); pushLog(`<span class="mono">${esc(translate("已终止"))}</span> ${esc(reason)}`); }
    }, SPEEDS[lfsSpeedSel.value]);
  });
  const lfsSpeedSel = el.querySelector("#fl-sec-lfs .ipc-speed");
  $(".lfs-step").addEventListener("click", () => {
    if (!lfsTimer) {
      const reason = lfsDoStep();
      if (reason) pushLog(`<span class="mono">${esc(translate("已终止"))}</span> ${esc(reason)}`);
    }
  });
  $(".lfs-reset").addEventListener("click", () => { stopLfsPlay(); clearRestore(); lfsReset(); });
  $(".lfs-clean").addEventListener("click", runCleaner);
  $(".lfs-crash").addEventListener("click", () => {
    stopLfsPlay();
    lfs.crashed = true;
    lfs.buf = [];
    lfsStage.classList.add("crashed");
    /* roll back to the checkpoint */
    if (lfs.cp) {
      lfs.live = new Map();
      for (const [name, m] of lfs.cp.live) lfs.live.set(name, new Map(m));
      pushLog(`<span class="mono">LFS</span> ${esc(translate("崩溃，回滚到检查点"))} #${lfs.cp.seq}`);
    } else {
      lfs.live = new Map();
      pushLog(`<span class="mono">LFS</span> ${esc(translate("崩溃，无检查点，内存状态丢失"))}`);
    }
    paintBuf(); paintSegs();
  });
  function clearRestore() {
    for (const t of restoreTimers) clearTimeout(t);
    restoreTimers = [];
  }
  $(".lfs-restore").addEventListener("click", () => {
    if (!lfs.crashed) return;
    clearRestore();
    const startSeq = lfs.cp ? lfs.cp.seq : 0;
    const replay = [];
    for (let s = 0; s < SEGS; s++) {
      for (let i = 0; i < SEG_SIZE; i++) {
        const blk = lfs.segs[s][i];
        if (blk && blk.seq >= startSeq) replay.push({ s, i, blk });
      }
    }
    replay.sort((a, b) => a.blk.seq - b.blk.seq);
    let k = 0;
    pushLog(`<span class="mono">LFS</span> ${esc(translate("开始重放"))} ${replay.length} ${translate("块")}`);
    const scale = Math.max(Number(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale")) || 1, 0.001);
    const stepMs = Math.max(70, 140 * scale);
    const finish = () => {
      lfs.crashed = false;
      lfsStage.classList.remove("crashed");
      pushLog(`<span class="mono">LFS</span> ${esc(translate("恢复完成"))} #${lfs.physW}`);
      paintSegs(); paintWa();
    };
    if (!replay.length) { finish(); return; }
    for (const item of replay) restoreTimers.push(setTimeout(() => {
      const { s, i, blk } = item;
      const m = lfs.live.get(blk.f) ?? new Map();
      const seq = (lfs.nextSeq.get(blk.f) ?? 0);
      lfs.nextSeq.set(blk.f, seq + 1);
      m.set(seq, { seg: s, i, t: blk.t });
      lfs.live.set(blk.f, m);
      const cellNode = segRowEl.children[s].children[1].children[i];
      cellNode.classList.remove("unckpt");
      cellNode.classList.add("replay"); void cellNode.offsetWidth;
      restoreTimers.push(setTimeout(() => cellNode.classList.remove("replay"), 400));
      paintSegs();
      if (++k >= replay.length) finish();
    }, k * stepMs));
  });

  el.querySelector('#fl-sec-lfs ui-slider[data-p="thresh"]').addEventListener("ui-change", () => {
    const v = Number($('ui-slider[data-p="thresh"]').value);
    $("[data-thresh]").textContent = v + "%";
    $("[data-thresh]").dataset.inspect = `n:${v}`;
  });

  /* FTL mapping table (static) */
  $(".fl-ftl-kv").innerHTML = [
    ["日志顺序追加", "SSD 顺序写，避免随机小写"],
    ["清理器", "垃圾回收 GC"],
    ["写放大 1/(1-u)", "FTL 写放大，影响寿命与速度"],
    ["整段腾空", "TRIM / 块擦除"],
  ].map(([a, b]) => `
    <div class="kv-row"><span class="k">${esc(translate(a))}</span><span class="v">${esc(translate(b))}</span></div>`).join("");

  /* =====================================================================
   * Section 3 — V7 i-node walk
   * ===================================================================== */
  const v7El = $(".fl-v7");
  const walkEl = $(".fl-walk");
  const inumIn = $(".fl-inum");
  const offIn = $(".fl-off");
  const walkErr = $(".fl-walk-err");

  const KB = 1024, IND = 128, DIRECT_N = 12;
  const INODE_BLOCKS = 4, DATA_START = 2 + INODE_BLOCKS, INODES = 64;

  v7El.innerHTML = `
    <div class="fl-v7-strip">
      <span class="fl-v7-part boot" style="flex:1" title="${translate("引导块")}"><span class="fl-v7-lb">${translate("引导")}</span></span>
      <span class="fl-v7-part super" style="flex:1" title="${translate("超级块，登记空闲块与空闲 i-node")}"><span class="fl-v7-lb">${translate("超级")}</span></span>
      <span class="fl-v7-part inodes" style="flex:${INODE_BLOCKS}" title="${translate("i-node 区")}"><span class="fl-v7-lb">${translate("i-node 区")}</span></span>
      <span class="fl-v7-part data" style="flex:24" title="${translate("数据区")}"><span class="fl-v7-lb">${translate("数据区")}</span></span>
    </div>
    <span class="fl-v7-meta mono">${translate("块 1KB · 间接块")} ${IND} ${translate("项 · i-node")} ×${INODES}</span>`;

  function hex(n, w) { return "0x" + n.toString(16).padStart(w, "0"); }

  function renderMaxFile() {
    const total_blocks = DIRECT_N + IND + IND * IND + IND * IND * IND;
    $(".fl-maxfile").innerHTML = `
      <div class="kv-row"><span class="k">${esc(translate("最大文件尺寸"))}</span>
        <span class="v mono" data-inspect="n:${total_blocks * KB}">${DIRECT_N}+${IND}+${IND * IND}+${IND * IND * IND} ${translate("块")} × 1KB = ${(total_blocks * KB / 1024 / 1024 / 1024).toFixed(2)} GB</span></div>
      <div class="kv-row"><span class="k">${esc(translate("构成"))}</span><span class="v mono">12 ${translate("直接")} + 128 ${translate("一级")} + ${IND * IND} ${translate("二级")} + ${IND * IND * IND} ${translate("三级")}</span></div>`;
  }

  let walkTimers = [];
  function clearWalkAnim() {
    for (const t of walkTimers) clearTimeout(t);
    walkTimers = [];
  }
  function motionScale() {
    return Math.max(Number(getComputedStyle(document.documentElement)
      .getPropertyValue("--motion-scale")) || 1, 0.001);
  }

  function renderWalk(inum, offset) {
    clearWalkAnim();
    const rng = mulberry32(inum * 2654435761);
    const lbn = Math.floor(offset / KB);
    const off = offset % KB;
    const limit = DIRECT_N + IND + IND * IND + IND * IND * IND;
    if (lbn >= limit) {
      walkErr.textContent = translate("偏移超出最大文件尺寸");
      walkEl.innerHTML = "";
      return;
    }
    walkErr.textContent = "";
    /* synthesized i-node + index block numbers (deterministic per inode) */
    const ind1 = Math.floor(rng() * 4096), ind2 = Math.floor(rng() * 4096), ind3 = Math.floor(rng() * 4096);
    const rows = [];
    const physOf = (l) => DATA_START + l;
    if (lbn < DIRECT_N) {
      rows.push({ label: "i-node", idx: `#${inum}`, what: translate("直接项 [{n}]", { n: lbn }), val: physOf(lbn) });
    } else if (lbn < DIRECT_N + IND) {
      const slot = lbn - DIRECT_N;
      rows.push({ label: "i-node", idx: `#${inum}`, what: translate("一级间接指针"), val: physOf(ind1) });
      rows.push({ label: "L1", idx: physOf(ind1), what: translate("槽位 [{n}]", { n: slot }), val: physOf(lbn) });
    } else if (lbn < DIRECT_N + IND + IND * IND) {
      const rem = lbn - DIRECT_N - IND;
      const g = Math.floor(rem / IND), slot = rem % IND;
      rows.push({ label: "i-node", idx: `#${inum}`, what: translate("二级间接指针"), val: physOf(ind2) });
      rows.push({ label: "L2", idx: physOf(ind2), what: translate("组 [{n}]", { n: g }), val: physOf(ind1 + g) });
      rows.push({ label: "L1", idx: physOf(ind1 + g), what: translate("槽位 [{n}]", { n: slot }), val: physOf(lbn) });
    } else {
      const rem = lbn - DIRECT_N - IND - IND * IND;
      const g2 = Math.floor(rem / (IND * IND)), rem2 = rem % (IND * IND);
      const g = Math.floor(rem2 / IND), slot = rem2 % IND;
      rows.push({ label: "i-node", idx: `#${inum}`, what: translate("三级间接指针"), val: physOf(ind3) });
      rows.push({ label: "L3", idx: physOf(ind3), what: translate("组 [{n}]", { n: g2 }), val: physOf(ind2 + g2) });
      rows.push({ label: "L2", idx: physOf(ind2 + g2), what: translate("组 [{n}]", { n: g }), val: physOf(ind1 + g) });
      rows.push({ label: "L1", idx: physOf(ind1 + g), what: translate("槽位 [{n}]", { n: slot }), val: physOf(lbn) });
    }
    const finalL = physOf(lbn);
    walkEl.innerHTML = rows.map((r) => `
      <div class="fl-walk-row">
        <span class="fl-lvl">${esc(r.label)} <span class="mono">${r.idx}</span></span>
        <span class="fl-what">${esc(r.what)}</span>
        <span class="mono fl-ent" data-inspect="n:${r.val}">${translate("指向块")} <b data-inspect="n:${r.val}">${r.val}</b></span>
      </div>`).join("") + `
      <div class="fl-walk-row fl-final">
        <span class="fl-lvl">${translate("数据块")}</span>
        <span class="fl-what">${translate("逻辑块")} <b class="mono" data-inspect="n:${lbn}">${lbn}</b> · ${translate("块内偏移")} <b class="mono" data-inspect="n:${off}">${off}</b></span>
        <span class="mono fl-ent" data-inspect="n:${finalL}">${translate("物理块")} <b data-inspect="n:${finalL}">${finalL}</b></span>
      </div>`;
    const scale = motionScale();
    const stepMs = Math.max(90, 150 * scale);
    const rowsAll = [...walkEl.children];
    rowsAll.forEach((r) => r.classList.add("wait"));
    rowsAll.forEach((r, i) => {
      walkTimers.push(setTimeout(() => {
        r.classList.remove("wait");
        r.classList.add("in");
      }, i * stepMs + 60));
    });
  }

  function doWalk() {
    const inum = Math.max(1, Math.min(64, Number(inumIn.value) || 7));
    inumIn.value = inum;
    const off = Math.max(0, Number(offIn.value) || 0);
    offIn.value = off;
    renderWalk(inum, off);
  }
  $(".fl-walk-btn").addEventListener("click", doWalk);
  offIn.addEventListener("keydown", (e) => { if (e.key === "Enter") doWalk(); });
  renderMaxFile();

  /* ---- exclusive accordion ---- */
  const sections = { five: $("#fl-sec-five"), lfs: $("#fl-sec-lfs"), inode: $("#fl-sec-inode") };
  el.querySelectorAll(".sync-sec-head[data-sec]").forEach((head) => {
    head.addEventListener("click", () => {
      const key = head.dataset.sec;
      const open = !sections[key].classList.contains("open");
      for (const [, sec] of Object.entries(sections)) sec.classList.toggle("open", false);
      sections[key].classList.toggle("open", open);
    });
  });

  /* ---- mount ---- */
  wrapEl.style.display = "";
  applyParams();
  buildRows();
  resetAll();
  $("[data-thresh]").textContent = "40%";
  $("[data-thresh]").dataset.inspect = "n:40";
  lfsReset({ freshLog: false });
  doWalk();
  assembleOnce(wrapEl, ":scope > .sync-sec, :scope > .panel");
  pushLog(`<span class="mono">${esc(translate("页面就绪"))}</span>`);
}
