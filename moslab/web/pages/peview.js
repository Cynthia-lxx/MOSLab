/* peview — PE file dissection (NTLab pe-viewer port + ImHex visual pass).
 *
 * The backend api/pe.py was already in place; this page is the missing
 * frontend. Layout follows the NTLLab tab model (path bar + quick chips +
 * drag-drop upload + 9 tabs with Alt+←/→ history), retuned visually after
 * Refs/ImHex:
 * - 头部字段 tab: byte-exact header overlay — every header struct field is
 *   painted onto the raw header bytes (hue from the golden-ratio sweep used
 *   by the disasm gutter), hover syncs the field table, a byte click jumps
 *   the hex tab to that file offset.
 * - hex tab: rows tinted by their owning section (per-row section from the
 *   backend), RVA + file offset columns, incremental load.
 * - disasm tab: ui-codeview default row model (amber control flow, IAT
 *   dll!func comments, rip-target jumps) + xrefs box, driven by the ImHex
 *   instruction model (type groups + direct targets) on the backend.
 * - summary tab: entropy bar per section + the packed verdict badge from
 *   CRAFT #80's packed_report.
 * Copy discipline: help text lives in tooltips, neutral error wording.
 */
import { apiGet, apiPost, apiUpload, apiSend, pickPath } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { swapContent } from "../motion.js";
import { makeMatcher } from "../textfilter.js";
import "../vendor/components/ui-tabs/ui-tabs.js";
import "../vendor/components/ui-spinner/ui-spinner.js";
import "../components/ui-table/ui-table.js";
import "../components/ui-codeview/ui-codeview.js";

const QUICK_FILES = [
  "C:\\Windows\\System32\\ntdll.dll",
  "C:\\Windows\\System32\\kernel32.dll",
  "C:\\Windows\\System32\\user32.dll",
  "C:\\Windows\\System32\\ntoskrnl.exe",
  "C:\\Windows\\System32\\notepad.exe",
];

const RECENT_KEY = "moslab.recent-pe";

/* Packed-reason codes shared with the addressspace float (same EN keys) */
const PE_REASON_TEXT = {
  no_imports: "无导入表",
  few_imports: "导入过少",
  exec_entropy: "可执行区段熵偏高",
  packer_sections: "区段名命中打包器",
};

