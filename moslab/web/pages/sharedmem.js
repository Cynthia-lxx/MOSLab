/* sharedmem — shared memory & mapped-file lab (MOS 3.5.4~3.5.7, live ops).
 *
 * Layout:
 * - Named section console: create (CreateFileMappingW named, pagefile-backed)
 *   → edit the user text area, optional full-page touch → per-page share
 *   evidence (QueryWorkingSetEx on the service process view) → resident peer
 *   helper child opens the same object by name and reports its identity back
 *   over the shared memory slots (the cross-process evidence). State polls at
 *   1s only while the page is visible (compute discipline).
 * - Mapped file: file-backed mapping with flush; the region carries the file
 *   name in GetMappedFileNameW (pagefile-backed sections have no mapped name).
 * - Shared modules / I&D views reuse the wsview deep-scan aggregates
 *   (explicit trigger only; the scan cache is shared, no second deep pass).
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { installInspector } from "../inspector.js";
import { createProcPicker } from "../procPicker.js";
import { claim } from "../handoff.js";
import { assembleOnce } from "../motion.js";
import "../vendor/components/ui-spinner/ui-spinner.js";

const POLL_MS = 1000;
const SEC_KEY = "smm-section";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function mb(bytes) {
  return (bytes / 1048576).toFixed(1);
}

function hhmmss(ts) {
  const d = new Date(ts * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function modBase(path) {
  return String(path || "").split(/[\\/]/).pop();
}

export async function mount(el) {
  // Handoff claim: process objects preselect the pickers; module objects preselect
  // the pid and flash the matching row once the compare / I&D tables render
  const handed = claim("sharedmem");
  const deepPid = ((handed?.type === "process" || handed?.type === "module") && handed.payload?.pid)
    || Number(query().get("pid") || 0) || null;
  let hitModule = handed?.type === "module" ? String(handed.payload?.name || "") : "";

  installInspector();

  /* ---- Page skeleton ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("共享与映射")}<span class="page-hint" title="${esc(translate("命名共享段与本进程实操、对端子进程经共享内存回传身份，深度扫描类视图复用工作集检视的聚合缓存。"))}">?</span></h1>
      <div class="page-head-actions">
        <button id="smm-refresh" type="button" class="as-btn" data-tip="${translate("重新加载当前状态")}">${translate("刷新")}</button>
      </div>
    </div>
    <div class="wlb-wrap" style="display:none">

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("命名共享段")}</h3>
          <span class="table-meta">${translate("页文件后备，跨进程按名互通")}</span>
        </div>
        <div id="smm-sec-new" class="smm-row">
          <input id="smm-name" type="text" maxlength="80" value="MOSLab_SM_lab" spellcheck="false">
          <label class="smm-num"><i>${translate("页数")}</i>
            <select id="smm-pages">
              <option value="4">4</option>
              <option value="16" selected>16</option>
              <option value="64">64</option>
            </select>
          </label>
          <button id="smm-create" type="button" class="as-btn" data-tip="${translate("按段名与页数创建共享段并映射到本进程")}">${translate("创建映射")}</button>
        </div>
        <div id="smm-sec-body" hidden>
          <div id="smm-sec-chips" class="kv-table"></div>
          <textarea id="smm-text" class="smm-text" rows="3" spellcheck="false"></textarea>
          <div class="wlb-actions">
            <button id="smm-write" type="button" class="as-btn" data-tip="${translate("把文本写入段视图")}">${translate("写入")}</button>
            <button id="smm-write-touch" type="button" class="as-btn" data-tip="${translate("写入并触碰每个数据页，让共享证据覆盖整段")}">${translate("写入并触碰")}</button>
            <button id="smm-peer" type="button" class="as-btn" data-tip="${translate("启动对端子进程")}">${translate("启动对端")}</button>
            <button id="smm-close" type="button" class="as-btn" data-tip="${translate("解除映射并关闭本进程的段句柄")}">${translate("关闭映射")}</button>
          </div>
          <div class="wsv-hist-head">${translate("页共享证据")}</div>
          <div id="smm-pagemap" class="smm-pagemap"></div>
          <div id="smm-ev" class="kv-table smm-ev"></div>
          <div class="wsv-hist-head">${translate("对端进程")}</div>
          <div id="smm-peer-chips" class="kv-table"></div>
        </div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("文件映射")}</h3>
          <span class="table-meta">${translate("文件后备，区域携带映射名")}</span>
        </div>
        <div id="smm-file-new" class="smm-row">
          <input id="smm-file" type="text" value="sample.bin" spellcheck="false">
          <button id="smm-file-map" type="button" class="as-btn" data-tip="${translate("把文件映射为共享视图")}">${translate("映射文件")}</button>
        </div>
        <div id="smm-file-body" hidden>
          <div id="smm-file-chips" class="kv-table"></div>
          <textarea id="smm-file-text" class="smm-text" rows="3" spellcheck="false"></textarea>
          <div class="wlb-actions">
            <button id="smm-file-write" type="button" class="as-btn risk-high" data-tip="${translate("写入视图并 FlushViewOfFile 落盘")}">${translate("写入刷盘")}</button>
            <button id="smm-file-close" type="button" class="as-btn" data-tip="${translate("解除文件映射")}">${translate("解除映射")}</button>
          </div>
        </div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("共享模块对比")}</h3>
          <span class="table-meta">${translate("同一模块在多进程的共享页归属")}</span>
        </div>
        <div class="smm-row">
          <div id="smm-cmp-picker"></div>
          <button id="smm-cmp-add" type="button" class="as-btn" data-tip="${translate("把选中的进程加入对比集合")}">${translate("加入对比")}</button>
          <button id="smm-cmp-run" type="button" class="as-btn" data-tip="${translate("复用工作集检视的深度扫描缓存，勾选后强制重扫")}">${translate("扫描对比")}</button>
          <label class="smm-num"><input id="smm-cmp-refresh" type="checkbox"><i>${translate("强制重扫")}</i></label>
        </div>
        <div id="smm-cmp-pids" class="wsv-pchips"></div>
        <div id="smm-cmp-note" class="table-meta" hidden></div>
        <div id="smm-cmp-out"></div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head">
          <h3>${translate("分离的指令与数据空间")}</h3>
          <span class="table-meta">${translate("映像模块的执行页与数据页归属")}</span>
        </div>
        <div class="smm-row">
          <div id="smm-idd-picker"></div>
          <button id="smm-idd-run" type="button" class="as-btn" data-tip="${translate("复用工作集检视的深度扫描缓存并按保护属性归类")}">${translate("深度扫描")}</button>
        </div>
        <div id="smm-idd-out"></div>
      </section>

      <section class="panel wlb-sec">
        <div class="wlb-sec-head"><h3>${translate("操作日志")}</h3></div>
        <div id="smm-log" class="wlb-log"></div>
      </section>
    </div>
    <div id="smm-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;

  const wrapEl = el.querySelector(".wlb-wrap");
  const logEl = el.querySelector("#smm-log");

  /* ---- shared plumbing ---- */
  const logs = [];
  function pushLog(text) {
    logs.unshift({ ts: Date.now(), text });
    if (logs.length > 40) logs.pop();
    logEl.innerHTML = logs.map((r) =>
      `<div class="wlb-log-row"><span class="mono">${hhmmss(r.ts / 1000)}</span>${esc(r.text)}</div>`).join("");
  }

  function statRow(label, key) {
    /* Standing user rule: multi-field data renders as a key-value table. */
    return `<div class="kv-row"><span class="k">${esc(translate(label))}</span><span class="v"><b data-k="${key}"></b></span></div>`;
  }

  function setRows(hostEl, pairs) {
    /* pairs: [label, key, display, inspectType?, inspectRawValue?] — inspect
       payload defaults to the displayed text, raw overrides it (e.g. bytes) */
    hostEl.innerHTML = pairs.map(([label, key, val, insp, raw]) => {
      const payload = raw ?? val;
      const attr = insp && payload != null && payload !== "-"
        ? ` data-inspect="${insp}:${esc(payload)}"` : "";
      return `<div class="kv-row"><span class="k">${esc(translate(label))}</span><span class="v"${attr}><b data-k="${key}">${esc(val ?? "-")}</b></span></div>`;
    }).join("");
  }

  async function safe(path, fn) {
    try {
      return await fn();
    } catch (e) {
      pushLog(`${path.split("/").pop()} ${translate("失败")}, ${e.message}`);
      return null;
    }
  }

  /* Module handoff consumption: flash the first row matching the sent module and
     bring it into view (once per delivered object) */
  function applyModuleHit(scope) {
    if (!hitModule) return;
    const hit = [...scope.querySelectorAll("[data-mod]")].find((tr) => tr.dataset.mod === hitModule);
    if (!hit) return;
    hitModule = "";
    hit.classList.add("handoff-hit");
    hit.scrollIntoView({ block: "center" });
  }

  /* ---- section 1: named shared section ---- */
  const nameIn = el.querySelector("#smm-name");
  const pagesIn = el.querySelector("#smm-pages");
  const createBtn = el.querySelector("#smm-create");
  const secBody = el.querySelector("#smm-sec-body");
  const secNew = el.querySelector("#smm-sec-new");
  const secChips = el.querySelector("#smm-sec-chips");
  const textEl = el.querySelector("#smm-text");
  const pagemapEl = el.querySelector("#smm-pagemap");
  const evEl = el.querySelector("#smm-ev");
  const peerChips = el.querySelector("#smm-peer-chips");
  const peerBtn = el.querySelector("#smm-peer");
  const closeBtn = el.querySelector("#smm-close");

  let secName = localStorage.getItem(SEC_KEY) || null;

  function renderSecInfo(info) {
    setRows(secChips, [
      ["视图基址", "base", info.base, "a"],
      ["容量", "size", `${mb(info.size)} MB`, "s", info.size],
      ["页数", "pages", info.size_pages, "n"],
      ["属主进程", "pid", info.pid, "n"],
    ]);
    const flags = new Map(info.pages.map((p) => [p.pg, p]));
    const maxShow = Math.min(info.size_pages, 64);
    const chips = [];
    for (let i = 0; i < maxShow; i++) {
      const p = flags.get(i);
      const cls = !p ? "dim" : (p.valid && p.share > 1 ? "sh" : (p.valid ? "ok" : "dim"));
      chips.push(`<span class="smm-pg ${cls}" title="${p ? `share ${p.share}${p.shared ? ", shared" : ""}` : "untouched"}">${i}</span>`);
    }
    pagemapEl.innerHTML = chips.join("") +
      (info.size_pages > maxShow ? `<span class="smm-pg dim">+${info.size_pages - maxShow}</span>` : "");
    setRows(evEl, [
      ["触碰页", "touched", info.pages_touched, "n"],
      ["有效页", "valid", info.pages_valid, "n"],
      ["共享页", "shared", info.pages_shared, "n"],
      ["最大共享计数", "maxshare", info.max_share, "n"],
    ]);
    textEl.value = info.text ?? "";
    renderPeer(info.peer);
  }

  let peerBeat = null;
  let peerAlive = false;
  function renderPeer(peer) {
    if (!peer) { peerChips.innerHTML = ""; return; }
    peerAlive = peer.alive;
    peerBtn.textContent = peerAlive ? translate("停止对端") : translate("启动对端");
    peerBtn.classList.toggle("risk-high", peerAlive);
    peerBtn.dataset.tip = peerAlive ? translate("终止对端进程") : translate("启动对端子进程");
    setRows(peerChips, [
      ["对端 PID", "ppid", peer.pid ?? "-", peer.pid != null ? "n" : ""],
      ["心跳", "beat", peer.beat ?? "-", peer.beat != null ? "n" : ""],
      ["状态", "state", peerAlive ? translate("存活") : (peer.error ? translate("已退出") : translate("未启动"))],
      ["对端有效页", "pvalid", peer.wsex_valid ?? "-", peer.wsex_valid != null ? "n" : ""],
      ["对端共享计数", "pshare", peer.wsex_share ?? "-", peer.wsex_share != null ? "n" : ""],
    ]);
    if (peer.beat && peerBeat && peer.beat !== peerBeat) {
      const b = peerChips.querySelector('[data-k="beat"]');
      if (b) { b.classList.remove("wlb-changed"); void b.offsetWidth; b.classList.add("wlb-changed"); }
    }
    peerBeat = peer.beat;
    if (peer.error) pushLog(`${translate("对端已退出")}, ${peer.error}`);
  }

  async function showSection(name, { fresh = false } = {}) {
    const info = await safe(`/section/state?name=${encodeURIComponent(name)}`,
      () => apiGet("/api/mm/sharedmem/section/state", { name }));
    if (!info) {
      if (name === secName) { secName = null; localStorage.removeItem(SEC_KEY); }
      secBody.hidden = true;
      secNew.style.display = "";
      return;
    }
    secName = name;
    localStorage.setItem(SEC_KEY, name);
    secBody.hidden = false;
    secNew.style.display = "none";
    renderSecInfo(info);
    if (fresh) assembleOnce(secBody, ":scope > *");
  }

  createBtn.addEventListener("click", async () => {
    createBtn.disabled = true;
    const r = await safe("section/create",
      () => apiPost("/api/mm/sharedmem/section/create", { name: nameIn.value.trim(), size_pages: Number(pagesIn.value) }));
    createBtn.disabled = false;
    if (r) {
      pushLog(`${translate("已创建映射")} ${r.name}, ${r.size_pages} ${translate("页")}`);
      await showSection(r.name, { fresh: true });
    }
  });

  el.querySelector("#smm-write").addEventListener("click", () => writeSection(false));
  el.querySelector("#smm-write-touch").addEventListener("click", () => writeSection(true));
  async function writeSection(touch) {
    if (!secName) return;
    const r = await safe("section/write",
      () => apiPost("/api/mm/sharedmem/section/write", { name: secName, text: textEl.value, touch }));
    if (r) {
      pushLog(touch ? `${translate("已写入并触碰")} ${r.name}, ${r.written} B`
                    : `${translate("已写入")} ${r.name}, ${r.written} B`);
      await showSection(secName);
    }
  }

  peerBtn.addEventListener("click", async () => {
    if (!secName) return;
    const action = peerAlive ? "peer/stop" : "peer/start";
    const r = await safe(action, () => apiPost(`/api/mm/sharedmem/${action}`, { name: secName }));
    if (r) {
      pushLog(action.endsWith("stop") ? translate("对端已停止") : translate("对端已启动"));
      await showSection(secName);
    }
  });

  closeBtn.addEventListener("click", async () => {
    if (!secName) return;
    const r = await safe("section/close", () => apiPost("/api/mm/sharedmem/section/close", { name: secName }));
    if (r) {
      pushLog(`${translate("已关闭映射")} ${r.name}`);
      secName = null;
      localStorage.removeItem(SEC_KEY);
      secBody.hidden = true;
      secNew.style.display = "";
    }
  });

  /* ---- section 2: mapped file ---- */
  const fileIn = el.querySelector("#smm-file");
  const fileBody = el.querySelector("#smm-file-body");
  const fileNew = el.querySelector("#smm-file-new");
  const fileChips = el.querySelector("#smm-file-chips");
  const fileText = el.querySelector("#smm-file-text");

  function renderFile(info) {
    setRows(fileChips, [
      ["路径", "path", info.path, "p"],
      ["大小", "size", mb(info.size) + " MB", "s", info.size],
      ["视图基址", "base", info.base, "a"],
      ["映射名", "mname", info.mapped_name || translate("无"), info.mapped_name ? "b" : ""],
    ]);
    fileText.value = info.text ?? "";
  }

  el.querySelector("#smm-file-map").addEventListener("click", async () => {
    const btn = el.querySelector("#smm-file-map");
    btn.disabled = true;
    const r = await safe("file/map",
      () => apiPost("/api/mm/sharedmem/file/map", { path: fileIn.value.trim() || "sample.bin", size_mb: 1 }));
    btn.disabled = false;
    if (r) {
      pushLog(`${translate("已映射")} ${r.path}`);
      renderFile(r);
      fileBody.hidden = false;
      fileNew.style.display = "none";
      assembleOnce(fileBody, ":scope > *");
    }
  });

  el.querySelector("#smm-file-write").addEventListener("click", async () => {
    const r = await safe("file/write", () => apiPost("/api/mm/sharedmem/file/write", { text: fileText.value }));
    if (r) {
      pushLog(`${translate("已刷盘")} ${r.path}`);
      renderFile(r);
    }
  });

  el.querySelector("#smm-file-close").addEventListener("click", async () => {
    const r = await safe("file/close", () => apiPost("/api/mm/sharedmem/file/close"));
    if (r) {
      pushLog(`${translate("已解除映射")} ${r.path}`);
      fileBody.hidden = true;
      fileNew.style.display = "";
    }
  });

  /* ---- section 3: shared module comparison ---- */
  const cmpPicker = createProcPicker({
    host: el.querySelector("#smm-cmp-picker"),
    defaultPid: deepPid,
    onPick: () => {},
    onLoaded: () => {},
  });
  const cmpPids = new Set();
  const cmpPidsEl = el.querySelector("#smm-cmp-pids");
  const cmpNote = el.querySelector("#smm-cmp-note");
  const cmpOut = el.querySelector("#smm-cmp-out");

  function renderCmpPids() {
    cmpPidsEl.innerHTML = [...cmpPids].map((p) =>
      `<span class="wsv-pchip">${p === "self" ? translate("本进程") : `pid ${esc(p)}`}</span>`).join("");
  }

  el.querySelector("#smm-cmp-add").addEventListener("click", () => {
    const t = cmpPicker.getTarget();
    if (t?.pid) {
      cmpPids.add(t.pid);
      renderCmpPids();
      pushLog(`${translate("已加入对比")} pid ${t.pid}`);
    }
  });

  function cmpRowHtml(row, pidsHeader) {
    const pid0 = pidsHeader.find((p) => row.procs[p]) ?? "";
    const sendAttr = esc(JSON.stringify({ type: "module", payload: { pid: pid0, name: modBase(row.module) } }));
    const cells = pidsHeader.map((pid) => {
      const v = row.procs[pid];
      return `<td class="mono">${v ? `${pid}, <span data-inspect="n:${v.shared}">${v.shared}</span> / <span data-inspect="n:${v.pages}">${v.pages}</span>` : "-"}</td>`;
    }).join("");
    const total = Object.values(row.procs).reduce((a, v) => a + v.shared, 0);
    return `<tr data-handoff="${sendAttr}" data-mod="${esc(modBase(row.module))}"><td><span data-inspect="p:${esc(row.module)}">${esc(row.module)}</span></td><td class="mono"><b data-inspect="n:${total}">${total}</b></td>${cells}<td class="handoff-td"><button type="button" class="handoff-btn inline" data-send="${sendAttr}"
            data-tip="${translate("发送到其他功能")}">⇒</button></td></tr>`;
  }

  el.querySelector("#smm-cmp-run").addEventListener("click", async () => {
    const pids = [...cmpPids];
    if (!pids.length) {
      cmpNote.hidden = false;
      cmpNote.textContent = translate("先加入至少一个对比进程");
      return;
    }
    const btn = el.querySelector("#smm-cmp-run");
    btn.disabled = true;
    const r = await safe("modules/compare",
      () => apiGet("/api/mm/sharedmem/modules/compare", { pids: pids.join(","), refresh: el.querySelector("#smm-cmp-refresh").checked }));
    btn.disabled = false;
    if (!r) return;
    const bad = r.scans.filter((s) => !s.ok);
    cmpNote.hidden = !bad.length;
    cmpNote.textContent = bad.map((s) => `pid ${s.pid} ${esc(s.message || "")}`).join(", ");
    if (!r.modules.length) {
      cmpOut.innerHTML = `<div class="wsv-empty">${translate("无模块级共享页数据")}</div>`;
      return;
    }
    const pidsHeader = [...new Set(r.modules.flatMap((m) => Object.keys(m.procs)))];
    cmpOut.innerHTML = `
      <table class="as-table wsv-tbl">
        <thead><tr>
          <th>${translate("模块")}</th><th>${translate("合计共享")}</th>
          ${pidsHeader.map((p) => `<th>pid ${esc(p)}</th>`).join("")}
          <th></th>
        </tr></thead>
        <tbody>${r.modules.map((m) => cmpRowHtml(m, pidsHeader)).join("")}</tbody>
      </table>
      <div class="wsv-split-legend">${translate("单元格为 共享页数 / 模块总驻留页")}</div>`;
    applyModuleHit(cmpOut);
    pushLog(`${translate("对比完成")} ${r.modules.length} ${translate("模块")}`);
  });

  /* ---- section 4: I&D separation ---- */
  const iddPicker = createProcPicker({
    host: el.querySelector("#smm-idd-picker"),
    defaultPid: deepPid,
    onPick: () => {},
    onLoaded: () => {},
  });
  const iddOut = el.querySelector("#smm-idd-out");

  el.querySelector("#smm-idd-run").addEventListener("click", async () => {
    const t = iddPicker.getTarget();
    if (!t?.pid) return;
    const btn = el.querySelector("#smm-idd-run");
    btn.disabled = true;
    btn.textContent = translate("扫描中…");
    const r = await safe("idd",
      () => apiGet("/api/mm/sharedmem/idd", { pid: t.pid, refresh: false }));
    btn.disabled = false;
    btn.textContent = translate("深度扫描");
    if (!r) return;
    const tot = r.totals;
    iddOut.innerHTML = `
      <div class="kv-table">
        ${statRow("执行页", "e")}${statRow("只读页", "ro")}${statRow("可写页", "rw")}
        ${statRow("共享页", "sh")}${statRow("私有页", "pv")}
      </div>
      <table class="as-table wsv-tbl">
        <thead><tr>
          <th>${translate("模块")}</th><th>${translate("执行页")}</th><th>${translate("只读页")}</th>
          <th>${translate("可写页")}</th><th>${translate("共享页")}</th><th>${translate("私有页")}</th>
          <th></th>
        </tr></thead>
        <tbody>${r.modules.map((m) => {
          const sendAttr = esc(JSON.stringify({ type: "module", payload: { pid: r.pid, name: m.name, path: m.path } }));
          return `<tr data-handoff="${sendAttr}" data-mod="${esc(m.name)}"><td title="${esc(m.path)}"><span data-inspect="p:${esc(m.path || m.name)}">${esc(m.name)}</span></td>
           <td class="mono"><b data-inspect="n:${m.exec}">${m.exec}</b></td><td class="mono" data-inspect="n:${m.readonly}">${m.readonly}</td>
           <td class="mono" data-inspect="n:${m.readwrite}">${m.readwrite}</td><td class="mono" data-inspect="n:${m.shared}">${m.shared}</td><td class="mono" data-inspect="n:${m.private}">${m.private}</td>
           <td class="handoff-td"><button type="button" class="handoff-btn inline" data-send="${sendAttr}"
                   data-tip="${translate("发送到其他功能")}">⇒</button></td></tr>`;
        }).join("")}</tbody>
      </table>`;
    const set = (k, v) => {
      const b = iddOut.querySelector(`[data-k="${k}"]`);
      if (b) { b.textContent = v; b.dataset.inspect = `n:${v}`; }
    };
    set("e", tot.exec); set("ro", tot.readonly); set("rw", tot.readwrite);
    set("sh", tot.shared); set("pv", tot.private);
    applyModuleHit(iddOut);
    pushLog(`${translate("I&D 扫描完成")} pid ${r.pid}, ${r.modules.length} ${translate("模块")}`);
  });

  /* ---- poll: 1s section state while visible; interval self-cleans when swapped out ---- */
  el.querySelector("#smm-refresh").addEventListener("click", async () => {
    if (secName) await showSection(secName);
    pushLog(translate("已刷新"));
  });

  let timer = setInterval(() => {
    if (!el.isConnected) { clearInterval(timer); timer = null; return; }
    if (document.visibilityState !== "visible" || !secName) return;
    showSection(secName);
  }, POLL_MS);

  /* ---- mount ---- */
  wrapEl.style.display = "";
  el.querySelector("#smm-loading").style.display = "none";
  assembleOnce(wrapEl, ":scope > .wlb-sec");
  renderCmpPids();
  if (secName) await showSection(secName);
  pushLog(translate("页面就绪"));
}
