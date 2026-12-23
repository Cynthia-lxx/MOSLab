/* iodev — devices & drivers lab (MOS 5.1 + 5.3, live).
 *
 * Three large sections under the smart accordion (same behavior as
 * fswatch/fatsim: an open lg section collapses the others into one bar):
 * - PnP device tree: cfgmgr32 enumeration served one layer at a time, the
 *   browser expands nodes on demand (dirtree-style lazy loading). Clicking a
 *   row also resolves the node detail (registry properties + service
 *   ImagePath); the matched kernel-module name links the tree to the module
 *   table (row highlight).
 * - Resource allocation: IRQ / port / memory-map rows from the WMI
 *   AllocatedResource associations. The COM query costs seconds, so it runs
 *   on first section open and behind the refresh button, session-cached.
 * - Kernel modules: NtQuerySystemInformation snapshot, largest image first,
 *   with a client-side name filter.
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { spinnerHTML } from "../spinner.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtBytes(n) {
  if (!n) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / 1048576).toFixed(1)} MiB`;
}

function hex(n, w = 4) {
  return "0x" + Number(n).toString(16).toUpperCase().padStart(w, "0");
}

const errKindText = {
  cm_enum_failed: "设备枚举失败",
  mod_enum_failed: "内核模块枚举失败",
  not_found: "设备节点不存在",
  bad_param: "参数无效",
};

function errText(e) {
  return translate(errKindText[e?.code] || e?.message || String(e));
}

const KIND_LABELS = { irq: "中断", port: "端口", mem: "内存" };
const TREE_LIMIT = 200;

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("设备与驱动")}<span class="page-hint" title="${esc(translate("设备树逐层按需加载；资源与模块枚举有会话缓存，刷新按钮重新采集。"))}">?</span></h1>
      <p>${translate("PnP 设备树&资源分配&内核驱动模块的实况。")}</p>
    </div>
    <div class="iv-wrap">
      <div id="iv-cards">
        <section class="sync-sec open" data-size="lg" id="iv-sec-tree">
          <div class="sync-sec-head" data-sec="tree">
            <span class="sync-chevron"></span>
            <h2>${translate("设备树")}</h2>
            <span class="sync-sec-hint">${translate("PnP 管理器维护的设备层级")}</span>
            <span class="sync-scan-meta mono" id="iv-tree-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="iv-controls">
              <button id="iv-tree-reload" type="button" class="as-btn" data-tip="${esc(translate("重新加载根层"))}">${translate("刷新")}</button>
              <span id="iv-err" class="vmp-err"></span>
            </div>
            <div id="iv-detail" class="iv-detail">
              <div id="iv-detail-body" class="iv-detail-body"></div>
            </div>
            <div id="iv-tree" class="iv-tree"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="iv-sec-res">
          <div class="sync-sec-head" data-sec="res">
            <span class="sync-chevron"></span>
            <h2>${translate("资源分配")}</h2>
            <span class="sync-sec-hint">${translate("IRQ&端口&内存映射的实际分配")}</span>
            <span class="sync-scan-meta mono" id="iv-res-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="iv-controls">
              <div class="fw-filters" id="iv-res-filters">
                <button type="button" class="fw-fchip on" data-k="all">${translate("全部")}</button>
                ${Object.entries(KIND_LABELS).map(([k, zh]) =>
                  `<button type="button" class="fw-fchip" data-k="${k}">${translate(zh)}</button>`).join("")}
              </div>
              <button id="iv-res-reload" type="button" class="as-btn" data-tip="${esc(translate("重新采集资源分配"))}">${translate("刷新")}</button>
            </div>
            <div id="iv-res-table" class="iv-table"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="iv-sec-mod">
          <div class="sync-sec-head" data-sec="mod">
            <span class="sync-chevron"></span>
            <h2>${translate("内核模块")}</h2>
            <span class="sync-sec-hint">${translate("已加载的驱动映像，按映像大小排序")}</span>
            <span class="sync-scan-meta mono" id="iv-mod-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="iv-controls">
              <input id="iv-mod-filter" class="mono" type="text" spellcheck="false"
                     placeholder="${translate("筛选模块名")}"
                     title="${translate("按模块名即时过滤已加载的行")}">
              <button id="iv-mod-reload" type="button" class="as-btn" data-tip="${esc(translate("重新枚举内核模块"))}">${translate("刷新")}</button>
            </div>
            <div id="iv-mod-table" class="iv-table"></div>
          </div></div>
        </section>
      </div>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const treeEl = $("iv-tree");
  const detailBody = $("iv-detail-body");
  const errEl = $("iv-err");
  const resTable = $("iv-res-table");
  const modTable = $("iv-mod-table");
  const resMeta = $("iv-res-meta");
  const modMeta = $("iv-mod-meta");
  const treeMeta = $("iv-tree-meta");

  let resRows = [];
  let resKind = "all";
  let resLoaded = false;
  let modItems = [];
  let modLoaded = false;
  let selectedIid = "";
  let hitModule = "";   // driver module from the detail panel, highlighted in the module table

  /* ---- smart accordion (fswatch/fatsim behavior) ---- */
  const sections = { tree: $("iv-sec-tree"), res: $("iv-sec-res"), mod: $("iv-sec-mod") };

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
      const sec = sections[b.dataset.open.replace("iv-sec-", "")];
      sec.classList.add("open");
      ensureLoaded(sec);
      applyAccordion();
    });
    el.querySelector(".iv-wrap").appendChild(bar);
  }

  for (const sec of Object.values(sections)) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) s.classList.remove("open");
        sec.classList.add("open");
        ensureLoaded(sec);
      } else {
        sec.classList.remove("open");
      }
      applyAccordion();
    });
  }

  /* both open paths (head click and the collapse bar) must trigger the first
     load of the costly sections — the bar path once skipped it */
  const ensureLoaded = (sec) => {
    if (sec === sections.res && !resLoaded) loadResources();
    if (sec === sections.mod && !modLoaded) loadModules();
  };

  /* ---- PnP device tree ---- */
  function nodeStatus(n) {
    if (n.has_problem) return [translate("问题"), "iv-warn"];
    if (n.started) return [translate("已启动"), "iv-ok"];
    return [translate("未启动"), "iv-dim"];
  }

  function buildNode(n, depth) {
    const wrap = document.createElement("div");
    wrap.className = "iv-node";
    wrap.style.setProperty("--d", depth);
    wrap.dataset.iid = n.id;
    const [stText, stCls] = nodeStatus(n);
    wrap.innerHTML =
      `<div class="iv-row" data-iid="${esc(n.id)}" data-open="${n.has_children ? "1" : ""}" title="${esc(n.id)}">`
      + `<span class="iv-twist${n.has_children ? "" : " leaf"}" aria-hidden="true"></span>`
      + `<span class="iv-name mono">${esc(n.name)}</span>`
      + `<span class="iv-badges">`
      + (n.cls ? `<span class="iv-badge iv-cls">${esc(n.cls)}</span>` : "")
      + `<span class="iv-badge ${stCls}">${stText}</span>`
      + `</span>`
      + `<span class="iv-svc mono">${esc(n.service)}</span>`
      + `</div>`
      + `<div class="iv-kids" data-loaded="0" hidden></div>`;
    return wrap;
  }

  function renderTreeLevel(host, r, depth) {
    host.innerHTML = "";
    r.items.forEach((n, i) => {
      const w = buildNode(n, depth);
      const delay = Math.min(i * 20, 320);
      w.classList.add("enter");
      w.style.animationDelay = `${delay}ms`;
      setTimeout(() => w.classList.remove("enter"), 200 + delay);
      host.appendChild(w);
    });
    if (r.capped) {
      const note = document.createElement("div");
      note.className = "iv-trunc mono";
      note.textContent = translate("已列出 {a} / 共 {b} 项", { a: r.items.length, b: r.count });
      host.appendChild(note);
    }
  }

  async function openRoot() {
    errEl.textContent = "";
    treeEl.innerHTML = `<div class="iv-loading mono">…</div>`;
    treeMeta.textContent = "";
    try {
      const r = await apiGet("/api/iodev/tree", { limit: TREE_LIMIT });
      renderTreeLevel(treeEl, r, 0);
      treeMeta.textContent = translate("共 {n} 项", { n: r.count }) + (r.capped ? ` · ${translate("已截断")}` : "");
    } catch (e) {
      treeEl.innerHTML = `<div class="iv-loading mono">${esc(errText(e))}</div>`;
    }
  }

  async function toggleNode(row) {
    const wrap = row.parentElement;
    const kids = wrap.querySelector(".iv-kids");
    if (!kids.hidden) {
      kids.hidden = true;
      wrap.classList.remove("iv-open");
      return;
    }
    kids.hidden = false;
    wrap.classList.add("iv-open");
    if (kids.dataset.loaded === "1") return;
    kids.dataset.loaded = "1";
    kids.innerHTML = `<div class="iv-loading mono">…</div>`;
    try {
      const r = await apiGet("/api/iodev/tree", { parent: row.dataset.iid, limit: TREE_LIMIT });
      if (!kids.hidden) renderTreeLevel(kids, r, Number(wrap.style.getPropertyValue("--d")) + 1);
    } catch (e) {
      kids.dataset.loaded = "0";
      kids.innerHTML = `<div class="iv-loading mono">${esc(errText(e))}</div>`;
    }
  }

  treeEl.addEventListener("click", (e) => {
    const row = e.target.closest(".iv-row");
    if (!row) return;
    selectNode(row);
    if (row.dataset.open) toggleNode(row);
  });

  $("iv-tree-reload").addEventListener("click", () => {
    resetDetail();
    openRoot();
  });

  /* ---- device detail (ties the tree to the module table) ----
     resident compact panel: two fields per row (long ids/paths take the full
     width). The same 10-row grid renders in every state (empty table shows
     dashes), so expand/collapse/select never shifts the tree */
  function statusText(n) {
    if (n.has_problem) return translate("问题");
    if (n.started) return translate("已启动");
    return translate("未启动");
  }

  function resetDetail() {
    selectedIid = "";
    hitModule = "";
    renderDetail({});
  }

  function renderDetail(d) {
    const dash = "—";
    const row = (label, value, mono = false, full = false) =>
      `<div class="fa-kv-row iv-d-row${full ? " iv-d-full" : ""}">` +
      `<span class="k">${esc(label)}</span>` +
      `<span class="v${mono ? " mono" : ""}" title="${value}">${value}</span></div>`;
    detailBody.innerHTML =
      row(translate("设备实例"), esc(d.id || dash), true, true)
      + row(translate("描述"), esc(d.desc || dash))
      + row(translate("友好名"), esc(d.friendly || dash))
      + row(translate("类"), esc(d.cls || dash), true)
      + row(translate("服务"), esc(d.service || dash), true)
      + row(translate("制造商"), esc(d.mfg || dash))
      + row(translate("位置"), esc(d.location || dash))
      + row(translate("状态"), d.id ? esc(statusText(d)) : dash)
      + row(translate("驱动模块"), esc(d.driver_module || dash), true)
      + row(translate("驱动路径"), esc(d.driver_path || dash), true, true);
  }

  function applyModHit() {
    modTable.querySelectorAll(".iv-hit").forEach((r) => r.classList.remove("iv-hit"));
    if (!hitModule) return;
    const row = modTable.querySelector(`[data-mod="${CSS.escape(hitModule)}"]`);
    if (row) {
      row.classList.add("iv-hit");
      row.scrollIntoView({ block: "nearest" });
    }
  }

  async function selectNode(row) {
    if (row.dataset.iid === selectedIid) return;
    treeEl.querySelectorAll(".iv-sel").forEach((r) => r.classList.remove("iv-sel"));
    row.classList.add("iv-sel");
    selectedIid = row.dataset.iid;
    hitModule = "";
    try {
      const d = await apiGet("/api/iodev/device", { iid: selectedIid });
      if (selectedIid !== d.id) return;   // the selection moved on while fetching
      renderDetail(d);
      hitModule = d.driver_module || "";
      applyModHit();
    } catch { /* transient: keep the last rendered detail */ }
  }

  /* ---- resource allocation (WMI, seconds: first open + refresh button) ---- */
  function resValue(r) {
    if (r.kind === "irq") return String(r.value);
    return hex(r.value, r.kind === "port" ? 4 : 8);
  }

  function renderRes() {
    const rows = resRows.filter((r) => resKind === "all" || r.kind === resKind);
    if (!rows.length) {
      resTable.innerHTML = `<span class="fa-dim">${translate("无分配记录")}</span>`;
      return;
    }
    resTable.innerHTML =
      `<div class="fa-thead cols4 iv-res-cols mono"><span>${translate("类型")}</span><span>${translate("起始")}</span><span>${translate("结束")}</span><span>${translate("设备")}</span></div>`
      + rows.map((r) => `
        <div class="fa-tr cols4 iv-res-cols mono">
          <span class="iv-kbadge iv-k-${r.kind}">${translate(KIND_LABELS[r.kind])}</span>
          <span data-inspect="n:${r.value}">${resValue(r)}</span>
          <span>${r.end === null || r.end === undefined ? "—" : `<span data-inspect="n:${r.end}">${hex(r.end, r.kind === "port" ? 4 : 8)}</span>`}</span>
          <span class="iv-dev">${esc(r.device || "—")}</span>
        </div>`).join("");
  }

  async function loadResources(force = false) {
    resLoaded = true;
    resTable.innerHTML = spinnerHTML();
    resMeta.textContent = "";
    try {
      const r = await apiGet("/api/iodev/resources", force ? { force: 1 } : {});
      resRows = r.rows;
      resMeta.textContent = `${translate("共 {n} 条", { n: r.count })} · ${r.ts}`;
      renderRes();
    } catch (e) {
      resTable.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    }
  }

  $("iv-res-reload").addEventListener("click", () => loadResources(true));

  $("iv-res-filters").addEventListener("click", (e) => {
    const chip = e.target.closest(".fw-fchip");
    if (!chip) return;
    resKind = chip.dataset.k;
    el.querySelectorAll("#iv-res-filters .fw-fchip").forEach((c) => c.classList.toggle("on", c === chip));
    renderRes();
  });

  /* ---- kernel modules (NtQuerySystemInformation snapshot) ---- */
  let modTs = "";

  function renderMods() {
    const q = $("iv-mod-filter").value.trim().toLowerCase();
    const rows = q ? modItems.filter((m) => m.name.toLowerCase().includes(q)) : modItems;
    if (!modItems.length) {
      modTable.innerHTML = `<span class="fa-dim">${translate("无记录")}</span>`;
      modMeta.textContent = "";
      return;
    }
    modTable.innerHTML =
      `<div class="fa-thead cols3 iv-mod-cols mono"><span>${translate("模块")}</span><span>${translate("大小")}</span><span>${translate("路径")}</span></div>`
      + rows.map((m) => `
        <div class="fa-tr cols3 iv-mod-cols mono" data-mod="${esc(m.name)}">
          <span class="iv-mod-name">${esc(m.name)}</span>
          <span class="iv-mod-size">${fmtBytes(m.size)}</span>
          <span class="iv-mod-path">${esc(m.path)}</span>
        </div>`).join("");
    const total = modItems.reduce((s, m) => s + (m.size || 0), 0);
    modMeta.textContent = q
      ? translate("共 {n} 条", { n: rows.length })
      : `${translate("共 {n} 条", { n: modItems.length })} · ${translate("合计 {m}", { m: fmtBytes(total) })} · ${modTs}`;
    applyModHit();
  }

  async function loadModules(force = false) {
    modLoaded = true;
    modTable.innerHTML = spinnerHTML();
    modMeta.textContent = "";
    try {
      const r = await apiGet("/api/iodev/modules", force ? { force: 1 } : {});
      modItems = r.items;
      modTs = r.ts;
      renderMods();
    } catch (e) {
      modTable.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    }
  }

  $("iv-mod-reload").addEventListener("click", () => loadModules(true));
  $("iv-mod-filter").addEventListener("input", renderMods);

  /* ---- boot: the root layer is milliseconds-cheap, load it right away;
     the two costly sections wait for their first open ---- */
  resetDetail();
  openRoot();
  applyAccordion();
}
