/* fsbench — volume & performance lab (MOS 4.3.7 VFS + 4.4.1/4.4.4/4.4.5).
 *
 * Five sections under the smart accordion (an open lg one collapses and
 * merges the rest into the single bar, as on fatsim):
 * - Volume overview: every drive letter with its file system, geometry and
 *   capacity (ms-scale, loaded on mount); flags live in the row tooltip.
 * - Boot sector: admin-gated read of \\.\X: sector 0, the BPB dissected
 *   per NTFS / FAT / exFAT layout; a field row click highlights its bytes
 *   in the hex view. Non-admin callers get the one-line neutral note.
 * - I/O timing: sequential write, sequential read twice (the cache effect
 *   is visible as pass 2 vs pass 1), then random reads — explicit trigger
 *   on a scratch file that the server removes afterwards.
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

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}

function fmtBytes(n) {
  if (n === null || n === undefined) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let v = Number(n), u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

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

function errText(e) {
  return translate(errKindText[e?.code] || e?.message || String(e));
}

function win32Note(e) {
  return e?.detail?.win32 !== undefined
    ? ` <span class="fw-ev-ts mono">win32 ${e.detail.win32}${e.detail.ioctl ? ` · ${e.detail.ioctl}` : ""}</span>`
    : "";
}

const IO_SIZES = [32, 64, 128, 256];
const IO_BLOCKS = [[4, "4 KiB"], [64, "64 KiB"], [1024, "1 MiB"]];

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
      <p>${translate("卷几何、I/O 开销与簇浪费的观察。")}</p>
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
            <h2>${translate("I/O 计时")}</h2>
            <span class="sync-sec-hint">${translate("顺序与随机读写计时，临时文件用后即删")}</span>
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
              <select id="fb-io-size" class="ipc-speed">${IO_SIZES.map((s) => `<option value="${s}" ${s === 64 ? "selected" : ""}>${s} MiB</option>`).join("")}</select>
              <span class="ipc-strat-label">${translate("块大小")}</span>
              <select id="fb-io-block" class="ipc-speed">${IO_BLOCKS.map(([v, l]) => `<option value="${v}" ${v === 1024 ? "selected" : ""}>${l}</option>`).join("")}</select>
              <span class="ipc-strat-label">${translate("随机次数")}</span>
              <input id="fb-io-rand" class="mono ipc-term" type="number" value="256" min="16" max="4096" title="${translate("随机读的取样次数")}">
              <button id="fb-io-go" type="button" class="as-btn risk-mid"
                      data-tip="${translate("在所选目录写入临时基准文件并计时，跑完自动删除")}">${translate("开始计时")}</button>
            </div>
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
      sections[b.dataset.open.replace("fb-sec-", "")].classList.add("open");
      applyAccordion();
    });
    el.querySelector(".fb-wrap").appendChild(bar);
  }
  for (const sec of Object.values(sections)) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) {
          if (s === sec) continue;
          if (sec.dataset.size === "lg" || s.dataset.size === "lg") s.classList.remove("open");
        }
      }
      sec.classList.toggle("open", !wasOpen);
      applyAccordion();
    });
  }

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
        <span>${v.cluster_bytes ? fmtBytes(v.cluster_bytes) : "—"}${v.sector_bytes ? ` <span class="fw-ev-ts">/ ${v.sector_bytes}B</span>` : ""}</span>
        <span data-inspect="${v.total ? "s:" + v.total : ""}">${fmtBytes(v.total)}</span>
        <span>${fmtBytes(v.free)}${v.low_space ? ` <span class="fw-usn-tag fw-usn-del">${translate("低空间")}</span>` : ""}</span>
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
      $("fb-vols").innerHTML = `<div class="fa-note">${esc(errText(e))}</div>`;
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
    const b = [];
    for (let i = 0; i < hexStr.length; i += 2) b.push(parseInt(hexStr.substr(i, 2), 16));
    let out = "";
    for (let r = 0; r * 16 < b.length; r++) {
      out += `<span class="ft-hexoff mono">0x${(r * 16).toString(16).toUpperCase().padStart(3, "0")}</span>`;
      for (let i = 0; i < 16; i++) {
        const off = r * 16 + i;
        if (off >= b.length) break;
        const fld = fields.find((f) => off >= f.off && off < f.off + f.len);
        out += `<span class="ft-hexb fb-hb ${fld ? "f-" + clsOf(fld.name) : ""}" data-o="${off}"
          title="${fld ? esc(translate(fld.name)) + " = " + esc(String(fld.value)) : ""}">${b[off].toString(16).toUpperCase().padStart(2, "0")}</span>`;
      }
    }
    return `<div class="ft-hex">${out}</div>`;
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
        `<div class="fa-note">${esc(errText(e))}${win32Note(e)}</div>`;
    }
  });

  /* ---- section 3: I/O timing ---- */
  const ioBtn = $("fb-io-go");
  $("fb-io-pick").addEventListener("click", async () => {
    const btn = $("fb-io-pick");
    btn.disabled = true;
    try {
      const p = await pickPath("folder");
      if (p) $("fb-io-dir").value = p;
    } catch (e) { errEl.textContent = String(e?.message || e); }
    finally { btn.disabled = false; }
  });
  function ioResult(r) {
    const rd = r.seq_read;
    const speedup = rd[0].ms > 0 ? (rd[1].ms > 0 ? rd[0].ms / rd[1].ms : 0) : 0;
    const kv = [
      [translate("顺序写"), `${r.seq_write.mbps} MB/s`, true, "r:" + r.seq_write.mbps],
      [`${translate("顺序读")} · ${translate("第 {n} 遍", { n: 1 })}`, `${rd[0].mbps} MB/s`, true, "r:" + rd[0].mbps],
      [`${translate("顺序读")} · ${translate("第 {n} 遍", { n: 2 })}`, `${rd[1].mbps} MB/s`, true, "r:" + rd[1].mbps],
      [translate("缓存效应"), `×${speedup.toFixed(2)}`, false, "d:" + speedup],
      [translate("随机读"), `${r.rand_read.iops} IOPS`, true, "r:" + r.rand_read.iops],
      [translate("平均延迟"), `${r.rand_read.avg_us} µs`, true, "d:" + r.rand_read.avg_us],
      [translate("簇大小"), fmtBytes(r.cluster_bytes), true, r.cluster_bytes ? "s:" + r.cluster_bytes : ""],
      [translate("文件大小"), fmtBytes(r.size_bytes), true, "s:" + r.size_bytes],
    ];
    return `<div class="kv-table">` + kv.map(([k, v, mono, insp]) =>
      `<div class="kv-row"><span class="k">${esc(k)}</span><span class="v${mono ? " mono" : ""}"${insp ? ` data-inspect="${insp}"` : ""}>${esc(v)}</span></div>`
    ).join("") + `</div>
    <div class="fb-io-strip row-in"><span class="k">${translate("单遍耗时")}</span>
      ${[`w ${r.seq_write.ms}ms`, `r1 ${rd[0].ms}ms`, `r2 ${rd[1].ms}ms`, `rand ${r.rand_read.ms}ms`].map((s, i) =>
        `<span class="fb-io-chip mono" style="animation-delay: ${i * 20}ms">${esc(s)}</span>`).join("")}
    </div>`;
  }
  ioBtn.addEventListener("click", async () => {
    const dir = $("fb-io-dir").value.trim();
    if (!dir) { errEl.textContent = translate("目标目录"); return; }
    errEl.textContent = "";
    ioBtn.disabled = true;
    ioBtn.textContent = translate("计时中");
    $("fb-io-note").innerHTML = "";
    $("fb-io-out").innerHTML = `<span class="fa-dim">…</span>`;
    $("fb-io-meta").textContent = "";
    try {
      const r = await apiPost("/api/fs/bench/io", {
        dir,
        size_mb: Number($("fb-io-size").value) || 64,
        block_kb: Number($("fb-io-block").value) || 1024,
        rand_ops: Number($("fb-io-rand").value) || 256,
      });
      $("fb-io-out").innerHTML = ioResult(r);
      $("fb-io-meta").textContent = `${r.size_bytes / 1048576} MiB · ${r.block_bytes / 1024} KiB`;
    } catch (e) {
      $("fb-io-out").innerHTML = `<div class="fa-note">${esc(errText(e))}${win32Note(e)}</div>`;
    } finally {
      ioBtn.disabled = false;
      ioBtn.textContent = translate("开始计时");
    }
  });

  /* ---- section 4: cluster slack ---- */
  const BUCKET_LABELS = {
    zero: "无浪费", small: "≤ 4 KiB", medium: "≤ 64 KiB", large: "≤ 1 MiB", huge: "> 1 MiB",
  };
  function slackResult(r) {
    const rows = [
      [translate("文件数"), fmtInt(r.files), "n:" + r.files],
      [translate("簇大小"), fmtBytes(r.cluster_bytes), "s:" + r.cluster_bytes],
      [translate("总逻辑大小"), fmtBytes(r.total_logical), "s:" + r.total_logical],
      [translate("总占用"), fmtBytes(r.total_occupied), "s:" + r.total_occupied],
      [translate("浪费字节"), fmtBytes(r.total_slack), "s:" + r.total_slack],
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
      $("fb-slack-out").innerHTML = `<div class="fa-note">${esc(errText(e))}${win32Note(e)}</div>`;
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
      $("fb-ext-out").innerHTML = `<div class="fa-note">${esc(errText(e))}${win32Note(e)}</div>`;
    }
  });

  loadVolumes();
  seedOut("boot");
  seedOut("io");
  seedOut("slack");
  seedOut("ext");
  applyAccordion();
  assembleOnce(el.querySelector(".fb-wrap"), ":scope > .fa-row, :scope > #fb-cards > *");
}
