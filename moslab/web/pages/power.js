/* power — power management lab (MOS 5.8, live).
 *
 * One module, four independent zones (own render function, own id prefix),
 * all small enough to stay as plain independent toggles (no accordion mutex
 * per the layout rule for pages without a viewport-filling zone):
 * - Status card: GetSystemPowerStatus (AC line, battery flags, percent,
 *   remaining lifetime).
 * - Sleep capability: CallNtPowerInformation(SystemPowerCapabilities) — the
 *   S1-S5 support bits, S0 low-power idle, hibernation file / fast startup,
 *   the lowest wake state per source (5.8.1 hardware problems, live).
 * - Sleep & display timeouts: the active scheme's sleep + display subgroups
 *   via PowerEnumerate + PowerReadAC/DCValueIndex, read-only. The power
 *   request list has no reachable API (documented counterpart needs
 *   elevation; an information-class scan finds nothing), so the scheme-level
 *   timeouts are shown instead.
 * - Schemes: every registered scheme with its friendly name and the active
 *   one marked.
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function errText(e) {
  return translate(e?.message || String(e));
}

/* GUID prefixes of settings whose value index is a second count (the sleep /
 * display timeout family). Non-timeout settings are 0/1 flags or percents. */
const TIMEOUT_GUIDS = new Set([
  "29F6C1DB", // sleep after
  "9D7815A6", // hibernate after
  "3C0BC021", // display off after
  "17AAA29B", // display dim after
  "8EC4B3A5", // console lock display off
  "7BC4A2F9", // unattended sleep
  "1A34BDC3", // legacy RTC migration
]);

