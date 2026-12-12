/* fileattr — file dossier (MOS 4.1 files + structure dissection, live).
 *
 * Sections (exclusive accordion, collapsed sections don't fetch):
 * - Overview: the aggregate metadata card (GetFileAttributesExW + a
 *   BACKUP_SEMANTICS handle for volume serial / file index / link count),
 *   NTFS named streams, hard-link paths, reparse point.
 * - MFT record dissection (admin-gated): the real 1 KiB record via
 *   FSCTL_GET_NTFS_FILE_RECORD — FILE header with fixup verification and the
 *   attribute chain incl. the $DATA run list. Restricted environments show
 *   the file index plus a one-line neutral note (details in the tooltip).
 * - Lab: share-mode conflict (held handle + probe opens), LockFileEx region
 *   lock with read probes, seek-write / truncate / read-back byte view.
 * All write ops go through an armed two-step confirm (the user picks any
 * directory; the confirm intercepts). i18n literals per the usual discipline.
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

function hex(n, w = 8) {
  return "0x" + BigInt(n).toString(16).toUpperCase().padStart(w, "0");
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MiB`;
  return `${(n / 1073741824).toFixed(2)} GiB`;
}

function kvTable(rows) {
  /* Multi-field data renders as a key-value table, never as loose inline
     chips (a standing user rule: tabulate or visualize, no card soup).
     Optional 5th slot = data-inspect payload (quick-inspector pop). */
  return `<div class="fa-kv">` + rows.map(([k, v, tip = "", mono = false, inspect = ""]) =>
    `<div class="fa-kv-row"${tip ? ` title="${esc(tip)}"` : ""}><span class="k">${esc(k)}</span><span class="v${mono ? " mono" : ""}"${inspect ? ` data-inspect="${esc(inspect)}"` : ""}>${esc(v)}</span></div>`
  ).join("") + `</div>`;
}

function shortTime(iso) {
  return iso ? iso.replace("T", " ").replace(/\.\d+$/, "") : "—";
}

/* Quick-inspector payload for a server ISO timestamp ("" when absent) */
function tInspect(iso) {
  return iso ? `t:${iso}` : "";
}

/* Two-step armed confirm for mutating ops: first click arms (amber), the
 * second click within the window executes; the arm decays by itself. */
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

const SHARE_OPTS = [
  ["none", "无共享"], ["r", "共享读"], ["rw", "共享读写"], ["rwd", "共享读写删除"],
];

const errKindText = {
  not_found: "路径不存在", access_denied: "拒绝访问", sharing_violation: "共享冲突（错误 32）",
  lock_violation: "锁冲突（错误 33）", open_failed: "打开失败", seek_failed: "定位失败",
  read_failed: "读取失败", write_failed: "写入失败", lock_failed: "加锁失败",
  unlock_failed: "解锁失败", no_held_handle: "先占用一个句柄", query_failed: "查询失败",
  parse_error: "解析失败", not_supported: "此卷无命名流数据", links_unavailable: "链接枚举不可用",
  too_large: "超出大小上限", invalid_path: "路径无效",
  dialog_busy: "已有对话框在打开", dialog_unavailable: "对话框不可用",
};

function kindText(kind) {
  return translate(errKindText[kind] || kind);
}

function errText(e) {
  return e?.code ? translate(errKindText[e.code] || e.message) : String(e?.message || e);
}

