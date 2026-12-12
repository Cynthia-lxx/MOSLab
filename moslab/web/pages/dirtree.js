/* dirtree — directory & path lab (MOS 4.2 directories + 4.3.4 shared files, live).
 *
 * Sections (exclusive accordion, collapsed sections don't fetch):
 * - Tree: lazy one-level expansion from the root the user picks. The server
 *   lists one level at a time with a hard cap (never a drive walk); rows carry
 *   badges (junction / symlink / reparse family / hard links > 1 / localized
 *   desktop.ini name / hidden / system) straight from the find data plus one
 *   attribute-only handle per entry. Rows sort in natural order (ported from
 *   files-community NaturalStringComparer), a breadcrumb bar navigates the
 *   root's prefixes and the filter input narrows the loaded rows in place.
 * - Path resolution (4.2.3): per-component walk of a relative path (dot stays,
 *   dotdot climbs, a junction/symlink component jumps to its substitute name,
 *   misses keep synthesizing), with the live GetFullPathNameW synthesis and
 *   GetFinalPathNameByHandle canonical form alongside.
 * - Directory ops (4.2.4): mkdir / rename / delete behind the armed two-step
 *   confirm; delete chooses recycle (shell move, whole tree allowed) or
 *   permanent (empty directory / single link only); the affected tree level
 *   re-diffs in place (keyed by name, enter / exit classes only on changed
 *   rows, same pattern as the hole chips).
 * - Shared file (4.3.4): hard link + symlink + junction created side by side
 *   for one target, then a comparison table (FileIndex / link count / size /
 *   reparse form / final path per path). The FAT no-hardlink contrast lives in
 *   fatsim. All mutations confirm first; paths flow in via handoff.
 */