/* Golden-ratio hue sweep for the header field overlay */
function fieldHue(i) {
  return Math.round((i * 0.618033988749895 % 1) * 360);
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function hx(v, w = 8) {
  return "0x" + Number(v).toString(16).toUpperCase().padStart(w, "0");
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MiB`;
  return `${(n / 1073741824).toFixed(2)} GiB`;
}

/* PE TimeDateStamp (unix seconds) → quick-inspector timestamp payload */
function tsInspect(unix) {
  if (!unix) return "";
  try {
    return `t:${new Date(unix * 1000).toISOString()}`;
  } catch { return ""; }
}

function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY)) ?? []; } catch { return []; }
}

function pushRecent(path) {
  const list = loadRecent().filter((p) => p !== path);
  list.unshift(path);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 5)));
}

function spinnerRow(text) {
  const d = document.createElement("div");
  d.className = "loading-row";
  d.innerHTML = `<ui-spinner></ui-spinner> ${esc(text)}`;
  return d;
}

function errRow(err) {
  const d = document.createElement("div");
  d.className = "error-box";
  d.innerHTML = `<span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? String(err))}`;
  return d;
}

/* key-value rows: [key, value, inspect?, tip?] */
function kvPanel(title, rows) {
  const div = document.createElement("div");
  div.className = "panel";
  div.style.marginBottom = "14px";
  const h = document.createElement("h3");
  h.textContent = title;
  h.style.margin = "0 0 10px";
  const dl = document.createElement("div");
  dl.className = "pv-kv";
  for (const [k, v, inspect = "", tip = ""] of rows) {
    const row = document.createElement("div");
    row.className = "pv-kv-row";
    if (tip) row.setAttribute("data-tip", tip);
    row.innerHTML = `<span class="k">${esc(k)}</span>` +
      `<span class="v mono"${inspect ? ` data-inspect="${esc(inspect)}"` : ""}>${esc(v ?? "—")}</span>`;
    dl.appendChild(row);
  }
  div.append(h, dl);
  return div;
}

/* Case-sensitivity checkbox shared by the filter rows */
function caseToggle() {
  const label = document.createElement("label");
  label.className = "pv-case";
  const box = document.createElement("input");
  box.type = "checkbox";
  const text = document.createElement("span");
  text.setAttribute("data-i18n-key", "区分大小写");
  text.textContent = translate("区分大小写");
  label.append(box, text);
  label._box = box;
  return label;
}

/* Incremental paged table (ui-table onLoadMore + filter box) */
async function tableView(url, pageLimit, cols, { onRowActivate = null, onCellActivate = null,
                                                 filterFields = null, filterHint = "" } = {}) {
  const sep = url.includes("?") ? "&" : "?";
  const first = await apiGet(`${url}${sep}offset=0&limit=${pageLimit}`);
  const items = [...first.items];
  let total = first.total;
  let offset = items.length;

  const table = document.createElement("ui-table");
  table.setAttribute("fill", "");
  table.columns = cols;
  if (onCellActivate) table.addEventListener("ui-cell-activate", onCellActivate);
  if (onRowActivate) table.addEventListener("ui-row-activate", (e) => onRowActivate(e.detail.row));

  const input = document.createElement("input");
  input.className = "filter-input";
  input.type = "search";
  input.placeholder = filterHint || translate("过滤");

  const cs = caseToggle();
  const meta = document.createElement("p");
  meta.className = "table-meta";

  const applyFilter = () => {
    const m = makeMatcher(input.value);
    const caseSensitive = cs._box.checked;
    table.rows = m
      ? items.filter((r) => {
          const vals = (filterFields ? filterFields(r) : Object.values(r)).map(String);
          return vals.some((v) => caseSensitive ? v.includes(input.value.trim())
                                                : (m(v) || v.toLowerCase().includes(input.value.toLowerCase())));
        })
      : items;
    meta.textContent = input.value.trim()
      ? translate("匹配 {n} 条", { n: table.rows.length }) : "";
  };
  cs._box.addEventListener("change", applyFilter);
  input.addEventListener("input", applyFilter);

  table.onLoadMore = async () => {
    if (offset >= total) return null;
    const r = await apiGet(`${url}${sep}offset=${offset}&limit=${pageLimit}`);
    items.push(...r.items);
    offset += r.items.length;
    total = r.total;
    applyFilter();
    return [];
  };

  const wrap = document.createElement("div");
  wrap.className = "pv-tabfill";
  wrap.append(input, cs, meta, table);
  applyFilter();
  return wrap;
}

export async function mount(el) {
  const prePath = query().get("path") || "";
  el.innerHTML = `
    <div id="pv-top">
      <div class="page-head"><h1><span data-i18n-key="PE 文件">PE 文件</span>
        <span class="page-hint" data-i18n-tip="输入本地路径，或把 EXE/DLL/SYS 拖进来（64 MB 上限）">?</span></h1></div>
      <div class="panel pv-pathbar">
        <input id="pv-path" class="filter-input mono" type="text" spellcheck="false"
               placeholder="C:\\Windows\\System32\\kernel32.dll" value="${esc(prePath)}">
        <button id="pv-go" type="button" class="as-btn pv-accent">${esc(translate("解析"))}</button>
        <button id="pv-pick" type="button" class="as-btn" data-tip="${esc(translate("系统文件选择器"))}">${esc(translate("浏览"))}</button>
        <button id="pv-fold" type="button" class="as-btn" aria-label="fold">▲</button>
      </div>
      <div class="chips pv-chips-row" id="pv-chips"></div>
      <div class="chips pv-chips-row" id="pv-recent"></div>
      <div class="drop-zone pv-drop" id="pv-drop">${esc(translate("把 EXE/DLL/SYS 拖到这里，或直接选路径（64 MB 上限）"))}</div>
    </div>
    <div id="pv-error"></div>
    <div id="pv-result" class="pv-result"></div>`;

  const pathBox = el.querySelector("#pv-path");
  const result = el.querySelector("#pv-result");
  const errBox = el.querySelector("#pv-error");
  const topArea = el.querySelector("#pv-top");

  /* ---------- chips ---------- */
  function addChip(container, path, removable) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.textContent = path.split("\\").pop();
    chip.setAttribute("data-tip", path);
    chip.addEventListener("click", () => { pathBox.value = path; parse(path); });
    if (removable) {
      chip.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        localStorage.setItem(RECENT_KEY,
          JSON.stringify(loadRecent().filter((p) => p !== path)));
        renderChips();
      });
    }
    container.appendChild(chip);
  }
  function renderChips() {
    const quick = el.querySelector("#pv-chips");
    const recent = el.querySelector("#pv-recent");
    quick.replaceChildren();
    for (const f of QUICK_FILES) addChip(quick, f, false);
    const rec = loadRecent();
    recent.replaceChildren();
    if (rec.length) {
      const label = document.createElement("span");
      label.className = "table-meta";
      label.style.margin = "0 6px 0 0";
      label.textContent = translate("最近");
      recent.appendChild(label);
      for (const p of rec) addChip(recent, p, true);
    }
  }
  renderChips();

  /* ---------- fold ---------- */
  const foldBtn = el.querySelector("#pv-fold");
  let topAnimating = false;
  function setTopCollapsed(collapsed) {
    if (topAnimating || topArea.classList.contains("collapsed") === collapsed) return;
    topAnimating = true;
    const extras = topArea.querySelectorAll(".page-head, .pv-chips-row, .pv-drop");
    if (collapsed) {
      extras.forEach((n) => n.classList.add("pe-fade-out"));
      setTimeout(() => {
        topArea.classList.add("collapsed");
        extras.forEach((n) => n.classList.remove("pe-fade-out"));
        topAnimating = false;
      }, 150);
    } else {
      topArea.classList.remove("collapsed");
      extras.forEach((n) => n.classList.add("pe-fade-in"));
      setTimeout(() => {
        extras.forEach((n) => n.classList.remove("pe-fade-in"));
        topAnimating = false;
      }, 260);
    }
    foldBtn.textContent = collapsed ? "▼" : "▲";
    foldBtn.setAttribute("data-tip",
      translate(collapsed ? "展开文件选择区" : "收起文件选择区"));
  }
  foldBtn.addEventListener("click", () => setTopCollapsed(!topArea.classList.contains("collapsed")));

  /* ---------- drag-drop upload ---------- */
  const drop = el.querySelector("#pv-drop");
  ["dragover", "dragenter"].forEach((ev) => drop.addEventListener(ev, (e) => {
    e.preventDefault(); drop.classList.add("hover");
  }));
  ["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => {
    e.preventDefault(); drop.classList.remove("hover");
  }));
  drop.addEventListener("drop", async (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    if (file.size > 64 * 1024 * 1024) return showErr(
      new Error(translate("文件超过 64 MB 上限，请直接输入路径解析")));
    setLoading(true);
    try {
      const r = await apiUpload("/api/pe/upload", file);
      parse(r.path);
    } catch (err) { showErr(err); setLoading(false); }
  });

  function showErr(err) {
    errBox.innerHTML = `<div class="error-box">
      <span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? String(err))}</div>`;
  }
  function clearErr() { errBox.innerHTML = ""; }
  function setLoading(on) {
    drop.style.opacity = on ? "0.4" : "";
    if (on) result.innerHTML = `<div class="loading-row"><ui-spinner></ui-spinner> ${esc(translate("解析中"))}</div>`;
  }

  /* ---------- history (Alt+← / Alt+→, cross tab) ---------- */
  let parsedPath = null;
  let showTabFn = null;
  const navStack = [];
  let navPos = -1;
  let navSwitching = false;

  const navBar = document.createElement("div");
  navBar.className = "pv-navbar";
  const navLabel = document.createElement("span");
  navLabel.className = "table-meta";
  const backBtn = navBtn(-1, "后退", () => navGo(-1));
  const forwardBtn = navBtn(1, "前进", () => navGo(1));
  navBar.append(backBtn, forwardBtn, navLabel);
  function updateNav() {
    backBtn.disabled = navPos <= 0;
    forwardBtn.disabled = navPos >= navStack.length - 1;
    navLabel.textContent = navStack.length ? `${navPos + 1} / ${navStack.length}` : "";
  }
  updateNav();
  function pushNav(entry) {
    if (navSwitching) return;
    const cur = navStack[navPos];
    if (cur && cur.path === entry.path && cur.tab === entry.tab && cur.addr === entry.addr) return;
    navStack.length = navPos + 1;
    navStack.push(entry);
    navPos = navStack.length - 1;
    updateNav();
  }
  function navGo(dir) {
    const next = navPos + dir;
    if (next < 0 || next >= navStack.length) return;
    navPos = next;
    updateNav();
    navSwitching = true;
    gotoEntry(navStack[navPos]).finally(() => { navSwitching = false; });
  }
  async function gotoEntry(entry) {
    try {
      if (entry.path !== parsedPath || !showTabFn) {
        pathBox.value = entry.path;
        await parse(entry.path, { push: false });
      }
      if (showTabFn) showTabFn(entry.tab ?? "summary", entry.addr ?? null);
    } catch (err) { showErr(err); }
  }
  function navBtn(dir, label, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ntl-action-btn pv-nav-btn";
    b.dataset.dir = dir < 0 ? "back" : "forward";
    b.setAttribute("data-tip", translate(dir < 0 ? "返回历史" : "前进历史"));
    const chevron = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${dir < 0 ? "M10 3L5 8l5 5" : "M6 3l5 5-5 5"}"/></svg>`;
    const text = `<span data-i18n-key="${label}">${esc(translate(label))}</span>`;
    b.innerHTML = dir < 0 ? `${chevron}${text}` : `${text}${chevron}`;
    b.addEventListener("click", onClick);
    return b;
  }
  const peKeyHandler = (e) => {
    if (!e.altKey || !location.hash.startsWith("#/peview")) return;
    const t = e.target;
    if (t && typeof t.closest === "function" && t.closest("input,textarea")) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); navGo(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); navGo(1); }
  };
  document.addEventListener("keydown", peKeyHandler);

  async function openDll(name) {
    clearErr();
    try {
      const r = await apiGet("/api/pe/resolve", { name });
      if (!r.path) {
        showErr(new Error(translate("系统目录中未找到 {name}（api-ms-* 转发 DLL 无实体文件，可分析其宿主 DLL）", { name })));
        return;
      }
      pathBox.value = r.path;
      parse(r.path);
    } catch (err) { showErr(err); }
  }

  /* win32api deep-link for any imported/exported function */
  function winapiLink(fnName, moduleName, filePath) {
    let hash = `#/win32api?api=${encodeURIComponent(fnName)}&module=${encodeURIComponent(moduleName)}`;
    if (filePath) hash += `&path=${encodeURIComponent(filePath)}`;
    location.hash = hash;
  }

  async function parse(path, { push = true } = {}) {
    if (!path || !path.trim()) return;
    clearErr();
    setLoading(true);
    try {
      const summary = await apiPost("/api/pe/parse", { path: path.trim() });
      pushRecent(path.trim());
      renderChips();
      await renderResult(summary, path.trim());
      setTopCollapsed(true);
      if (push) pushNav({ path: path.trim(), tab: "summary", addr: null });
    } catch (err) {
      result.innerHTML = "";
      showErr(err);
    } finally {
      setLoading(false);
    }
  }

  async function renderResult(s, path) {
    parsedPath = path;
    const parsedStem = String(path).replace(/\\/g, "/").split("/").pop()
      .replace(/\.(dll|exe)$/i, "").toLowerCase();
    const entryRva = s.entry_point
      || (s.sections.find((x) => x.flags.includes("EXECUTE")) || {}).virtual_address || 0;

    const tabs = document.createElement("ui-tabs");
    tabs.setAttribute("value", "summary");
    tabs.setAttribute("strip", "");
    const body = document.createElement("div");
    body.className = "pv-tabbody";
    for (const [v, label] of [
      ["summary", "概览"], ["headers", "头部字段"], ["imports", "导入表"],
      ["exports", "导出表"], ["resources", "资源"], ["signature", "签名与调试"],
      ["strings", "字符串"], ["hex", "十六进制"], ["disasm", "反汇编"],
    ]) {
      const tabEl = document.createElement("span");
      tabEl.setAttribute("data-value", v);
      tabEl.setAttribute("data-i18n-key", label);
      tabs.appendChild(tabEl);
    }

    const views = {
      summary: () => summaryView(s, path),
      headers: () => fieldMapView(path),
    };

    function onCellActivate(e) {
      const { kind, value, row } = e.detail;
      if (kind === "winapi") {
        winapiLink(String(value), row?.dll ? stem(row.dll) : parsedStem,
          row?.dll ? null : parsedPath);
        return;
      }
      if (kind === "res-dl") {
        triggerDownload(`/api/pe/resources/extract?path=${encodeURIComponent(path)}`
          + `&type=${encodeURIComponent(String(row.type))}`
          + `&name=${encodeURIComponent(String(row.name))}&lang=${row.lang_id}`);
        return;
      }
      if (kind === "res-rep") {
        replaceResourceFlow(path, row, () => showTab("resources"));
        return;
      }
      const v = typeof value === "number" ? value : parseInt(String(value), 16);
      if (kind === "dll") openDll(value);
      else if (kind === "hex") navigate("hex", v);
      else if (kind === "disasm") navigate("disasm", v);
    }
    function stem(s) { return String(s || "").replace(/\.dll$/i, "").toLowerCase(); }

    function showTab(v, addr = null) {
      tabs.setAttribute("value", v);
      if (views[v]) {
        /* views may be sync nodes or async promises — unify here */
        Promise.resolve(views[v]())
          .then((node) => swapContent(body, node))
          .catch((err) => swapContent(body, errRow(err)));
        return;
      }
      swapContent(body, () => spinnerRow(translate("加载中")));
      (async () => {
        let t = null;
        const url = (ep) => `/api/pe/${ep}?path=${encodeURIComponent(path)}`;
        if (v === "imports") {
          t = await tableView(url("imports"), 300, importCols(),
            { onRowActivate: (row) => { if (row.iat_rva != null) navigate("hex", row.iat_rva); },
              onCellActivate, filterHint: translate("过滤（名称 / DLL / RVA）") });
        } else if (v === "exports") {
          t = await tableView(url("exports"), 300, exportCols(),
            { onRowActivate: (row) => { if (row.rva) navigate("disasm", row.rva); },
              onCellActivate, filterHint: translate("过滤（名称 / RVA）") });
        } else if (v === "resources") {
          t = await resourcesView(path, onCellActivate,
            () => tableView(url("resources"), 300, resCols(),
              { onCellActivate, filterHint: translate("过滤（类型 / 名称）") }));
        } else if (v === "signature") t = await signatureView(path);
        else if (v === "strings") {
          t = await tableView(url("strings"), 300, stringsCols(),
            { onRowActivate: (row) => { if (row.file_offset != null) navigate("hex", row.file_offset); },
              filterFields: (r) => [r.text], filterHint: translate("搜索字符串内容") });
        }         else if (v === "hex") t = hexView(path, addr ?? 0, (tab, a) => navigate(tab, a));
        else if (v === "disasm") t = await disasmView(path, addr ?? entryRva, { onOpenDll: openDll, navigate });
        swapContent(body, t);
      })().catch((err) => swapContent(body, errRow(err)));
    }
    function navigate(tab, addr) {
      pushNav({ path, tab, addr });
      showTab(tab, addr);
    }
    showTabFn = showTab;

    tabs.addEventListener("ui-select", (e) => showTab(e.detail.value));
    body.replaceChildren(views.summary());
    const wrap = document.createElement("div");
    wrap.className = "pv-result-wrap";
    /* field-map byte click → hex tab */
    wrap.addEventListener("ui-pe-jump-hex", (e) => {
      navigate("hex", e.detail.addr ?? 0);
    });
    wrap.append(navBar, tabs, body);
    swapContent(result, wrap, { outMs: 80, inMs: 380 });

    if (query().get("tab")) showTab(query().get("tab"), Number(query().get("addr") ?? 0) || null);
  }

  el.querySelector("#pv-go").addEventListener("click", () => parse(pathBox.value));
  pathBox.addEventListener("keydown", (e) => { if (e.key === "Enter") parse(pathBox.value); });
  el.querySelector("#pv-pick").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const p = await pickPath("file");
      if (p) { pathBox.value = p; parse(p); }
    } catch (err) { showErr(err); }
    finally { btn.disabled = false; }
  });

  /* deep-link ?path=&tab=&addr= — parse on mount */
  if (prePath) parse(prePath);
}

