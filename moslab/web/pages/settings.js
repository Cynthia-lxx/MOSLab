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
 */

import { apiGet, apiSend } from "../api.js";
import { t } from "../i18n.js";

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
  }[c]));
}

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
      <h1>${t("set.title")}<span class="page-hint" title="${esc(HINT)}">?</span></h1>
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
}