import { apiGet, apiPost, pickPath } from "../api.js";
import { t as translate } from "../i18n.js";
import { claim } from "../handoff.js";
import { icon } from "../icons.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function hex(n, w = 14) {
  return "0x" + BigInt(n).toString(16).toUpperCase().padStart(w, "0");
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MiB`;
  return `${(n / 1073741824).toFixed(2)} GiB`;
}

/* Natural order, ported from files-community NaturalStringComparer.cs:
 * split on the last dot (extension compared after the name), digit runs
 * compared by value with leading zeros, `-_` ignored between alphanumerics,
 * CJK ordered after Latin. */
const RE_ND = /\p{Nd}/u;
const RE_ALNUM = /[\p{L}\p{N}]/u;

function isCjkCh(c) {
  const n = c.codePointAt(0);
  return (n >= 0x3040 && n <= 0x312F) || (n >= 0x3400 && n <= 0x9FFF) || (n >= 0xAC00 && n <= 0xD7A3);
}

function extPos(s) {
  for (let i = s.length - 1; i > 0; i--) if (s[i] === ".") return i;
  return -1;
}

function isIgnorableSep(s, i) {
  const c = s[i];
  if (c !== "-" && c !== "_") return false;
  if (i === 0) return s.length > 1 && RE_ALNUM.test(s[i + 1]);
  if (i === s.length - 1) return s.length > 1 && RE_ALNUM.test(s[i - 1]);
  return RE_ALNUM.test(s[i - 1]) && RE_ALNUM.test(s[i + 1]);
}

function compareNums(n1, n2) {
  const t1 = n1.replace(/^0+/, "");
  const t2 = n2.replace(/^0+/, "");
  if (t1.length < t2.length) return -1;
  if (t1.length > t2.length) return 1;
  if (t1 !== t2) return t1 < t2 ? -1 : 1;
  if (n2.length === n1.length) return 0;
  return n2.length < n1.length ? -1 : 1;   // "033" sorts before "33"
}

function naturalCompareCore(x, y) {
  let len = Math.min(x.length, y.length);
  for (let i = 0; i < len; i++) {
    while (i < x.length && i < y.length && isIgnorableSep(x, i) && isIgnorableSep(y, i)) i++;
    if (i >= x.length || i >= y.length) break;
    const cx = x[i], cy = y[i];
    if (RE_ND.test(cx) && RE_ND.test(cy)) {
      let xe = i, ye = i;
      while (xe < x.length && RE_ND.test(x[xe])) xe++;
      while (ye < y.length && RE_ND.test(y[ye])) ye++;
      const cmp = compareNums(x.slice(i, xe), y.slice(i, ye));
      if (cmp !== 0) return cmp;
      x = x.slice(xe); y = y.slice(ye);
      i = -1; len = Math.min(x.length, y.length);
      continue;
    }
    if (cx === cy) continue;
    const cjkX = isCjkCh(cx), cjkY = isCjkCh(cy);
    if (cjkX !== cjkY) return cjkX ? 1 : -1;
    const lx = cx.toLowerCase(), ly = cy.toLowerCase();
    if (lx !== ly) return lx < ly ? -1 : 1;
    /* case-equal keeps walking (CurrentCultureIgnoreCase behavior) */
  }
  return x.length - y.length;
}

function naturalCompare(x, y) {
  const xe = extPos(x), ye = extPos(y);
  if (xe >= 0 && ye >= 0) {
    const name = naturalCompareCore(x.slice(0, xe), y.slice(0, ye));
    if (name !== 0) return name;
    return x.slice(xe).localeCompare(y.slice(ye), undefined, { sensitivity: "accent" });
  }
  return naturalCompareCore(x, y);
}

function naturalSort(entries) {
  return [...entries].sort((a, b) =>
    a.is_dir !== b.is_dir ? (a.is_dir ? -1 : 1) : naturalCompare(a.name, b.name));
}

function kvTable(rows) {
  /* Multi-field data renders as a key-value table (tabulate, no card soup).
     Optional 5th slot = data-inspect payload. */
  return `<div class="fa-kv">` + rows.map(([k, v, tip = "", mono = false, inspect = ""]) =>
    `<div class="fa-kv-row"${tip ? ` title="${esc(tip)}"` : ""}><span class="k">${esc(k)}</span><span class="v${mono ? " mono" : ""}"${inspect ? ` data-inspect="${esc(inspect)}"` : ""}>${esc(v)}</span></div>`
  ).join("") + `</div>`;
}

function shortTime(iso) {
  return iso ? iso.replace("T", " ").replace(/\.\d+$/, "") : "—";
}

function tInspect(iso) {
  return iso ? `t:${iso}` : "";
}

/* parent directory of a path, drive roots keep their trailing slash */
function parentOf(p) {
  const i = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  const d = i > 0 ? p.slice(0, i) : p;
  return /^[A-Za-z]:$/.test(d) ? d + "\\" : d;
}

function joinPath(dir, name) {
  return dir + (/[\\/]$/.test(dir) ? "" : "\\") + name;
}

/* Two-step armed confirm for mutating ops (first click arms, second executes). */
function armConfirm(btn, fn) {
  if (btn.classList.contains("armed")) {
    btn.classList.remove("armed");
    btn.textContent = btn.dataset.label;
    fn();
    return;
  }
  btn.dataset.label = btn.textContent;
  btn.classList.add("armed");
  btn.textContent = translate("确认执行");
  setTimeout(() => {
    if (btn.classList.contains("armed")) {
      btn.classList.remove("armed");
      btn.textContent = btn.dataset.label;
    }
  }, 2500);
}

const errKindText = {
  not_found: "路径不存在", access_denied: "拒绝访问", invalid_path: "路径无效",
  already_exists: "已存在", dir_not_empty: "目录非空",
  privilege: "需要管理员权限或开发者模式", not_same_volume: "跨卷，硬链接不可用",
  name_too_long: "名称过长", op_unsupported: "此环境不支持创建联接", op_failed: "操作失败",
  query_failed: "查询失败", open_failed: "打开失败",
  dialog_busy: "已有对话框在打开", dialog_unavailable: "对话框不可用",
};

function errText(e) {
  return e?.code ? translate(errKindText[e.code] || e.message) : String(e?.message || e);
}

const STEP_TEXT = {
  start: "起点",
  stay: "停留",
  up: "上级",
  root: "已在根",
  enter: "进入目录",
  file: "到达文件",
  missing: "未命中",
  junction: "联接跳转",
  symlink: "符号跳转",
  reparse: "reparse 跳转",
};

/* badges derived from one entry (find data + link count) */
const REPARSE_FAMILY_TEXT = { cloud: "云文件", name_surrogate: "名字代理", regular: "" };

function entryBadges(e) {
  const out = [];
  const rep = e.reparse;
  if (rep?.kind === "junction") out.push(["联接", "b-junction", translate("挂载点联接，指向另一个目录")]);
  else if (rep?.kind === "symlink") out.push(["符号链接", "b-symlink", translate("符号链接，指向任意路径")]);
  else if (rep) {
    const fam = translate(REPARSE_FAMILY_TEXT[rep.family] || "");
    out.push(["reparse", "b-reparse", `${rep.tag}${fam ? `（${fam}）` : ""}`]);
  }
  if (e.localized) out.push([e.localized, "b-localized", translate("本地化名称（desktop.ini）")]);
  if (!e.is_dir && (e.link_count ?? 1) > 1) out.push([`${translate("链接")} ×${e.link_count}`, "b-links", translate("指向同一文件的硬链接计数")]);
  if (e.attributes?.flags?.includes("hidden")) out.push(["隐藏", "b-dim", ""]);
  if (e.attributes?.flags?.includes("system")) out.push(["系统", "b-dim", ""]);
  return out;
}

export async function mount(el) {
  const handed = claim("dirtree");
  const handedPath = handed?.type === "path" ? String(handed.payload?.path || "") : "";

  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("目录与路径")}<span class="page-hint" title="${esc(translate("全部为本机真实调用；改动目录的操作需二次确认；目录列表按需单层加载。"))}">?</span></h1>
      <p>${translate("目录树、路径解析、目录操作与共享文件三形态。")}</p>
    </div>
    <div class="fa-wrap">
      <div class="fa-row">
        <input id="dt-root" class="mono" type="text" spellcheck="false"
               placeholder="${translate("输入本机任意目录路径")}"
               title="${translate("目录树的根目录")}">
        <button id="dt-pick" type="button" class="as-btn" data-tip="${esc(translate("弹出系统目录选择对话框，选中路径自动填入并打开"))}">${translate("选择")}</button>
        <button id="dt-go" type="button" class="as-btn" data-tip="${translate("打开目录树与各实验区")}">${translate("打开")}</button>
        <span id="dt-err" class="vmp-err"></span>
      </div>
      <div id="dt-empty" class="panel placeholder-panel">
        <span class="ph-ico">${icon("route")}</span>
        <span>${translate("打开一个目录后，这里显示目录树、路径解析、目录操作与共享文件实验。")}</span>
      </div>
      <div id="dt-cards" style="display:none">
        <section class="sync-sec open" id="dt-sec-tree">
          <div class="sync-sec-head" data-sec="tree">
            <span class="sync-chevron"></span>
            <h2>${translate("目录树")}</h2>
            <span class="sync-sec-hint">${translate("按需展开，单层限量")}</span>
            <span class="sync-scan-meta mono" id="dt-tree-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="dt-tree-top">
              <div id="dt-crumbs" class="dt-crumbs" role="navigation"></div>
              <input id="dt-filter" class="mono dt-filter" type="text" spellcheck="false"
                     placeholder="${translate("过滤名称")}"
                     title="${translate("对已加载的树行按名称即时过滤")}">
            </div>
            <div id="dt-tree"></div>
          </div></div>
        </section>
        <section class="sync-sec" id="dt-sec-resolve">
          <div class="sync-sec-head" data-sec="resolve">
            <span class="sync-chevron"></span>
            <h2>${translate("路径解析")}</h2>
            <span class="sync-sec-hint">${translate("逐组件走查与实况对照")}</span>
            <span class="sync-scan-meta mono" id="dt-res-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="ipc-controls">
              <span class="ipc-strat-label">${translate("基目录")}</span>
              <input id="dt-res-base" class="mono ipc-term" type="text" spellcheck="false"
                     title="${translate("相对路径的出发点，默认为目录树根")}">
              <span class="ipc-strat-label">${translate("相对路径")}</span>
              <input id="dt-res-rel" class="mono ipc-term" type="text" spellcheck="false"
                     placeholder="${translate("例如 sub\\..\\.\\sub\\file.txt")}"
                     title="${translate("支持 . 与 .. 与正反斜杠；未命中的组件保持合成并标出")}">
              <button id="dt-res-go" type="button" class="as-btn" data-tip="${translate("逐组件解析相对路径，联接与符号链接组件跟随跳转")}">${translate("解析")}</button>
            </div>
            <div id="dt-res-steps" class="dt-steps"></div>
            <div id="dt-res-contrast"></div>
          </div></div>
        </section>
        <section class="sync-sec" id="dt-sec-ops">
          <div class="sync-sec-head" data-sec="ops">
            <span class="sync-chevron"></span>
            <h2>${translate("目录操作")}</h2>
            <span class="sync-sec-hint">${translate("新建、删除与重命名")}</span>
            <span class="sync-scan-meta mono" id="dt-ops-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="fa-sub">
              <h4>${translate("新建目录")}</h4>
              <div class="ipc-controls">
                <span class="ipc-strat-label">${translate("父目录")}</span>
                <input id="dt-op-parent" class="mono ipc-term" type="text" spellcheck="false"
                       title="${translate("新目录建在这个目录下")}">
                <span class="ipc-strat-label">${translate("名称")}</span>
                <input id="dt-op-mkname" class="mono ipc-term" type="text" spellcheck="false">
                <button id="dt-op-mkdir" type="button" class="as-btn" data-tip="${translate("在父目录下新建一个目录，二次确认后执行")}">${translate("新建")}</button>
              </div>
            </div>
            <div class="fa-sub">
              <h4>${translate("重命名")}</h4>
              <div class="ipc-controls">
                <span class="ipc-strat-label">${translate("原路径")}</span>
                <input id="dt-op-rn-src" class="mono ipc-term" type="text" spellcheck="false"
                       title="${translate("被重命名的目录或文件")}">
                <span class="ipc-strat-label">${translate("新路径")}</span>
                <input id="dt-op-rn-dst" class="mono ipc-term" type="text" spellcheck="false"
                       title="${translate("目标已存在时拒绝，不覆盖")}">
                <button id="dt-op-rename" type="button" class="as-btn risk-mid" data-tip="${translate("同卷重命名（移动）一个路径，二次确认后执行")}">${translate("重命名")}</button>
              </div>
            </div>
            <div class="fa-sub">
              <h4>${translate("删除")}</h4>
              <div class="ipc-controls">
                <span class="ipc-strat-label">${translate("路径")}</span>
                <input id="dt-op-rm" class="mono ipc-term" type="text" spellcheck="false"
                       title="${translate("空目录或单个链接；回收站模式可整树移入")}">
                <select id="dt-op-rm-mode" class="dt-mode"
                        title="${translate("按所选方式删除；永久删除拒绝非空目录")}">
                  <option value="recycle">${translate("移入回收站")}</option>
                  <option value="permanent">${translate("永久删除")}</option>
                </select>
                <button id="dt-op-rmdir" type="button" class="as-btn risk-high" data-tip="${translate("按所选方式删除，二次确认后执行；永久删除拒绝非空目录")}">${translate("删除")}</button>
              </div>
            </div>
            <div id="dt-op-log" class="fa-log"></div>
          </div></div>
        </section>
        <section class="sync-sec" id="dt-sec-share">
          <div class="sync-sec-head" data-sec="share">
            <span class="sync-chevron"></span>
            <h2>${translate("共享文件三形态")}</h2>
            <span class="sync-sec-hint">${translate("硬链接、符号链接与联接")}</span>
            <span class="sync-scan-meta mono" id="dt-share-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="ipc-controls">
              <span class="ipc-strat-label">${translate("目标文件")}</span>
              <input id="dt-sh-target" class="mono ipc-term" type="text" spellcheck="false"
                     title="${translate("被共享的原文件（联接共享它所在的目录）")}">
              <span class="ipc-strat-label">${translate("存放目录")}</span>
              <input id="dt-sh-dir" class="mono ipc-term" type="text" spellcheck="false"
                     title="${translate("三个链接建在这个目录里")}">
              <span class="ipc-strat-label">${translate("名称前缀")}</span>
              <input id="dt-sh-prefix" class="mono ipc-term" type="text" spellcheck="false" value="shared_"
                     title="${translate("链接名 = 前缀 + 原文件名")}">
              <button id="dt-sh-create" type="button" class="as-btn risk-mid" data-tip="${translate("为同一目标创建硬链接、符号链接与联接各一个，二次确认后执行")}">${translate("创建三形态")}</button>
              <button id="dt-sh-clean" type="button" class="as-btn risk-high" data-tip="${translate("删除上一次创建的三个链接，二次确认后执行")}">${translate("清理链接")}</button>
            </div>
            <div id="dt-share-table"></div>
          </div></div>
        </section>
      </div>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const rootInput = $("dt-root");
  const errEl = $("dt-err");
  let curRoot = "";

  /* ---- exclusive accordion ---- */
  const sections = { tree: $("dt-sec-tree"), resolve: $("dt-sec-resolve"), ops: $("dt-sec-ops"), share: $("dt-sec-share") };
  function setSection(name, open) {
    for (const [key, sec] of Object.entries(sections)) {
      sec.classList.toggle("open", key === name ? open : false);
    }
  }
  for (const sec of Object.values(sections)) {
    sec.querySelector(".sync-sec-head").addEventListener("click", () => {
      const open = !sec.classList.contains("open");
      setSection(Object.keys(sections).find((k) => sections[k] === sec), open);
    });
  }

  /* ---- ops log ---- */
  const logEl = $("dt-op-log");
  function log(text, cls = "") {
    const line = document.createElement("div");
    line.className = `fa-log-line ${cls}`;
    const ts = new Date().toTimeString().slice(0, 8);
    line.textContent = `[${ts}] ${text}`;
    logEl.prepend(line);
    while (logEl.children.length > 8) logEl.lastChild.remove();
  }

  /* ---- tree ----
     DOM shape per entry: <div.dt-row-wrap data-key=name data-path=full data-depth=N>
       <div.dt-row> twist + name + badges + size </div>
       <div.dt-kids data-path=full data-depth=N+1 data-loaded=0 hidden>
     keyed reconcile per level: kept wraps move (appendChild in sort order), new
     wraps enter staggered, gone wraps exit (out class + delayed remove). */
  function rowHTML(e, depth) {
    const badges = entryBadges(e).map(([label, cls, tip]) =>
      `<span class="dt-badge ${cls}"${tip ? ` title="${esc(tip)}"` : ""}>${esc(translate(label))}</span>`).join("");
    const meta = e.is_dir ? "" : fmtBytes(e.size);
    const title = `${translate("创建")} ${shortTime(e.times?.creation)} · ${translate("修改")} ${shortTime(e.times?.last_write)}`;
    return `<div class="dt-row" style="--d:${depth}" title="${esc(title)}">`
      + `<span class="dt-twist${e.is_dir ? "" : " leaf"}" aria-hidden="true"></span>`
      + `<span class="dt-name mono">${esc(e.name)}</span>`
      + `<span class="dt-badges">${badges}</span>`
      + `<span class="dt-size mono"${meta ? ` data-inspect="s:${e.size}"` : ""}>${meta}</span>`
      + `</div>`;
  }

  function buildWrap(e, path, depth) {
    const wrap = document.createElement("div");
    wrap.className = "dt-row-wrap enter";
    wrap.dataset.key = e.name;
    wrap.dataset.path = path;
    wrap.dataset.depth = depth;
    wrap.dataset.handoff = JSON.stringify({ type: "path", payload: { path } });
    wrap.innerHTML = rowHTML(e, depth)
      + `<div class="dt-kids" data-path="${esc(path)}" data-depth="${depth + 1}" data-loaded="0" hidden></div>`;
    wireWrap(wrap, e);
    return wrap;
  }

  function wireWrap(wrap, e) {
    if (!e.is_dir) return;
    const row = wrap.querySelector(".dt-row");
    const kids = wrap.querySelector(".dt-kids");
    row.addEventListener("click", async () => {
      if (!kids.hidden) { kids.hidden = true; return; }
      kids.hidden = false;
      if (kids.dataset.loaded === "1") return;
      kids.dataset.loaded = "1";
      try {
        const r = await apiGet("/api/fs/dir", { path: wrap.dataset.path });
        renderLevel(kids, r, Number(kids.dataset.depth));
      } catch (err) {
        kids.dataset.loaded = "0";
        kids.innerHTML = `<div class="dt-loading mono">${esc(errText(err))}</div>`;
      }
    });
  }

  function renderLevel(host, dirData, depth) {
    const old = new Map();
    host.querySelectorAll(":scope > .dt-trunc").forEach((n) => n.remove());
    for (const w of [...host.querySelectorAll(":scope > .dt-row-wrap")]) {
      if (!w.classList.contains("out")) old.set(w.dataset.key, w);
    }
    const seen = new Set();
    let made = 0;
    for (const e of naturalSort(dirData.entries)) {
      seen.add(e.name);
      const path = joinPath(dirData.path, e.name);
      let w = old.get(e.name);
      if (!w) {
        w = buildWrap(e, path, depth);
        const delay = Math.min(made * 20, 320);
        w.style.animationDelay = `${delay}ms`;
        // drop the enter class after the (possibly delayed) animation so later
        // appendChild moves never replay it
        setTimeout(() => w.classList.remove("enter"), 200 + delay);
        made++;
        host.appendChild(w);
      } else {
        // refresh the row body in place (size / link count may have changed)
        const fresh = document.createElement("div");
        fresh.innerHTML = rowHTML(e, depth);
        w.querySelector(".dt-row").replaceWith(fresh.firstElementChild);
        wireWrap(w, e);
      }
      host.appendChild(w); // keeps the server sort order
    }
    for (const w of old.values()) {
      if (seen.has(w.dataset.key)) continue;
      w.classList.add("out");
      setTimeout(() => w.remove(), 150);
    }
    if (dirData.truncated) {
      const note = document.createElement("div");
      note.className = "dt-trunc mono";
      note.textContent = translate("已列出 {a} / 共 {b} 项").replace("{a}", dirData.entries.length).replace("{b}", dirData.scanned);
      host.appendChild(note);
    }
    if ($("dt-filter").value.trim()) applyTreeFilter();
  }

  async function openRoot(path) {
    errEl.textContent = "";
    if (!path) return;
    let r;
    try {
      r = await apiGet("/api/fs/dir", { path });
    } catch (e) {
      errEl.textContent = errText(e);
      return;
    }
    curRoot = r.path;
    rootInput.value = r.path;
    $("dt-empty").style.display = "none";
    $("dt-cards").style.display = "";
    $("dt-res-base").value = r.path;
    $("dt-op-parent").value = r.path;
    $("dt-sh-dir").value = r.path;
    const tree = $("dt-tree");
    tree.dataset.path = r.path;
    tree.innerHTML = "";
    renderLevel(tree, r, 0);
    const trunc = r.truncated ? `（${translate("已列出 {a} / 共 {b} 项").replace("{a}", r.entries.length).replace("{b}", r.scanned)}）` : "";
    const meta = `${r.path} · ${r.scanned}${translate(" 项")}${trunc}`;
    $("dt-tree-meta").textContent = meta;
    $("dt-tree").dataset.baseMeta = meta;
    renderCrumbs(r.path);
  }

  /* re-fetch one already-expanded level and reconcile rows in place
     (used after mkdir / rename / delete so the diff animates) */
  async function refreshLevel(container) {
    if (!container || container.dataset.loaded === "0") return;
    const depth = Number(container.dataset.depth ?? 0);
    try {
      const r = await apiGet("/api/fs/dir", { path: container.dataset.path });
      renderLevel(container, r, depth);
    } catch { /* the level may be gone; the tree keeps its last state */ }
  }

  function refreshByParent(parent) {
    if (!parent) return;
    const norm = (s) => String(s || "").toLowerCase();
    const tree = $("dt-tree");
    if (norm(tree.dataset.path) === norm(parent)) refreshLevel(tree);
    tree.querySelectorAll(".dt-kids").forEach((c) => {
      if (norm(c.dataset.path) === norm(parent)) refreshLevel(c);
    });
  }

  /* ---- breadcrumbs + instant filter ---- */
  function pathCrumbs(p) {
    /* prefix chain, per files-community GetDirectoryPathComponents: each
       fragment carries the path from the root up to its separator */
    const out = [];
    const unc = p.startsWith("\\\\");
    const parts = p.split(/[\\/]/).filter(Boolean);
    let acc = "";
    parts.forEach((seg, i) => {
      if (i === 0 && unc) acc = "\\\\" + seg;
      else if (i === 0) acc = /^[A-Za-z]:$/.test(seg) ? seg + "\\" : seg;
      else acc = acc.endsWith("\\") ? acc + seg : acc + "\\" + seg;
      out.push({ label: acc.length <= 3 && acc.endsWith("\\") ? acc : seg, path: acc });
    });
    return out;
  }

  function renderCrumbs(path) {
    const host = $("dt-crumbs");
    if (!path) { host.innerHTML = ""; return; }
    const items = pathCrumbs(path);
    host.innerHTML = items.map((c, i) =>
      `<button type="button" class="as-btn dt-crumb" data-path="${esc(c.path)}" title="${esc(c.path)}">${esc(c.label)}</button>`
      + (i < items.length - 1 ? `<span class="dt-crumb-sep" aria-hidden="true">›</span>` : "")
    ).join("");
  }

  $("dt-crumbs").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".dt-crumb");
    if (btn && btn.dataset.path) openRoot(btn.dataset.path);
  });

  function applyTreeFilter() {
    const q = $("dt-filter").value.trim().toLowerCase();
    const tree = $("dt-tree");
    const wraps = [...tree.querySelectorAll(".dt-row-wrap")];
    const metaEl = $("dt-tree-meta");
    if (!q) {
      for (const w of wraps) w.classList.remove("f-hidden", "f-reveal");
      metaEl.textContent = tree.dataset.baseMeta || "";
      return;
    }
    const selfHit = wraps.map((w) => (w.dataset.key || "").toLowerCase().includes(q));
    for (let i = wraps.length - 1; i >= 0; i--) {
      /* bottom-up: a parent stays when any loaded descendant stays */
      const w = wraps[i];
      const childHit = [...w.querySelectorAll(":scope .dt-row-wrap")]
        .some((c) => !c.classList.contains("f-hidden"));
      if (!selfHit[i] && !childHit) {
        w.classList.add("f-hidden");
      } else if (w.classList.contains("f-hidden")) {
        w.classList.remove("f-hidden");
        w.classList.add("f-reveal");
        setTimeout(() => w.classList.remove("f-reveal"), 160);
      }
    }
    const matched = selfHit.filter(Boolean).length;
    metaEl.textContent = translate("匹配 {n} / {m}").replace("{n}", matched).replace("{m}", wraps.length);
  }

  let filterTimer = 0;
  $("dt-filter").addEventListener("input", () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(applyTreeFilter, 250);
  });

  /* ---- path resolution ---- */
  $("dt-res-go").addEventListener("click", async () => {
    if (!curRoot) return;
    const base = $("dt-res-base").value.trim() || curRoot;
    const rel = $("dt-res-rel").value.trim();
    const stepsEl = $("dt-res-steps");
    stepsEl.innerHTML = `<div class="dt-loading mono">…</div>`;
    $("dt-res-contrast").innerHTML = "";
    try {
      const r = await apiPost("/api/fs/resolve", { base, rel });
      stepsEl.innerHTML = r.steps.map((s, i) => {
        const followed = s.followed ? `<span class="dt-step-follow mono" data-inspect="p:${esc(s.followed)}">→ ${esc(s.followed)}</span>` : "";
        return `<div class="dt-step st-${esc(s.action)}" style="--si:${i}">
          <span class="dt-step-comp mono" data-inspect="p:${esc(s.path)}">${esc(s.component)}</span>
          <span class="dt-step-act">${esc(translate(STEP_TEXT[s.action] || s.action))}${followed}</span>
          <span class="dt-step-path mono">${esc(s.path)}</span>
        </div>`;
      }).join("");
      const contrastRows = [
        [translate("合成路径"), r.fullpath || "—", translate("GetFullPathNameW 的纯文本合成"), true, r.fullpath ? `p:${r.fullpath}` : ""],
      ];
      if (r.final) contrastRows.push([translate("规范路径"), r.final, translate("GetFinalPathNameByHandle 的内核规范形式"), true, `p:${r.final}`]);
      if (r.final_error) contrastRows.push([translate("规范路径"),
        `${translate("受限")}（${translate(errKindText[r.final_error.kind] || r.final_error.kind)}）`,
        translate("最终组件不存在或不可打开时无规范形式")]);
      $("dt-res-contrast").innerHTML = kvTable(contrastRows);
      $("dt-res-meta").textContent = `${r.steps.length} ${translate("步")}`;
    } catch (e) {
      stepsEl.innerHTML = `<div class="fa-note">${esc(errText(e))}</div>`;
      $("dt-res-meta").textContent = "";
    }
  });

  /* ---- directory ops ---- */
  $("dt-op-mkdir").addEventListener("click", () => armConfirm($("dt-op-mkdir"), async () => {
    const parent = $("dt-op-parent").value.trim();
    const name = $("dt-op-mkname").value.trim();
    if (!parent || !name) return;
    try {
      const r = await apiPost("/api/fs/dirops/mkdir", { path: joinPath(parent, name) });
      log(`${translate("已新建")} ${r.created}`);
      $("dt-ops-meta").textContent = translate("已新建");
      refreshByParent(parent);
    } catch (e) { log(errText(e), "bad"); }
  }));

  $("dt-op-rename").addEventListener("click", () => armConfirm($("dt-op-rename"), async () => {
    const src = $("dt-op-rn-src").value.trim();
    const dst = $("dt-op-rn-dst").value.trim();
    if (!src || !dst) return;
    try {
      const r = await apiPost("/api/fs/dirops/rename", { src, dst });
      log(`${translate("已重命名")} ${r.from} → ${r.to}`);
      $("dt-ops-meta").textContent = translate("已重命名");
      refreshByParent(parentOf(r.from));
      refreshByParent(parentOf(r.to));
    } catch (e) { log(errText(e), "bad"); }
  }));

  $("dt-op-rmdir").addEventListener("click", () => armConfirm($("dt-op-rmdir"), async () => {
    const p = $("dt-op-rm").value.trim();
    const mode = $("dt-op-rm-mode").value;
    if (!p) return;
    try {
      const r = await apiPost("/api/fs/dirops/delete", { path: p, mode });
      log(mode === "recycle" ? `${translate("已移入回收站")} ${r.removed}` : `${translate("已删除")} ${r.removed}`);
      $("dt-ops-meta").textContent = mode === "recycle" ? translate("已移入回收站") : translate("已删除");
      refreshByParent(parentOf(r.removed));
    } catch (e) { log(errText(e), "bad"); }
  }));

  /* ---- shared file: three forms ---- */
  let createdLinks = [];

  const REPARSE_FORM = { mount_point: "联接", symlink: "符号链接" };

  function shareRow(label, path, meta, err) {
    const cells = meta && !meta.handle_error
      ? [
          meta.file_index !== undefined ? hex(meta.file_index) : "—",
          String(meta.link_count ?? "—"),
          meta.size ? fmtBytes(meta.size) : "—",
          meta.reparse
            ? `${translate(REPARSE_FORM[meta.reparse.kind] || "reparse")} → ${meta.reparse.substitute || ""}`
            : "—",
          meta.final_path || "—",
        ]
      : [err || (meta?.handle_error ? `${translate("受限")}（win32 ${meta.handle_error.win32}）` : "—"), "", "", "", ""];
    const cls = err || meta?.handle_error ? "st-missing" : "";
    return `<div class="fa-tr mono cols6 ${cls}">`
      + `<span data-inspect="p:${esc(path)}">${esc(label)}</span>`
      + `<span>${esc(cells[0])}</span>`
      + `<span>${esc(cells[1])}</span>`
      + `<span>${esc(cells[2])}</span>`
      + `<span>${esc(cells[3])}</span>`
      + `<span>${esc(cells[4])}</span></div>`;
  }

  async function fillShareTable(target) {
    const paths = [target, ...createdLinks];
    const metas = await Promise.all(paths.map((p) =>
      apiGet("/api/fs/meta", { path: p }).then((m) => m).catch((e) => ({ _err: errText(e) }))));
    const labels = [translate("目标文件"), translate("硬链接"), translate("符号链接"), translate("联接")];
    const head = `<div class="fa-thead mono cols6"><span>${translate("路径")}</span><span>FileIndex</span><span>${translate("链接数")}</span><span>${translate("大小")}</span><span>${translate("形态")}</span><span>${translate("规范路径")}</span></div>`;
    const rows = metas.map((m, i) => shareRow(labels[i] ?? "", paths[i], m._err ? null : m, m._err)).join("");
    $("dt-share-table").innerHTML = head + rows;
    const okCount = metas.filter((m) => !m._err).length - 1;
    $("dt-share-meta").textContent = translate("{n} / 3 形态").replace("{n}", Math.max(okCount, 0));
  }

  $("dt-sh-create").addEventListener("click", () => armConfirm($("dt-sh-create"), async () => {
    const target = $("dt-sh-target").value.trim();
    const dir = $("dt-sh-dir").value.trim() || curRoot;
    const prefix = $("dt-sh-prefix").value.trim() || "shared_";
    if (!target || !dir) return;
    const base = target.slice(Math.max(target.lastIndexOf("\\"), target.lastIndexOf("/")) + 1);
    const juncTarget = parentOf(target);
    const jobs = [
      ["hardlink", { target, link: joinPath(dir, prefix + base + ".hl") }],
      ["symlink", { target, link: joinPath(dir, prefix + base + ".sym") }],
      ["junction", { link: joinPath(dir, prefix + "dir.junc"), target: juncTarget }],
    ];
    // a junction pointing at the very directory that holds it loops onto itself;
    // skip that one combination and say so in the log
    const selfLoop = dir.toLowerCase() === juncTarget.toLowerCase();
    const results = await Promise.all(jobs.map(([op, body]) => {
      if (op === "junction" && selfLoop) {
        return Promise.resolve({ ok: false, err: translate("联接指向自身所在目录，已跳过") });
      }
      return apiPost(`/api/fs/links/${op}`, body).then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, err: errText(e) }));
    }));
    createdLinks = results.filter((x) => x.ok).map((x) => x.r.link);
    results.forEach((x, i) => {
      log(x.ok ? `${translate("已创建")} ${x.r.link}` : `${translate("创建失败")} ${jobs[i][1].link}（${x.err}）`, x.ok ? "" : "bad");
    });
    if (createdLinks.length) refreshByParent(dir);
    await fillShareTable(target);
  }));

  $("dt-sh-clean").addEventListener("click", () => armConfirm($("dt-sh-clean"), async () => {
    const links = [...createdLinks];
    createdLinks = [];
    const results = await Promise.all(links.map((p) =>
      apiPost("/api/fs/dirops/delete", { path: p }).then(() => ({ ok: true, p })).catch((e) => ({ ok: false, p, err: errText(e) }))));
    results.forEach((x) => log(x.ok ? `${translate("已删除")} ${x.p}` : `${translate("删除失败")} ${x.p}（${x.err}）`, x.ok ? "" : "bad"));
    $("dt-share-table").innerHTML = "";
    $("dt-share-meta").textContent = "";
    if (links.length) refreshByParent(parentOf(links[0]));
  }));

  /* ---- wiring ---- */
  $("dt-go").addEventListener("click", () => openRoot(rootInput.value.trim()));
  rootInput.addEventListener("keydown", (e) => { if (e.key === "Enter") openRoot(rootInput.value.trim()); });
  $("dt-pick").addEventListener("click", async () => {
    const btn = $("dt-pick");
    btn.disabled = true;
    try {
      const path = await pickPath("folder");
      if (path) {
        rootInput.value = path;
        openRoot(path);
      }
    } catch (e) {
      errEl.textContent = errText(e);
    } finally {
      btn.disabled = false;
    }
  });
  if (handedPath) openRoot(handedPath);
}