/* ================= 概览 ================= */

function summaryView(s, path) {
  const wrap = document.createElement("div");
  wrap.appendChild(kvPanel(translate("基本信息"), [
    [translate("文件"), s.file.path],
    [translate("大小"), fmtSize(s.file.size), `s:${s.file.size}`],
    [translate("架构"), `${s.machine.name} (${hx(s.machine.value, 4)})`],
    [translate("格式"), s.magic.name],
    [translate("类型"), s.is_dll ? "DLL" : "EXE"],
    [translate("子系统"), s.subsystem.name],
    [translate("入口点 RVA"), hx(s.entry_point), `n:${s.entry_point}`],
    [translate("镜像基址"), hx(s.image_base), `n:${s.image_base}`],
    [translate("链接时间戳"), s.timestamp ? new Date(s.timestamp * 1000).toISOString().replace("T", " ").slice(0, 19) : "—",
      tsInspect(s.timestamp)],
    [translate("链接器"), `${s.linker.major}.${s.linker.minor}`],
    [translate("OS 版本"), s.os_version],
    [translate("校验和"), translate("声明 {stated} / 实际 {actual}", {
      stated: hx(s.checksum.stated), actual: hx(s.checksum.actual ?? 0),
    }) + (s.checksum.stated === s.checksum.actual ? " ✓" : " ✗")],
  ]));

  /* packed verdict badge (CRAFT #80 report, same keys as the addressspace float) */
  const badgeRow = document.createElement("div");
  badgeRow.className = "pv-packed-row";
  wrap.appendChild(badgeRow);
  apiGet("/api/pe/packed", { path }).then((r) => {
    const badge = r.packed
      ? `<span class="iv-kbadge iv-k-mem">${esc(translate("检出加壳特征"))}</span>`
      : `<span class="iv-kbadge iv-k-irq">${esc(translate("未见加壳特征"))}</span>`;
    const reasons = r.reasons.map((c) =>
      `<span class="pv-reason">${esc(translate(PE_REASON_TEXT[c] || c))}</span>`).join("");
    badgeRow.innerHTML = `${badge}${reasons ? `<span class="pv-reasons">${reasons}</span>` : ""}`;
  }).catch(() => { /* leave empty on error */ });

  /* section table with an entropy bar (ImHex-style reading) */
  const panel = document.createElement("div");
  panel.className = "panel";
  panel.style.marginBottom = "14px";
  const h = document.createElement("h3");
  h.textContent = translate("节表");
  h.style.margin = "0 0 10px";
  panel.appendChild(h);
  const grid = document.createElement("div");
  grid.className = "pv-sec";
  grid.innerHTML =
    `<div class="pv-sec-tr pv-sec-head">
       <span class="n">${esc(translate("节"))}</span><span>VirtAddr</span><span>RawPtr</span>
       <span>VirtSize</span><span>RawSize</span><span>${esc(translate("熵"))}</span>
       <span class="x">${esc(translate("属性"))}</span>
     </div>` +
    s.sections.map((sec, i) => `
      <div class="pv-sec-tr row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms">
        <span class="n mono" data-tip="${esc(sec.name)}">${esc(sec.name)}</span>
        <span class="mono" data-inspect="n:${sec.virtual_address}">${hx(sec.virtual_address, 6)}</span>
        <span class="mono" data-inspect="n:${sec.raw_ptr}">${hx(sec.raw_ptr, 6)}</span>
        <span class="mono" data-inspect="n:${sec.virtual_size}">${fmtSize(sec.virtual_size)}</span>
        <span class="mono" data-inspect="n:${sec.raw_size}">${fmtSize(sec.raw_size)}</span>
        <span class="e"><span class="pv-entropy" data-level="${entropyLevel(sec.entropy)}" data-inspect="n:${sec.entropy}"
              style="width:${Math.min(100, (sec.entropy / 8) * 100).toFixed(0)}%"></span></span>
        <span class="x">${esc(sec.flags.join(" & "))}</span>
      </div>`).join("");
  panel.appendChild(grid);

  const dirsPanel = kvPanel(translate("数据目录"), [
    [translate("{n} 个非空目录", { n: s.data_directories.length }),
      s.data_directories.map((d) => d.name).join(" & ") || "—"],
    ...s.data_directories.slice(0, 8).map((d) => [
      `[${d.index}] ${d.name}`, `${hx(d.rva)} · ${fmtSize(d.size)}`,
      `n:${d.rva}`, "",
    ]),
  ]);
  wrap.append(panel, s.data_directories.length ? dirsPanel : document.createComment(""));
  return wrap;
}

