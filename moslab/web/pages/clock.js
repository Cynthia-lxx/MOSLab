/* clock — clocks & timers lab (MOS 5.5).
 *
 * Four sections with independent toggles (none of them is tall enough for the
 * smart-accordion exclusion rule):
 * - Sources: QPC / tick / UTC read side by side, optional 500 ms auto refresh;
 *   the uptime skew between the QPC source and the tick source is shown.
 * - Timer resolution: ntdll!NtQueryTimerResolution triple + winmm caps.
 * - Sleep(1) experiment: one explicit run measures Sleep(1) at the default
 *   resolution and again with timeBeginPeriod(1) (restored in a finally),
 *   both distributions rendered as histograms side by side.
 * - Timer jitter: plain waitable timer vs CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
 *   consecutive wake deltas as histograms.
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { assembleOnce } from "../motion.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function errText(e) {
  return e?.message || String(e);
}

function kvRow(label, value, opts = {}) {
  const inspect = opts.inspect ? ` data-inspect="${esc(opts.inspect)}"` : "";
  const tip = opts.tip ? ` title="${esc(translate(opts.tip))}"` : "";
  return `<div class="kv-row cl-row"${tip}><span class="cl-lb">${esc(translate(label))}</span><span class="v mono"${inspect}>${esc(value)}</span></div>`;
}

/* histogram: [{lt_ms, count}] -> bar rows scaled to the peak bucket */
function histogram(hist, unitMs) {
  const peak = Math.max(1, ...hist.map((b) => b.count));
  return `<div class="cl-hist">` + hist.map((b) => `
    <div class="cl-hrow" title="${esc(`≤ ${b.lt_ms} ${unitMs}`)}">
      <span class="cl-hlb mono">${b.lt_ms}</span>
      <span class="cl-hbar"><i style="width:${Math.max(2, Math.round(b.count / peak * 100))}%"></i></span>
      <span class="cl-hct mono">${b.count}</span>
    </div>`).join("") + `</div>`;
}

function statsChips(st) {
  const chip = (k, label) => `<span class="cl-chip" title="${esc(translate(label))}"><b>${st[k]}</b> ${esc(translate(label))}</span>`;
  return `<div class="cl-chips">` +
    chip("min_ms", "最小") + chip("median_ms", "中位") + chip("p95_ms", "P95") +
    chip("max_ms", "最大") + chip("mean_ms", "均值") + `</div>`;
}

