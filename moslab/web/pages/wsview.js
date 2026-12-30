/* wsview — page-level working-set inspector (read-only, live OS data).
 *
 * Layout conventions (follows addressspace):
 * - Header: title + hint roundel + shared process picker + refresh + deep scan.
 * - Quick panel: one QueryWorkingSet round (ms-scale) -> totals chips, a
 *   shared/private split bar, and the share-count histogram (3.5.5).
 * - Deep panel: explicit-trigger QueryWorkingSetEx pass attributing every page
 *   to regions and modules; core returns aggregates only, regions render
 *   incrementally through a scroll sentinel.
 * - Transition/locked/large-page facts render as marker chips per table row.
 *
 * Deep link: #/wsview?pid=1234
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { installInspector } from "../inspector.js";
import { createProcPicker } from "../procPicker.js";
import { claim } from "../handoff.js";
import { assembleOnce } from "../motion.js";
import { appear } from "../kit.js";
import "../vendor/components/ui-spinner/ui-spinner.js";
import { esc, modBase } from "../kit.js";

const REGION_PAGE = 150;   // region rows appended per sentinel pass (client-side slicing)

function pct(part, whole) {
  return whole ? Math.round((part / whole) * 100) : 0;
}

export async function mount(el) {
  // Handoff claim: process objects preselect the picker; module objects preselect
  // the pid and flash the matching module row once the deep scan renders it
  const handed = claim("wsview");
  const deepPid = ((handed?.type === "process" || handed?.type === "module") && handed.payload?.pid)
    || Number(query().get("pid") || 0) || null;
  let hitModule = handed?.type === "module" ? String(handed.payload?.name || "") : "";
  let targetPid = null;
  let targetName = "";
  let deepData = null;       // last scan result for the current target
  let regionShown = 0;       // rows already rendered from deepData.regions
  let loadingRegion = false;

  installInspector();

  /* ---- Page skeleton (paints immediately) ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("工作集检视")}<span class="page-hint" title="${esc(translate("目标进程每页工作集标志的只读检视；共享计数与占比来自 QueryWorkingSet，深度扫描显式触发并按进程短缓存。"))}">?</span></h1>
      <div class="page-head-actions">
        <div id="wsv-picker"></div>
        <button id="wsv-refresh" type="button" class="as-btn" data-tip="${translate("重新加载当前进程的工作集概览")}">${translate("刷新")}</button>
        <button id="wsv-scan" type="button" class="as-btn" data-tip="${translate("枚举每页扩展标志并归属到区域与模块")}">${translate("深度扫描")}</button>
      </div>
    </div>
    <div class="wsv-wrap" style="display:none">
      <section class="panel wsv-quick">
        <div id="wsv-stats" class="kv-table"></div>
        <div id="wsv-split" class="wsv-split"></div>
        <div id="wsv-hist" class="wsv-hist"></div>
      </section>
      <section class="panel wsv-deep">
        <div class="wsv-deep-head">
          <h3>${translate("深度扫描")}</h3>
          <span id="wsv-deep-meta" class="table-meta"></span>
        </div>
        <div id="wsv-deep-body"></div>
      </section>
    </div>
    <div id="wsv-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;

  const wrapEl = el.querySelector(".wsv-wrap");
  const scanBtn = el.querySelector("#wsv-scan");
  const refreshBtn = el.querySelector("#wsv-refresh");
  const statsEl = el.querySelector("#wsv-stats");
  const splitEl = el.querySelector("#wsv-split");
  const histEl = el.querySelector("#wsv-hist");
  const deepBodyEl = el.querySelector("#wsv-deep-body");
  const deepMetaEl = el.querySelector("#wsv-deep-meta");
  const loadingEl = el.querySelector("#wsv-loading");

  const picker = createProcPicker({
    host: el.querySelector("#wsv-picker"),
    defaultPid: deepPid,
    onPick: (pid, name) => {
      targetPid = pid;
      targetName = name;
      loadOverview(true);
    },
    onLoaded: () => {
      const t = picker.getTarget();
      targetPid = t.pid;
      targetName = t.name;
      loadOverview();
    },
  });

  /* ---- Quick panel rendering ---- */
  function kvRow(label, val, tip = "", inspect = "") {
    /* Standing user rule: multi-field data renders as a key-value table,
       never as loose inline chips. */
    const attr = inspect ? ` data-inspect="${inspect}:${esc(val)}"` : "";
    return `<div class="kv-row"${tip ? ` title="${esc(tip)}"` : ""}>`
      + `<span class="k">${esc(label)}</span><span class="v mono"${attr}><b>${esc(val)}</b></span></div>`;
  }

  function renderStats(o) {
    statsEl.innerHTML = [
      kvRow(translate("工作集页数"), String(o.pages), "", "n"),
      kvRow(translate("驻留页"), String(o.resident), "", "n"),
      kvRow(translate("过渡页"), String(o.transition ?? "—"),
        o.transition ? translate("已解除映射，内容仍可从后备存储恢复") : "",
        o.transition != null ? "n" : ""),
      kvRow(translate("锁定页"), String(o.locked ?? "—"), "", o.locked != null ? "n" : ""),
      kvRow(translate("大页"), String(o.large ?? "—"), "", o.large != null ? "n" : ""),
      kvRow(translate("总量"), o.ws_bytes_h, "", "s"),
    ].join("");
  }

  function renderSplit(o) {
    const sp = pct(o.shared, o.pages), pp = pct(o.private, o.pages);
    splitEl.innerHTML = `
      <div class="wsv-split-bar">
        <span class="wsv-split-shared" style="width:${sp}%"></span>
        <span class="wsv-split-private" style="width:${pp}%"></span>
      </div>
      <div class="wsv-split-legend">
        <span><i class="sw sw-shared"></i>${translate("共享 {n} 页", { n: `<span data-inspect="n:${o.shared}">${o.shared}</span>` })} · <span data-inspect="n:${sp}">${sp}</span>%</span>
        <span><i class="sw sw-private"></i>${translate("独占 {n} 页", { n: `<span data-inspect="n:${o.private}">${o.private}</span>` })} · <span data-inspect="n:${pp}">${pp}</span>%</span>
      </div>`;
  }

  function renderHist(o) {
    const buckets = ["1", "2", "3", "4", "5", "6", "7"];
    const hist = o.share_hist || {};
    const max = Math.max(1, ...buckets.map((b) => hist[b] || 0));
    const bars = buckets.map((b, i) => {
      const n = hist[b] || 0;
      const h = Math.round((n / max) * 100);
      return `<span class="wsv-hbar" style="--h:${h}%; --d:${i * 20}ms" title="${esc(translate("由 {n} 个进程共享的页数", { n: b }))}">`
        + `<span class="wsv-hfill"></span><b data-inspect="n:${n}">${n}</b><i>${b}</i></span>`;
    }).join("");
    const noShare = !buckets.some((b) => hist[b]);
    histEl.innerHTML = `
      <div class="wsv-hist-head">${translate("共享计数分布")}
        <span class="table-meta">${noShare ? translate("所有页均为独占") : ""}</span></div>
      <div class="wsv-hist-bars${noShare ? " empty" : ""}">${bars}</div>`;
  }

  function renderOverview(o) {
    targetName = o.name;
    picker.setTarget(targetPid, o.name);
    renderStats(o);
    renderSplit(o);
    renderHist(o);
  }

  /* ---- Deep panel rendering ---- */
  function markerChips(a) {
    let out = "";
    if (a.transition) out += `<span class="wsv-mark tr" title="${esc(translate("已解除映射，内容仍可从后备存储恢复"))}">${translate("过渡")} <span data-inspect="n:${a.transition}">${a.transition}</span></span>`;
    if (a.locked) out += `<span class="wsv-mark lk" title="${esc(translate("锁定在物理内存，不会被换出"))}">${translate("锁定")} <span data-inspect="n:${a.locked}">${a.locked}</span></span>`;
    if (a.large) out += `<span class="wsv-mark lg" title="${esc(translate("大页（大于 4KB）"))}">${translate("大页")} <span data-inspect="n:${a.large}">${a.large}</span></span>`;
    return out;
  }

  function moduleRowHtml(m) {
    const hist = m.share_hist || {};
    const max = Math.max(1, ...Object.values(hist));
    const mini = ["1", "2", "3", "4", "5", "6", "7"].map((b) => {
      const n = hist[b] || 0;
      return `<span class="wsv-mini" style="--h:${Math.round((n / max) * 100)}%" title="${esc(translate("由 {n} 个进程共享的页数", { n: b }))}"></span>`;
    }).join("");
    const sendAttr = esc(JSON.stringify({ type: "module", payload: { pid: targetPid, name: m.name, path: m.path } }));
    return `
      <tr data-handoff="${sendAttr}" data-mod="${esc(m.name)}">
        <td class="mono mod" title="${esc(m.path)}"><span data-inspect="p:${esc(m.path || m.name)}">${esc(m.name)}</span></td>
        <td class="num" data-inspect="n:${m.pages}">${m.pages}</td>
        <td class="num sh" data-inspect="n:${m.shared}">${m.shared}</td>
        <td class="num" data-inspect="n:${m.private}">${m.private}</td>
        <td>${markerChips(m) || "—"}</td>
        <td><span class="wsv-minibars"${max > 1 ? "" : " data-flat"}>${mini}</span></td>
        <td class="handoff-td"><button type="button" class="handoff-btn inline" data-send="${sendAttr}"
                data-tip="${translate("发送到其他功能")}">⇒</button></td>
      </tr>`;
  }

  function renderModules(rows) {
    return `
      <div class="wsv-tbl-title">${translate("按模块")}</div>
      <table class="as-table wsv-tbl">
        <thead><tr>
          <th>${translate("模块")}</th><th>${translate("工作集页")}</th><th>${translate("共享")}</th>
          <th>${translate("独占")}</th><th>${translate("标记")}</th><th>${translate("共享计数")}</th>
          <th></th>
        </tr></thead>
        <tbody>${rows.map(moduleRowHtml).join("")}</tbody>
      </table>`;
  }

  function regionRowHtml(r) {
    const modSend = r.module
      ? ` data-handoff="${esc(JSON.stringify({ type: "module", payload: { pid: targetPid, name: modBase(r.module), path: r.module } }))}" data-mod="${esc(modBase(r.module))}"`
      : "";
    return `
      <tr${modSend}>
        <td class="mono" data-handoff="${esc(JSON.stringify({ type: "vaddr", payload: { addr: r.base } }))}" data-inspect="a:${esc(r.base)}">${esc(r.base)}</td>
        <td data-inspect="s:${esc(r.size_h)}">${esc(r.size_h)}</td>
        <td><span class="as-tag">${esc(r.type)}</span></td>
        <td><span class="as-tag">${esc(r.protect)}</span></td>
        <td class="mono mod" title="${esc(r.module)}">${r.module ? `<span data-inspect="p:${esc(r.module)}">${esc(r.module)}</span>` : "—"}</td>
        <td class="num" data-inspect="n:${r.pages}">${r.pages}</td>
        <td class="num sh" data-inspect="n:${r.shared}">${r.shared}</td>
        <td>${markerChips(r) || "—"}</td>
      </tr>`;
  }

  /* Module handoff consumption: flash the first row matching the sent module
     (module table first, then region rows) and bring it into view, once */
  function applyModuleHit(scope) {
    if (!hitModule) return;
    const hit = [...scope.querySelectorAll("[data-mod]")].find((tr) => tr.dataset.mod === hitModule);
    if (!hit) return;
    hitModule = "";
    hit.classList.add("handoff-hit");
    hit.scrollIntoView({ block: "center" });
  }

  function appendRegionRows() {
    let tbody = deepBodyEl.querySelector("#wsv-regions tbody");
    if (!tbody) return;
    const rows = deepData?.regions || [];
    const frag = document.createElement("tbody");
    const slice = rows.slice(regionShown, regionShown + REGION_PAGE);
    frag.innerHTML = slice.map(regionRowHtml).join("");
    const trs = [...frag.children];
    // small-step row stagger, capped (Animate Everything; capped to avoid long tails)
    trs.forEach((tr, i) => tr.style.setProperty("--ri", Math.min(i, 16)));
    for (const tr of trs) tbody.appendChild(tr);
    regionShown += slice.length;
    const meta = deepBodyEl.querySelector("#wsv-regions-meta");
    if (meta) {
      meta.textContent = translate("已显示 {a} / {b} 个区域", { a: regionShown, b: rows.length });
    }
  }

  function renderRegionsTable() {
    const rows = deepData?.regions || [];
    if (!rows.length) return;
    const tbl = document.createElement("div");
    tbl.id = "wsv-regions";
    tbl.innerHTML = `
      <div class="wsv-tbl-title">${translate("按区域")}</div>
      <table class="as-table wsv-tbl">
        <thead><tr>
          <th>${translate("基址")}</th><th>${translate("大小")}</th><th>${translate("类型")}</th>
          <th>${translate("保护")}</th><th>${translate("模块")}</th><th>${translate("页")}</th>
          <th>${translate("共享")}</th><th>${translate("标记")}</th>
        </tr></thead>
        <tbody></tbody>
      </table>
      <div id="wsv-regions-meta" class="table-meta"></div>`;
    deepBodyEl.appendChild(tbl);
    regionShown = 0;
    appendRegionRows();
    const sent = document.createElement("div");
    sent.className = "wsv-sentinel";
    const io = new IntersectionObserver((entries) => {
      if (entries.some((en) => en.isIntersecting) && el.isConnected
          && deepData && regionShown < deepData.regions.length && !loadingRegion) {
        loadingRegion = true;
        appendRegionRows();
        loadingRegion = false;
      }
    }, { rootMargin: "160px" });
    io.observe(sent);
    tbl.appendChild(sent);
  }

  function renderProtect(hist) {
    const entries = Object.entries(hist || {}).slice(0, 8);
    if (!entries.length) return;
    const chips = entries.map(([k, v]) =>
      `<span class="wsv-pchip">${esc(k)} <b>${v}</b></span>`).join("");
    return `
      <div class="wsv-tbl-title">${translate("驻留页按保护属性")}</div>
      <div class="wsv-pchips">${chips}</div>`;
  }

  function renderDeep(r, cached) {
    deepData = r;
    targetName = r.name;
    picker.setTarget(targetPid, r.name);
    deepMetaEl.textContent = translate("扫描于 {t} 秒前 · {p} 页",
      { t: Math.max(0, Math.floor(Date.now() / 1000 - r.ts)), p: r.pages ?? r.totals.pages });
    deepBodyEl.innerHTML = (renderProtect(r.protect_hist) || "")
      + renderModules(r.modules);
    renderRegionsTable();
    applyModuleHit(deepBodyEl);
    scanBtn.textContent = translate("重新扫描");
    scanBtn.title = translate("丢弃缓存并重新执行深度扫描");
    scanBtn.dataset.cached = cached ? "1" : "0";
  }

  function resetDeep() {
    deepData = null;
    regionShown = 0;
    deepMetaEl.textContent = "";
    deepBodyEl.innerHTML = `
      <div class="wsv-empty">${translate("深度扫描未执行")}
        <p>${translate("点击右上角深度扫描，枚举每页扩展标志并归属到区域与模块。")}</p></div>`;
    scanBtn.textContent = translate("深度扫描");
    scanBtn.title = translate("枚举每页扩展标志并归属到区域与模块");
  }

  /* ---- Data loading ---- */
  let wrapRevealed = false;
  /* Skeleton placeholder: the quick panel paints at its near-final height
     immediately, so the real rows fading in replace a shimmer instead of
     an empty strip suddenly expanding */
  function showQuickSkeleton() {
    statsEl.innerHTML = Array.from({ length: 6 }, () =>
      `<div class="kv-row"><span class="k wsv-sk"></span><span class="v"><b class="wsv-sk wsv-sk-val"></b></span></div>`).join("");
    splitEl.innerHTML = `<div class="wsv-split-bar wsv-sk"></div>`;
    histEl.innerHTML = "";
  }
  function loadOverview(reset = true) {
    if (!targetPid) return;
    if (!wrapRevealed || reset) showQuickSkeleton();
    if (!wrapRevealed) {
      wrapEl.style.display = "";
      wrapRevealed = true;
    }
    loadingEl.style.display = "none";
    if (reset) assembleOnce(wrapEl, ":scope > *");
    apiGet(`/api/mm/wsview/overview?pid=${targetPid}`).then((o) => {
      renderOverview(o);
      appear(statsEl);
      if (!deepData) {
        apiGet(`/api/mm/wsview/status?pid=${targetPid}`).then((st) => {
          if (st.cached) {
            return apiGet(`/api/mm/wsview/scan?pid=${targetPid}`).then((r) => renderDeep(r, true));
          }
        }).catch(() => { /* cached peek is best-effort only */ });
      }
    }).catch((err) => {
      statsEl.innerHTML = "";
      splitEl.innerHTML = "";
      histEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
  }

  function loadDeep(refresh = false) {
    if (!targetPid) return;
    scanBtn.disabled = true;
    scanBtn.textContent = translate("扫描中…");
    apiGet(`/api/mm/wsview/scan?pid=${targetPid}${refresh ? "&refresh=true" : ""}`)
      .then((r) => renderDeep(r, !refresh))
      .catch((err) => {
        deepMetaEl.textContent = "";
        deepBodyEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
        scanBtn.textContent = translate("深度扫描");
      })
      .finally(() => { scanBtn.disabled = false; });
  }

  refreshBtn.addEventListener("click", () => loadOverview(true));
  scanBtn.addEventListener("click", () => loadDeep(scanBtn.dataset.cached === "1"));

  if (deepPid) {
    targetPid = deepPid;
    resetDeep();
    loadOverview();
  } else {
    resetDeep();
  }
}