function entropyLevel(e) {
  if (e >= 7.2) return "hot";
  if (e >= 6.0) return "warm";
  return "cool";
}

/* ================= 头部字段 (ImHex-style overlay) ================= */

async function fieldMapView(path) {
  let fm;
  try {
    fm = await apiGet("/api/pe/fieldmap", { path });
  } catch (err) { return errRow(err); }
  const bytes = fm.headers_hex.match(/.{2}/g) ?? [];

  /* field color registry: hue per region-field index */
  let hueIdx = 0;
  const hueOf = new Map();   // `${regionIdx}:${fieldIdx}` → hue
  fm.regions.forEach((r, ri) => r.fields.forEach((f, fi) => {
    hueOf.set(`${ri}:${fi}`, fieldHue(hueIdx++));
  }));

  const wrap = document.createElement("div");
  wrap.className = "pv-tabfill";
  const hint = document.createElement("p");
  hint.className = "table-meta";
  hint.textContent = translate("悬停查看字段，点击任意字节跳到十六进制");
  wrap.appendChild(hint);

  /* overlay strips, one per region */
  const strips = document.createElement("div");
  strips.className = "pv-fm";
  const stripFor = (region, ri) => {
    const cells = new Array(region.length).fill(null);   // [byteOffsetInRegion] → field
    region.fields.forEach((f, fi) => {
      for (let b = 0; b < f.size; b++) {
        const off = f.off - region.base_offset + b;
        if (off >= 0 && off < region.length && !cells[off]) cells[off] = { f, fi };
      }
    });
    const title = document.createElement("div");
    title.className = "pv-fm-title";
    title.innerHTML = `<span>${esc(region.title)}</span>` +
      `<span class="mono">@ ${hx(region.base_offset, 6)}</span>`;
    const grid = document.createElement("div");
    grid.className = "pv-fm-grid";
    const start = Math.floor(region.base_offset / 16) * 16;
    const end = region.base_offset + region.length;
    let html = "";
    for (let off = start; off < end; off++) {
      if (off % 16 === 0) html += `<span class="pv-fm-addr mono">${hx(off, 5)}</span>`;
      if (off < region.base_offset) {
        html += `<span class="pv-fm-b pv-fm-pad">${esc(bytes[off] ?? "??")}</span>`;
        continue;
      }
      const c = cells[off - region.base_offset];
      const b = bytes[off] ?? "??";
      if (!c) {
        html += `<span class="pv-fm-b">${esc(b)}</span>`;
        continue;
      }
      const hue = hueOf.get(`${ri}:${c.fi}`);
      html += `<span class="pv-fm-b pv-fm-f" data-f="${esc(c.f.name)}" data-region="${ri}" data-field="${c.fi}"
                 data-off="${off}" style="--fh:${hue}"
                 data-tip="${esc(c.f.name)} · ${hx(c.f.off)} · ${c.f.size} B">${esc(b)}</span>`;
    }
    grid.innerHTML = html;
    return [title, grid];
  };

  fm.regions.forEach((r, ri) => {
    const [title, grid] = stripFor(r, ri);
    strips.append(title, grid);
  });
  wrap.appendChild(strips);

  /* field tables under each strip */
  fm.regions.forEach((r, ri) => {
    const panel = document.createElement("div");
    panel.className = "panel pv-fm-panel";
    const h = document.createElement("h3");
    h.textContent = `${r.title} · ${hx(r.base_offset, 6)}`;
    h.style.margin = "0 0 8px";
    const table = document.createElement("div");
    table.className = "pv-fm-table";
    table.innerHTML =
      `<div class="pv-fm-row pv-fm-head"><span>${esc(translate("字段"))}</span>` +
      `<span>${esc(translate("偏移"))}</span><span>${esc(translate("大小"))}</span>` +
      `<span>${esc(translate("值"))}</span></div>` +
      r.fields.map((f, fi) => {
        const hue = hueOf.get(`${ri}:${fi}`);
        const val = f.value == null ? "—" : typeof f.value === "number" ? hx(f.value) : String(f.value);
        const tip = f.aliases.length ? ` (${f.aliases.join(" & ")})` : "";
        return `<div class="pv-fm-row row-in" data-f="${esc(f.name)}" data-region="${ri}" data-field="${fi}"
                   style="animation-delay: ${Math.min(fi, 16) * 20}ms">
          <span class="k" style="--fh:${hue}">${esc(f.name)}${tip}</span>
          <span class="mono">${hx(f.off, 5)}</span>
          <span class="mono">${f.size} B</span>
          <span class="mono v" data-inspect="n:${f.off}" data-tip="${esc(String(val).slice(0, 64))}">${esc(String(val).slice(0, 32))}</span>
        </div>`;
      }).join("");
    panel.append(h, table);
    wrap.appendChild(panel);
  });

  /* hover sync: byte cell ↔ field row; click → hex tab at that offset */
  wrap.addEventListener("mouseover", (e) => {
    const c = e.target.closest(".pv-fm-f");
    const r = e.target.closest(".pv-fm-row[data-field]");
    const sel = c ?? r;
    if (!sel) return;
    wrap.querySelectorAll(".pv-fm-hot").forEach((n) => n.classList.remove("pv-fm-hot"));
    const key = `[data-region="${sel.dataset.region}"][data-field="${sel.dataset.field}"]`;
    wrap.querySelectorAll(`.pv-fm-f${key}, .pv-fm-row${key}`).forEach((n) => n.classList.add("pv-fm-hot"));
  });
  wrap.addEventListener("mouseout", () => {
    wrap.querySelectorAll(".pv-fm-hot").forEach((n) => n.classList.remove("pv-fm-hot"));
  });
  wrap.addEventListener("click", (e) => {
    const c = e.target.closest(".pv-fm-f[data-off]");
    if (!c) return;
    const nav = new CustomEvent("ui-pe-jump-hex", { bubbles: true, detail: { addr: Number(c.dataset.off) } });
    wrap.dispatchEvent(nav);
  });
  return wrap;
}

