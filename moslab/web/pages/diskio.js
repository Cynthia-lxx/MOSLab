/* diskio — physical drives lab (MOS 5.4.1 + 5.4.4 + 5.4.5, live).
 *
 * Three large sections under the smart accordion (same behavior as iodev):
 * - Physical drives: \\.\PhysicalDriveN geometry (C/H/S, sector size, true
 *   size) from the zero-access handle, model/serial from the storage
 *   descriptor when the elevated path is available, WMI fallback otherwise.
 *   Drive letters are mapped onto each disk via
 *   IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS.
 * - Storage health: SMART attribute rows (RCV ioctl, SAT pass-through for
 *   USB bridges) or the NVMe health log page, with a CrystalDiskInfo-style
 *   status judgment (good / caution / bad / unknown) and structured reasons.
 *   The handle needs a read-elevated token; a non-admin caller gets the
 *   one-line neutral note.
 * - Write semantics: four write paths over one scratch file (buffered /
 *   write-through / no-buffering / atomic replace), QPC-timed, explicit run.
 *
 * Boundary: logical volumes, cluster geometry and throughput benchmarks live
 * on fsbench; low-level formatting is done by the vendor.
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { adminTag, isAdmin, restartEntry, wireRestart } from "../elevate.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function fmtBytes(n) {
  if (!n) return "—";
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MiB`;
  if (n < 1099511627776) return `${(n / 1073741824).toFixed(1)} GiB`;
  return `${(n / 1099511627776).toFixed(2)} TiB`;
}

const errKindText = {
  access_denied: "管理员权限不可用，功能受限",
  not_found: "盘不存在",
  unsupported: "该盘不支持此查询",
  smart_failed: "SMART 查询失败",
  bad_param: "参数无效",
  open_failed: "打开失败",
  write_failed: "写入失败",
  alloc_failed: "分配失败",
};

function errText(e) {
  return translate(errKindText[e?.code] || e?.message || String(e));
}

const MODE_LABELS = { buffered: "普通缓冲写", write_through: "直写", no_buffering: "绕缓存写", atomic: "原子替换" };
const MODE_SEMANTICS = {
  buffered: "数据进系统缓存，回写时机由系统决定",
  write_through: "每次写穿到盘，不等待缓存回写",
  no_buffering: "绕过系统缓存直接写盘",
  atomic: "写临时文件后原子替换，崩溃后见旧文件或新文件",
};

const STATUS_LABELS = { good: "正常", caution: "注意", bad: "异常", unknown: "未知" };
const STATUS_CLASS = { good: "dk-st-good", caution: "dk-st-caution", bad: "dk-st-bad", unknown: "dk-st-unknown" };

/* structured judgment reasons from the backend, translated here */
function reasonText(r) {
  switch (r.kind) {
    case "attr_below_threshold":
      return translate("属性 {name} 当前值 {v} 低于阈值 {t}", { name: r.name, v: r.value, t: r.threshold });
    case "sectors":
      return translate("{name} 计数 {c}", { name: r.name, c: r.count });
    case "life_low":
      return translate("剩余寿命 {p}%", { p: r.life });
    case "life_zero":
      return translate("寿命属性 {name} 已归零", { name: r.name });
    case "thresholds_missing":
      return translate("阈值数据不可信，状态未知");
    case "critical_warning":
      return translate("严重警告值为 {v}", { v: r.value });
    case "spare_below_threshold":
      return translate("备用空间 {v}% 低于阈值 {t}%", { v: r.value, t: r.threshold });
    case "spare_at_threshold":
      return translate("备用空间 {v}% 已到阈值 {t}%", { v: r.value, t: r.threshold });
  }
  return r.kind;
}

function statusNote(r) {
  if (!r.status) return "";
  const reasons = (r.reasons || []).map(reasonText).map(esc).join(" · ");
  return `<div class="dk-status">` +
    `<span class="iv-kbadge ${STATUS_CLASS[r.status]}">${esc(translate(STATUS_LABELS[r.status]))}</span>` +
    (reasons ? `<span class="dk-status-reasons">${reasons}</span>` : "") +
    `</div>`;
}

