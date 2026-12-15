/* Shell — multi-session terminal (Windows Terminal-style tab bar).
 *
 * Each tab = an independent ConPTY session (its own WebSocket); hidden tabs keep
 * their xterm instance's buffer alive.
 * "+" opens a new session with the shell selected in the dropdown; tabs can be
 * closed individually; after a session exits, its tab enters the ended state.
 */

import { apiGet, apiPost } from "../api.js";
import { t } from "../i18n.js";

const wsProto = location.protocol === "https:" ? "wss:" : "ws:";

// Session persistence store: switching pages in the SPA destroys the page DOM, but module
// state persists — sessions/activeIdx survive across navigation, and on re-mount the
// original pane elements are moved wholesale back into the new container; xterm buffers,
// WebSocket connections, and ended states all resume in place.
const store = { sessions: [], activeIdx: -1, initialized: false, shells: [] };

// Default shell fallback: sessions can open before the list is ready (the server falls
// back to powershell when WS ?shell= has an unknown id)
const DEFAULT_SHELL = { id: "powershell", name: "PowerShell" };

// Performance instrumentation: window.__shPerf exposes cumulative counters
// (fit/sync/ro/rAF counts and mount duration) for headless diagnostics and manual
// console checks of whether the main thread is saturated by the RO→fit feedback loop
window.__shPerf = { fit: 0, sync: 0, ro: 0, raf: 0, mountMs: 0, roErrors: 0 };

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
  const _mountT0 = performance.now();
  // Progressive readiness (efficiency guideline): the skeleton paints immediately and the
  // shell list follows in the background — mount never awaits any network request, fully
  // decoupling first-visit latency from probe duration
  let shells = store.shells;
  let defaultShell = shells.find((s) => s.id === "powershell") ?? shells[0] ?? null;

  el.innerHTML = `
    <div class="page-head">
      <h1>${t("sh.title")}</h1>
      <p>${t("sh.sub")}</p>
    </div>
    <div class="sh-tabbar">
      <div class="sh-tabs" id="sh-tabs"></div>
      <select id="sh-shellpick" class="sh-shellpick" title="${t("sh.pick")}"></select>
      <label class="sh-si" title="${t("sh.siTip")}">
        <input type="checkbox" id="sh-si" ${localStorage.getItem("moslab-sh-si") !== "0" ? "checked" : ""}>
        <span>${t("sh.si")}</span>
      </label>
      <button id="sh-new" class="sh-add" data-tip="${t("sh.new")}">＋</button>
      <button id="sh-scan" class="sh-scan" data-tip="${t("sh.scanTip")}">${t("sh.scan")}</button>
    </div>
    <div class="sh-panes" id="sh-panes"></div>`;

  const tabsEl = el.querySelector("#sh-tabs");
  const panesEl = el.querySelector("#sh-panes");
  const pick = el.querySelector("#sh-shellpick");
  const newBtn = el.querySelector("#sh-new");
  const scanBtn = el.querySelector("#sh-scan");

  const sessions = store.sessions;   // shares the same array as the module-level store: old listeners keep working
  let activeIdx = store.activeIdx;

  // Shell selection dropdown
  function renderPicker() {
    const prev = pick.value;
    pick.replaceChildren();
    for (const s of shells) {
      const opt = document.createElement("option");
      opt.value = s.id;
      opt.textContent = s.name;
      pick.appendChild(opt);
    }
    pick.value = shells.some((s) => s.id === prev) ? prev : (shells[0]?.id ?? "");
    defaultShell = shells.find((s) => s.id === pick.value) ?? shells[0] ?? DEFAULT_SHELL;
  }
  renderPicker();

  // Shell list refresh in the background: fills the picker as soon as it arrives (zero sync waiting during mount)
  apiGet("/api/shell/shells").then(({ items }) => {
    store.shells = items;
    shells = items;
    defaultShell = shells.find((s) => s.id === "powershell") ?? shells[0] ?? DEFAULT_SHELL;
    renderPicker();
    window.__shPerf.mountApiMs = Math.round(performance.now() - _mountT0);   // actually the list-ready duration
  }).catch(() => {});

  // Deep scan: second-level full PATH scan, manually triggered only; refreshes the picker when done
  scanBtn.addEventListener("click", async () => {
    if (scanBtn.disabled) return;
    scanBtn.disabled = true;
    scanBtn.textContent = t("sh.scanning");
    try {
      const r = await apiPost("/api/shell/scan");
      const fresh = await apiGet("/api/shell/shells");
      shells = fresh.items;
      renderPicker();
      scanBtn.textContent = `${t("sh.scan")} (+${r.scanned_new})`;
    } catch {
      scanBtn.textContent = t("sh.scanFail");
    } finally {
      scanBtn.disabled = false;
      setTimeout(() => { scanBtn.textContent = t("sh.scan"); }, 3000);
    }
  });

  function renderTabs() {
    tabsEl.replaceChildren();
    sessions.forEach((s, i) => {
      const tab = document.createElement("div");
      tab.className = "sh-tab" + (i === activeIdx ? " active" : "");
      const name = document.createElement("span");
      name.className = "sh-tab-name";
      name.textContent = s.ended ? `${s.name} · ${t("sh.exitedShort")}` : s.name;
      name.title = s.cwd ? `${s.name} · ${s.cwd}` : s.name;
      name.addEventListener("click", () => activate(i));
      const close = document.createElement("button");
      close.type = "button";
      close.className = "sh-tab-close";
      close.textContent = "×";
      close.title = t("sh.close");
      close.addEventListener("click", (e) => { e.stopPropagation(); closeSession(i); });
      tab.append(name, close);
      // OSC 9;4 progress: slim bar along the tab's bottom edge (indeterminate
      // pulses, error turns red, state 0 clears — WT semantics)
      if (s.progress && !s.ended) {
        const bar = document.createElement("span");
        bar.className = "sh-tab-prog"
          + (s.progress.state === 4 ? " err" : s.progress.state === 3 ? " indet" : "");
        bar.style.width = s.progress.state === 3 ? "100%" : `${s.progress.prog}%`;
        tab.appendChild(bar);
      }
      tabsEl.appendChild(tab);
    });
  }

  function renderStatus(s) {
    if (!s.statusEl) return;
    const cwd = s.cwd || "—";
    s.statusEl.textContent = `${cwd} · ${t("sh.cmds")} ${s.cmds}` + (s.fails ? ` · ${t("sh.fails")} ${s.fails}` : "");
    s.statusEl.title = cwd;
  }

  function activate(i) {
    if (i < 0 || i >= sessions.length) return;
    activeIdx = i;
    store.activeIdx = i;
    sessions.forEach((s, k) => {
      s.pane.style.display = k === i ? "" : "none";
    });
    renderTabs();
    const s = sessions[i];
    requestAnimationFrame(() => {
      try {
        s.fit.fit();
        s.term.focus();
        if (s.ws.readyState === WebSocket.OPEN) {
          s.ws.send(JSON.stringify({ type: "resize", cols: s.term.cols, rows: s.term.rows }));
        }
      } catch { /* layout not ready */ }
    });
  }

  function closeSession(i) {
    const s = sessions[i];
    if (!s) return;
    if (s._onWinResize) window.removeEventListener("resize", s._onWinResize);
    try { s.ws.close(); } catch { /* already disconnected */ }
    try { s.term.dispose(); } catch { /* already disposed */ }
    s.pane.remove();
    sessions.splice(i, 1);
    if (sessions.length === 0) {
      activeIdx = -1;
      store.activeIdx = -1;
    } else {
      activate(Math.min(i, sessions.length - 1));
      return;
    }
    renderTabs();
  }

  function openSession(shellId) {
    const meta = shells.find((s) => s.id === shellId) ?? defaultShell ?? DEFAULT_SHELL;
    const siOn = el.querySelector("#sh-si").checked;
    localStorage.setItem("moslab-sh-si", siOn ? "1" : "0");

    const pane = document.createElement("div");
    pane.className = "sh-pane";
    const termEl = document.createElement("div");
    termEl.className = "sh-term";
    const statusEl = document.createElement("div");
    statusEl.className = "sh-status mono";
    pane.append(termEl, statusEl);
    panesEl.appendChild(pane);

    const session = {
      shellId: meta.id, name: meta.name, pane, ws: null, term: null, fit: null, ended: false,
      // shell integration state (OSC 133 / 9;9 / 9;4 / title)
      si: false,          // true once a real 133;A arrives (injection or the shell itself)
      cwd: "",
      cmds: 0, fails: 0,
      progress: null,
      mark: null,         // marker on the current prompt line (integrated mode)
      statusEl,
    };
    renderStatus(session);

    const showEnd = (msg) => {
      session.ended = true;
      session.progress = null;
      renderTabs();
      if (session.term) session.term.writeln(`\r\n\x1b[90m${msg}\x1b[0m`);
    };

    const term = new Terminal({
      // CJK glyphs fall through the mono fonts to Microsoft YaHei (SimSun, the
      // canvas fallback, looks bad); keep the chain ASCII-first so latin stays crisp
      fontFamily: 'Cascadia Code, "Cascadia Mono", Consolas, "Microsoft YaHei", monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 2000,   // the larger the buffer, the costlier hidden→visible re-renders; 2000 lines balances smoothness and capacity
      theme: themeColors(),
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(termEl);

    /* ---- shell integration: OSC parsing (terminal-main refs-terminal.md) ----
     * 133;A prompt start / 133;B command start / 133;C output start /
     * 133;D;<exit> command end — the prompt line gets a faint full-line tint
     * (green success / red failure) via a line decoration; exit codes parse
     * failures fall back to null (WT clamps garbage to UINT_MAX, we stay null). */
    const tintFor = (exit) => exit === null ? "rgba(136,136,136,0.10)"
      : exit === 0 ? "rgba(63,178,111,0.14)" : "rgba(214,84,84,0.18)";
    function closeBlock(exit) {
      if (session.mark) {
        try {
          term.registerDecoration({ marker: session.mark, width: 1,
            backgroundColor: tintFor(exit) });
        } catch { /* decoration API unavailable */ }
        session.mark.dispose();
        session.mark = null;
      }
      session.cmds++;
      if (exit !== null && exit !== 0) session.fails++;
      renderStatus(session);
    }
    term.parser.registerOscHandler(133, (data) => {
      const parts = data.split(";");
      if (parts[0] === "A") {
        session.si = true;
        session.mark = term.registerMarker(0);   // prompt line, tracks reflow
      } else if (parts[0] === "D") {
        const exit = parts.length > 1 && /^\d+$/.test(parts[1]) ? parseInt(parts[1], 10) : null;
        closeBlock(exit);
      }
      return false;
    });
    // OSC 9 (ConEmu): 9;9;<cwd> working directory, 9;4;<state>;<progress> progress
    term.parser.registerOscHandler(9, (data) => {
      if (data.startsWith("9;")) {
        session.cwd = data.slice(2);
        renderStatus(session);
        renderTabs();
        return true;
      }
      if (data.startsWith("4;")) {
        const seg = data.split(";");
        const state = parseInt(seg[1], 10);
        if (Number.isNaN(state) || state < 0 || state > 4) return true;   // WT rejects state>4
        const prog = Math.min(100, parseInt(seg[2], 10) || 0);           // WT clamps to 100
        session.progress = state === 0 ? null : { state, prog };
        renderTabs();
        return true;
      }
      return false;
    });
    // OSC 0/2 titles → tab name, capped at 1000 chars (xterm/WT convention)
    const onTitle = (data) => {
      if (!data) return false;
      session.name = data.slice(0, 1000);
      renderTabs();
      return true;
    };
    term.parser.registerOscHandler(0, onTitle);
    term.parser.registerOscHandler(2, onTitle);
    // No integration: Enter still yields a command count (fallback marks, unknown exits)
    // — integrated sessions get the real exit code from 133;D instead.
    term.onData((d) => {
      if (d === "\r" && !session.si && !session.ended) {
        session.cmds++;
        renderStatus(session);
      }
    });
    // Ctrl+C semantics (same as VS Code/Windows Terminal): with a selection = copy and
    // clear it (the next Ctrl+C sends SIGINT); without a selection = xterm's default \x03.
    // Otherwise, with a leftover selection, repeated Ctrl+C would always copy and the
    // foreground program could never be interrupted (learned the hard way).
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === "keydown" && ev.ctrlKey && !ev.altKey && !ev.metaKey
          && (ev.key === "c" || ev.key === "C")) {
        if (term.hasSelection()) {
          try {
            navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
            window.__shPerf = window.__shPerf || {};
            window.__shPerf.ctrlCopy = (window.__shPerf.ctrlCopy || 0) + 1;
          } catch { /* stay silent when the clipboard is unavailable */ }
          term.clearSelection();
          return false;   // handled as copy; no interrupt this time
        }
        window.__shPerf = window.__shPerf || {};
        window.__shPerf.ctrlSigint = (window.__shPerf.ctrlSigint || 0) + 1;
      }
      return true;
    });
    term.onData((d) => {
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify({ type: "input", data: d }));
      }
    });

    const ws = new WebSocket(`${wsProto}//${location.host}/ws/shell?shell=${encodeURIComponent(meta.id)}&si=${siOn ? 1 : 0}`);
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "output") term.write(m.data);
      else if (m.type === "exit") showEnd(`${t("sh.exited")} (code ${m.code ?? "?"})`);
    };
    ws.onclose = () => showEnd(t("sh.disconnected"));
    ws.onerror = () => { /* onclose follows up */ };

    // Size sync: merged with rAF (at most one fit per frame), and only for the currently
    // visible active session — ResizeObserver triggers and fit calls for hidden tabs are
    // pure waste and the main cause of tab-switch jank
    let rafPending = false;
    const syncSize = () => {
      window.__shPerf.sync++;
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        window.__shPerf.raf++;
        // Active index read from the module-level store: listeners left over from an old mount still get the real current active session
        if (session.ended || store.sessions[store.activeIdx] !== session) return;
        if (session.pane.style.display === "none") return;
        try {
          window.__shPerf.fit++;
          fit.fit();
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
          }
        } catch { /* layout not ready */ }
      });
    };
    window.addEventListener("resize", syncSize);
    session._onWinResize = syncSize;
    const ro = new ResizeObserver((entries) => {
      window.__shPerf.ro++;
      syncSize();
    });
    ro.observe(pane);

    Object.assign(session, { ws, term, fit });
    sessions.push(session);
    activate(sessions.length - 1);
  }

  newBtn.addEventListener("click", () => openSession(pick.value));
  pick.addEventListener("change", () => { defaultShell = shells.find((s) => s.id === pick.value); });

  if (sessions.length > 0) {
    // Re-mount: move existing sessions' pane elements wholesale back into the new
    // container (appendChild on an already-mounted node is a move), restoring xterm
    // buffers/WS/ended state in place; tabs previously in the active slot stay active,
    // and the activation path triggers fit + resize resync
    sessions.forEach((s) => panesEl.appendChild(s.pane));
    sessions.forEach(renderStatus);
    renderTabs();
    activate(Math.min(Math.max(activeIdx, 0), sessions.length - 1));
  } else if (!store.initialized) {
    // First visit to this page: auto-open a default session immediately (don't wait for
    // the shell list — go as soon as ready)
    openSession(defaultShell?.id ?? DEFAULT_SHELL.id);
  }
  store.initialized = true;
  window.__shPerf.mountMs = Math.round(performance.now() - _mountT0);
}