/* ================= tables ================= */

function importCols() {
  return [
    { key: "dll", label: "DLL", type: "link", linkOf: (r) => ({ kind: "dll", value: r.dll }) },
    { key: "function", label: translate("函数"), type: "link", linkOf: (r) => ({ kind: "winapi", value: r.function }) },
    { key: "demangled", label: translate("反修饰名"), type: "mono" },
    { key: "ordinal", label: "Ordinal", type: "num" },
    { key: "hint", label: "Hint", type: "hex" },
    { key: "iat_rva", label: "IAT RVA", type: "link", linkOf: (r) => ({ kind: "hex", value: r.iat_rva }) },
  ];
}

function exportCols() {
  return [
    { key: "ordinal", label: "Ordinal", type: "num" },
    { key: "name", label: translate("导出名"), type: "link", linkOf: (r) => ({ kind: "winapi", value: r.name }) },
    { key: "demangled", label: translate("反修饰名"), type: "mono" },
    { key: "rva", label: "RVA", type: "link", linkOf: (r) => ({ kind: "disasm", value: r.rva }) },
    { key: "forwarder", label: translate("转发") },
  ];
}

function resCols() {
  return [
    { key: "type", label: translate("类型") },
    { key: "name", label: translate("名称") },
    { key: "language", label: translate("语言"), type: "num" },
    { key: "size", label: translate("大小"), type: "num" },
    { key: "rva", label: "RVA", type: "link", linkOf: (r) => ({ kind: "hex", value: r.rva }) },
    { key: "dl", label: translate("下载"), type: "link", linkOf: (r) => ({ kind: "res-dl", value: r.rva }) },
    { key: "rep", label: translate("替换"), type: "link", linkOf: (r) => ({ kind: "res-rep", value: r.rva }) },
  ];
}