export async function mount(el) {
  const handed = claim("fileattr");
  const handedPath = handed?.type === "path" ? String(handed.payload?.path || "") : "";

  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("文件档案")}<span class="page-hint" title="${esc(translate("全部为本机真实调用；改动文件的实验需二次确认；管理员权限相关功能受限时只给一行中性提示。"))}">?</span></h1>
      <p>${translate("一个检视文件元数据、流、链接与磁盘结构的界面。")}</p>
    </div>
    <div class="fa-wrap">
      <div class="fa-row">
        <input id="fa-path" class="mono" type="text" spellcheck="false"
               placeholder="${translate("输入本机任意路径")}"
               title="${translate("文件或目录的完整路径；目录同样支持")}">
        <button id="fa-pick" type="button" class="as-btn" data-tip="${esc(translate("弹出系统文件选择对话框，选中路径自动填入并查档"))}">${translate("选择")}</button>
        <button id="fa-pickdir" type="button" class="as-btn" data-tip="${esc(translate("弹出系统目录选择对话框，选中路径自动填入并查档"))}">${translate("目录")}</button>
        <button id="fa-go" type="button" class="as-btn" data-tip="${translate("聚合本页全部元数据")}">${translate("查档")}</button>
        <button id="fa-send" type="button" class="as-btn" data-tip="${translate("把当前路径发送到目录与路径等其他页面")}">${translate("发送")}</button>
        <span id="fa-err" class="vmp-err"></span>
      </div>
      <div id="fa-empty" class="panel placeholder-panel">
        <span class="ph-ico">${icon("file-info")}</span>
        <span>${translate("查一个路径后，这里显示档案卡、MFT 剖析与实验区。")}</span>
      </div>
      <div id="fa-cards" style="display:none">
        <section class="sync-sec open" id="fa-sec-ov">
          <div class="sync-sec-head" data-sec="ov">
            <span class="sync-chevron"></span>
            <h2>${translate("概览")}</h2>
            <span class="sync-sec-hint">${translate("属性、时间、索引与链接")}</span>
            <span class="sync-scan-meta mono" id="fa-ov-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div id="fa-ov"></div>
            <div class="fa-sub"><h4>${translate("命名流")}</h4><div id="fa-streams" class="fa-table"></div></div>
            <div class="fa-sub"><h4>${translate("硬链接路径")}</h4><div id="fa-links" class="fa-table"></div></div>
            <div class="fa-sub"><h4>${translate("reparse 点")}</h4><div id="fa-reparse"></div></div>
          </div></div>
        </section>
        <section class="sync-sec" id="fa-sec-mft">
          <div class="sync-sec-head" data-sec="mft">
            <span class="sync-chevron"></span>
            <h2>${translate("MFT 记录剖析")}</h2>
            <span class="sync-sec-hint">${translate("FILE 头、修复数组与属性链")}</span>
            <span class="sync-scan-meta mono" id="fa-mft-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div id="fa-mft"></div>
          </div></div>
        </section>
        <section class="sync-sec" id="fa-sec-exp">
          <div class="sync-sec-head" data-sec="exp">
            <span class="sync-chevron"></span>
            <h2>${translate("实验区")}</h2>
            <span class="sync-sec-hint">${translate("共享冲突、区域锁与字节写入")}</span>
            <span class="sync-scan-meta mono" id="fa-exp-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="fa-sub">
              <h4>${translate("共享模式冲突")}</h4>
              <div class="ipc-controls">
                <select id="fa-share" class="ipc-speed" title="${translate("探测与占用的共享模式")}">
                  ${SHARE_OPTS.map(([v, l]) => `<option value="${v}">${translate(l)}</option>`).join("")}
                </select>
                <button id="fa-hold" type="button" class="as-btn" data-tip="${translate("长持一个句柄作为占用方，另一把句柄的打开结果取决于共享模式")}">${translate("占用句柄")}</button>
                <button id="fa-release" type="button" class="as-btn" data-tip="${translate("关闭占用的句柄")}">${translate("释放")}</button>
                <button id="fa-probe" type="button" class="as-btn" data-tip="${translate("立即打开一次再关闭，错误码即结果")}">${translate("探测打开")}</button>
              </div>
            </div>
            <div class="fa-sub">
              <h4>${translate("区域锁")}</h4>
              <div class="ipc-controls">
                <span class="ipc-strat-label">${translate("偏移")}</span>
                <input id="fa-lk-off" class="mono ipc-term" type="number" value="0" min="0" title="${translate("锁区域起始字节")}">
                <span class="ipc-strat-label">${translate("长度")}</span>
                <input id="fa-lk-len" class="mono ipc-term" type="number" value="16" min="1" title="${translate("锁区域字节数")}">
                <button id="fa-lock" type="button" class="as-btn risk-mid" data-tip="${translate("LockFileEx 独占立即失败式区域锁，锁住的区域对其他句柄不可读写")}">${translate("加锁")}</button>
                <button id="fa-unlock" type="button" class="as-btn" data-tip="${translate("解除同参数的区域锁")}">${translate("解锁")}</button>
                <button id="fa-tryread" type="button" class="as-btn" data-tip="${translate("第二把独立句柄读该区域，锁上的区域返回错误 33")}">${translate("读探测")}</button>
              </div>
            </div>
            <div class="fa-sub">
              <h4>${translate("内容写入")}</h4>
              <div class="ipc-controls">
                <span class="ipc-strat-label">${translate("偏移")}</span>
                <input id="fa-w-off" class="mono ipc-term" type="number" value="0" min="0" title="${translate("写入起始字节")}">
                <span class="ipc-strat-label">${translate("内容")}</span>
                <input id="fa-w-data" class="mono ipc-term" type="text" spellcheck="false" title="${translate("按 UTF-8 字节写入")}">
                <label class="fa-check" title="${translate("截断把文件收缩到写入结束点")}">
                  <input type="checkbox" id="fa-w-trunc">${translate("截断到写入点")}
                </label>
                <button id="fa-write" type="button" class="as-btn risk-high" data-tip="${translate("改动目标文件，二次确认后执行")}">${translate("写入")}</button>
                <button id="fa-readwin" type="button" class="as-btn" data-tip="${translate("读取当前路径头部字节窗口")}">${translate("读取窗口")}</button>
              </div>
            </div>
            <div id="fa-hex" class="fa-hexdump mono" hidden></div>
            <div id="fa-log" class="fa-log"></div>
          </div></div>
        </section>
      </div>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const pathInput = $("fa-path");
  const errEl = $("fa-err");
  let curPath = "";
  let mftLoaded = false;

  /* ---- exclusive accordion (collapsed sections stop fetching) ---- */
  const sections = { ov: $("fa-sec-ov"), mft: $("fa-sec-mft"), exp: $("fa-sec-exp") };
  function setSection(name, open) {
    for (const [key, sec] of Object.entries(sections)) {
      const target = key === name ? open : false;
      const wasOpen = sec.classList.contains("open");
      sec.classList.toggle("open", target);
      if (target && !wasOpen && key === "mft" && !mftLoaded) loadMft();
    }
  }
  for (const sec of Object.values(sections)) {
    sec.querySelector(".sync-sec-head").addEventListener("click", () => {
      const open = !sec.classList.contains("open");
      setSection(sec.id === sections.ov.id ? "ov" : sec.id === sections.mft.id ? "mft" : "exp", open);
    });
  }

  /* ---- log ---- */
  const logEl = $("fa-log");
  function log(text, cls = "") {
    const line = document.createElement("div");
    line.className = `fa-log-line ${cls}`;
    const ts = new Date().toTimeString().slice(0, 8);
    line.textContent = `[${ts}] ${text}`;
    logEl.prepend(line);
    while (logEl.children.length > 8) logEl.lastChild.remove();
  }

  /* ---- overview ---- */
  async function query(path) {
    errEl.textContent = "";
    if (!path) return;
    let meta;
    try {
      meta = await apiGet("/api/fs/meta", { path });
    } catch (e) {
      errEl.textContent = errText(e);
      return;
    }
    curPath = meta.path;
    pathInput.value = curPath;
    // the Send button carries the live path (handoff targets read it per click)
    $("fa-send").dataset.send = JSON.stringify({ type: "path", payload: { path: curPath } });
    $("fa-empty").style.display = "none";
    $("fa-cards").style.display = "";
    mftLoaded = false;
    $("fa-mft").innerHTML = "";
    $("fa-mft-meta").textContent = "";

    const flags = (meta.attributes?.flags || []).join(", ") || "—";
    const isDir = (meta.attributes?.flags || []).includes("directory");
    const reparse = meta.reparse;
    $("fa-ov").innerHTML = kvTable([
      [translate("规范路径"), meta.final_path || meta.path, translate("GetFinalPathNameByHandle 的规范形式"), true,
        `p:${meta.final_path || meta.path}`],
      [translate("类型"), meta.type ? meta.type.name : "—", translate("GetFileType 的分类")],
      [translate("大小"), isDir ? "—" : fmtBytes(meta.size), "", !isDir, !isDir ? `s:${meta.size}` : ""],
      [translate("创建时间"), shortTime(meta.times?.creation), "", false, tInspect(meta.times?.creation)],
      [translate("访问时间"), shortTime(meta.times?.last_access), "", false, tInspect(meta.times?.last_access)],
      [translate("修改时间"), shortTime(meta.times?.last_write), "", false, tInspect(meta.times?.last_write)],
      [translate("属性"), `${meta.attributes?.raw}（${flags}）`, "", true, `n:${meta.attributes?.raw}`],
      [translate("卷序列号"), meta.volume_serial || "—", translate("来自 GetFileInformationByHandle"), true,
        meta.volume_serial ? `n:${meta.volume_serial}` : ""],
      [translate("文件索引"), meta.file_index !== undefined ? hex(meta.file_index, 14) : "—",
        translate("低 48 位即 MFT 记录号，NTFS 的 i-node 对应物"), true,
        meta.file_index !== undefined ? `n:${meta.file_index}` : ""],
      [translate("链接数"), meta.link_count !== undefined ? String(meta.link_count) : "—",
        translate("指向同一文件的硬链接计数"), false,
        meta.link_count !== undefined ? `n:${meta.link_count}` : ""],
      ...(meta.handle_error
        ? [[translate("句柄"), `${translate("受限")}（win32 ${meta.handle_error.win32}）`,
          translate("文件被独占打开，索引与链接数不可得")]]
        : []),
      ...(reparse && reparse.is_reparse
        ? [[translate("reparse"), `${reparse.kind} → ${reparse.substitute || ""}`]]
        : []),
    ]);
    $("fa-ov-meta").textContent = `${translate("链接数")} ${meta.link_count ?? "—"}`;

    /* streams + links (parallel; each may be unavailable, neutral line) */
    $("fa-streams").innerHTML = `<span class="fa-dim">…</span>`;
    $("fa-links").innerHTML = `<span class="fa-dim">…</span>`;
    $("fa-reparse").innerHTML = "";
    apiGet("/api/fs/streams", { path: curPath }).then((r) => {
      $("fa-streams").innerHTML = r.streams.length
        ? r.streams.map((s) => `<div class="fa-row-line mono"><b>${esc(s.name)}</b><span data-inspect="s:${s.size}">${fmtBytes(s.size)}</span></div>`).join("")
        : `<span class="fa-dim">${translate("无命名流")}</span>`;
    }).catch((e) => { $("fa-streams").innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`; });
    apiGet("/api/fs/links", { path: curPath }).then((r) => {
      $("fa-links").innerHTML = r.paths.length
        ? r.paths.map((p) => `<div class="fa-row-line mono"><span data-inspect="p:${esc(p)}">${esc(p)}</span></div>`).join("")
        : `<span class="fa-dim">${translate("无")}</span>`;
    }).catch((e) => { $("fa-links").innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`; });
    apiGet("/api/fs/reparse", { path: curPath }).then((r) => {
      if (r && r.is_reparse === false) {
        $("fa-reparse").innerHTML = `<span class="fa-dim">${translate("非 reparse 点")}</span>`;
        return;
      }
      if (!r || !r.tag) return;
      const famText = { cloud: "云文件", name_surrogate: "名字代理", regular: "常规" };
      $("fa-reparse").innerHTML = kvTable([
        ["Tag", r.tag, "", true],
        ...(r.tag_name ? [[translate("含义"), r.tag_name, translate("reparse 标签的已知名称")]] : []),
        [translate("形态"), r.kind || "—"],
        [translate("家族"), r.family ? translate(famText[r.family] || r.family) : "—",
          translate("tag 的名字代理位与云家族判定")],
        [translate("替换名"), r.substitute || "—", "", true],
        [translate("显示名"), r.print || "—", "", true],
      ]);
    }).catch(() => { $("fa-reparse").innerHTML = `<span class="fa-dim">${translate("非 reparse 点")}</span>`; });

    if (sections.mft.classList.contains("open") && !mftLoaded) loadMft();
  }

  /* ---- MFT dissection (admin-gated) ---- */
  function mftAttrRow(a) {
    const form = a.resident ? translate("常驻") : translate("非常驻");
    let sum = `—`;
    if (a.type === "0x10" && a.times) {
      sum = `${translate("创建")} <span data-inspect="${esc(tInspect(a.times.created))}">${shortTime(a.times.created)}</span>`;
    } else if (a.type === "0x30" && a.file_name) {
      sum = `${esc(a.file_name.name)}（${translate("父记录")} <span data-inspect="n:${a.file_name.parent_ref}">${a.file_name.parent_ref}</span>）`;
    } else if (a.type === "0x80") {
      sum = a.resident
        ? `${translate("值")} <span data-inspect="s:${a.value_size}">${fmtBytes(a.value_size)}</span>`
        : `${translate("实际")} <span data-inspect="s:${a.real_size}">${fmtBytes(a.real_size)}</span> / ${translate("分配")} <span data-inspect="s:${a.alloc_size}">${fmtBytes(a.alloc_size)}</span>`;
    }
    return `<div class="fa-tr mono">`
      + `<span data-inspect="n:${a.type}">${esc(a.type)}</span><span>${esc(a.name)}${a.stream_name && a.stream_name !== "" ? esc(":" + a.stream_name) : ""}</span>`
      + `<span>${form}</span><span data-inspect="n:${a.length}">${a.length}</span><span>${sum}</span></div>`;
  }

  function renderMft(r) {
    const head = kvTable([
      [translate("记录号"), `${translate("请求")} ${r.requested} / ${translate("返回")} ${r.returned}`,
        translate("请求的记录号若不在使用，卷驱动会返回下一个在用记录"), true, `n:${r.returned}`],
      [translate("签名"), "FILE", translate("记录头 4 字节魔数"), true],
      [translate("记录字节"), `${r.record_bytes} / ${r.bytes_in_use}`,
        translate("分配大小与在用字节"), true],
      [translate("修复数组"), `${r.fixup.count} @ ${r.fixup.offset}`,
        `${translate("更新序列数组校验")}: ${r.fixup.valid ? translate("一致") : translate("不一致")}`, true],
    ]);
    const rows = r.attributes.map(mftAttrRow).join("");
    const dataRuns = r.attributes.filter((a) => a.type === "0x80" && a.runs && a.runs.length);
    const runTables = dataRuns.map((a) => `
      <div class="fa-sub">
        <h4>${translate("簇链")} ${esc(a.stream_name ? ":" + a.stream_name : "")}</h4>
        <div class="fa-thead cols4 mono"><span>${translate("序")}</span><span>ΔLCN</span><span>${translate("起始 LCN")}</span><span>${translate("簇数")}</span></div>
        ${a.runs.map((run, i) => `<div class="fa-tr cols4 mono"><span>${i + 1}</span><span data-inspect="n:${run.lcn_delta}">${run.lcn_delta}</span><span data-inspect="a:${run.lcn}">${run.lcn}</span><span data-inspect="n:${run.clusters}">${run.clusters}</span></div>`).join("")}
      </div>`).join("");
    $("fa-mft").innerHTML = `
      ${head}
      <div class="fa-sub">
        <h4>${translate("属性链")}</h4>
        <div class="fa-thead mono"><span>${translate("类型")}</span><span>${translate("名称")}</span><span>${translate("形态")}</span><span>${translate("字节")}</span><span>${translate("摘要")}</span></div>
        ${rows || `<span class="fa-dim">${translate("无")}</span>`}
      </div>
      ${runTables}`;
    $("fa-mft-meta").textContent = `${translate("返回")} #${r.returned}`;
  }

  async function loadMft() {
    mftLoaded = true;
    if (!curPath) return;
    $("fa-mft").innerHTML = `<span class="fa-dim">…</span>`;
    try {
      const r = await apiGet("/api/fs/mft", { path: curPath });
      if (r.restricted) {
        $("fa-mft").innerHTML = `
          <div class="fa-note">${esc(translate("管理员权限不可用，功能受限"))}</div>`
          + kvTable([
            [translate("文件索引"), hex(r.file_index, 14),
              translate("FileIndex 低 48 位即 MFT 记录号；卷设备句柄需要管理员权限才能取出记录本体"), true,
              `n:${r.file_index}`],
            [translate("卷"), r.volume, "", true],
          ]);
        $("fa-mft-meta").textContent = "";
        return;
      }
      renderMft(r);
    } catch (e) {
      $("fa-mft").innerHTML = `<div class="fa-note">${esc(errText(e))}</div>`;
    }
  }

  /* ---- experiment lab ---- */
  const heldMeta = $("fa-exp-meta");
  function heldState(held, extra = "") {
    heldMeta.textContent = held ? `${translate("占用中")} ${extra}` : translate("未占用");
  }
  heldState(false);

  $("fa-hold").addEventListener("click", async () => {
    if (!curPath) return;
    try {
      const r = await apiPost("/api/fs/experiment/hold", { path: curPath, share: $("fa-share").value });
      heldState(true, `(${r.share})`);
      log(`${translate("占用成功")} ${r.share}`);
    } catch (e) { log(errText(e), "bad"); }
  });
  $("fa-release").addEventListener("click", async () => {
    try {
      await apiPost("/api/fs/experiment/release", {});
      heldState(false);
      log(translate("已释放"));
    } catch (e) { log(errText(e), "bad"); }
  });
  $("fa-probe").addEventListener("click", async () => {
    if (!curPath) return;
    try {
      const r = await apiPost("/api/fs/experiment/probe", { path: curPath, share: $("fa-share").value });
      log(r.opened
        ? `${translate("打开成功")}（${r.share}）`
        : `${translate("打开失败")} win32 ${r.win32}（${kindText(r.kind)}）`,
        r.opened ? "" : "bad");
    } catch (e) { log(errText(e), "bad"); }
  });

  $("fa-lock").addEventListener("click", async () => {
    if (!curPath) return;
    try {
      const r = await apiPost("/api/fs/experiment/lock", {
        offset: Number($("fa-lk-off").value) || 0, length: Number($("fa-lk-len").value) || 1,
      });
      log(`${translate("已加锁")} [${r.locked.offset}, +${r.locked.length}]`);
    } catch (e) { log(errText(e), "bad"); }
  });
  $("fa-unlock").addEventListener("click", async () => {
    try {
      const r = await apiPost("/api/fs/experiment/unlock", {
        offset: Number($("fa-lk-off").value) || 0, length: Number($("fa-lk-len").value) || 1,
      });
      log(`${translate("已解锁")} [${r.unlocked.offset}, +${r.unlocked.length}]`);
    } catch (e) { log(errText(e), "bad"); }
  });
  $("fa-tryread").addEventListener("click", async () => {
    if (!curPath) return;
    try {
      const r = await apiPost("/api/fs/experiment/read_probe", {
        path: curPath, offset: Number($("fa-lk-off").value) || 0, length: Number($("fa-lk-len").value) || 1,
      });
      log(r.read
        ? `${translate("读取成功")} ${r.length} B`
        : `${translate("读取失败")} win32 ${r.win32}（${kindText(r.kind)}）`,
        r.read ? "" : "bad");
    } catch (e) { log(errText(e), "bad"); }
  });

  /* ---- byte view ---- */
  function hexdump(hexstr, base = 0) {
    const rows = [];
    for (let i = 0; i < hexstr.length; i += 32) {
      const off = base + i / 2;
      const slice = hexstr.slice(i, i + 32);
      const pairs = (slice.match(/../g) || []).join(" ");
      const offHex = `0x${off.toString(16).padStart(8, "0")}`;
      rows.push(`<span data-inspect="a:${offHex}">${off.toString(16).padStart(8, "0")}</span>  `
        + `<span data-inspect="x:${slice}">${pairs}</span>`);
    }
    return rows.join("\n");
  }
  async function readWindow(offset) {
    if (!curPath) return;
    try {
      const r = await apiGet("/api/fs/experiment/read", { path: curPath, offset, length: 512 });
      const hx = $("fa-hex");
      hx.hidden = false;
      hx.innerHTML = r.read ? hexdump(r.hex, offset)
        : `${translate("读取失败")} win32 ${r.win32}`;
      $("fa-exp-meta").textContent = `${translate("窗口")} [${offset}, +${r.length}]`;
    } catch (e) { log(errText(e), "bad"); }
  }
  $("fa-readwin").addEventListener("click", () => readWindow(Number($("fa-w-off").value) || 0));

  $("fa-write").addEventListener("click", () => {
    if (!curPath) return;
    armConfirm($("fa-write"), async () => {
      try {
        const r = await apiPost("/api/fs/experiment/write", {
          path: curPath,
          offset: Number($("fa-w-off").value) || 0,
          data: $("fa-w-data").value,
          truncate: $("fa-w-trunc").checked,
        });
        log(r.written
          ? `${translate("写入成功")} ${r.bytes} B（${translate("大小")} ${fmtBytes(r.size)}${r.created ? `, ${translate("新建")}` : ""}）`
          : `${translate("写入失败")} win32 ${r.win32}`, r.written ? "" : "bad");
        if (r.written) readWindow(Number($("fa-w-off").value) || 0);
      } catch (e) { log(errText(e), "bad"); }
    });
  });

  /* ---- wiring ---- */
  $("fa-go").addEventListener("click", () => query(pathInput.value.trim()));
  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") query(pathInput.value.trim()); });
  async function pickInto(kind, btn) {
    btn.disabled = true;
    try {
      const path = await pickPath(kind);
      if (path) {
        pathInput.value = path;
        query(path);
      }
    } catch (e) {
      errEl.textContent = errText(e);
    } finally {
      btn.disabled = false;
    }
  }
  $("fa-pick").addEventListener("click", () => pickInto("file", $("fa-pick")));
  $("fa-pickdir").addEventListener("click", () => pickInto("folder", $("fa-pickdir")));
  if (handedPath) query(handedPath);
}
