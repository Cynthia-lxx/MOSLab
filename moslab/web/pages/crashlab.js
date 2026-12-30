/* crashlab — crash dump configuration + NotMyFault integration (live).
 *
 * Four independent sections (plain toggles, no accordion mutex per the
 * layout rule for pages without a viewport-filling zone):
 * - Dump configuration: CrashControl registry read + write (full / kernel /
 *   active; the registry is the boot-time source of truth, so a write takes
 *   effect on the next boot) plus the pagefile inventory.
 * - NotMyFault: locate the user-provided notmyfaultc.exe (never bundled, the
 *   freeware license forbids redistribution), drive /leak with rate and
 *   duration, stop it. Crash / hang live here too, behind armConfirm, since
 *   they bugcheck the machine for real.
 * - Pool tags: SystemPoolTagInformation readout; the NMF leak allocates with
 *   pool tag "Leak", so the row is pinned to the top while it exists.
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { errText, esc, armConfirm, sectionTabs } from "../kit.js";
import { adminTag, isAdmin, restartEntry, wireRestart } from "../elevate.js";

const CRASH_TYPES = [
  [0x01, "High IRQL fault (Kernel-mode)"],
  [0x02, "Buffer overflow"],
  [0x03, "Code overwrite"],
  [0x04, "Stack trash"],
  [0x05, "High IRQL fault (User-mode)"],
  [0x06, "Stack overflow"],
  [0x07, "Hardcoded breakpoint"],
  [0x08, "Double Free"],
  [0x09, "Trigger HAL Timer Watchdog"],
  [0x0A, "Secure Kernel initiated"],
  [0x0B, "Hypervisor initiated"],
];
const HANG_TYPES = [
  [0x01, "Hang with IRP"],
  [0x02, "Hang with DPC"],
  [0x03, "Deadlock"],
];
const TYPE_LABELS = {
  complete: "完整转储", kernel: "内核转储", active: "活动转储",
  automatic: "自动内存转储", small: "小转储", none: "无转储", unknown: "未知",
};

function kvRow(label, value) {
  return `<div class="fa-kv-row"><span class="k">${esc(label)}</span><span class="v mono">${value}</span></div>`;
}

function mb(v) {
  return `${(v / 1048576).toFixed(1)} MB`;
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("崩溃实验室")}<span class="page-hint" data-i18n-tip="转储配置写注册表，重启后生效。泄漏与故障注入需要管理员令牌，NotMyFault 由用户自备，本工具不分发。">?</span></h1>
      <p>${translate("崩溃转储配置&池标记实况&NotMyFault 泄漏与故障注入。")}</p>
    </div>
    <div class="pw-wrap" id="crl-cards"></div>`;

  const cards = el.querySelector("#crl-cards");

  /* pool refresh implementation, registered by the pool section so the leak
     console can pull fresh readouts while a leak run is active */
  let refreshPool = async () => {};

  function makeSection(id, name, title, open) {
    const sec = document.createElement("section");
    sec.className = "sync-sec" + (open ? " open" : "");
    sec.dataset.size = "sm";
    sec.id = id;
    sec.dataset.sec = name;
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="${name}">
        <span class="sync-chevron"></span>
        <h2>${esc(title)}</h2>
        <span class="sync-sec-hint"></span>
        <span class="sync-scan-meta mono"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner"></div></div>`;
    cards.appendChild(sec);
    return sec.querySelector(".sync-sec-inner");
  }

  /* ================================================================= dump config */
  function renderDump() {
    const body = makeSection("crl-sec-dump", "dump", translate("转储配置"), true);
    body.innerHTML = `<div id="crl-dump-out"></div>`;
    const out = body.querySelector("#crl-dump-out");

    function render(r, pf, admin) {
      const raw = r.raw || {};
      const typeText = translate(TYPE_LABELS[r.type] || r.type);
      const rows = [
        kvRow(translate("当前转储类型"),
          `<span class="iv-kbadge iv-k-irq">${esc(typeText)}</span>` + (admin ? "" : adminTag())),
        kvRow("CrashDumpEnabled", esc(raw.CrashDumpEnabled ?? "—")),
        kvRow("FilterPages", esc(raw.FilterPages ?? "—")),
        kvRow(translate("自动重启"), raw.AutoReboot ? translate("开") : translate("关")),
        kvRow(translate("转储文件"), esc(raw.DumpFile || "—")),
      ];
      const pfRows = (pf.items || []).map((p) => `
        <div class="fa-tr cols3 crl-pf mono">
          <span>${esc(p.name)}</span>
          <span>${p.size_mb} MB</span>
          <span>${translate("使用中")} ${p.in_use_mb} MB</span>
        </div>`).join("");
      out.innerHTML = `<div class="fa-kv">${rows.join("")}</div>
        <div class="fa-thead cols3 crl-pf mono"><span>${translate("页面文件")}</span><span>${translate("总大小")}</span><span>${translate("占用")}</span></div>
        ${pfRows || `<div class="fa-dim">${translate("无页面文件")}</div>`}
        <div class="crl-actions">
          <button type="button" class="as-btn crl-set" data-kind="full" ${admin ? "" : "disabled"}>${translate("写入完整转储")}</button>
          <button type="button" class="as-btn crl-set" data-kind="kernel" ${admin ? "" : "disabled"}>${translate("写入内核转储")}</button>
          <button type="button" class="as-btn crl-set" data-kind="active" ${admin ? "" : "disabled"}>${translate("写入活动转储")}</button>
          <span class="fa-dim">${translate("写入注册表，下次启动生效")}</span>
        </div>
        ${admin ? "" : `<div class="ev-box">${restartEntry()}</div>`}`;

      if (!admin) wireRestart(out);
      out.querySelectorAll(".crl-set").forEach((btn) => {
        armConfirm(btn, async () => {
          btn.disabled = true;
          try {
            const nr = await apiPost("/api/crashlab/dump", { kind: btn.dataset.kind });
            render(nr, pf);
          } catch (e) {
            btn.insertAdjacentHTML("afterend", `<span class="fa-dim">${esc(errText(e))}</span>`);
          }
          btn.disabled = false;
        });
      });
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        const [r, pf, admin] = await Promise.all([
          apiGet("/api/crashlab/dump"), apiGet("/api/crashlab/pagefiles"), isAdmin()]);
        render(r, pf, admin);
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  /* ================================================================= NMF zone */
  function renderNmf() {
    const body = makeSection("crl-sec-nmf", "nmf", "NotMyFault", true);
    body.innerHTML = `<div id="crl-nmf-out"></div>`;
    const out = body.querySelector("#crl-nmf-out");
    let poolTimer = 0;

    function leakControls(nmf, admin) {
      const ok = nmf.found && admin && !nmf.cli_broken;
      return `
        <div class="crl-leak-line">
          <label class="crl-radio"><input type="radio" name="crl-leak-kind" value="1" checked><span>${translate("分页池")}</span></label>
          <label class="crl-radio"><input type="radio" name="crl-leak-kind" value="2"><span>${translate("非分页池")}</span></label>
          <span class="fa-dim">${translate("速率 KB/s")}</span>
          <input id="crl-rate" class="dbg-input mono" type="text" spellcheck="false" value="1000">
          <span class="fa-dim">${translate("时长 s")}</span>
          <input id="crl-duration" class="dbg-input mono" type="text" spellcheck="false" value="30">
          <button type="button" class="as-btn" id="crl-leak-start" ${ok ? "" : "disabled"} data-tip="${esc(translate("已泄漏的池页到重启前不会回收"))}">${translate("开始泄漏")}</button>
          <button type="button" class="as-btn" id="crl-leak-stop" disabled>${translate("停止")}</button>
        </div>
        <div class="crl-leak-status mono" id="crl-leak-status"></div>
        ${ok ? "" : `<div class="fa-dim">${nmf.cli_broken
          ? translate("该控制台版本的触发功能损坏，换用 4.5 或更早版本的命令行工具")
          : admin ? translate("未找到 notmyfaultc.exe，安装 NotMyFault 后填写目录") : translate("需要管理员令牌与 NotMyFault")}</div>`}`;
    }

    async function render(nmf) {
      const admin = await isAdmin();
      const state = nmf.found
        ? `<span class="iv-kbadge iv-k-irq">${translate("已找到")}</span>`
        : `<span class="iv-kbadge iv-k-mem">${translate("未找到")}</span>`;
      out.innerHTML = `
        <div class="fa-kv">
          ${kvRow(translate("状态"), state + (admin ? "" : adminTag()))}
          ${nmf.found ? kvRow(translate("路径"), esc(nmf.path)) : ""}
          ${nmf.found && nmf.version ? kvRow(translate("版本"), esc(nmf.version)) : ""}
        </div>
        <div class="crl-dirline">
          <input id="crl-dir" class="dbg-input mono" type="text" spellcheck="false"
                 placeholder="${esc(translate("notmyfaultc.exe 所在目录"))}">
          <button type="button" class="as-btn" id="crl-redetect">${translate("重新检测")}</button>
        </div>
        ${leakControls(nmf, admin)}`;
      wireRestart(out);   // safe no-op when the restart entry is absent

      out.querySelector("#crl-redetect").addEventListener("click", async () => {
        const dir = out.querySelector("#crl-dir").value.trim();
        const r = dir ? await apiPost("/api/crashlab/nmf/dir", { path: dir }) : await apiGet("/api/crashlab/nmf");
        await render(r);
      });
      const startBtn = out.querySelector("#crl-leak-start");
      const stopBtn = out.querySelector("#crl-leak-stop");
      const statusEl = out.querySelector("#crl-leak-status");
      const kind = () => out.querySelector('input[name="crl-leak-kind"]:checked').value;

      function renderStatus(s) {
        stopBtn.disabled = !s.running;
        if (!s.pid) { statusEl.textContent = ""; return; }
        const tail = (s.output || []).slice(-2).join(" · ");
        statusEl.textContent = `${translate("PID")} ${s.pid} · ${s.elapsed_s ?? 0}s`
          + (s.exit_code !== null && !s.running ? ` · ${translate("退出码")} ${s.exit_code}` : "")
          + (tail ? ` · ${tail}` : "");
      }

      async function poll() {
        if (!el.isConnected) return;   // page torn down: stop the poll chain
        try {
          const s = await apiGet("/api/crashlab/nmf/leak");
          renderStatus(s);
          if (s.running) {
            refreshPool(true);
            poolTimer = window.setTimeout(poll, 2000);
          }
        } catch { /* transient */ }
      }

      armConfirm(startBtn, async () => {
        startBtn.disabled = true;
        try {
          const s = await apiPost("/api/crashlab/nmf/leak", {
            kind: Number(kind()),
            rate: out.querySelector("#crl-rate").value.trim() || "1000",
            duration: Number(out.querySelector("#crl-duration").value) || 30,
          });
          renderStatus(s);
          if (s.running) { poolTimer = window.setTimeout(poll, 2000); refreshPool(true); }
        } catch (e) {
          statusEl.textContent = errText(e);
        }
        startBtn.disabled = false;
      });
      stopBtn.addEventListener("click", async () => {
        stopBtn.disabled = true;
        window.clearTimeout(poolTimer);
        try { renderStatus(await apiPost("/api/crashlab/nmf/stop", {})); } catch { /* */ }
      });
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try { render(await apiGet("/api/crashlab/nmf")); }
      catch (e) { out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`; }
    })();
  }

  /* ================================================================= pool tags */
  function renderPool() {
    const body = makeSection("crl-sec-pool", "pool", translate("池标记"), false);
    body.innerHTML = `
      <div id="crl-pool-out"></div>
      <div class="crl-actions"><button type="button" class="as-btn" id="crl-pool-refresh">${translate("刷新")}</button>
      <span class="fa-dim">${translate("泄漏运行时每 2s 自动刷新")}</span></div>`;
    const out = body.querySelector("#crl-pool-out");

    function render(r) {
      const leak = r.leak;
      const head = `<div class="fa-kv">
        ${kvRow(translate("合计"), `${mb(r.paged_total)} / ${mb(r.nonpaged_total)}`)}
        ${leak
          ? `<div class="fa-kv-row"><span class="k">Leak</span><span class="v mono crl-leak-hot">${esc(mb(leak.paged_used) + " / " + mb(leak.nonpaged_used))}</span></div>`
          : `<div class="fa-kv-row"><span class="k">Leak</span><span class="v fa-dim">${translate("无记录")}</span></div>`}
      </div>`;
      const rows = r.top.map((t) => `
        <div class="fa-tr cols3 crl-pool mono">
          <span>${esc(t.tag)}</span>
          <span>${mb(t.paged_used)}</span>
          <span>${mb(t.nonpaged_used)}</span>
        </div>`).join("");
      out.innerHTML = head
        + `<div class="fa-thead cols3 crl-pool mono"><span>${translate("标记")}</span><span>${translate("分页池")}</span><span>${translate("非分页池")}</span></div>`
        + rows
        + `<div class="fa-dim">${translate("按占用排序，前 12 项")}</div>`;
    }

    async function refresh(silent) {
      try { render(await apiGet("/api/crashlab/pool")); }
      catch (e) { if (!silent) out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`; }
    }
    refreshPool = refresh;
    out.parentElement.querySelector("#crl-pool-refresh").addEventListener("click", () => refresh(false));
    refresh(false);
  }

  /* ================================================================= crash & hang */
  function renderTrigger() {
    const body = makeSection("crl-sec-trigger", "trigger", translate("崩溃与挂起"), false);
    body.innerHTML = `<div id="crl-trig-out"></div>`;
    const out = body.querySelector("#crl-trig-out");

    const radios = (name, types) => types.map(([id, label]) => `
      <label class="crl-radio"><input type="radio" name="${name}" value="${id}"><span class="mono">${esc(label)}</span></label>`).join("");

    (async () => {
      const admin = await isAdmin();
      const nmf = await apiGet("/api/crashlab/nmf");
      out.innerHTML = `
        <div class="crl-leak-line">
          <label class="crl-radio"><input type="radio" name="crl-be" value="nmf" checked><span>NotMyFault CLI</span></label>
          <label class="crl-radio"><input type="radio" name="crl-be" value="mosf" data-tip="${esc(translate("需测试签名（Secure Boot 开启时受阻），配置入口在设置页驱动环境"))}"><span>${translate("自研驱动")}</span></label>
          <span class="fa-dim" id="crl-be-note"></span>
        </div>
        ${nmf.cli_broken ? `<div class="crl-warn">${esc(translate("该控制台版本的触发功能损坏，换用 4.5 或更早版本的命令行工具"))}</div>` : ""}
        <div class="crl-warn">${esc(translate("执行后机器立即蓝屏转储，未保存的工作全部丢失"))}</div>
        <div class="crl-radiogrid">${radios("crl-crash-type", CRASH_TYPES)}</div>
        <div class="crl-actions">
          <button type="button" class="as-btn crl-danger" id="crl-crash-run" ${admin ? "" : "disabled"}>${translate("执行崩溃")}</button>
          <span class="fa-dim" id="crl-crash-note">${admin ? "" : translate("需要管理员令牌")}</span>
        </div>
        <div class="crl-warn">${esc(translate("挂起会卡住系统线程，可能强制重启"))}</div>
        <div class="crl-radiogrid">${radios("crl-hang-type", HANG_TYPES)}</div>
        <div class="crl-actions">
          <button type="button" class="as-btn crl-danger" id="crl-hang-run" ${admin ? "" : "disabled"}>${translate("执行挂起")}</button>
        </div>
        <div class="crl-cli-log" id="crl-cli-log">
          <div class="crl-cli-head"><span class="fa-dim">${esc(translate("调用记录"))}</span><span class="crl-cli-err" id="crl-trig-err"></span></div>
          <div id="crl-cli-items" class="fa-dim">${esc(translate("尚无调用记录"))}</div>
        </div>`;

      async function refreshCliLog() {
        const host = out.querySelector("#crl-cli-items");
        try {
          const r = await apiGet("/api/crashlab/nmf/log");
          const items = (r.items ?? []).slice().reverse();
          host.innerHTML = items.map((e) => {
            const exit = e.exit_code === null || e.exit_code === undefined ? "..." : String(e.exit_code);
            const lines = (e.output ?? []).map((l) =>
              `<div class="crl-cli-line">${esc(l)}</div>`).join("");
            return `<div class="crl-cli-entry"><span class="mono">${esc(e.time)} ${esc((e.args ?? []).join(" "))}</span><span class="fa-dim"> exit ${esc(exit)}</span>${lines}</div>`;
          }).join("") || `<span class="fa-dim">${esc(translate("尚无调用记录"))}</span>`;
        } catch { /* log is best-effort */ }
      }
      refreshCliLog();

      function trigFail(err) {
        const el = out.querySelector("#crl-trig-err");
        el.textContent = err?.message ?? String(err);
        setTimeout(() => { el.textContent = ""; }, 8000);
      }
      function afterTrig() {
        setTimeout(refreshCliLog, 1200);
        setTimeout(refreshCliLog, 3000);
      }

      const beNote = out.querySelector("#crl-be-note");
      const crashRun = out.querySelector("#crl-crash-run");
      const crashNote = out.querySelector("#crl-crash-note");
      const hangRun = out.querySelector("#crl-hang-run");

      function updateGate() {
        const be = out.querySelector('input[name="crl-be"]:checked').value;
        const nmfOk = be === "nmf" ? nmf.found && !nmf.cli_broken : true;
        crashRun.disabled = !admin || !nmfOk;
        hangRun.disabled = !admin || !nmfOk;
        crashNote.textContent = admin && !nmfOk
          ? (nmf.cli_broken ? translate("该控制台版本的触发功能损坏") : translate("NotMyFault 未找到"))
          : "";
        beNote.textContent = be === "mosf" ? translate("安全类型 1-8，其余类型仅 NotMyFault 提供") : "";
        const cap = be === "nmf" ? (nmf.crash_max ?? 11) : 8;
        out.querySelectorAll('input[name="crl-crash-type"]').forEach((r) => {
          if (Number(r.value) > cap) r.disabled = true;
        });
      }
      updateGate();
      out.querySelectorAll('input[name="crl-be"]').forEach((r) =>
        r.addEventListener("change", updateGate));

      out.querySelector("#crl-crash-run").addEventListener("click", (ev) => {
        armConfirm(ev.currentTarget, async () => {
          const be = out.querySelector('input[name="crl-be"]:checked').value;
          try {
            await apiPost(be === "nmf" ? "/api/crashlab/crash" : "/api/crashlab/mosfault/crash", {
              type: Number(out.querySelector('input[name="crl-crash-type"]:checked').value),
              confirm: true,
            });
          } catch (err) {
            trigFail(err);
          } finally {
            afterTrig();
          }
        });
      });
      out.querySelector("#crl-hang-run").addEventListener("click", (ev) => {
        armConfirm(ev.currentTarget, async () => {
          const be = out.querySelector('input[name="crl-be"]:checked').value;
          try {
            await apiPost(be === "nmf" ? "/api/crashlab/hang" : "/api/crashlab/mosfault/hang", {
              type: Number(out.querySelector('input[name="crl-hang-type"]:checked').value),
              confirm: true,
            });
          } catch (err) {
            trigFail(err);
          } finally {
            afterTrig();
          }
        });
      });
    })();
  }

  /* ================================================================= mosfault (own driver) */
  function renderMosfault() {
    const body = makeSection("crl-sec-msf", "msf", translate("自研驱动"), false);
    body.innerHTML = `
      <div id="crl-msf-out"></div>
      <div class="crl-leak-line" id="crl-msf-leak-line"></div>
      <div class="crl-leak-status mono" id="crl-msf-leak-status"></div>
      <div class="crl-actions" id="crl-msf-actions"></div>`;
    const out = body.querySelector("#crl-msf-out");
    const leakLine = body.querySelector("#crl-msf-leak-line");
    const statusEl = body.querySelector("#crl-msf-leak-status");
    const actions = body.querySelector("#crl-msf-actions");
    let pollTimer = 0;

    function badge(ok, onText, offText) {
      return `<span class="iv-kbadge ${ok ? "iv-k-irq" : "iv-k-mem"}">${esc(translate(ok ? onText : offText))}</span>`;
    }

    function render(s) {
      const svc = s.service || {};
      const svcText = !svc.exists ? translate("未安装")
        : svc.running ? translate("运行中") : translate("已停止");
      out.innerHTML = `<div class="fa-kv">
        ${kvRow(translate("驱动文件"), badge(s.sys_found, "内置", "未内置"))}
        ${kvRow(translate("测试签名"), badge(s.testsigning, "开启", "关闭"))}
        ${kvRow(translate("驱动服务"), badge(svc.exists && svc.running, "运行中", svcText)) + (svc.exists ? "" : "")}
        ${kvRow(translate("设备"), badge(s.device, "在线", "离线"))}
        ${s.device ? kvRow("Leak", s.leakRunning ? `${esc(mb(s.leakBytes))} · ${translate("运行中")}` : mb(s.leakBytes)) : ""}
      </div>
      ${s.testsigning ? "" : `<div class="fa-dim">${esc(translate("测试签名未开启，驱动无法加载"))}</div>`}
      ${!s.testsigning || !s.sys_found ? "" : `<div class="crl-actions">
        <button type="button" class="as-btn" id="crl-msf-install">${svc.exists && svc.running ? translate("重新启动") : translate("安装并启动")}</button>
        ${svc.exists ? `<button type="button" class="as-btn" id="crl-msf-remove">${translate("卸载")}</button>` : ""}
      </div>`}`;

      if (s.testsigning && s.sys_found) {
        const inst = out.querySelector("#crl-msf-install");
        if (inst) armConfirm(inst, async () => {
          inst.disabled = true;
          try {
            await apiPost("/api/crashlab/mosfault/install", {});
            render(await apiGet("/api/crashlab/mosfault"));
          } catch (e) { statusEl.textContent = errText(e); }
          inst.disabled = false;
        });
        const rem = out.querySelector("#crl-msf-remove");
        if (rem) armConfirm(rem, async () => {
          rem.disabled = true;
          try {
            await apiPost("/api/crashlab/mosfault/remove", {});
            render(await apiGet("/api/crashlab/mosfault"));
          } catch (e) { statusEl.textContent = errText(e); }
          rem.disabled = false;
        });
      }

      const adminOk = s.device;   // device online implies an elevated server did the install
      leakLine.innerHTML = `
        <label class="crl-radio"><input type="radio" name="crl-msf-kind" value="1" checked><span>${translate("分页池")}</span></label>
        <label class="crl-radio"><input type="radio" name="crl-msf-kind" value="2"><span>${translate("非分页池")}</span></label>
        <span class="fa-dim">${translate("速率 KB/s")}</span>
        <input id="crl-msf-rate" class="dbg-input mono" type="text" spellcheck="false" value="64" data-tip="${esc(translate("速率与时长有上限保护"))}">
        <span class="fa-dim">${translate("时长 s")}</span>
        <input id="crl-msf-duration" class="dbg-input mono" type="text" spellcheck="false" value="10">
        <button type="button" class="as-btn" id="crl-msf-start" ${adminOk ? "" : "disabled"} data-tip="${esc(translate("已泄漏的池页到重启前不会回收"))}">${translate("开始泄漏")}</button>
        <button type="button" class="as-btn" id="crl-msf-stop" disabled>${translate("停止")}</button>`;
      wireLeak();
    }

    function renderStatus(s) {
      const stopBtn = leakLine.querySelector("#crl-msf-stop");
      if (stopBtn) stopBtn.disabled = !s.leakRunning;
      statusEl.textContent = s.leakRunning
        ? `${translate("运行中")} · ${esc(mb(s.leakBytes))}`
        : (s.leakBytes > 0 ? `${translate("停止")} · ${esc(mb(s.leakBytes))}` : "");
    }

    async function poll() {
      if (!el.isConnected) return;
      try {
        const s = await apiGet("/api/crashlab/mosfault");
        renderStatus(s);
        if (s.leakRunning) pollTimer = window.setTimeout(poll, 2000);
        refreshPool(true);
      } catch { /* transient */ }
    }

    function wireLeak() {
      const startBtn = leakLine.querySelector("#crl-msf-start");
      const stopBtn = leakLine.querySelector("#crl-msf-stop");
      if (!startBtn) return;
      armConfirm(startBtn, async () => {
        startBtn.disabled = true;
        try {
          const s = await apiPost("/api/crashlab/mosfault/leak", {
            kind: Number(leakLine.querySelector('input[name="crl-msf-kind"]:checked').value),
            rate_kb_s: Number(leakLine.querySelector("#crl-msf-rate").value) || 64,
            duration_s: Number(leakLine.querySelector("#crl-msf-duration").value) || 10,
          });
          renderStatus(s);
          if (s.leakRunning) pollTimer = window.setTimeout(poll, 2000);
          refreshPool(true);
        } catch (e) {
          statusEl.textContent = errText(e);
        }
        startBtn.disabled = false;
      });
      stopBtn.addEventListener("click", async () => {
        stopBtn.disabled = true;
        window.clearTimeout(pollTimer);
        try { renderStatus(await apiPost("/api/crashlab/mosfault/leak-stop", {})); } catch { /* */ }
      });
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try { render(await apiGet("/api/crashlab/mosfault")); }
      catch (e) { out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`; }
    })();
  }

  renderDump();
  renderNmf();
  renderPool();
  renderMosfault();
  renderTrigger();
  sectionTabs(cards);   /* WinUI pivot: accordion sections become tabs */
}