function stringsCols() {
  return [
    { key: "file_offset", label: "File Offset", type: "hex" },
    { key: "rva", label: "RVA", type: "hex" },
    { key: "section", label: translate("节") },
    { key: "size", label: translate("长度"), type: "num" },
    { key: "encoding", label: translate("编码") },
    { key: "text", label: translate("内容"), type: "mono" },
  ];
}

/* ================= 资源 ================= */

function triggerDownload(url) {
  const a = document.createElement("a");
  a.href = url;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function fileToBase64(file) {
  return file.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK)
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    return btoa(bin);
  });
}

async function refreshArchives(listEl) {
  try {
    const r = await apiGet("/api/pe/resources/archives");
    const list = r.archives ?? [];
    if (!list.length) {
      listEl.innerHTML = `<p class="table-meta">${esc(translate("暂无存档"))}</p>`;
      return;
    }
    listEl.replaceChildren(...list.map((a) => {
      const rowEl = document.createElement("div");
      rowEl.className = "pv-arch-row";
      const info = document.createElement("span");
      info.textContent = translate("#{id} {file}（{n} 项 / {kb} KiB / {time}）", {
        id: a.id, file: a.file_name, n: a.count,
        kb: (a.size / 1024).toFixed(1),
        time: new Date(a.created_at * 1000).toLocaleString(),
      });
      const ops = document.createElement("span");
      ops.className = "pv-arch-ops";
      const dl = document.createElement("a");
      dl.href = `/api/pe/resources/archives/${a.id}/download`;
      dl.download = "";
      dl.textContent = translate("下载");
      const del = document.createElement("a");
      del.href = "#";
      del.textContent = translate("删除");
      del.addEventListener("click", async (e) => {
        e.preventDefault();
        delArmConfirm(del, async () => {
          try { await apiSend("DELETE", `/api/pe/resources/archives/${a.id}`); }
          catch { /* keep */ }
          refreshArchives(listEl);
        });
      });
      ops.append(dl, del);
      rowEl.append(info, ops);
      return rowEl;
    }));
  } catch (err) {
    listEl.replaceChildren(errRow(err));
  }
}

/* two-step armed confirm (MOSLab convention, replaces native confirm) */
function delArmConfirm(btn, fn) {
  if (btn.classList.contains("armed")) {
    btn.classList.remove("armed");
    fn();
    return;
  }
  btn.classList.add("armed");
  btn.setAttribute("data-tip", translate("再点一次确认删除"));
  setTimeout(() => {
    btn.classList.remove("armed");
    btn.removeAttribute("data-tip");
  }, 3000);
}

/* Resource Hacker-style replace flow, inline (no native confirm/prompt) */
function replaceResourceFlow(path, row, onDone) {
  const overlay = document.createElement("div");
  overlay.className = "pv-replace";
  overlay.innerHTML = `
    <div class="pv-replace-box">
      <h3>${esc(translate("替换资源 {type}/{name}/lang{lang}", { type: row.type, name: row.name, lang: row.lang_id }))}</h3>
      <p class="table-meta">${esc(translate("原大小 {size} 字节", { size: row.size }))}</p>
      <div class="pv-replace-file"><button type="button" class="as-btn pv-accent" id="pv-rep-pick">${esc(translate("选择替换文件"))}</button>
        <span class="table-meta" id="pv-rep-fileinfo"></span></div>
      <div class="pv-replace-actions">
        <button type="button" class="as-btn" id="pv-rep-inplace">${esc(translate("原地保存"))}</button>
        <button type="button" class="as-btn" id="pv-rep-saveas">${esc(translate("另存为"))}</button>
        <button type="button" class="as-btn" id="pv-rep-cancel">${esc(translate("取消"))}</button>
      </div>
      <div class="pv-replace-saveas" style="display:none">
        <input class="filter-input mono" id="pv-rep-name" type="text" spellcheck="false">
        <button type="button" class="as-btn" id="pv-rep-folder">${esc(translate("选文件夹"))}</button>
        <button type="button" class="as-btn pv-accent" id="pv-rep-run">${esc(translate("执行"))}</button>
      </div>
      <p class="table-meta" id="pv-rep-note"></p>
    </div>`;
  document.body.appendChild(overlay);
  const note = overlay.querySelector("#pv-rep-note");
  let file = null;
  let folder = "";

  const close = () => overlay.remove();
  overlay.querySelector("#pv-rep-cancel").addEventListener("click", close);
  overlay.querySelector("#pv-rep-pick").addEventListener("click", () => {
    const input = document.createElement("input");
    input.type = "file";
    input.style.display = "none";
    input.addEventListener("change", () => {
      file = input.files?.[0] ?? null;
      overlay.querySelector("#pv-rep-fileinfo").textContent =
        file ? `${file.name} · ${fmtSize(file.size)}` : "";
    });
    document.body.appendChild(input);
    input.click();
    input.remove();
  });
  overlay.querySelector("#pv-rep-name").value =
    path.replace(/\.(exe|dll|sys|ocx|scr|cpl|efi|mui|drv)$/i, ".patched$1")
      .split("\\").pop();
  overlay.querySelector("#pv-rep-saveas").addEventListener("click", () => {
    const rowEl = overlay.querySelector(".pv-replace-saveas");
    rowEl.style.display = rowEl.style.display === "none" ? "" : "none";
  });
  overlay.querySelector("#pv-rep-folder").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { folder = await pickPath("folder") ?? ""; }
    finally { btn.disabled = false; }
    note.textContent = folder ? folder : "";
  });

  async function run(inPlace) {
    if (!file) { note.textContent = translate("先选择替换文件"); return; }
    if (!inPlace && !folder) { note.textContent = translate("先选择目标文件夹"); return; }
    const dataB64 = await fileToBase64(file);
    const outPath = inPlace ? null
      : folder.replace(/\\+$/, "") + "\\" + overlay.querySelector("#pv-rep-name").value.trim();
    note.textContent = translate("执行中");
    try {
      const r = await apiSend("POST", "/api/pe/resources/replace", {
        path,
        entries: [{ type: row.type, name: String(row.name), lang: row.lang_id, data_b64: dataB64 }],
        in_place: inPlace,
        out_path: outPath,
      });
      note.textContent = translate("替换 {n} 项，输出 {out}，.rsrc {old} → {new} 字节", {
        n: r.replaced.length, out: r.path, old: r.old_rsrc_size, new: r.rsrc_size,
      }) + (r.backup ? ` · ${translate("备份 {path}", { path: r.backup })}` : "");
      setTimeout(() => { close(); onDone?.(); }, 1600);
    } catch (err) {
      note.textContent = `${err.code ?? "error"} — ${err.message ?? err}`;
    }
  }
  overlay.querySelector("#pv-rep-inplace").addEventListener("click", () => run(true));
  overlay.querySelector("#pv-rep-run").addEventListener("click", () => run(false));
}

