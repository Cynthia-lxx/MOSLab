/* Settings — client/server runtime parameters + live terminal mirror.
 *
 * How saved settings take effect:
 * - Embedded client (pywebview): window.pywebview.api.applySettings hot-applies
 *   (port change → restart the service thread; terminal toggle → restart the whole
 *   program with pythonw/python)
 * - Browser mode: settings are persisted and take effect after restarting MOSLab
 *
 * Terminal mirror: SSE (/api/app/logs/stream) pulls ANSI-colored log lines → rendered
 * as colored spans, monospace code font; replays the last 200 lines then appends live.
 * Copy goes through i18n (app.js re-mounts this page on language switch).
 *
 * Driver environment panel: per-machine setup for the mosfault kernel driver
 * (test cert install / driver signing / testsigning) with a one-click UAC run.
 */

import { apiGet, apiSend } from "../api.js";
import { t } from "../i18n.js";
import { esc } from "../kit.js";

const HINT =
  "服务器端口、程序终端开关、服务器模式下自动打开浏览器、终端输出实时镜像。" +
  "内嵌客户端内保存后立即生效；浏览器模式下重启 MOSLab 后生效。设置保存在 data/settings.json。";

/* ANSI SGR → CSS classes (uvicorn palette: levelprefix / status code coloring) */
const ANSI_COLOR = {
  30: "c-gray", 31: "c-red", 32: "c-green", 33: "c-yellow", 34: "c-blue",
  35: "c-magenta", 36: "c-cyan", 37: "c-white",
  90: "c-gray", 91: "c-red", 92: "c-green", 93: "c-yellow", 94: "c-blue",
  95: "c-magenta", 96: "c-cyan", 97: "c-white",
};

function ansiToHtml(text) {
  const parts = String(text).split(/\x1b\[([0-9;]*)m/);
  let out = "", color = "", bold = false;
  const wrap = (seg) => {
    const cls = [color, bold ? "c-bold" : ""].filter(Boolean).join(" ");
    return cls ? `<span class="${cls}">${seg}</span>` : seg;
  };
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i]) out += wrap(esc(parts[i]));
    } else {
      for (const code of parts[i].split(";").filter(Boolean)) {
        if (code === "0") { color = ""; bold = false; }
        else if (code === "1" || code === "22") bold = code === "1";
        else if (code === "39") color = "";
        else if (ANSI_COLOR[code]) color = ANSI_COLOR[code];
      }
    }
  }
  return out;
}

