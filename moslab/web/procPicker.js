/* taskmgr 式进程选择器（Address Space / Scheduling 共用）。
 *
 * 形态与交互沿用 Address Space 页头选择器：可搜索（PID/映像名/进程名）、
 * 三键排序、友好名（FileDescription）后台渐进加载。
 * 进程列表按需拉取：lazy 模式首次展开弹层才请求全系统枚举（挂载零成本，
 * 符合算力调度纪律）；非 lazy 模式在挂载时立即拉取（深链/首屏需要目标）。
 *
 * API 契约：GET /api/addrspace/processes → { items:[{pid,name,desc}], self, desc_ready }
 */
import { apiGet } from "./api.js";
import { t as translate } from "./i18n.js";

const PROCS_URL = "/api/addrspace/processes";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export function createProcPicker({
  host,
  lazy = false,          // true: 首次展开弹层才拉进程列表
  defaultPid = null,     // 初始目标（缺省回落到服务自身进程）
  alignRight = false,    // true: 弹层右对齐锚定（picker 靠近视口右缘时防横向溢出）
  onPick = null,         // (pid, name) => 用户主动选择时回调
  onLoaded = null,       // () => 进程列表首次就绪（含默认目标已定）时回调
} = {}) {
  host.innerHTML = `
    <div class="as-picker${alignRight ? " as-picker--right" : ""}">
      <button type="button" class="as-btn as-pick-btn" title="${translate("目标进程")}">…</button>
      <div class="as-pop" style="display:none">
        <input type="text" class="filter-input as-search"
               placeholder="${translate("搜索进程名或 PID")}">
        <div class="as-pop-tools">
          <button type="button" class="as-btn as-sort" data-sort="pid">${translate("按 PID")}</button>
          <button type="button" class="as-btn as-sort" data-sort="name">${translate("按映像名")}</button>
          <button type="button" class="as-btn as-sort" data-sort="desc">${translate("按进程名")}</button>
        </div>
        <div class="as-pop-head">
          <span class="pid">PID</span>
          <span>${translate("进程名")}</span>
          <span>${translate("映像名")}</span>
        </div>
        <div class="as-pop-list"></div>
      </div>
    </div>`;

  const pickBtn = host.querySelector(".as-pick-btn");
  const pop = host.querySelector(".as-pop");
  const search = host.querySelector(".as-search");
  const popList = host.querySelector(".as-pop-list");
  const root = host.firstElementChild;

  let procs = null;
  let selfPid = null;
  let loaded = false;
  let loading = false;
  let popOpen = false;
  let sortKey = "name";      // "pid" | "name"（映像名） | "desc"（进程名/FileDescription）
  let targetPid = null;
  let targetName = "";
  let descTries = 0;

  function sortProcs(items) {
    const arr = [...items];
    // 打不开的进程（access denied / 无名）一律排尾，不占首屏
    const tailKey = (p) => (p.name === "(access denied)" || !p.name ? 1 : 0);
    const byName = (a, b, k) =>
      (a[k] || "").localeCompare(b[k] || "", undefined, { sensitivity: "base" });
    if (sortKey === "pid") {
      arr.sort((a, b) => tailKey(a) - tailKey(b) || a.pid - b.pid);
    } else if (sortKey === "desc") {
      // 无进程名的排后面，同名再看映像名
      arr.sort((a, b) => tailKey(a) - tailKey(b) || (!a.desc) - (!b.desc)
        || byName(a, b, "desc") || byName(a, b, "name") || a.pid - b.pid);
    } else {
      arr.sort((a, b) => tailKey(a) - tailKey(b) || byName(a, b, "name") || a.pid - b.pid);
    }
    return arr;
  }

  function pickLabel() {
    return targetPid === null ? "…" : `${targetPid} · ${targetName || "…"}`;
  }

  function renderPickerBtn() {
    pickBtn.textContent = pickLabel();
  }

  function renderPopList(filter) {
    if (!procs) return;
    const q = (filter || "").trim().toLowerCase();
    let items = sortProcs(procs.items);
    if (q) {
      // 匹配 PID / 映像名 / 进程名（友好名）
      items = items.filter((p) =>
        String(p.pid).includes(q)
        || p.name.toLowerCase().includes(q)
        || (p.desc || "").toLowerCase().includes(q));
    }
    const rows = items.slice(0, 300).map((p) => `
      <div class="as-pop-item${p.pid === targetPid ? " sel" : ""}" data-pid="${p.pid}" data-name="${esc(p.name)}">
        <span class="pid">${p.pid}</span><span class="nm" title="${esc(p.desc || p.name)}">${esc(p.desc || p.name)}</span><span class="img" title="${esc(p.name)}">${esc(p.name)}</span>
      </div>`).join("");
    let tail = "";
    if (items.length > 300) {
      tail += `<div class="as-pop-more">${translate("还有 {n} 项，继续输入缩小范围", { n: items.length - 300 })}</div>`;
    } else if (!items.length) {
      tail += `<div class="as-pop-more">${translate("无匹配进程")}</div>`;
    }
    if (items.length && !procs.descReady) {
      tail += `<div class="as-pop-more">${translate("进程名后台加载中…")}</div>`;
    }
    popList.innerHTML = rows + tail;
    popList.querySelectorAll(".as-pop-item").forEach((d) => {
      d.addEventListener("click", () => {
        const pid = Number(d.dataset.pid);
        const name = d.dataset.name || "";
        setTarget(pid, name);
        closePop();
        onPick?.(pid, name);
      });
    });
  }

  function renderSortBtns() {
    pop.querySelectorAll(".as-sort").forEach((b) =>
      b.classList.toggle("on", b.dataset.sort === sortKey));
  }
  pop.querySelectorAll(".as-sort").forEach((b) => {
    b.addEventListener("click", () => {
      sortKey = b.dataset.sort;
      renderSortBtns();
      renderPopList(search.value);
    });
  });

  function openPop() {
    popOpen = true;
    pop.style.display = "";
    search.value = "";
    renderSortBtns();
    renderPopList("");
    // preventScroll：focus 的默认滚动会把滚动容器拉向弹层，造成整页瞬移
    search.focus({ preventScroll: true });
    ensureLoaded();
  }
  function closePop() {
    popOpen = false;
    pop.style.display = "none";
  }
  pickBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    popOpen ? closePop() : openPop();
  });
  search.addEventListener("input", () => renderPopList(search.value));
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePop();
  });
  pop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (popOpen) closePop(); });

  function setTarget(pid, name = "") {
    targetPid = pid;
    targetName = name || nameOf(pid) || "";
    renderPickerBtn();
    // 交接标记：当前目标进程可被右键发送给同类型其他消费功能（互相跳转）
    if (targetPid === null) delete root.dataset.handoff;
    else root.dataset.handoff = JSON.stringify({ type: "process", payload: { pid: targetPid, name: targetName } });
  }
  function getTarget() {
    return { pid: targetPid, name: targetName };
  }

  function nameOf(pid) {
    return procs?.items.find((p) => p.pid === pid)?.name || "";
  }

  /* ---- 进程列表：按需加载（渐进就绪；友好名 desc_ready 后补拉一次合并） ---- */
  function applyProcs(r) {
    procs = { items: r.items, descReady: !!r.desc_ready };
    selfPid = r.self;
  }

  function pollDesc() {
    if (!procs || procs.descReady || descTries >= 4) return;
    descTries += 1;
    setTimeout(() => {
      apiGet(PROCS_URL).then((r) => {
        const had = procs.descReady;
        applyProcs(r);
        if (popOpen && !had) renderPopList(search.value);
        pollDesc();
      }).catch(() => { /* 背景补拉失败不影响主流程 */ });
    }, 2500);
  }

  function ensureLoaded() {
    if (loaded || loading) return;
    loading = true;
    apiGet(PROCS_URL).then((r) => {
      applyProcs(r);
      loaded = true;
      loading = false;
      if (targetPid === null) {
        const pid = defaultPid ?? selfPid;
        setTarget(pid, nameOf(pid));
      }
      onLoaded?.();
      if (popOpen) renderPopList(search.value);
      pollDesc();
    }).catch(() => {
      loading = false;
      pickBtn.textContent = translate("进程列表加载失败");
      popList.innerHTML = `<div class="as-pop-more">${translate("进程列表加载失败")}</div>`;
    });
  }

  if (!lazy) ensureLoaded();
  else if (defaultPid !== null) setTarget(defaultPid, "");

  return { root, setTarget, getTarget, ensureLoaded };
}