async function resourcesView(path, onCellActivate, buildTable) {
  const wrap = document.createElement("div");
  const bar = document.createElement("div");
  bar.className = "pv-resbar";
  const packBtn = document.createElement("button");
  packBtn.type = "button";
  packBtn.className = "ntl-action-btn";
  packBtn.textContent = translate("打包下载 (zip)");
  packBtn.addEventListener("click", () =>
    triggerDownload(`/api/pe/resources/pack?path=${encodeURIComponent(path)}`));
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "ntl-action-btn";
  saveBtn.textContent = translate("存档到数据库");
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      await apiPost("/api/pe/resources/pack-save", { path });
      await refreshArchives(archList);
    } catch (err) {
      archList.replaceChildren(errRow(err));
    } finally { saveBtn.disabled = false; }
  });
  bar.append(packBtn, saveBtn);
  const archList = document.createElement("div");
  archList.className = "pv-arch-list";
  wrap.append(bar, archList);
  refreshArchives(archList);
  wrap.append(await buildTable());
  return wrap;
}

/* ================= 签名与调试 ================= */

async function signatureView(path) {
  let r;
  try { r = await apiGet("/api/pe/signature", { path }); }
  catch (err) { return errRow(err); }
  const sig = r.signature;
  const wrap = document.createElement("div");
  wrap.appendChild(kvPanel(translate("Authenticode 签名目录"), [
    [translate("存在"), sig.present ? translate("是") : translate("否")],
    [translate("文件偏移"), sig.rva_file_offset ? hx(sig.rva_file_offset) : "—", sig.rva_file_offset ? `n:${sig.rva_file_offset}` : ""],
    [translate("长度"), sig.size ?? "—"],
    [translate("证书类型"), sig.certificate_type ?? "—"],
  ]));
  wrap.appendChild(kvPanel(translate("PDB / 调试信息"), r.pdb ? [
    ["PDB", r.pdb.path],
    ["GUID", r.pdb.guid ?? "—"],
    ["Age", r.pdb.age ?? "—", r.pdb.age ? `n:${r.pdb.age}` : ""],
  ] : [["PDB", translate("未找到 CodeView 记录")]]));
  if (r.debug_entries.length) {
    const table = document.createElement("ui-table");
    table.columns = [
      { key: "type", label: translate("Debug 类型"), type: "num" },
      { key: "size_of_data", label: translate("大小"), type: "num" },
      { key: "rva", label: "RVA", type: "hex" },
    ];
    table.rows = r.debug_entries;
    wrap.appendChild(table);
  }
  return wrap;
}

/* ================= 十六进制 ================= */

function hexView(path, startRva = 0, navigate = null) {
  const wrap = document.createElement("div");
  wrap.className = "pv-tabfill";

  const CHUNK = 2048;                 // bytes per incremental fetch (server cap 4096)
  let nextOff = 0;                    // next file offset; -1 = end
  let currentOff = -1;

  const offInput = document.createElement("input");
  offInput.className = "filter-input mono";
  offInput.style.width = "180px";
  offInput.type = "text";
  offInput.spellcheck = false;
  offInput.placeholder = "File Offset / RVA (hex)";
  offInput.value = Math.max(0, startRva | 0).toString(16);

  const searchInput = document.createElement("input");
  searchInput.className = "filter-input";
  searchInput.style.width = "180px";
  searchInput.type = "search";
  searchInput.placeholder = translate("搜索文本");

  const hexInput = document.createElement("input");
  hexInput.className = "filter-input mono";
  hexInput.style.width = "160px";
  hexInput.type = "text";
  hexInput.spellcheck = false;
  hexInput.placeholder = "55 8B EC … (hex)";

  const cs = caseToggle();
  const meta = document.createElement("p");
  meta.className = "table-meta";
  meta.setAttribute("data-tip", translate("滚动到底自动续载，点击行首地址跳转"));

  const view = document.createElement("ui-codeview");
  view.style.cssText = "flex:1;min-height:0";
  view.renderItem = (row) => {
    const cur = row.file_offset === currentOff ? " cur" : "";
    const sec = row.section && row.section !== "header"
      ? `<span class="pv-hexsec">${esc(row.section)}</span>` : "";
    return `<span class="addr${cur}" data-jump="${row.file_offset.toString(16)}">${hx(row.file_offset, 6)}</span>`
      + `<span class="addr" style="cursor:default">0x${(row.rva ?? 0).toString(16).toUpperCase()}</span>`
      + `<span class="bytes" style="flex:0 0 440px">${esc(row.hex ?? "")}</span>`
      + `<span class="ops">${esc(row.ascii ?? "")}${sec}</span>`;
  };

  async function jump(off, push = true) {
    off = Math.max(0, off | 0);
    const r = await apiGet("/api/pe/hex", { path, off, size: CHUNK });
    nextOff = r.file_offset + r.rows.length * 16;
    if (nextOff >= r.file_size) nextOff = -1;
    currentOff = r.file_offset;
    view.resetRows(r.rows, { currentRva: r.file_offset });
    offInput.value = r.file_offset.toString(16);
    meta.textContent = `RVA ${hx(r.rva)} · File Offset ${hx(r.file_offset)} · ${r.section ?? "—"}`;
    if (push && navigate) navigate("hex", off);
  }

  view.loadMore = async () => {
    if (nextOff < 0) return null;
    const r = await apiGet("/api/pe/hex", { path, off: nextOff, size: CHUNK });
    const atEnd = r.rows.length * 16 < CHUNK || nextOff + r.rows.length * 16 >= r.file_size;
    nextOff = atEnd ? -1 : r.file_offset + r.rows.length * 16;
    return r.rows;
  };

  view.addEventListener("ui-code-jump", (e) => {
    jump(parseInt(e.detail.value, 16)).catch((err) => { meta.textContent = err.message; });
  });

  let searchState = [];
  let searchIdx = 0;
  async function doSearch() {
    const text = searchInput.value.trim();
    const hexq = hexInput.value.trim();
    const q = hexq || text;
    if (!q) return;
    const r = await apiGet("/api/pe/search", { path, q, mode: hexq ? "hex" : "text",
      start: Math.max(0, currentOff + 1), limit: 100, case_sensitive: cs._box.checked });
    if (!r.matches.length) {
      meta.textContent = translate("从 {start} 起未找到", { start: hx(Math.max(0, currentOff + 1)) });
      return;
    }
    searchState = r.matches;
    searchIdx = 0;
    await jump(searchState[0].file_offset);
    meta.textContent = translate("命中 {n} 处（第 1 处，点下一个继续）", { n: searchState.length });
  }

  function mkBtn(label, onClick, accent) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `as-btn${accent ? " pv-accent" : ""}`;
    b.textContent = translate(label);
    b.addEventListener("click", onClick);
    return b;
  }

  const bar = document.createElement("div");
  bar.className = "pv-hexbar";
  bar.append(offInput,
    mkBtn("跳转", () => {
      const v = parseInt(offInput.value, 16);
      if (Number.isFinite(v)) jump(v).catch((err) => { meta.textContent = err.message; });
    }, true),
    searchInput, hexInput, cs,
    mkBtn("搜索", () => doSearch().catch((err) => { meta.textContent = err.message; }), true),
    mkBtn("下一个", () => {
      if (!searchState.length) return doSearch().catch((err) => { meta.textContent = err.message; });
      searchIdx = (searchIdx + 1) % searchState.length;
      const m = searchState[searchIdx];
      jump(m.file_offset)
        .then(() => { meta.textContent = translate("命中 {n} 处 · 第 {i} 处", { n: searchState.length, i: searchIdx + 1 }); })
        .catch((err) => { meta.textContent = err.message; });
    }));
  offInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const v = parseInt(offInput.value, 16);
      if (Number.isFinite(v)) jump(v).catch((err) => { meta.textContent = err.message; });
    }
  });

  wrap.append(bar, meta, view);
  jump(startRva | 0, false).catch((err) => { meta.textContent = err.message; });
  return wrap;
}

