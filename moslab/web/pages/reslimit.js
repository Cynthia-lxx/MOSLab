/* reslimit — resource-exhaustion lab (TestLimit vector semantics, natively).
 *
 * Fourteen vectors in five sections, each a disposable worker child
 * (core/reslimit_child.py): killing the run releases everything the child
 * holds (committed memory, handles, USER/GDI objects, threads, sprayed
 * processes). Every start is an explicit armed action behind hard caps;
 * the runs table is a keyed incremental update (row DOM is never rebuilt,
 * so transitions fire per the motion rules).
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { errText, esc, armConfirm, sectionTabs } from "../kit.js";
import { adminTag, isAdmin } from "../elevate.js";

/* vector metadata: zh label, section, per-vector param fields */
const VECTOR_META = {
  commit_touch: { label: "提交并触碰", sec: "mem", kind: "mem" },
  commit_leak: { label: "提交不触碰", sec: "mem", kind: "mem" },
  reserve: { label: "保留地址空间", sec: "mem", kind: "mem" },
  section: { label: "页面文件共享内存", sec: "mem", kind: "mem" },
  vlock: { label: "VirtualLock 锁定", sec: "mem", kind: "mem" },
  awe: { label: "AWE 物理页", sec: "phys", kind: "mem", admin: true },
  largepages: { label: "大页", sec: "phys", kind: "mem", admin: true },
  wsmax: { label: "工作集最小值拉满", sec: "phys", kind: "oneshot" },
  handles: { label: "内核句柄", sec: "obj", kind: "count" },
  userobj: { label: "USER 菜单句柄", sec: "obj", kind: "count" },
  deskheap: { label: "桌面堆窗口", sec: "obj", kind: "count" },
  gdi: { label: "GDI 位图", sec: "obj", kind: "gdi" },
  threads: { label: "线程栈", sec: "thr", kind: "threads" },
  procs: { label: "进程喷溅", sec: "thr", kind: "count" },
};

const SECTIONS = [
  ["mem", "内存向量", "提交的内存到子进程终止前不回收"],
  ["phys", "物理页与工作集", "AWE 与大页需要管理员令牌（SeLockMemoryPrivilege）"],
  ["obj", "句柄与对象", "桌面堆耗尽可能让新 GUI 进程启动失败，随子进程终止恢复"],
  ["thr", "线程与进程", "子进程数上限 200"],
];

function fmtBytes(v) {
  if (!v) return "0";
  if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GB`;
  if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`;
  return `${v} B`;
}

