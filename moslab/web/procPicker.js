/* taskmgr-style process picker (shared by Address Space / Scheduling).
 *
 * Form and interaction follow the Address Space header picker: searchable
 * (PID / image name / process name), three-key sorting, friendly names
 * (FileDescription) loaded progressively in the background.
 * The process list is fetched on demand: in lazy mode the full system enumeration
 * is requested only when the popup first expands (zero mount cost, honoring the
 * compute-scheduling discipline); in non-lazy mode it is fetched immediately at
 * mount (deep links / first paint need a target).
 *
 * API contract: GET /api/addrspace/processes → { items:[{pid,name,desc}], self, desc_ready }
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
  lazy = false,          // true: fetch the process list only when the popup first expands
  defaultPid = null,     // initial target (falls back to the service's own process)
  alignRight = false,    // true: anchor the popup right-aligned (prevents horizontal overflow when the picker is near the viewport's right edge)
  onPick = null,         // (pid, name) => callback on explicit user selection
  onLoaded = null,       // () => callback when the process list is first ready (default target included)
} = {}) {
  host.innerHTML = `
    <div class="as-picker${alignRight ? " as-picker--right" : ""}">
      <button type="button" class="as-btn as-pick-btn" data-tip="${translate("目标进程")}">…</button>
      <div class="as-pop" style="display:none">
        <input type="text" class="filter-input as-search"
               placeholder="${translate("搜索进程名或 PID")}">
        <div class="as-pop-tools">
          <button type="button" class="as-btn as-sort" data-sort="pid" data-tip="${translate("按 PID 升序排列进程")}">${translate("按 PID")}</button>
          <button type="button" class="as-btn as-sort" data-sort="name" data-tip="${translate("按映像名字母序排列")}">${translate("按映像名")}</button>
          <button type="button" class="as-btn as-sort" data-sort="desc" data-tip="${translate("按进程名排列，无名进程靠后")}">${translate("按进程名")}</button>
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
  let sortKey = "name";      // "pid" | "name" (image name) | "desc" (process name/FileDescription)
  let targetPid = null;
  let targetName = "";
  let descTries = 0;

  function sortProcs(items) {
    const arr = [...items];
    // Processes that can't be opened (access denied / unnamed) always sort to the tail, off the first screen
    const tailKey = (p) => (p.name === "(access denied)" || !p.name ? 1 : 0);
    const byName = (a, b, k) =>
      (a[k] || "").localeCompare(b[k] || "", undefined, { sensitivity: "base" });
    if (sortKey === "pid") {
      arr.sort((a, b) => tailKey(a) - tailKey(b) || a.pid - b.pid);
    } else if (sortKey === "desc") {
      // Those without a process name sort later; ties broken by image name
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
      // Match PID / image name / process name (friendly name)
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
    // preventScroll: focus's default scrolling pulls the scroll container toward the popup, teleporting the whole page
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
    // Handoff marker: the current target process can be right-click-sent to other consuming features of the same type (mutual navigation)
    if (targetPid === null) delete root.dataset.handoff;
    else root.dataset.handoff = JSON.stringify({ type: "process", payload: { pid: targetPid, name: targetName } });
  }
  function getTarget() {
    return { pid: targetPid, name: targetName };
  }

  function nameOf(pid) {
    return procs?.items.find((p) => p.pid === pid)?.name || "";
  }

  /* ---- Process list: on-demand load (progressive readiness; one follow-up fetch merges friendly names after desc_ready) ---- */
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
      }).catch(() => { /* background refetch failure doesn't affect the main flow */ });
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