function durText(v) {
  if (v < 60) return `${v} s`;
  const d = Math.floor(v / 86400);
  const h = Math.floor((v % 86400) / 3600);
  const m = Math.floor((v % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d} ${translate("天")}`);
  if (h) parts.push(`${h} ${translate("小时")}`);
  if (m) parts.push(`${m} ${translate("分")}`);
  return parts.join(" ") || `${v} s`;
}

function valueText(guid, v) {
  if (v === null || v === undefined) return "—";
  if (TIMEOUT_GUIDS.has(guid.slice(0, 8))) {
    return v === 0 ? translate("从不") : `${v} s · ${durText(v)}`;
  }
  if (v === 0) return translate("关");
  if (v === 1) return translate("开");
  return String(v);
}

const FLAG_LABELS = {
  high: "电量高", low: "电量低", critical: "电量临界",
  charging: "充电中", no_battery: "无电池", unknown: "未知",
};
const WAKE_LABELS = {
  unspecified: "未报告", s0: "S0", s1: "S1", s2: "S2", s3: "S3",
  s4: "S4（休眠）", s5: "S5", off: "关机", maximum: "最大",
};

function kvRow(label, value, title) {
  return `<div class="fa-kv-row"${title ? ` title="${esc(title)}"` : ""}><span class="k">${esc(label)}</span><span class="v mono">${value}</span></div>`;
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("电源管理")}<span class="page-hint" title="${esc(translate("数据来自系统电源接口与电源方案读取，均为只读。"))}">?</span></h1>
      <p>${translate("电源状态、睡眠能力、睡眠与显示超时、电源方案的实况。")}</p>
    </div>
    <div class="pw-wrap">
      <div id="pw-cards"></div>
    </div>`;

  const cards = el.querySelector("#pw-cards");

  function registerSection(sec) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      sec.classList.toggle("open");
    });
  }

  function makeSection(id, name, title, meta, open) {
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
        <span class="sync-scan-meta mono">${meta || ""}</span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner"></div></div>`;
    cards.appendChild(sec);
    registerSection(sec);
    return sec.querySelector(".sync-sec-inner");
  }

  /* ================================================================= status zone */
  function renderStatus() {
    const body = makeSection("pw-sec-status", "status", translate("电源状态"), "", true);
    body.innerHTML = `<div id="pwa-out"></div>`;
    const out = body.querySelector("#pwa-out");

    function render(r) {
      const acBadge = r.ac_online === null
        ? `<span class="iv-kbadge iv-cls">${translate("未知")}</span>`
        : r.ac_online
          ? `<span class="iv-kbadge iv-k-irq">${translate("交流电源")}</span>`
          : `<span class="iv-kbadge iv-k-mem">${translate("电池供电")}</span>`;
      const flags = (r.battery_flag || []).map((f) => translate(FLAG_LABELS[f] || f)).join(" · ") || "—";
      const fmtLife = (v) => (v === null ? "—" : durText(v));
      out.innerHTML = `<div class="pw-status-badges">${acBadge}</div>
        <div class="fa-kv">
          ${kvRow(translate("电池"), r.battery_present ? translate("在场") : translate("无电池"))}
          ${kvRow(translate("电量"), r.battery_percent === null ? "—" : `${r.battery_percent}%`)}
          ${kvRow(translate("电池状态"), esc(flags))}
          ${kvRow(translate("剩余时间"), fmtLife(r.battery_life_seconds))}
          ${kvRow(translate("满充续航"), fmtLife(r.battery_full_life_seconds))}
        </div>`;
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/power/status"));
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  /* ================================================================= capabilities zone */
  function renderCapabilities() {
    const body = makeSection("pw-sec-caps", "caps", translate("睡眠能力"), "", true);
    body.innerHTML = `<div id="pwc-out"></div>`;
    const out = body.querySelector("#pwc-out");

    function render(r) {
      const states = r.sleep_states || {};
      const wake = r.wake_states || {};
      /* standing rule: multi-field data renders as a table, not chips; two
         kv pairs share one row to use the horizontal space */
      const bool = (on, label) =>
        `<div class="fa-kv-row"><span class="k">${esc(label)}</span>` +
        `<span class="v ${on ? "pw-on" : "pw-off"}">${on ? translate("支持") : translate("不支持")}</span></div>`;
      const wakeRow = (label, key) =>
        `<div class="fa-kv-row"><span class="k">${esc(label)}</span>` +
        `<span class="v">${esc(translate(WAKE_LABELS[wake[key]] || wake[key]))}</span></div>`;
      const throttle = r.processor_throttle
        ? `${r.processor_throttle_min}% · ${r.processor_throttle_max}%`
        : translate("不支持");
      const buttons = [
        r.power_button ? translate("电源按钮") : "",
        r.sleep_button ? translate("睡眠按钮") : "",
        r.lid_present ? translate("盖开关") : "",
      ].filter(Boolean).join(" · ") || "—";
      out.innerHTML = `
        <div class="pw-caps">
          ${bool(states.s1, "S1")}
          ${bool(states.s2, "S2")}
          ${bool(states.s3, "S3")}
          ${bool(states.s4, translate("S4（休眠）"))}
          ${bool(states.s5, "S5")}
          ${bool(r.s0_idle, translate("S0 低电量待机"))}
          ${bool(r.hiber_file, translate("休眠文件"))}
          ${bool(r.fast_startup, translate("快速启动"))}
          ${bool(r.s0_idle_connected, translate("连接待机"))}
          ${bool(r.thermal_control, translate("热控制"))}
          ${bool(r.wake_alarm, translate("唤醒警报"))}
          ${bool(r.batteries_present, translate("电池"))}
          ${wakeRow(translate("交流唤醒最低状态"), "ac_online")}
          ${wakeRow(translate("RTC 唤醒最低状态"), "rtc")}
          ${wakeRow(translate("设备唤醒最低状态"), "min_device")}
          ${wakeRow(translate("低延迟默认唤醒"), "default_low_latency")}
          <div class="fa-kv-row"><span class="k">${esc(translate("处理器调频"))}</span><span class="v mono">${esc(throttle)}</span></div>
          <div class="fa-kv-row pw-caps-full"><span class="k">${esc(translate("按钮与开关"))}</span><span class="v mono">${esc(buttons)}</span></div>
        </div>`;
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/power/capabilities"));
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  /* ================================================================= timeouts zone */
  function renderTimeouts() {
    const body = makeSection("pw-sec-timeouts", "timeouts", translate("睡眠与显示超时"), "", false);
    body.innerHTML = `<div id="pwt-out"></div>`;
    const out = body.querySelector("#pwt-out");

    function groupTable(title, rows) {
      const trs = rows.map((s) => `
        <div class="fa-tr cols3 pw-tout mono">
          <span title="${esc(s.guid)}">${esc(s.name || s.guid)}</span>
          <span>${esc(valueText(s.guid, s.ac))}</span>
          <span>${esc(valueText(s.guid, s.dc))}</span>
        </div>`).join("");
      return `<div class="pw-tout-block">
        <div class="pw-tout-title">${esc(title)}</div>
        <div class="fa-thead cols3 pw-tout mono"><span>${translate("设置")}</span><span>${translate("交流")}</span><span>${translate("电池")}</span></div>
        ${trs || `<div class="fa-dim">${esc(translate("无设置"))}</div>`}
      </div>`;
    }

    function render(r) {
      out.innerHTML =
        `<div class="pw-scheme-line"><span class="fa-dim">${esc(r.scheme_name || r.scheme_guid)}</span></div>`
        + groupTable(translate("睡眠"), r.sleep || [])
        + groupTable(translate("显示"), r.display || []);
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/power/timeouts"));
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  /* ================================================================= schemes zone */
  function renderSchemes() {
    const body = makeSection("pw-sec-schemes", "schemes", translate("电源方案"), "", true);
    body.innerHTML = `<div id="pwq-out"></div>`;
    const out = body.querySelector("#pwq-out");

    function render(r) {
      const rows = r.items.map((s) => `
        <div class="fa-tr cols3 pw-scheme mono">
          <span>${esc(s.name || "—")}</span>
          <span class="fa-dim" title="${esc(s.guid)}">${esc(s.guid)}</span>
          <span>${s.active ? `<span class="iv-kbadge iv-k-irq">${translate("当前")}</span>` : ""}</span>
        </div>`).join("");
      out.innerHTML = `<div class="fa-thead cols3 pw-scheme mono"><span>${translate("方案")}</span><span>GUID</span><span></span></div>${rows}`;
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/power/schemes"));
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  renderStatus();
  renderCapabilities();
  renderTimeouts();
  renderSchemes();
}