export async function mount(el) {
  const admin = await isAdmin();
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("资源耗尽实验室")}<span class="page-hint" data-i18n-tip="每个压测向量跑在独立子进程里，停止即杀进程回收全部资源；所有向量带硬上限，仅手动触发。">?</span></h1>
      <p>${translate("内存&物理页&句柄&线程&进程的十四个资源耗尽向量。")}</p>
    </div>
    <div class="pw-wrap" id="rl-cards"></div>`;

  const cards = el.querySelector("#rl-cards");

  function makeSection(id, name, title, hint, open) {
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
        <span class="sync-scan-meta mono"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner"></div></div>`;
    if (hint) sec.querySelector(".sync-sec-hint").dataset.tip = translate(hint);
    cards.appendChild(sec);
    return sec.querySelector(".sync-sec-inner");
  }

  /* ============================================================ overview */
  const ovBody = makeSection("rl-sec-ov", "ov", translate("运行概览"), "", true);
  ovBody.innerHTML = `
    <div class="rl-mem-line mono" id="rl-mem"></div>
    <div class="rl-actions">
      <button type="button" class="as-btn crl-danger" id="rl-stop-all" disabled>${translate("全部停止")}</button>
      <span class="fa-dim" id="rl-ov-note"></span>
    </div>
    <div class="rl-table" id="rl-table">
      <div class="fa-dim" id="rl-runs-empty">${esc(translate("尚无运行"))}</div>
      <div id="rl-runs"></div>
    </div>`;
  const rowsHost = ovBody.querySelector("#rl-runs");
  const emptyEl = ovBody.querySelector("#rl-runs-empty");
  const stopAllBtn = ovBody.querySelector("#rl-stop-all");
  const memEl = ovBody.querySelector("#rl-mem");
  const rowEls = new Map();   // run id -> row element (keyed incremental update)

  stopAllBtn.addEventListener("click", async () => {
    try { await apiPost("/api/reslimit/stop", {}); } catch (e) { /* table refresh shows it */ }
    refresh();
  });

  function renderMem(m) {
    if (!m || !m.commit_total) return;
    const pct = m.commit_pct ?? 0;
    memEl.textContent = `${translate("物理负载")} ${pct}% · ${translate("提交")} ${(m.commit_total / 1073741824).toFixed(1)} GB · ${translate("可用")} ${(m.commit_avail / 1073741824).toFixed(1)} GB`;
    memEl.style.setProperty("--rl-pct", `${pct}%`);
  }

  function runRow(s) {
    const meta = VECTOR_META[s.vector] || { label: s.vector };
    const tr = document.createElement("div");
    tr.className = "rl-run";
    tr.innerHTML = `
      <span class="rl-vlabel">${esc(translate(meta.label))}</span>
      <span class="mono rl-count"></span>
      <span class="mono rl-bytes"></span>
      <span class="mono rl-elapsed"></span>
      <span class="rl-state"></span>
      <button type="button" class="as-btn rl-stopbtn">${translate("停止")}</button>`;
    tr.querySelector(".rl-stopbtn").addEventListener("click", async () => {
      try { await apiPost("/api/reslimit/stop", { id: s.id }); } catch (e) { /* refresh shows it */ }
      refresh();
    });
    return tr;
  }

  function updateRow(tr, s) {
    tr.querySelector(".rl-count").textContent = `×${s.count}`;
    tr.querySelector(".rl-bytes").textContent = fmtBytes(s.bytes);
    tr.querySelector(".rl-elapsed").textContent = `${s.elapsed_s}s`;
    const st = tr.querySelector(".rl-state");
    st.textContent = s.error ? s.error : s.running ? translate("运行中") : translate("已结束");
    st.className = `rl-state${s.error ? " err" : ""}`;
    tr.querySelector(".rl-stopbtn").disabled = !s.running;
    tr.dataset.done = s.running ? "0" : "1";
  }

  function renderRuns(runs) {
    const seen = new Set();
    for (const s of runs) {
      seen.add(s.id);
      let tr = rowEls.get(s.id);
      if (!tr) {
        tr = runRow(s);
        tr.style.animationDelay = `${Math.min(rowEls.size * 20, 320)}ms`;
        tr.classList.add("mos-fade");
        rowEls.set(s.id, tr);
        rowsHost.appendChild(tr);
      }
      updateRow(tr, s);
    }
    for (const [id, tr] of [...rowEls]) {
      if (!seen.has(id)) { tr.remove(); rowEls.delete(id); }
    }
    emptyEl.style.display = runs.length ? "none" : "";
    stopAllBtn.disabled = !runs.some((r) => r.running);
  }

  /* ============================================================ vector sections */
  const sectionBodies = {};
  for (const [key, title, hint] of SECTIONS) {
    sectionBodies[key] = makeSection(`rl-sec-${key}`, key, translate(title), hint, true);
  }

  function vectorCard(vid, extra) {
    const meta = VECTOR_META[vid];
    return `
      <div class="rl-vector" data-vector="${vid}">
        <div class="rl-vhead">
          <span class="rl-vname">${esc(translate(meta.label))}</span>
          ${meta.admin ? `<span class="iv-kbadge iv-k-irq">${translate("需管理员")}</span>` : ""}
          <button type="button" class="as-btn crl-danger rl-start" data-vid="${vid}" ${meta.admin && !admin ? "disabled" : ""}>${translate("开始")}</button>
        </div>
        <div class="rl-vparams">${extra}</div>
        <span class="rl-vmsg fa-dim"></span>
      </div>`;
  }

  const memFam = [
    ["commit_touch", "提交并触碰"], ["commit_leak", "提交不触碰"], ["reserve", "保留地址空间"],
    ["section", "页面文件共享内存"], ["vlock", "VirtualLock 锁定"],
  ];
  sectionBodies.mem.innerHTML = memFam.map(([vid]) => vectorCard(vid, `
    <label>${translate("每块 MB")} <input class="dbg-input mono rl-p" data-k="chunk_mb" type="number" value="64" min="1"></label>
    <label>${translate("块数")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="8" min="1"></label>
    <label>${translate("间隔 s")} <input class="dbg-input mono rl-p" data-k="interval" type="number" value="0" min="0" step="0.5"></label>`)).join("");

  sectionBodies.phys.innerHTML = vectorCard("awe", `
    <label>${translate("每块 MB")} <input class="dbg-input mono rl-p" data-k="chunk_mb" type="number" value="64" min="1"></label>
    <label>${translate("块数")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="4" min="1"></label>`)
    + vectorCard("largepages", `
    <label>${translate("每块 MB")} <input class="dbg-input mono rl-p" data-k="chunk_mb" type="number" value="256" min="2"></label>
    <label>${translate("块数")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="2" min="1"></label>`)
    + vectorCard("wsmax", `<span class="fa-dim">${translate("单次动作，工作集上限 512 MB 封顶")}</span>`);

  sectionBodies.obj.innerHTML = vectorCard("handles", `
    <label>${translate("数量")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="10000" min="1"></label>`)
    + vectorCard("userobj", `
    <label>${translate("数量")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="5000" min="1"></label>`)
    + vectorCard("deskheap", `
    <label>${translate("数量")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="100" min="1"></label>`)
    + vectorCard("gdi", `
    <label>${translate("数量")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="5000" min="1"></label>
    <label>${translate("位图字节")} <input class="dbg-input mono rl-p" data-k="size" type="number" value="0" min="0"></label>`);

  sectionBodies.thr.innerHTML = vectorCard("threads", `
    <label>${translate("数量")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="500" min="1"></label>
    <label>${translate("栈保留 KB")} <input class="dbg-input mono rl-p" data-k="size" type="number" value="1024" min="64"></label>`)
    + vectorCard("procs", `
    <label>${translate("数量")} <input class="dbg-input mono rl-p" data-k="count" type="number" value="50" min="1"></label>`);

  cards.querySelectorAll(".rl-vector").forEach((card) => {
    const btn = card.querySelector(".rl-start");
    const msg = card.querySelector(".rl-vmsg");

    async function launch(vid, params, confirm) {
      try {
        await apiPost("/api/reslimit/start", { vector: vid, params, confirm });
        msg.innerHTML = "";
        msg.classList.remove("rl-dimwarn");
        refresh();
        return;
      } catch (e) {
        if (e.code !== "cap_exceeded") { msg.textContent = errText(e); return; }
        msg.innerHTML = `
          <div class="rl-warnbox">
            <span>${esc(warnText(e.detail))}</span>
            <button type="button" class="as-btn crl-danger rl-break">${translate("确认破线")}</button>
          </div>`;
        msg.querySelector(".rl-break").addEventListener("click", () => launch(vid, params, true));
      }
    }

    function liveNote(vid) {
      if (msg.querySelector(".rl-warnbox")) return;   // pending break-line box wins
      const params = {};
      card.querySelectorAll(".rl-p").forEach((inp) => {
        params[inp.dataset.k] = Number(inp.value);
      });
      const d = computeWarn(vid, params);
      msg.classList.toggle("rl-dimwarn", !!d);
      msg.textContent = d ? `${warnText(d)} ${translate("rl.warn.live")}` : "";
    }

    card.querySelectorAll(".rl-p").forEach((inp) => {
      inp.addEventListener("input", () => liveNote(btn.dataset.vid));
    });

    btn.addEventListener("click", (ev) => {
      armConfirm(ev.currentTarget, () => {
        const vid = btn.dataset.vid;
        const params = {};
        card.querySelectorAll(".rl-p").forEach((inp) => {
          params[inp.dataset.k] = Number(inp.value);
        });
        launch(vid, params, false);
      });
    });
  });

  /* ============================================================ poll loop */
  let capsCache = {};

  function computeWarn(vid, p) {
    const meta = capsCache[vid];
    if (!meta) return null;
    if (meta.stack_kb && (p.size || 0) > meta.stack_kb) {
      return { kind: "stack_kb", value: p.size, cap: meta.stack_kb, vector: vid };
    }
    if (meta.cap && (p.count || 0) > meta.cap) {
      return { kind: "count", value: p.count, cap: meta.cap, vector: vid };
    }
    if (meta.cap_mb && (p.count || 0) * (p.chunk_mb || 1) > meta.cap_mb) {
      return { kind: "total_mb", value: (p.count || 0) * (p.chunk_mb || 1), cap: meta.cap_mb, vector: vid };
    }
    return null;
  }

  function warnText(detail) {
    const cap = detail.cap;
    const kind = detail.kind;
    if (kind === "total_mb") {
      const gb = detail.value >= 1024 ? `${(detail.value / 1024).toFixed(1)} GB` : `${detail.value} MB`;
      const capTxt = cap >= 1024 ? `${(cap / 1024).toFixed(1)} GB` : `${cap} MB`;
      return translate("rl.warn.mem", { value: gb, cap: capTxt });
    }
    if (kind === "stack_kb") {
      return translate("rl.warn.stack", { value: detail.value, cap: cap });
    }
    const keyByVector = { deskheap: "rl.warn.deskheap", threads: "rl.warn.threads", procs: "rl.warn.procs" };
    return translate(keyByVector[detail.vector] || "rl.warn.count",
      { value: detail.value, cap: cap });
  }

  let timer = 0;
  async function refresh() {
    let data;
    try {
      data = await apiGet("/api/reslimit");
    } catch { return; }
    capsCache = data.vectors || {};
    renderMem(data.memory);
    renderRuns(data.runs);
    const anyRunning = data.runs.some((r) => r.running);
    clearInterval(timer);
    if (anyRunning) timer = window.setTimeout(refresh, 2000);
  }
  sectionTabs(cards);   /* WinUI pivot: accordion sections become tabs */
  refresh();
}
