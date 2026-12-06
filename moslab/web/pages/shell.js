/* Shell — 内嵌终端：xterm.js 前端 + ConPTY 会话（/ws/shell，一连接一会话）。
 *
 * 终端配色取当前主题 token（跟主题切换走，切换语言/主题时由 i18n 重挂本页刷新）。
 * fit：容器尺寸变化时同步 xterm 与 PTY。
 */

import { t } from "../i18n.js";

const wsProto = location.protocol === "https:" ? "wss:" : "ws:";

function readToken(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

function themeColors() {
  return {
    background: readToken("--ui-surface-sunken", "#101010"),
    foreground: readToken("--ui-text", "#d9d9d9"),
    cursor: readToken("--ui-accent", "#4fc1ff"),
    cursorAccent: readToken("--ui-surface", "#141414"),
    selectionBackground: readToken("--ui-accent", "#4fc1ff") + "55",
  };
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${t("sh.title")}</h1>
      <p>${t("sh.sub")}</p>
    </div>
    <div class="sh-wrap" id="sh-wrap">
      <div class="sh-term" id="sh-term"></div>
      <div class="sh-restart-row">
        <button id="sh-restart" class="ntl-action-btn" hidden>${t("sh.restart")}</button>
      </div>
    </div>`;
  const termEl = el.querySelector("#sh-term");
  const restartBtn = el.querySelector("#sh-restart");
  const wrap = el.querySelector("#sh-wrap");

  let ws = null;
  let term = null;
  let fit = null;
  let closed = false;

  function showRestart(msg) {
    if (closed) return;
    closed = true;
    if (term) term.writeln(`\r\n\x1b[90m${msg}\x1b[0m`);
    restartBtn.hidden = false;
  }

  function start() {
    closed = false;
    restartBtn.hidden = true;

    term = new Terminal({
      fontFamily: 'Cascadia Code, "Cascadia Mono", Consolas, monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 4000,
      theme: themeColors(),
    });
    fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(termEl);
    fit.fit();

    ws = new WebSocket(`${wsProto}//${location.host}/ws/shell`);
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "output") term.write(m.data);
      else if (m.type === "exit") showRestart(`${t("sh.exited")} (code ${m.code ?? "?"})`);
    };
    ws.onclose = () => showRestart(t("sh.disconnected"));
    ws.onerror = () => { /* onclose 会跟进 */ };

    term.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data: d }));
    });

    const syncSize = () => {
      if (!fit || closed) return;
      try {
        fit.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      } catch { /* 容器尚未布局 */ }
    };
    window.addEventListener("resize", syncSize);
    const ro = new ResizeObserver(syncSize);
    ro.observe(wrap);
    syncSize();
  }

  restartBtn.addEventListener("click", () => {
    termEl.replaceChildren();
    start();
  });

  start();
}