function runResult(group) {
  return statsChips(group.stats) + histogram(group.histogram, "ms");
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("时钟与定时")}<span class="page-hint" title="${esc(translate("Sleep 与定时器实验由显式触发，分辨率实验会临时调高系统定时器分辨率并在结束后还原。"))}">?</span></h1>
      <p>${translate("时钟源、定时器分辨率与软定时器抖动的实况实验。")}</p>
    </div>
    <div class="cl-wrap" id="cl-cards">
      <section class="sync-sec open" id="cl-sec-sources">
        <div class="sync-sec-head" data-sec="sources">
          <span class="sync-chevron"></span>
          <h2>${translate("时钟源")}</h2>
          <span class="sync-sec-hint">${translate("QPC、毫秒 tick 与 UTC 系统时间并列读数")}</span>
          <span class="sync-scan-meta mono" id="cl-sources-meta"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="fa-row">
            <button id="cl-src-refresh" type="button" class="as-btn" data-tip="${esc(translate("重新读取三个时钟源"))}">${translate("刷新")}</button>
            <button id="cl-src-auto" type="button" class="as-btn" data-tip="${esc(translate("每 500ms 自动刷新读数，页面隐藏时自动停止"))}">${translate("自动刷新")}</button>
          </div>
          <div id="cl-sources-out" class="cl-out"></div>
        </div></div>
      </section>
      <section class="sync-sec" id="cl-sec-res">
        <div class="sync-sec-head" data-sec="res">
          <span class="sync-chevron"></span>
          <h2>${translate("定时器分辨率")}</h2>
          <span class="sync-sec-hint">${translate("系统当前/最小/最大定时器分辨率")}</span>
          <span class="sync-scan-meta mono" id="cl-res-meta"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="fa-row">
            <button id="cl-res-refresh" type="button" class="as-btn" data-tip="${esc(translate("重新读取分辨率三元组"))}">${translate("刷新")}</button>
          </div>
          <div id="cl-res-out" class="cl-out"></div>
          <div class="cl-note">${esc(translate("timeBeginPeriod 会全局修改当前分辨率，Sleep 实验结束后立即还原。"))}</div>
        </div></div>
      </section>
      <section class="sync-sec" id="cl-sec-sleep">
        <div class="sync-sec-head" data-sec="sleep">
          <span class="sync-chevron"></span>
          <h2>${translate("Sleep(1) 实验")}</h2>
          <span class="sync-sec-hint">${translate("默认分辨率与 1ms 分辨率下 Sleep(1) 实际耗时对照")}</span>
          <span class="sync-scan-meta mono" id="cl-sleep-meta"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="fa-row">
            <label class="cl-param"><span>${translate("采样次数")}</span>
              <input id="cl-sleep-count" class="mono ipc-term" type="number" value="100" min="10" max="2000"
                     title="${translate("每种分辨率下的采样次数")}">
            </label>
            <button id="cl-sleep-go" type="button" class="as-btn" data-tip="${esc(translate("先测默认分辨率，再调到 1ms 测一轮，结束后还原"))}">${translate("运行")}</button>
          </div>
          <div id="cl-sleep-out" class="cl-out"></div>
        </div></div>
      </section>
      <section class="sync-sec" id="cl-sec-jitter">
        <div class="sync-sec-head" data-sec="jitter">
          <span class="sync-chevron"></span>
          <h2>${translate("定时器抖动")}</h2>
          <span class="sync-sec-hint">${translate("普通 waitable timer 与高精度标志的唤醒间隔分布")}</span>
          <span class="sync-scan-meta mono" id="cl-jitter-meta"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="fa-row">
            <label class="cl-param"><span>${translate("间隔 ms")}</span>
              <input id="cl-jitter-interval" class="mono ipc-term" type="number" value="10" min="2" max="200"
                     title="${translate("两次唤醒之间的标称间隔")}">
            </label>
            <label class="cl-param"><span>${translate("唤醒次数")}</span>
              <input id="cl-jitter-count" class="mono ipc-term" type="number" value="50" min="10" max="500"
                     title="${translate("每种定时器的唤醒次数")}">
            </label>
            <button id="cl-jitter-go" type="button" class="as-btn" data-tip="${esc(translate("两种定时器各测一轮唤醒间隔"))}">${translate("运行")}</button>
          </div>
          <div id="cl-jitter-out" class="cl-out"></div>
        </div></div>
      </section>
    </div>`;

  const $ = (id) => el.querySelector("#" + id);
  const meta = (id, text) => { $(id).textContent = text; };
  const setError = (outId, e) => {
    $(outId).innerHTML = `<div class="error-box"><span class="code">${esc(e?.code ?? "error")}</span> — ${esc(errText(e))}</div>`;
  };

  /* ---- section toggles: independent, none of these sections is tall ---- */
  for (const sec of el.querySelectorAll(".sync-sec")) {
    sec.querySelector(".sync-sec-head").addEventListener("click", () => {
      sec.classList.toggle("open");
    });
  }

  /* ---- sources ---- */
  let autoTimer = 0;
  async function renderSources() {
    try {
      const s = await apiGet("/api/clock/sources");
      $("cl-sources-out").innerHTML = `<div class="kv-table">` +
        kvRow("QPC 读数", fmtInt(s.qpc), { inspect: "n:" + s.qpc, tip: "连续计数，分辨率由 QPF 决定" }) +
        kvRow("QPF 频率", `${fmtInt(s.qpf_hz)} Hz`, { inspect: "n:" + s.qpf_hz, tip: "QPC 的标称频率，决定其分辨率" }) +
        kvRow("QPC 分辨率", `${s.qpc_resolution_ns} ns`, { tip: "两次 QPC 读数之间的最小间隔" }) +
        kvRow("QPC 开机时长", `${s.qpc_uptime_seconds} s`) +
        kvRow("tick64 读数", `${fmtInt(s.tick64_ms)} ms`, { inspect: "n:" + s.tick64_ms, tip: "GetTickCount64，系统启动以来的毫秒数" }) +
        kvRow("tick 开机时长", `${s.tick_uptime_seconds} s`) +
        kvRow("双源偏差", `${s.uptime_skew_seconds} s`, { tip: "QPC 与 tick 两个独立时钟源对开机时长的差值" }) +
        kvRow("UTC 系统时间", s.system_time_utc) +
        `</div>`;
      meta("cl-sources-meta", `QPF ${fmtInt(s.qpf_hz)} Hz`);
      assembleOnce($("cl-sources-out"), ".cl-row");
    } catch (e) {
      setError("cl-sources-out", e);
    }
  }
  $("cl-src-refresh").addEventListener("click", renderSources);
  $("cl-src-auto").addEventListener("click", () => {
    const btn = $("cl-src-auto");
    if (autoTimer) {
      clearInterval(autoTimer);
      autoTimer = 0;
      btn.classList.remove("active");
      return;
    }
    renderSources();
    autoTimer = setInterval(() => { if (!el.isConnected) { clearInterval(autoTimer); autoTimer = 0; return; } renderSources(); }, 500);
    btn.classList.add("active");
  });

  /* ---- resolution ---- */
  async function renderResolution() {
    try {
      const r = await apiGet("/api/clock/resolution");
      $("cl-res-out").innerHTML = `<div class="kv-table">` +
        kvRow("当前分辨率", `${r.current_ms} ms`, { inspect: "n:" + r.current_ms, tip: "系统此刻的定时器周期，影响 Sleep 粒度" }) +
        kvRow("最小分辨率", `${r.min_ms} ms`, { tip: "timeBeginPeriod 能设到的最细周期" }) +
        kvRow("最大分辨率", `${r.max_ms} ms`) +
        kvRow("多媒体定时器范围", `${r.caps_min_ms} - ${r.caps_max_ms} ms`, { tip: "timeGetDevCaps 报告的允许范围" }) +
        `</div>`;
      meta("cl-res-meta", `${r.current_ms} ms`);
      assembleOnce($("cl-res-out"), ".cl-row");
    } catch (e) {
      setError("cl-res-out", e);
    }
  }
  $("cl-res-refresh").addEventListener("click", renderResolution);

  /* ---- sleep experiment ---- */
  function passBlock(title, data) {
    return `<div class="cl-pass"><div class="cl-pass-title">${esc(title)}<span class="mono">median ${data.stats.median_ms} ms</span></div>${runResult(data)}</div>`;
  }
  async function runSleep() {
    const count = Math.max(10, Math.min(2000, parseInt($("cl-sleep-count").value, 10) || 100));
    const btn = $("cl-sleep-go");
    btn.disabled = true;
    meta("cl-sleep-meta", translate("测量中…"));
    try {
      // sequential on purpose: the 1 ms period pass must not overlap the
      // default pass, or timeBeginPeriod pollutes both measurements
      const a = await apiPost("/api/clock/sleep", { count });
      const b = await apiPost("/api/clock/sleep", { count, period_ms: 1 });
      $("cl-sleep-out").innerHTML = `<div class="cl-passes">` +
        passBlock(translate("默认分辨率"), a) +
        passBlock(translate("1ms 分辨率"), b) + `</div>`;
      meta("cl-sleep-meta", `${count} × 2`);
      assembleOnce($("cl-sleep-out"), ".cl-pass");
    } catch (e) {
      setError("cl-sleep-out", e);
      meta("cl-sleep-meta", "");
    } finally {
      btn.disabled = false;
    }
  }
  $("cl-sleep-go").addEventListener("click", runSleep);

  /* ---- timer jitter ---- */
  async function runJitter() {
    const interval = Math.max(2, Math.min(200, parseInt($("cl-jitter-interval").value, 10) || 10));
    const count = Math.max(10, Math.min(500, parseInt($("cl-jitter-count").value, 10) || 50));
    const btn = $("cl-jitter-go");
    btn.disabled = true;
    meta("cl-jitter-meta", translate("测量中…"));
    try {
      const r = await apiPost("/api/clock/jitter", { interval_ms: interval, count });
      $("cl-jitter-out").innerHTML = `<div class="cl-passes">` +
        passBlock(translate("普通定时器"), r.normal) +
        passBlock(translate("高精度定时器"), r.high_res) + `</div>`;
      meta("cl-jitter-meta", `${interval} ms × ${count}`);
      assembleOnce($("cl-jitter-out"), ".cl-pass");
    } catch (e) {
      setError("cl-jitter-out", e);
      meta("cl-jitter-meta", "");
    } finally {
      btn.disabled = false;
    }
  }
  $("cl-jitter-go").addEventListener("click", runJitter);

  renderSources();
  renderResolution();
}

function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}
