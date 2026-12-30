/* fsbench — volume & performance lab (MOS 4.3.7 VFS + 4.4.1/4.4.4/4.4.5).
 *
 * Five sections under the smart accordion (an open lg one collapses and
 * merges the rest into the single bar, as on fatsim):
 * - Volume overview: every drive letter with its file system, geometry and
 *   capacity (ms-scale, loaded on mount); flags live in the row tooltip.
 * - Boot sector: admin-gated read of \\.\X: sector 0, the BPB dissected
 *   per NTFS / FAT / exFAT layout; a field row click highlights its bytes
 *   in the hex view. Non-admin callers get the one-line neutral note.
 * - I/O benchmark: CrystalDiskMark-style profiles (six tiers, four defaults
 *   plus two NVMe presets) on a scratch session file — prepare / run / cleanup
 *   driven phase by phase from the frontend, warmup passes unscored, rounds
 *   aggregated to best throughput and lowest latency, explicit stop.
 * - Cluster slack: one-pass directory sample (session-cached server-side,
 *   resample forces a fresh pass) -> logical vs on-disk usage.
 * - Extents: FSCTL run chain for one file, admin-gated like fswatch's USN.
 */
import { apiGet, apiPost, pickPath } from "../api.js";
import { t as translate } from "../i18n.js";
import { claim } from "../handoff.js";
import { icon } from "../icons.js";
import { adminTag, isAdmin, restartEntry, wireRestart } from "../elevate.js";
import { assembleOnce } from "../motion.js";
import { errText, esc, fmtBytesNA, fmtInt, sectionTabs } from "../kit.js";

const errKindText = {
  unsupported_fs: "此文件系统没有可剖析的 BPB 布局",
  read_failed: "引导扇区读取失败",
  io_failed: "临时文件操作失败",
  access_denied: "拒绝访问",
  query_failed: "查询失败",
  not_found: "路径不存在",
  invalid_path: "路径无效",
  open_failed: "打开失败",
};

function win32Note(e) {
  return e?.detail?.win32 !== undefined
    ? ` <span class="fw-ev-ts mono">win32 ${e.detail.win32}${e.detail.ioctl ? ` · ${e.detail.ioctl}` : ""}</span>`
    : "";
}

const IO_SIZES = [64, 256, 1024, 4096];
const IO_PROFILES = [
  { id: "seq1m-q8t1", label: "SEQ1M Q8T1" },
  { id: "seq1m-q1t1", label: "SEQ1M Q1T1" },
  { id: "rnd4k-q32t1", label: "RND4K Q32T1" },
  { id: "rnd4k-q1t1", label: "RND4K Q1T1" },
  { id: "seq128k-q32t1", label: "SEQ128K Q32T1", tip: "NVMe 预设" },
  { id: "rnd4k-q32t16", label: "RND4K Q32T16", tip: "NVMe 预设" },
];

/* semantic color class for a BPB field name (f-* classes from fatsim) */
function clsOf(name) {
  if (/OEM|FS 类型/.test(name)) return "name";
  if (/保留|未用|零区|介质/.test(name)) return "rsv";
  if (/簇/.test(name)) return "clus";
  if (/序列号|结束标记/.test(name)) return "chk";
  if (/扇区|磁道|磁头/.test(name)) return "attr";
  return "time";
}