export async function mount(el) {
  const admin = await isAdmin();
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("盘与健康")}<span class="page-hint" title="${esc(translate("本页为物理盘层数据；逻辑卷几何与吞吐计时见 fsbench，低层格式化由出厂完成，操作系统只做分区与高级格式化。"))}">?</span></h1>
      <p>${translate("物理盘几何、存储健康与写入语义的实况。")}</p>
    </div>
    <div class="dk-wrap">
      <div id="dk-cards">
        <section class="sync-sec open" data-size="lg" id="dk-sec-drives">
          <div class="sync-sec-head" data-sec="drives">
            <span class="sync-chevron"></span>
            <h2>${translate("物理盘")}</h2>
            <span class="sync-sec-hint">${translate("PhysicalDriveN 的几何与标识")}</span>
            <span class="sync-scan-meta mono" id="dk-drives-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="dk-controls">
              <button id="dk-drives-reload" type="button" class="as-btn" data-tip="${esc(translate("重新枚举物理盘"))}">${translate("刷新")}</button>
              <span id="dk-err" class="vmp-err"></span>
            </div>
            <div id="dk-drives-table" class="iv-table"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="dk-sec-health">
          <div class="sync-sec-head" data-sec="health">
            <span class="sync-chevron"></span>
            <h2>${translate("存储健康")}</h2>
            <span class="sync-sec-hint">${translate("SMART 属性与 NVMe 健康页")}</span>
            ${admin ? "" : adminTag()}
            <span class="sync-scan-meta mono" id="dk-health-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="dk-controls">
              <span class="ipc-strat-label">${translate("盘")}</span>
              <select id="dk-health-drive" class="ipc-speed" title="${translate("要查询健康的物理盘")}"></select>
              <button id="dk-health-go" type="button" class="as-btn" data-tip="${esc(translate("读取该盘的 SMART 属性或 NVMe 健康页"))}">${translate("查询")}</button>
            </div>
            <div id="dk-health-note"></div>
            <div id="dk-health-kv" class="fa-kv"></div>
            <div id="dk-health-table" class="iv-table"></div>
          </div></div>
        </section>
        <section class="sync-sec" data-size="lg" id="dk-sec-write">
          <div class="sync-sec-head" data-sec="write">
            <span class="sync-chevron"></span>
            <h2>${translate("写入语义")}</h2>
            <span class="sync-sec-hint">${translate("四条写路径的延迟对照")}</span>
            <span class="sync-scan-meta mono" id="dk-write-meta"></span>
          </div>
          <div class="sync-sec-body"><div class="sync-sec-inner">
            <div class="dk-controls">
              <span class="ipc-strat-label">${translate("写入次数")}</span>
              <input id="dk-write-chunks" class="mono ipc-term" type="number" value="64" min="8" max="512"
                     title="${translate("每种写路径写入的块数")}">
              <button id="dk-write-go" type="button" class="as-btn" data-tip="${esc(translate("对同一暂存文件跑四种写路径并计时"))}">${translate("运行")}</button>
              <span id="dk-write-err" class="vmp-err"></span>
            </div>
            <div id="dk-write-table" class="iv-table"></div>
            <div class="dk-controls dk-wb-controls">
              <span class="ipc-strat-label">${translate("数据")}</span>
              <button id="dk-wb-pattern" type="button" class="as-btn">${translate("随机数据")}</button>
              <span class="ipc-strat-label">${translate("时长")}</span>
              <input id="dk-wb-duration" class="mono ipc-term" type="number" value="5" min="1" max="30">
              <button id="dk-wb-go" type="button" class="as-btn" data-tip="${esc(translate("预置测试文件上四组队列与块大小的无缓存写测量"))}">${translate("写基准")}</button>
              <span id="dk-wb-live" class="mono dk-wb-live"></span>
              <span id="dk-wb-err" class="vmp-err"></span>
            </div>
            <div id="dk-wb-table" class="iv-table"></div>
            <span id="dk-wb-meta" class="mono sync-scan-meta"></span>
          </div></div>
        </section>
      </div>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const drivesTable = $("dk-drives-table");
  const drivesMeta = $("dk-drives-meta");
  const healthKv = $("dk-health-kv");
  const healthTable = $("dk-health-table");
  const healthNote = $("dk-health-note");
  const healthMeta = $("dk-health-meta");
  const writeTable = $("dk-write-table");
  const writeMeta = $("dk-write-meta");
  const errEl = $("dk-err");
  const writeErr = $("dk-write-err");
  const wbTable = $("dk-wb-table");
  const wbMeta = $("dk-wb-meta");
  const wbErr = $("dk-wb-err");

  let driveItems = [];

  /* ---- smart accordion (iodev behavior) ---- */
  const sections = { drives: $("dk-sec-drives"), health: $("dk-sec-health"), write: $("dk-sec-write") };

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
      sections[b.dataset.open.replace("dk-sec-", "")].classList.add("open");
      applyAccordion();
    });
    el.querySelector(".dk-wrap").appendChild(bar);
  }

  for (const sec of Object.values(sections)) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) s.classList.remove("open");
        sec.classList.add("open");
      } else {
        sec.classList.remove("open");
      }
      applyAccordion();
    });
  }

  /* ---- physical drives ---- */
  function renderDrives() {
    if (!driveItems.length) {
      drivesTable.innerHTML = `<span class="fa-dim">${translate("无记录")}</span>`;
      return;
    }
    drivesTable.innerHTML =
      `<div class="fa-thead cols7 dk-cols mono"><span>${translate("盘")}</span><span>${translate("总线")}</span><span>${translate("盘符")}</span><span>${translate("型号")}</span><span>${translate("容量")}</span><span>${translate("几何")}</span><span>${translate("序列号")}</span></div>`
      + driveItems.map((d) => `
        <div class="fa-tr cols7 dk-cols mono" title="${esc(d.path)}">
          <span class="dk-drive-name">${translate("盘")} ${d.index}</span>
          <span class="dk-dim">${esc(d.bus || "—")}</span>
          <span class="dk-dim" title="${esc((d.volumes || []).join(" "))}">${esc((d.volumes || []).join(" ") || "—")}</span>
          <span class="dk-model" title="${esc(d.model || "")}">${esc(d.model || "—")}</span>
          <span>${fmtBytes(d.size_bytes)}</span>
          <span class="dk-dim">${d.cylinders} × ${d.tracks_per_cylinder} × ${d.sectors_per_track}</span>
          <span class="dk-dim" title="${esc(d.serial || "")}">${esc(d.serial || "—")}</span>
        </div>`).join("");
    drivesMeta.textContent = translate("共 {n} 条", { n: driveItems.length });
  }

  async function loadDrives(force = false) {
    drivesTable.innerHTML = `<span class="fa-dim">…</span>`;
    drivesMeta.textContent = "";
    try {
      const r = await apiGet("/api/diskio/drives", force ? { force: 1 } : {});
      driveItems = r.items;
      renderDrives();
      const sel = $("dk-health-drive");
      sel.innerHTML = driveItems.map((d) =>
        `<option value="${d.index}">${translate("盘")} ${d.index}${d.model ? ` · ${esc(d.model.slice(0, 28))}` : ""}</option>`).join("");
    } catch (e) {
      drivesTable.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      // keep the health picker honest when enumeration failed: a disabled
      // placeholder instead of a silent empty dropdown
      const sel = $("dk-health-drive");
      sel.innerHTML = `<option value="" disabled selected>${translate("枚举不可用")}</option>`;
    }
  }

  $("dk-drives-reload").addEventListener("click", () => loadDrives(true));

  /* ---- storage health (gated; neutral degradation) ---- */
  function kvRow(label, value, mono = false) {
    // hover title shows the plain text (values may carry data-inspect spans)
    const txt = typeof value === "string" ? value.replace(/<[^>]+>/g, "") : "";
    return `<div class="fa-kv-row"><span class="k">${esc(label)}</span>` +
      `<span class="v${mono ? " mono" : ""}" title="${esc(txt)}">${value}</span></div>`;
  }

  function renderHealth(r) {
    healthNote.innerHTML = "";
    healthKv.innerHTML = "";
    healthTable.innerHTML = "";
    healthMeta.textContent = "";
    if (r.restricted) {
      healthNote.innerHTML =
        `<div class="fa-note" title="${esc(translate("健康页句柄需要 GENERIC_READ，Windows 只授予管理员令牌"))}">${esc(translate("管理员权限不可用，功能受限"))}</div>` +
        `<div class="ev-box">${restartEntry()}</div>`;
      wireRestart(healthNote);
      return;
    }
    if (r.unsupported) {
      healthNote.innerHTML =
        `<div class="fa-note" title="${esc(r.detail || "")}">${esc(translate("该盘不支持此查询"))}</div>`;
      return;
    }
    if (r.kind === "nvme") {
      healthMeta.textContent = `${r.model || "NVMe"} · ${r.bus || ""}`;
      healthNote.innerHTML = statusNote(r);
      const gb = (n) => n ? fmtBytes(n) : "—";
      // every reading carries a quick-inspect payload (null/absent stays bare)
      const insp = (payload, text) =>
        payload === null || payload === undefined || payload === "" ? text
          : `<span data-inspect="${payload}">${text}</span>`;
      healthKv.innerHTML = [
        [translate("温度"), r.temperature_c === null || r.temperature_c === undefined ? "—"
          : insp(`temp:${r.temperature_c}`, `${r.temperature_c} °C`)],
        [translate("已用寿命"), insp(`n:${r.percentage_used}`, `${r.percentage_used} %`)],
        [translate("可用备用"), insp(`n:${r.available_spare_pct}`, `${r.available_spare_pct} %`)],
        [translate("备用阈值"), insp(`n:${r.available_spare_threshold}`, `${r.available_spare_threshold} %`)],
        [translate("严重警告"), r.critical_warning ? insp(`n:${r.critical_warning}`, String(r.critical_warning)) : "—"],
        [translate("累计读取"), r.data_units_read_bytes
          ? insp(`s:${r.data_units_read_bytes}`, gb(r.data_units_read_bytes)) : "—"],
        [translate("累计写入"), r.data_units_written_bytes
          ? insp(`s:${r.data_units_written_bytes}`, gb(r.data_units_written_bytes)) : "—"],
        [translate("通电时长"), insp(`dur:${r.power_on_hours}`, `${r.power_on_hours} h`)],
        [translate("上电次数"), insp(`n:${r.power_cycles}`, String(r.power_cycles))],
        [translate("非安全断电"), insp(`n:${r.unsafe_shutdowns}`, String(r.unsafe_shutdowns))],
        [translate("介质错误"), insp(`n:${r.media_errors}`, String(r.media_errors))],
        [translate("错误日志项"), insp(`n:${r.error_log_entries}`, String(r.error_log_entries))],
      ].map(([k, v]) => kvRow(k, v, false)).join("");
      return;
    }
    if (r.kind === "smart") {
      healthMeta.textContent = `${r.model || "SMART"} · ${r.bus || ""}`;
      healthNote.innerHTML = statusNote(r);
      const thr = r.thresholds || {};
      const isSsd = !!r.is_ssd;
      const amap = {};
      for (const a of r.attrs) amap[a.id] = a;
      const gb = (n) => n ? fmtBytes(n) : "—";
      const FEAT_KEYS = [["smart_enabled", "SMART"], ["write_cache_enabled", "写缓存"],
                         ["read_ahead_enabled", "预读"], ["apm_enabled", "APM"]];
      const feats = r.identify
        ? FEAT_KEYS.filter(([k]) => r.identify.features[k]).map(([, label]) => translate(label)).join(" · ")
        : "";
      const insp = (payload, text) =>
        payload === null || payload === undefined || payload === "" ? text
          : `<span data-inspect="${payload}">${text}</span>`;
      const kv = [
        [translate("温度"), r.temperature_c === null || r.temperature_c === undefined ? "—"
          : insp(`temp:${r.temperature_c}`, `${r.temperature_c} °C`)],
      ];
      if (r.identify) {
        kv.push([translate("固件"), esc(r.identify.firmware || "—")]);
        kv.push([translate("序列号"), esc(r.identify.serial || "—")]);
        if (r.identify.capacity_bytes) {
          kv.push([translate("标称容量"), insp(`s:${r.identify.capacity_bytes}`, gb(r.identify.capacity_bytes))]);
        }
        kv.push([translate("转速"),
          r.identify.is_ssd ? translate("固态盘")
            : (r.identify.rotation_rpm ? insp(`n:${r.identify.rotation_rpm}`, `${r.identify.rotation_rpm} RPM`) : "—")]);
        if (feats) kv.push([translate("特性集"), feats]);
      }
      if (amap[0x09]) kv.push([translate("通电时长"), insp(`dur:${amap[0x09].raw}`, `${amap[0x09].raw} h`)]);
      if (r.host_reads_lba !== undefined) {
        kv.push([translate("主机读取"), insp(`s:${r.host_reads_lba * 512}`, gb(r.host_reads_lba * 512))]);
      }
      if (r.host_writes_lba !== undefined) {
        kv.push([translate("主机写入"), insp(`s:${r.host_writes_lba * 512}`, gb(r.host_writes_lba * 512))]);
      }
      healthKv.innerHTML = kv.map(([k, v]) => kvRow(k, v, false)).join("");
      healthTable.innerHTML =
        `<div class="fa-thead cols6 dk-smart mono"><span>ID</span><span>${translate("属性")}</span><span>${translate("当前")}</span><span>${translate("最差")}</span><span>${translate("阈值")}</span><span>${translate("原始值")}</span></div>`
        + r.attrs.map((a) => {
          const t = thr[a.id];
          let cls = "";
          if (t && a.value > 0 && a.value < t) cls = "dk-bad";
          else if (!isSsd && (a.id === 5 || a.id === 197 || a.id === 198) && (a.raw & 0xFFFF) > 0) cls = "dk-caution";
          else if (isSsd && [169, 173, 177, 202, 231, 233].includes(a.id) &&
                   a.value > 0 && a.value <= 10) cls = "dk-caution";
          return `
          <div class="fa-tr cols6 dk-smart mono${cls ? " " + cls : ""}">
            <span>${a.id}</span>
            <span class="dk-model">${esc(a.name)}</span>
            <span>${a.value}</span>
            <span>${a.worst}</span>
            <span>${t === undefined ? "—" : t}</span>
            <span class="dk-dim">0x${a.raw.toString(16).toUpperCase()}</span>
          </div>`;
        }).join("");
    }
  }

  $("dk-health-go").addEventListener("click", async () => {
    if (!driveItems.length) return;   // no drives enumerated: nothing to query
    const idx = Number($("dk-health-drive").value || 0);
    healthNote.innerHTML = "";
    healthKv.innerHTML = `<div class="fa-kv-row"><span class="k">…</span><span class="v"></span></div>`;
    healthTable.innerHTML = "";
    healthMeta.textContent = "";
    try {
      renderHealth(await apiGet("/api/diskio/health", { index: idx }));
    } catch (e) {
      healthKv.innerHTML = "";
      healthNote.innerHTML = `<div class="fa-note">${esc(errText(e))}</div>`;
    }
  });

  /* ---- write semantics (explicit run) ---- */
  function renderWrite(r) {
    writeTable.innerHTML =
      `<div class="fa-thead cols5 dk-write mono"><span>${translate("写路径")}</span><span>${translate("写入")}</span><span>${translate("收尾")}</span><span>${translate("合计")}</span><span>${translate("吞吐")}</span></div>`
      + r.modes.map((m) => `
        <div class="fa-tr cols5 dk-write mono">
          <span class="iv-kbadge iv-k-mem" data-tip="${esc(translate(MODE_SEMANTICS[m.mode]))}">${translate(MODE_LABELS[m.mode])}</span>
          <span>${m.write_ms} ms</span>
          <span>${m.finalize_ms ? `${m.finalize_ms} ms` : "—"}</span>
          <span>${m.total_ms} ms</span>
          <span class="dk-dim">${m.mib_s === null ? "—" : `${m.mib_s} MiB/s`}</span>
        </div>`).join("");
    writeMeta.textContent = `${r.chunks} × ${r.chunk_kb} KiB · ${fmtBytes(r.bytes)} · ${r.ts}`;
  }

  $("dk-write-go").addEventListener("click", async () => {
    const chunks = Math.max(8, Math.min(512, Number($("dk-write-chunks").value) || 64));
    $("dk-write-chunks").value = chunks;
    writeErr.textContent = "";
    writeTable.innerHTML = `<span class="fa-dim">…</span>`;
    writeMeta.textContent = "";
    const btn = $("dk-write-go");
    btn.disabled = true;
    try {
      renderWrite(await apiPost("/api/diskio/write", { chunks, chunk_kb: 64 }));
    } catch (e) {
      writeTable.innerHTML = "";
      writeErr.textContent = errText(e);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---- write bench (CDM-style profiles, explicit run) ---- */
  const WB_PROFILES = [
    { key: "SEQ1M Q8 T1", block_kb: 1024, queue: 8, threads: 1, random: false },
    { key: "SEQ1M Q1 T1", block_kb: 1024, queue: 1, threads: 1, random: false },
    { key: "RND4K Q32 T1", block_kb: 4, queue: 32, threads: 1, random: true },
    { key: "RND4K Q1 T1", block_kb: 4, queue: 1, threads: 1, random: true },
  ];
  let wbRows = [];
  let wbPattern = "random";
  let wbDuration = 5;
  let wbTs = "";
  let wbCur = null;   /* { key, idx, t0 } — the profile currently measured */
  let wbTimer = null;

  function renderWb() {
    if (!wbRows.length) {
      wbTable.innerHTML = "";
      wbMeta.textContent = "";
      return;
    }
    wbTable.innerHTML =
      `<div class="fa-thead cols6 dk-wb mono"><span>${translate("预设")}</span><span>MiB/s</span><span>${translate("延迟")}</span><span>${translate("已写入")}</span><span>${translate("队列")}</span><span>${translate("线程")}</span></div>`
      + wbRows.map((r) => r.done
        ? `<div class="fa-tr cols6 dk-wb mono">
             <span>${r.key}</span>
             <span class="dk-strong" data-inspect="r:${r.mib_s}">${r.mib_s}</span>
             <span data-inspect="d:${r.lat}">${r.lat} µs</span>
             <span class="dk-dim" data-inspect="s:${r.bytes}">${fmtBytes(r.bytes)}</span>
             <span class="dk-dim">Q${r.queue}</span>
             <span class="dk-dim">T${r.threads}</span>
           </div>`
        : r.key === wbCur?.key
          ? `<div class="fa-tr cols6 dk-wb mono dk-wb-run">
               <span><span class="dk-wb-dot"></span>${r.key}</span>
               <span class="fa-dim">…</span>
             </div>`
          : `<div class="fa-tr cols6 dk-wb mono"><span>${r.key}</span><span class="fa-dim">…</span></div>`).join("");
    wbMeta.innerHTML = `<span>${esc(translate(wbPattern === "random" ? "随机数据" : "全零数据"))}</span>`
      + ` · <span data-inspect="d:${wbDuration}" class="mono">${wbDuration} s</span>`
      + (wbTs ? ` · <span data-inspect="t:${esc(wbTs)}" class="mono">${esc(wbTs)}</span>` : "");
  }

  /* live ms timer for the running profile; text-only updates, no table rebuild */
  function wbTick() {
    if (!wbCur) return;
    const live = $("dk-wb-live");
    if (!live?.isConnected) { clearInterval(wbTimer); wbTimer = null; return; }
    live.textContent = `${wbCur.key} · ${wbCur.idx}/${wbRows.length} · ${((performance.now() - wbCur.t0) / 1000).toFixed(2)} s`;
  }

  $("dk-wb-pattern").addEventListener("click", () => {
    wbPattern = wbPattern === "random" ? "zero" : "random";
    $("dk-wb-pattern").textContent = translate(wbPattern === "random" ? "随机数据" : "全零数据");
  });

  $("dk-wb-go").addEventListener("click", async () => {
    const duration = Math.max(1, Math.min(30, Number($("dk-wb-duration").value) || 5));
    $("dk-wb-duration").value = duration;
    wbDuration = duration;
    wbErr.textContent = "";
    wbRows = WB_PROFILES.map((p) => ({ ...p, done: false }));
    renderWb();
    const btn = $("dk-wb-go");
    btn.disabled = true;
    try {
      let idx = 0;
      for (const r of wbRows) {
        idx++;
        wbCur = { key: r.key, idx, t0: performance.now() };
        if (!wbTimer) wbTimer = setInterval(wbTick, 100);
        renderWb();
        const res = await apiPost("/api/diskio/writebench", {
          block_kb: r.block_kb, queue: r.queue, threads: r.threads,
          random: r.random, pattern: wbPattern, duration, runs: 1, size_mib: 1024,
        });
        r.done = true;
        r.mib_s = res.best_mib_s;
        r.lat = res.min_latency_us;
        r.bytes = res.bytes;
        wbTs = res.ts;
        renderWb();
      }
    } catch (e) {
      wbRows = [];
      renderWb();
      wbErr.textContent = errText(e);
    } finally {
      wbCur = null;
      if (wbTimer) { clearInterval(wbTimer); wbTimer = null; }
      $("dk-wb-live").textContent = "";
      btn.disabled = false;
    }
  });

  /* boot: the drives layer is milliseconds-cheap; health and the write run
     wait for their explicit buttons */
  loadDrives();
  applyAccordion();
}