export async function mount(el) {
  // The routing layer has no unmount hook: close the previous mirror stream before re-entering the page
  if (window.__mosES) { window.__mosES.close(); window.__mosES = null; }

  el.innerHTML = "";
  const frag = document.createElement("div");
  frag.innerHTML = `
    <div class="page-head">
      <h1>${t("set.title")}<span class="page-hint" title="${esc(t(HINT))}">?</span></h1>
      <p>${t("set.sub")}</p>
    </div>
    <div class="panel dbg-panel">
      <div class="dbg-row">
        <div class="dbg-label">${t("set.port")}</div>
        <div class="dbg-ctl">
          <input id="set-port" class="dbg-input" inputmode="numeric" maxlength="5" spellcheck="false">
          <span class="dbg-note" id="set-port-note"></span>
        </div>
      </div>
      <div class="dbg-row">
        <div class="dbg-label">${t("set.console")}</div>
        <div class="dbg-ctl">
          <label class="dbg-switch"><input type="checkbox" id="set-console"><i></i><span id="set-console-txt"></span></label>
          <span class="dbg-note">${t("set.console.note")}</span>
        </div>
      </div>
      <div class="dbg-row">
        <div class="dbg-label">${t("set.browser")}</div>
        <div class="dbg-ctl">
          <label class="dbg-switch"><input type="checkbox" id="set-browser"><i></i><span>${t("set.on")}</span></label>
          <span class="dbg-note">${t("set.browser.note")}</span>
        </div>
      </div>
      <div class="dbg-row">
        <div class="dbg-label">${t("set.mirror")}</div>
        <div class="dbg-ctl">
          <label class="dbg-switch"><input type="checkbox" id="set-mirror"><i></i><span>${t("set.live")}</span></label>
          <span class="dbg-note">${t("set.mirror.note")}</span>
        </div>
      </div>
      <div class="dbg-actions">
        <button id="set-save" class="dbg-save" data-tip="${t("保存当前设置")}">${t("set.save")}</button>
        <span id="set-msg" class="dbg-msg"></span>
      </div>
      <div class="dbg-info" id="set-info"></div>
      <div class="dbg-term-wrap" id="set-term-wrap">
        <div class="dbg-term-head">${t("set.term.head")}<span class="live-dot"></span></div>
        <div class="dbg-term" id="set-term"></div>
      </div>
    </div>
    <div class="panel dbg-panel" id="msf-panel">
      <div class="dbg-row">
        <div class="dbg-label">${t("set.msf.title")}</div>
        <div class="dbg-ctl">
          <span id="msf-chip" class="iv-kbadge iv-k-mem mos-fade"></span>
          <button id="msf-run" class="dbg-save" data-tip="${t("set.msf.run.tip")}">${t("set.msf.run")}</button>
        </div>
      </div>
      <div class="dbg-row">
        <div class="dbg-label">${t("set.msf.detail")}</div>
        <div class="dbg-ctl" id="msf-detail"></div>
      </div>
      <div class="dbg-actions">
        <span id="msf-msg" class="dbg-msg"></span>
      </div>
      <div class="dbg-term-wrap" id="msf-log-wrap" style="display:none">
        <div class="dbg-term-head">${t("set.msf.log")}</div>
        <div class="dbg-term" id="msf-log"></div>
      </div>
    </div>`;
  el.appendChild(frag);

  const port = frag.querySelector("#set-port");
  const consoleChk = frag.querySelector("#set-console");
  const consoleTxt = frag.querySelector("#set-console-txt");
  const browser = frag.querySelector("#set-browser");
  const mirror = frag.querySelector("#set-mirror");
  const portNote = frag.querySelector("#set-port-note");
  const msg = frag.querySelector("#set-msg");
  const info = frag.querySelector("#set-info");
  const saveBtn = frag.querySelector("#set-save");
  const termWrap = frag.querySelector("#set-term-wrap");
  const term = frag.querySelector("#set-term");

  consoleChk.addEventListener("change", () => {
    consoleTxt.textContent = consoleChk.checked ? t("set.off") : t("set.on");
  });

  function pushLine(text) {
    const div = document.createElement("div");
    div.className = "term-line";
    div.innerHTML = ansiToHtml(text) || "&nbsp;";
    term.appendChild(div);
    while (term.children.length > 800) term.firstChild.remove();
    term.scrollTop = term.scrollHeight;
  }

  function startMirror() {
    if (window.__mosES) return;
    termWrap.style.display = "";
    const es = new EventSource("/api/app/logs/stream");
    es.onmessage = (e) => {
      try {
        const { text } = JSON.parse(e.data);
        pushLine(text);
      } catch { /* ignore malformed frames */ }
    };
    es.onerror = () => { /* EventSource reconnects automatically */ };
    window.__mosES = es;
  }

  function stopMirror() {
    if (window.__mosES) { window.__mosES.close(); window.__mosES = null; }
    termWrap.style.display = "none";
  }

  const apply = (data) => {
    const s = data.settings;
    port.value = String(s.port);
    consoleChk.checked = !!s.no_console;
    consoleTxt.textContent = consoleChk.checked ? t("set.off") : t("set.on");
    browser.checked = !!s.open_browser;
    mirror.checked = true;
    portNote.textContent = data.effective?.current_port != null
      ? t("set.port.listening", { port: data.effective.current_port }) : "";
    info.innerHTML =
      `${t("set.info.console")}：<b>${data.effective?.console_attached
        ? t("set.info.attached") : t("set.info.detached")}</b>` +
      ` · ${t("set.info.mode")}：<b>${data.effective?.is_client
        ? t("set.info.client") : t("set.info.server")}</b>` +
      ` · ${t("set.info.settingsfile")}：<code>data/settings.json</code>`;
    if (mirror.checked) startMirror(); else stopMirror();
  };

  try {
    apply(await apiGet("/api/app/settings"));
  } catch (err) {
    msg.className = "dbg-msg err";
    msg.textContent = t("set.readfail", { err: err?.message ?? err });
  }

  async function save() {
    const p = Number(port.value);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      msg.className = "dbg-msg err";
      msg.textContent = t("set.port.bad");
      return;
    }
    const payload = {
      port: p,
      no_console: consoleChk.checked,
      open_browser: browser.checked,
    };
    saveBtn.disabled = true;
    msg.className = "dbg-msg";
    try {
      await apiSend("POST", "/api/app/settings", payload);
      if (!mirror.checked) stopMirror(); else startMirror();
      const api = window.pywebview?.api;
      if (api?.applySettings) {
        msg.textContent = t("set.saved.applying");
        const r = await api.applySettings(JSON.stringify(payload));
        msg.className = r?.ok === false ? "dbg-msg err" : "dbg-msg ok";
        msg.textContent = r?.message ?? t("set.saved.applying");
      } else {
        msg.className = "dbg-msg ok";
        msg.textContent = t("set.saved.browser");
      }
    } catch (err) {
      msg.className = "dbg-msg err";
      msg.textContent = t("set.savefail", { err: err?.message ?? err });
    } finally {
      saveBtn.disabled = false;
    }
  }

  saveBtn.addEventListener("click", save);
  port.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });

  /* ---- driver environment (mosfault per-machine setup) ---- */
  const msfChip = frag.querySelector("#msf-chip");
  const msfRun = frag.querySelector("#msf-run");
  const msfMsg = frag.querySelector("#msf-msg");
  const msfDetail = frag.querySelector("#msf-detail");
  const msfLogWrap = frag.querySelector("#msf-log-wrap");
  const msfLog = frag.querySelector("#msf-log");

  const motionScale = () => {
    const v = parseFloat(getComputedStyle(document.documentElement)
      .getPropertyValue("--motion-scale"));
    return Number.isFinite(v) ? v : 1;
  };
  const fadeIn = (el) => {
    const dur = Math.round(160 * motionScale());
    if (dur <= 0 || !el.animate) return;
    el.animate(
      [{ opacity: 0.2, transform: "translateY(3px)" }, { opacity: 1, transform: "none" }],
      { duration: dur, easing: "ease-out" });
  };

  // fixed DOM, targeted updates only (innerHTML rebuilds would kill transitions)
  const detailKeys = ["msf.ts", "msf.root", "msf.pub", "msf.sig"];
  const detailSpans = detailKeys.map((key) => {
    const wrapEl = document.createElement("span");
    wrapEl.className = "msf-detail-item";
    const label = document.createElement("span");
    label.className = "msf-detail-label";
    label.textContent = t(key);
    const badge = document.createElement("span");
    badge.className = "iv-kbadge iv-k-mem";
    wrapEl.appendChild(label);
    wrapEl.appendChild(badge);
    msfDetail.appendChild(wrapEl);
    return badge;
  });

  const setBadge = (el, ok, onText, offText) => {
    const text = ok ? t(onText) : t(offText);
    const cls = `iv-kbadge ${ok ? "iv-k-irq" : "iv-k-mem"}`;
    if (el.textContent !== text || el.className !== cls) {
      el.textContent = text;
      el.className = cls;
      fadeIn(el);
    }
  };

  let msfPollTimer = null;
  function stopMsfPoll() { if (msfPollTimer) { clearInterval(msfPollTimer); msfPollTimer = null; } }

  function renderSetupState(s) {
    const ready = s.testsigning && s.cert_root && s.cert_trusted_publisher
      && s.signature === "Valid";
    const running = s.setup_running;
    setBadge(msfChip, running ? true : ready,
      running ? "set.msf.running" : "set.msf.ready", "set.msf.notready");
    msfChip.classList.toggle("mos-chip-warn", running);
    setBadge(detailSpans[0], s.testsigning, "set.on", "set.off");
    setBadge(detailSpans[1], s.cert_root, "set.on", "set.off");
    setBadge(detailSpans[2], s.cert_trusted_publisher, "set.on", "set.off");
    setBadge(detailSpans[3], s.signature === "Valid", "set.msf.sig.ok", "set.msf.sig.none");
    msfRun.disabled = running || !s.script_found || !s.sys_found;
    if (s.setup_result) {
      const r = s.setup_result;
      if (r.ok === true) {
        msfMsg.className = "dbg-msg ok";
        msfMsg.textContent = t("set.msf.done");
      } else if (r.error === "uac_declined") {
        msfMsg.className = "dbg-msg err";
        msfMsg.textContent = t("set.msf.decline");
      } else if (r.error === "timeout") {
        msfMsg.className = "dbg-msg err";
        msfMsg.textContent = t("set.msf.timeout");
      } else if (r.error || r.ok === false) {
        msfMsg.className = "dbg-msg err";
        msfMsg.textContent = t("set.msf.fail");
      }
      const lines = Array.isArray(r.log) ? r.log : [];
      if (lines.length) {
        msfLog.textContent = "";
        lines.forEach((line, i) => {
          const div = document.createElement("div");
          div.className = "term-line";
          div.textContent = line || " ";
          div.style.animationDelay = `${Math.min(i, 16) * 20}ms`;
          msfLog.appendChild(div);
        });
        msfLogWrap.style.display = "";
        msfLogWrap.classList.add("mos-fade");
        msfLog.scrollTop = msfLog.scrollHeight;
      }
      if (!running) stopMsfPoll();
    } else {
      msfMsg.textContent = "";
    }
  }

  async function pollSetupOnce() {
    try {
      renderSetupState(await apiGet("/api/crashlab/mosfault/setup"));
    } catch { /* server unreachable: keep last state */ }
  }

  function watchSetup() {
    stopMsfPoll();
    msfPollTimer = setInterval(pollSetupOnce, 2000);
    pollSetupOnce();
  }

  msfRun.addEventListener("click", async () => {
    msfRun.disabled = true;
    msfMsg.className = "dbg-msg";
    try {
      const r = await apiSend("POST", "/api/crashlab/mosfault/setup");
      if (r?.started) {
        msfMsg.textContent = t("set.msf.uac");
        msfLogWrap.style.display = "none";
        watchSetup();
      } else if (r?.busy) {
        msfMsg.textContent = t("set.msf.uac");
        watchSetup();
      }
    } catch (err) {
      msfMsg.className = "dbg-msg err";
      msfMsg.textContent = t("set.msf.failerr", { err: err?.message ?? err });
    }
  });

  pollSetupOnce();
}