export async function mount(el) {
  const admin = await isAdmin();
  const handed = claim("fsbench");
  const handedPath = handed?.type === "path" ? String(handed.payload?.path || "") : "";

  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("卷与性能")}<span class="page-hint" title="${esc(translate("引导扇区与碎片查看在管理员权限下可用，受限时显示一行中性提示。"))}">?</span></h1>
      <p>${translate("卷几何&I/O 开销&簇浪费的观察。")}</p>
    </div>
    <div class="fb-wrap">
      <div class="fa-row">
        <input id="fb-path" class="mono" type="text" spellcheck="false"
               placeholder="${translate("输入本机任意路径")}"
               title="${translate("簇浪费抽样与碎片查看使用的路径")}">
        <button id="fb-pick" type="button" class="as-btn" data-tip="${esc(translate("弹出系统目录选择对话框，选中路径自动填入"))}">${translate("选择")}</button>
        <button id="fb-send" type="button" class="as-btn" data-tip="${translate("把当前路径发送到文件档案等其他页面")}">${translate("发送")}</button>
        <span id="fb-err" class="vmp-err"></span>
      </div>
      <div id="fb-cards">
        <section class="sync-sec open" data-size="sm" id="fb-sec-volumes">
          <div class="sync-sec-head" data-sec="volumes">
            <span class="sync-chevron"></span>
            <h2>${translate("卷总览")}</h2>
            <span class="sync-sec-hint">${translate("全部卷的文件系统与几何")}</span>
            <span class="sync-scan-meta mono" id="fb-vols-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div id="fb-vols" class="fb-out"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="fb-sec-boot">
          <div class="sync-sec-head" data-sec="boot">
            <span class="sync-chevron"></span>
            <h2>${translate("引导扇区")}</h2>
            <span class="sync-sec-hint">${translate("按文件系统布局逐字段剖析卷首扇区")}</span>
            ${admin ? "" : adminTag()}
            <span class="sync-scan-meta mono" id="fb-boot-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="ipc-controls">
              <span class="ipc-strat-label">${translate("卷")}</span>
              <select id="fb-boot-vol" class="ipc-speed" title="${translate("只列可剖析布局的文件系统")}"></select>
              <button id="fb-boot-go" type="button" class="as-btn" data-tip="${translate("读取该卷首扇区并按布局剖析")}">${translate("查询")}</button>
            </div>
            <div id="fb-boot-note"></div>
            <div id="fb-boot-out" class="fb-out"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="fb-sec-io">
          <div class="sync-sec-head" data-sec="io">
            <span class="sync-chevron"></span>
            <h2>${translate("I/O 基准")}</h2>
            <span class="sync-sec-hint">${translate("标准档位多轮计时，取最优吞吐与最低延迟")}</span>
            <span class="sync-scan-meta mono" id="fb-io-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="fa-row">
              <input id="fb-io-dir" class="mono" type="text" spellcheck="false"
                     placeholder="${translate("目标目录")}"
                     title="${translate("临时基准文件写在这里，跑完自动删除")}">
              <button id="fb-io-pick" type="button" class="as-btn" data-tip="${esc(translate("弹出系统目录选择对话框，选中路径自动填入"))}">${translate("选择")}</button>
            </div>
            <div class="ipc-controls">
              <span class="ipc-strat-label">${translate("文件大小")}</span>
              <select id="fb-io-size" class="ipc-speed">${IO_SIZES.map((s) => `<option value="${s}" ${s === 256 ? "selected" : ""}>${s} MiB</option>`).join("")}</select>
              <span class="ipc-strat-label">${translate("写模式")}</span>
              <select id="fb-io-wmode" class="ipc-speed">
                <option value="random" selected>${translate("随机数据")}</option>
                <option value="zero">${translate("全零填充")}</option>
              </select>
              <span class="ipc-strat-label">${translate("轮数")}</span>
              <input id="fb-io-rounds" class="mono ipc-term" type="number" value="3" min="1" max="10" title="${translate("每档位每方向的计时轮数，取最优")}">
              <span class="ipc-strat-label">${translate("间隔")}</span>
              <input id="fb-io-gap" class="mono ipc-term" type="number" value="1" min="0" max="30" title="${translate("测项之间的等待秒数")}">
              <label class="fb-io-unbuf" title="${esc(translate("绕过系统缓存直接读写，对齐要求由服务端处理"))}">
                <input id="fb-io-unbuf" type="checkbox" checked> ${translate("无缓冲")}
              </label>
            </div>
            <div class="fb-io-profiles" id="fb-io-profiles">
              ${IO_PROFILES.map((p) => `
                <label class="fb-io-profile" title="${p.tip ? esc(translate(p.tip)) : ""}">
                  <input type="checkbox" value="${p.id}" ${p.tip ? "" : "checked"}>
                  <span class="mono">${p.label}</span>
                </label>`).join("")}
            </div>
            <div class="ipc-controls">
              <button id="fb-io-go" type="button" class="as-btn risk-mid"
                      data-tip="${translate("依次跑所选档位，预热轮不计分，结果取多轮最优")}">${translate("开始计时")}</button>
              <button id="fb-io-stop" type="button" class="as-btn" hidden
                      data-tip="${translate("中止剩余测项并删除临时文件")}">${translate("停止")}</button>
            </div>
            <div id="fb-io-progress" class="fb-io-progress"></div>
            <div id="fb-io-note"></div>
            <div id="fb-io-out" class="fb-out"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="sm" id="fb-sec-slack">
          <div class="sync-sec-head" data-sec="slack">
            <span class="sync-chevron"></span>
            <h2>${translate("簇浪费")}</h2>
            <span class="sync-sec-hint">${translate("文件逻辑大小与卷上占用的差")}</span>
            <span class="sync-scan-meta mono" id="fb-slack-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="ipc-controls">
              <button id="fb-slack-go" type="button" class="as-btn" data-tip="${translate("对页头路径做一次目录抽样，结果在会话内缓存")}">${translate("抽样")}</button>
              <button id="fb-slack-again" type="button" class="as-btn" data-tip="${translate("忽略缓存重新抽样")}">${translate("重新抽样")}</button>
            </div>
            <div id="fb-slack-note"></div>
            <div id="fb-slack-out" class="fb-out"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="sm" id="fb-sec-extents">
          <div class="sync-sec-head" data-sec="extents">
            <span class="sync-chevron"></span>
            <h2>${translate("碎片查看")}</h2>
            <span class="sync-sec-hint">${translate("文件的簇分配链")}</span>
            ${admin ? "" : adminTag()}
            <span class="sync-scan-meta mono" id="fb-ext-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="ipc-controls">
              <button id="fb-ext-go" type="button" class="as-btn" data-tip="${translate("查询页头路径文件的 run 链，管理员权限受限时降级")}">${translate("查询")}</button>
            </div>
            <div id="fb-ext-note"></div>
            <div id="fb-ext-out" class="fb-out"></div>
          </div></div>
        </section>
      </div>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const errEl = $("fb-err");
  const pathInput = $("fb-path");

  /* idle placeholder inside each output area (replaced by any result/note) */
  const OUT_EMPTY = {
    boot: ["database", "查询后显示剖析结果"],
    io: ["gauge", "计时后显示结果"],
    slack: ["blocks", "抽样后显示结果"],
    ext: ["route", "查询后显示结果"],
  };
  function seedOut(key) {
    const [ic, txt] = OUT_EMPTY[key];
    $(`fb-${key}-out`).innerHTML =
      `<div class="placeholder-panel"><span class="ph-ico">${icon(ic)}</span><span>${esc(translate(txt))}</span></div>`;
  }

  /* ---- smart accordion (fatsim behavior: an open lg section collapses
     everything and merges the closed ones into the single bar; opening a
     small section only collapses the lg ones, small ones stay independent) ---- */
  const sections = {
    volumes: $("fb-sec-volumes"), boot: $("fb-sec-boot"), io: $("fb-sec-io"),
    slack: $("fb-sec-slack"), extents: $("fb-sec-extents"),
  };
  sectionTabs(el, { mount: ".fb-wrap" });
  /* ---- path row: handoff payload follows the live input ---- */
  function syncSend() {
    $("fb-send").dataset.send = JSON.stringify({ type: "path", payload: { path: pathInput.value.trim() } });
  }
  pathInput.addEventListener("input", syncSend);
  pathInput.value = handedPath;
  syncSend();
  $("fb-pick").addEventListener("click", async () => {
    const btn = $("fb-pick");
    btn.disabled = true;
    try {
      const p = await pickPath("folder");
      if (p) pathInput.value = p;
      syncSend();
    } catch (e) { errEl.textContent = String(e?.message || e); }
    finally { btn.disabled = false; }
  });

  const needPath = () => {
    const p = pathInput.value.trim();
    if (!p) { errEl.textContent = translate("输入本机任意路径"); return null; }
    errEl.textContent = "";
    return p;
  };

  /* ---- section 1: volume overview (ms-scale, loads on mount) ---- */
  function volRow(v) {
    const flags = v.fs_flags.join(", ");
    const tips = [`${v.letter} ${v.label || "—"}`, flags];
    if (v.low_space) tips.push(translate("低空间"));
    if (v.empty_drive) tips.push(translate("空驱动器"));
    return `
      <div class="fa-tr cols6-fb mono" title="${esc(tips.join(" · "))}">
        <span>${esc(v.letter)} <b>${esc(v.label || "—")}</b></span>
        <span>${esc(v.fs || "—")}</span>
        <span>${esc(translate({ fixed: "固定磁盘", removable: "可移动", remote: "网络", cdrom: "光驱", ramdisk: "RAM 盘", unknown: "未知" }[v.drive_type] || v.drive_type))}</span>
        <span>${v.cluster_bytes ? fmtBytesNA(v.cluster_bytes) : "—"}${v.sector_bytes ? ` <span class="fw-ev-ts">/ ${v.sector_bytes}B</span>` : ""}</span>
        <span data-inspect="${v.total ? "s:" + v.total : ""}">${fmtBytesNA(v.total)}</span>
        <span>${fmtBytesNA(v.free)}${v.low_space ? ` <span class="fw-usn-tag fw-usn-del">${translate("低空间")}</span>` : ""}</span>
      </div>`;
  }
  async function loadVolumes() {
    $("fb-vols").innerHTML = `<span class="fa-dim">…</span>`;
    try {
      const vols = await apiGet("/api/fs/bench/volumes");
      $("fb-vols").innerHTML =
        `<div class="fa-thead cols6-fb"><span>${translate("卷")}</span><span>${translate("文件系统")}</span><span>${translate("类型")}</span><span>${translate("簇大小")}</span><span>${translate("总容量")}</span><span>${translate("可用")}</span></div>`
        + vols.map(volRow).join("");
      $("fb-vols-meta").textContent = translate("共 {n} 个", { n: vols.length });
      bootVolSel(vols);
    } catch (e) {
      $("fb-vols").innerHTML = `<div class="fa-note">${esc(errText(e, errKindText))}</div>`;
    }
  }

  /* ---- section 2: boot sector BPB ---- */
  let bootVols = [];
  function bootVolSel(vols) {
    bootVols = vols.filter((v) => v.bpb_capable);
    const sel = $("fb-boot-vol");
    sel.innerHTML = bootVols.map((v) => `<option value="${v.letter}">${v.letter} · ${esc(v.fs)}</option>`).join("")
      || `<option>…</option>`;
  }
  function paintBootHex(hexStr, fields) {
    /* ImHex-style lines: offset + two 8-byte groups + ASCII column; bytes
       carry the field tint, tooltip and the number inspector */
    const b = [];
    for (let i = 0; i < hexStr.length; i += 2) b.push(parseInt(hexStr.substr(i, 2), 16));
    const lines = [];
    for (let r = 0; r * 16 < b.length; r++) {
      const hexCells = [];
      const ascCells = [];
      for (let i = 0; i < 16; i++) {
        const off = r * 16 + i;
        if (off >= b.length) break;
        const fldIdx = fields.findIndex((f) => off >= f.off && off < f.off + f.len);
        const fld = fldIdx >= 0 ? fields[fldIdx] : null;
        const dim = b[off] === 0 ? " z" : "";
        /* contiguous same-field bytes connect into one tint band:
           no rounded corners / canceled spaces inside a segment */
        const segCls = fldIdx >= 0
          ? (off === fld.off ? " fb-seg-s"
            : off === fld.off + fld.len - 1 ? " fb-seg-e" : " fb-seg-m")
          : "";
        hexCells.push(`<span class="ft-hexb fb-hb${dim} ${fld ? "f-" + clsOf(fld.name) : ""}${segCls}" data-o="${off}"${fldIdx >= 0 ? ` data-fi="${fldIdx}"` : ""} data-inspect="n:${b[off]}"
          title="${fld ? esc(translate(fld.name)) + " = " + esc(String(fld.value)) : ""}">${b[off].toString(16).toUpperCase().padStart(2, "0")}</span>`);
        if (i === 7) hexCells.push(" ");
        const ch = b[off] >= 32 && b[off] < 127 ? String.fromCharCode(b[off]) : ".";
        ascCells.push(`<span data-inspect="c:${b[off]}"${b[off] === 0 ? ' class="z"' : ""}>${esc(ch)}</span>`);
      }
      const offTxt = `0x${(r * 16).toString(16).toUpperCase().padStart(3, "0")}`;
      lines.push(`<div class="ft-hexline"><span class="ft-hexoff" data-inspect="n:${offTxt}">${offTxt}</span>  ${hexCells.join(" ")}  <span class="ft-hexasc">${ascCells.join("")}</span></div>`);
    }
    return `<div class="ft-hex">${lines.join("")}</div>`;
  }
  /* Field names/notes come from the backend as zh display strings; en falls
     back to the i18n dictionary. note_t/note_a is the dynamic-note template. */
  function noteText(f) {
    if (f.note_t) return translate(f.note_t, f.note_a || undefined);
    return f.note ? translate(f.note) : "";
  }
  function fieldRows(fields) {
    return `<div class="kv-table">` + fields.map((f, i) => `
      <div class="kv-row fb-field" data-off="${f.off}" data-len="${f.len}" role="button" tabindex="0">
        <span class="ft-legend-dot f-${clsOf(f.name)}" style="animation-delay: ${Math.min(i, 16) * 20}ms">${esc(translate(f.name))}</span>
        <span class="mono">0x${f.off.toString(16).toUpperCase()} +${f.len}</span>
        <span class="v mono" data-inspect="${inspPayload(f)}">${esc(String(f.value))}</span>
        <span class="fb-field-note">${esc(noteText(f))}</span>
      </div>`).join("") + `</div>`;
  }
  function inspPayload(f) {
    const n = Number(String(f.value).replace(/[^0-9]/g, ""));
    if (!/^\d+$/.test(String(f.value))) return "";
    if (f.len >= 4 && f.name.includes("扇区数")) return "";
    return "n:" + n;
  }
  function bindFieldHighlight() {
    const out = $("fb-boot-out");
    out.querySelectorAll(".fb-field").forEach((row) => {
      row.addEventListener("click", () => {
        out.querySelectorAll(".fb-hl").forEach((n) => n.classList.remove("fb-hl"));
        const off = Number(row.dataset.off), len = Number(row.dataset.len);
        for (let o = off; o < off + len; o++) {
          out.querySelector(`.fb-hb[data-o="${o}"]`)?.classList.add("fb-hl");
        }
      });
    });
    /* reverse direction: hovering a byte lights up its whole tint segment,
       clicking it jumps to the field row below (value + note live there) */
    const hexWrap = out.querySelector(".fb-hexwrap");
    if (!hexWrap) return;
    const segBytes = (fi) => hexWrap.querySelectorAll(`.fb-hb[data-fi="${fi}"]`);
    hexWrap.addEventListener("mouseover", (e) => {
      const t = e.target.closest(".fb-hb[data-fi]");
      hexWrap.querySelectorAll(".fb-seg-hl").forEach((n) => n.classList.remove("fb-seg-hl"));
      if (t) segBytes(t.dataset.fi).forEach((n) => n.classList.add("fb-seg-hl"));
    });
    hexWrap.addEventListener("mouseout", (e) => {
      if (e.target.closest(".fb-hb[data-fi]")) {
        hexWrap.querySelectorAll(".fb-seg-hl").forEach((n) => n.classList.remove("fb-seg-hl"));
      }
    });
    hexWrap.addEventListener("click", (e) => {
      const t = e.target.closest(".fb-hb[data-fi]");
      if (!t) return;
      e.stopPropagation();   /* the number inspector would otherwise take this click */
      const f = fields[Number(t.dataset.fi)];
      const row = out.querySelector(`.fb-field[data-off="${f.off}"]`);
      if (!row) return;
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      row.classList.remove("fb-row-flash");
      void row.offsetWidth;
      row.classList.add("fb-row-flash");
    });
  }
  $("fb-boot-go").addEventListener("click", async () => {
    const letter = $("fb-boot-vol").value?.slice(0, 2) || "C:";
    $("fb-boot-note").innerHTML = "";
    $("fb-boot-out").innerHTML = `<span class="fa-dim">…</span>`;
    $("fb-boot-meta").textContent = "";
    try {
      const r = await apiPost("/api/fs/bench/boot", { letter });
      if (r.restricted) {
        $("fb-boot-note").innerHTML =
          `<div class="fa-note" title="${esc(translate("卷句柄需要 GENERIC_READ，Windows 只授予管理员令牌"))}">${esc(translate("管理员权限不可用，功能受限"))}</div>` +
          `<div class="ev-box">${restartEntry()}</div>`;
        wireRestart($("fb-boot-note"));
        seedOut("boot");
        return;
      }
      $("fb-boot-out").innerHTML =
        `<div class="fb-hexwrap">${paintBootHex(r.hex, r.fields)}</div>` + fieldRows(r.fields);
      $("fb-boot-meta").textContent = `${r.letter} · ${r.layout}`;
      bindFieldHighlight();
    } catch (e) {
      $("fb-boot-out").innerHTML =
        `<div class="fa-note">${esc(errText(e, errKindText))}${win32Note(e)}</div>`;
    }
  });

  /* ---- section 3: CDM-style I/O benchmark (prepare / run / cleanup session) ---- */
  const ioGoBtn = $("fb-io-go");
  const ioStopBtn = $("fb-io-stop");
  let ioAbort = false;
  $("fb-io-pick").addEventListener("click", async () => {
    const btn = $("fb-io-pick");
    btn.disabled = true;
    try {
      const p = await pickPath("folder");
      if (p) $("fb-io-dir").value = p;
    } catch (e) { errEl.textContent = String(e?.message || e); }
    finally { btn.disabled = false; }
  });
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  function fmtMbps(v) {
    return v >= 1000 ? (v / 1000).toFixed(2) + " GB/s" : v.toFixed(1) + " MB/s";
  }
  /* best-case aggregation: max throughput + min latency per profile/direction */
  function bestRows(results) {
    const agg = new Map();
    for (const r of results) {
      if (r.warmup) continue;
      let a = agg.get(r.profile);
      if (!a) { a = {}; agg.set(r.profile, a); }
      const d = a[r.direction] || (a[r.direction] = { mbps: 0, us: null });
      if (r.mbps > d.mbps) d.mbps = r.mbps;
      if (r.avg_us != null && (d.us == null || r.avg_us < d.us)) d.us = r.avg_us;
    }
    return IO_PROFILES.filter((p) => agg.has(p.id))
      .map((p) => ({ label: p.label, read: agg.get(p.id).read, write: agg.get(p.id).write }));
  }
  function bestTable(results) {
    const rows = bestRows(results);
    if (!rows.length) return `<div class="fa-note">${esc(translate("没有完成的测项"))}</div>`;
    const cell = (d) => (d ? fmtMbps(d.mbps) : "—");
    const lat = (d) => (d && d.us != null ? `${Math.round(d.us)} µs` : "—");
    return `<div class="fa-thead cols5-fb"><span>${translate("档位")}</span><span>${translate("读吞吐")}</span><span>${translate("读延迟")}</span><span>${translate("写吞吐")}</span><span>${translate("写延迟")}</span></div>`
      + rows.map((r, i) => `
        <div class="fa-tr cols5-fb mono row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms">
          <span>${r.label}</span>
          <span${r.read ? ` data-inspect="r:${r.read.mbps}"` : ""}>${cell(r.read)}</span>
          <span>${lat(r.read)}</span>
          <span${r.write ? ` data-inspect="r:${r.write.mbps}"` : ""}>${cell(r.write)}</span>
          <span>${lat(r.write)}</span>
        </div>`).join("");
  }
  ioGoBtn.addEventListener("click", async () => {
    const dir = $("fb-io-dir").value.trim();
    if (!dir) { errEl.textContent = translate("目标目录"); return; }
    const profiles = [...$("fb-io-profiles").querySelectorAll("input:checked")].map((c) => c.value);
    if (!profiles.length) { errEl.textContent = translate("至少选一个档位"); return; }
    errEl.textContent = "";
    const rounds = Math.max(1, Math.min(10, Number($("fb-io-rounds").value) || 3));
    const gapS = Math.max(0, Math.min(30, Number($("fb-io-gap").value) || 0));
    const sizeMb = Number($("fb-io-size").value) || 256;
    const wmode = $("fb-io-wmode").value;
    const unbuf = $("fb-io-unbuf").checked;
    ioAbort = false;
    ioGoBtn.disabled = true;
    ioStopBtn.hidden = false;
    ioStopBtn.disabled = false;
    $("fb-io-note").innerHTML = "";
    $("fb-io-out").innerHTML = `<span class="fa-dim">…</span>`;
    $("fb-io-meta").textContent = "";
    const prog = $("fb-io-progress");
    prog.innerHTML = "";
    /* fixed DOM: rows are created once with a staggered entrance, then only
       textContent / class change (innerHTML per step would kill transitions) */
    const rows = new Map();
    let li = 0;
    const mkRow = (key, label) => {
      const div = document.createElement("div");
      div.className = "fb-io-pline mono row-in";
      div.style.animationDelay = `${Math.min(li++, 16) * 20}ms`;
      const st = document.createElement("span");
      st.className = "st";
      const tx = document.createElement("span");
      tx.className = "tx";
      tx.textContent = label;
      div.append(st, tx);
      prog.appendChild(div);
      rows.set(key, div);
      return div;
    };
    const finishRow = (row, mark, text) => {
      row.classList.add(mark === "✕" || mark === "‖" ? "err" : "done");
      row.querySelector(".st").textContent = mark;
      row.querySelector(".tx").textContent = text;
    };
    mkRow("prepare", translate("准备临时文件"));
    const results = [];
    let session = null;
    try {
      const prep = await apiPost("/api/fs/bench/io/prepare",
        { dir, size_mb: sizeMb, write_mode: wmode, unbuffered: unbuf });
      session = prep.session;
      finishRow(rows.get("prepare"), "✓",
        `${translate("准备临时文件")} · ${fmtBytesNA(prep.size_bytes)}`
        + (prep.compressed ? ` · ${translate("压缩卷")}` : ""));
      for (const pid of profiles) {
        const meta = IO_PROFILES.find((p) => p.id === pid);
        for (const d of ["read", "write"]) {
          const dWord = d === "read" ? translate("读") : translate("写");
          const key = `${pid}:${d}`;
          const row = mkRow(key, `${meta.label} ${dWord}`);
          const tx = row.querySelector(".tx");
          const label = `${meta.label} ${dWord}`;
          let roundNow = 0;
          /* live x/x ops progress while the blocking run call is in flight
             (multi-minute phases on slow devices no longer hang silently) */
          const poll = setInterval(async () => {
            try {
              const pr = await apiGet(
                `/api/fs/bench/io/progress?session=${encodeURIComponent(session)}`);
              if (!pr || !pr.total) return;
              const rTxt = roundNow ? `${roundNow}/${rounds} · ` : "";
              tx.textContent = `${label} ${rTxt}${pr.done}/${pr.total}`;
            } catch { /* transient poll failure, retry on the next tick */ }
          }, 700);
          try {
            await apiPost("/api/fs/bench/io/run",
              { session, profile: pid, direction: d, warmup: true, round_index: 0 });
            let last = null;
            for (let r = 1; r <= rounds; r++) {
              if (ioAbort) throw new Error("aborted");
              roundNow = r;
              tx.textContent = `${label} ${r}/${rounds}`;
              last = await apiPost("/api/fs/bench/io/run",
                { session, profile: pid, direction: d, warmup: false, round_index: r });
              results.push(last);
              roundNow = 0;
              if (r < rounds && gapS > 0) await sleep(gapS * 1000);
            }
            finishRow(row, "✓", `${meta.label} ${dWord} · ${fmtMbps(last.mbps)}`
              + (last.avg_us != null ? ` · ${Math.round(last.avg_us)} µs` : ""));
          } catch (e) {
            finishRow(row, ioAbort ? "‖" : "✕",
              ioAbort ? `${meta.label} ${dWord} · ${translate("已中止")}` : `${meta.label} ${dWord} · ${errText(e, errKindText)}`);
            if (ioAbort) throw e;
          } finally {
            clearInterval(poll);
          }
        }
      }
      $("fb-io-out").innerHTML = bestTable(results);
      $("fb-io-meta").textContent =
        `${sizeMb} MiB · ${rounds} ${translate("轮")}${unbuf ? " · " + translate("无缓冲") : ""}`;
    } catch (e) {
      if (!ioAbort) {
        $("fb-io-out").innerHTML = `<div class="fa-note">${esc(errText(e, errKindText))}${win32Note(e)}</div>`;
      }
    } finally {
      const crow = mkRow("cleanup", translate("删除临时文件"));
      try {
        if (session) await apiPost("/api/fs/bench/io/cleanup", { session });
        finishRow(crow, "✓", translate("删除临时文件"));
      } catch (e) {
        finishRow(crow, "✕", `${translate("删除临时文件")} · ${errText(e, errKindText)}`);
      }
      ioGoBtn.disabled = false;
      ioStopBtn.hidden = true;
    }
  });
  ioStopBtn.addEventListener("click", () => {
    ioAbort = true;
    ioStopBtn.disabled = true;
  });

  /* ---- section 4: cluster slack ---- */
  const BUCKET_LABELS = {
    zero: "无浪费", small: "≤ 4 KiB", medium: "≤ 64 KiB", large: "≤ 1 MiB", huge: "> 1 MiB",
  };
  function slackResult(r) {
    const rows = [
      [translate("文件数"), fmtInt(r.files), "n:" + r.files],
      [translate("簇大小"), fmtBytesNA(r.cluster_bytes), "s:" + r.cluster_bytes],
      [translate("总逻辑大小"), fmtBytesNA(r.total_logical), "s:" + r.total_logical],
      [translate("总占用"), fmtBytesNA(r.total_occupied), "s:" + r.total_occupied],
      [translate("浪费字节"), fmtBytesNA(r.total_slack), "s:" + r.total_slack],
      [translate("浪费率"), `${r.waste_pct}%`, "d:" + r.waste_pct],
    ];
    const max = Math.max(1, ...r.buckets.map((b) => b.count));
    return `<div class="kv-table">` + rows.map(([k, v, insp]) =>
      `<div class="kv-row"><span class="k">${esc(k)}</span><span class="v mono" data-inspect="${insp}">${esc(v)}</span></div>`).join("")
      + `</div>
      <div class="fb-buckets">` + r.buckets.map((b, i) => `
        <div class="fb-bucket row-in" style="animation-delay: ${i * 20}ms">
          <span class="k">${esc(translate(BUCKET_LABELS[b.bucket]))}</span>
          <span class="fb-bucket-bar"><span style="width: ${(b.count / max) * 100}%"></span></span>
          <span class="mono">${fmtInt(b.count)}</span>
        </div>`).join("") + `</div>`;
  }
  async function runSlack(force) {
    const p = needPath();
    if (!p) return;
    $("fb-slack-note").innerHTML = "";
    $("fb-slack-out").innerHTML = `<span class="fa-dim">…</span>`;
    $("fb-slack-meta").textContent = "";
    try {
      const r = await apiPost("/api/fs/bench/slack", { path: p, force });
      if (r.cached) {
        $("fb-slack-note").innerHTML =
          `<div class="fa-note">${esc(translate("缓存命中，上次抽样的结果"))} <span class="fw-ev-ts mono">${esc(r.sampled_at)}</span></div>`;
      }
      $("fb-slack-out").innerHTML = slackResult(r);
      $("fb-slack-meta").textContent = `${translate("文件数")} ${fmtInt(r.files)}${r.truncated ? " · " + translate("已达上限") : ""}`;
    } catch (e) {
      $("fb-slack-out").innerHTML = `<div class="fa-note">${esc(errText(e, errKindText))}${win32Note(e)}</div>`;
    }
  }
  $("fb-slack-go").addEventListener("click", () => runSlack(false));
  $("fb-slack-again").addEventListener("click", () => runSlack(true));

  /* ---- section 5: extents ---- */
  $("fb-ext-go").addEventListener("click", async () => {
    const p = needPath();
    if (!p) return;
    $("fb-ext-note").innerHTML = "";
    $("fb-ext-out").innerHTML = `<span class="fa-dim">…</span>`;
    $("fb-ext-meta").textContent = "";
    try {
      const r = await apiPost("/api/fs/bench/extents", { path: p });
      if (r.restricted) {
        $("fb-ext-note").innerHTML =
          `<div class="fa-note" title="${esc(translate("FSCTL 查询被拒绝，Windows 只授予管理员令牌"))}">${esc(translate("管理员权限不可用，功能受限"))}</div>` +
          `<div class="ev-box">${restartEntry()}</div>`;
        wireRestart($("fb-ext-note"));
        seedOut("ext");
        return;
      }
      if (r.resident) {
        $("fb-ext-note").innerHTML =
          `<div class="fa-note">${esc(translate("文件常驻 MFT，无簇分配"))}</div>`;
        seedOut("ext");
        $("fb-ext-meta").textContent = translate("常驻");
        return;
      }
      $("fb-ext-out").innerHTML =
        `<div class="fa-thead cols4 mono"><span>VCN</span><span>LCN</span><span>${translate("簇数")}</span><span>${translate("类型")}</span></div>`
        + r.runs.map((run) => `
          <div class="fa-tr cols4 mono">
            <span>${run.vcn}</span>
            <span>${run.lcn < 0 ? "—" : run.lcn}</span>
            <span>${run.clusters ?? "—"}</span>
            <span><span class="fw-usn-tag ${run.kind === "sparse" ? "fw-usn-dim" : "fw-usn-add"}">${run.kind === "sparse" ? translate("稀疏") : translate("数据")}</span></span>
          </div>`).join("");
      $("fb-ext-meta").textContent =
        `${translate("碎片数")} ${r.fragments} · ${r.fragmented ? translate("有碎片") : translate("连续")}`;
    } catch (e) {
      $("fb-ext-out").innerHTML = `<div class="fa-note">${esc(errText(e, errKindText))}${win32Note(e)}</div>`;
    }
  });

  loadVolumes();
  seedOut("boot");
  seedOut("io");
  seedOut("slack");
  seedOut("ext");
  assembleOnce(el.querySelector(".fb-wrap"), ":scope > .fa-row, :scope > #fb-cards > *");
}