/* ================= 反汇编 ================= */

async function disasmView(path, startRva = 0, { onOpenDll = null, navigate = null } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "pv-tabfill";

  const COUNT = 200;
  const PAGE = 200;
  let nextRva = Math.max(0, startRva | 0);

  const rvaInput = document.createElement("input");
  rvaInput.className = "filter-input mono";
  rvaInput.style.width = "160px";
  rvaInput.type = "text";
  rvaInput.spellcheck = false;
  rvaInput.placeholder = "RVA (hex)";
  rvaInput.value = nextRva.toString(16);

  const xrefBox = document.createElement("div");
  xrefBox.className = "pv-xrefs";

  const meta = document.createElement("p");
  meta.className = "table-meta";
  meta.setAttribute("data-tip", translate("滚动到底自动续载，点击行内地址或数字跳转，Alt+← 返回"));

  const view = document.createElement("ui-codeview");
  view.style.cssText = "flex:1;min-height:0";

  async function fetchPage(rva) {
    return apiGet("/api/pe/disasm", { path, rva, count: COUNT });
  }
  view.loadMore = async () => {
    if (nextRva < 0) return null;
    const r = await fetchPage(nextRva);
    const atEnd = r.items.length < PAGE || r.next_rva <= nextRva || r.next_rva >= r.image_size;
    nextRva = atEnd ? -1 : r.next_rva;
    return r.items;
  };

  async function jump(target, push = true) {
    nextRva = target;
    const r = await fetchPage(target);
    const atEnd = r.items.length < PAGE || r.next_rva <= target || r.next_rva >= r.image_size;
    nextRva = atEnd ? -1 : r.next_rva;
    view.resetRows(r.items, { currentRva: target });
    rvaInput.value = target.toString(16);
    meta.textContent = `ImageBase ${hx(r.image_base)}`;
    updateXrefs(target);
    if (push && navigate) navigate("disasm", target);
  }

  async function updateXrefs(rva) {
    xrefBox.replaceChildren();
    const hint = document.createElement("span");
    hint.className = "table-meta";
    hint.textContent = translate("交叉引用查询中");
    xrefBox.appendChild(hint);
    try {
      const x = await apiGet("/api/pe/xrefs", { path, rva });
      xrefBox.replaceChildren();
      if (x.total_refs) {
        hint.textContent = translate("交叉引用（{n} 处 call/jmp，点击跳到调用处）", { n: x.total_refs });
        xrefBox.appendChild(hint);
        x.callers.slice(0, 12).forEach((c) => {
          const a = document.createElement("a");
          a.href = "#";
          a.className = "mono pv-xref";
          a.textContent = `0x${c.rva.toString(16).toUpperCase()}`;
          a.addEventListener("click", (ev) => { ev.preventDefault(); jump(c.rva); });
          xrefBox.appendChild(a);
        });
      } else {
        hint.textContent = translate("交叉引用（无已知 call/jmp 落点）");
        xrefBox.appendChild(hint);
      }
    } catch {
      xrefBox.replaceChildren();
    }
  }

  function mkBtn(label, onClick, accent) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `as-btn${accent ? " pv-accent" : ""}`;
    b.textContent = translate(label);
    b.addEventListener("click", onClick);
    return b;
  }

  const bar = document.createElement("div");
  bar.className = "pv-hexbar";
  bar.append(rvaInput,
    mkBtn("跳转", () => {
      const v = parseInt(rvaInput.value, 16);
      if (Number.isFinite(v)) jump(v);
    }, true),
    mkBtn("入口点", () => jump(startRva)));
  rvaInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const v = parseInt(rvaInput.value, 16);
      if (Number.isFinite(v)) jump(v);
    }
  });
  view.addEventListener("ui-code-jump", (e) => {
    jump(parseInt(e.detail.value, 16)).catch((err) => { meta.textContent = err.message; });
  });
  view.addEventListener("ui-code-open", (e) => {
    if (onOpenDll) onOpenDll(e.detail.value);
  });

  wrap.append(bar, xrefBox, meta, view);
  jump(startRva, false).catch((err) => { meta.textContent = err.message; });
  return wrap;
}
