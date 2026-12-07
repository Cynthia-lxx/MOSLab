/* Shell — 多会话终端（Windows Terminal 式标签条）。
 *
 * 每个标签 = 独立 ConPTY 会话（独立 WebSocket）；隐藏标签的 xterm 实例保留缓冲。
 * 「+」按当前下拉选择的 shell 新建；标签可单独关闭；会话退出后标签进入结束态。
 */

import { apiGet, apiPost } from "../api.js";
import { t } from "../i18n.js";

const wsProto = location.protocol === "https:" ? "wss:" : "ws:";

// 会话持久化 store：SPA 内切页销毁页面 DOM，但模块状态常驻——
// sessions/activeIdx 跨导航保留，重挂载时把原 pane 元素整体移回新容器，
// xterm 缓冲、WebSocket 连接、结束态全部原地续用。
const store = { sessions: [], activeIdx: -1, initialized: false, shells: [] };

// 默认 shell 兜底：列表未就绪也能开会话（WS ?shell= 未知 id 时服务端回退 powershell）
const DEFAULT_SHELL = { id: "powershell", name: "PowerShell" };

// 性能埋点：window.__shPerf 暴露累计计数（fit/sync/ro/rAF 次数与 mount 耗时），
// 供无头诊断与人工 console 观察主线程是否被 RO→fit 反馈循环饱和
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
  // 渐进就绪（提效准则）：骨架立即上屏，shell 列表后台跟进——
  // mount 不 await 任何网络请求，首访延迟与探测耗时彻底解耦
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
      <button id="sh-new" class="sh-add" title="${t("sh.new")}">＋</button>
      <button id="sh-scan" class="sh-scan" title="${t("sh.scanTip")}">${t("sh.scan")}</button>
    </div>
    <div class="sh-panes" id="sh-panes"></div>`;

  const tabsEl = el.querySelector("#sh-tabs");
  const panesEl = el.querySelector("#sh-panes");
  const pick = el.querySelector("#sh-shellpick");
  const newBtn = el.querySelector("#sh-new");
  const scanBtn = el.querySelector("#sh-scan");

  const sessions = store.sessions;   // 与模块级 store 共享同一数组：旧监听器依然有效
  let activeIdx = store.activeIdx;

  // shell 选择下拉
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

  // shell 列表后台刷新：到达即填充选择器（mount 期间同步零等待）
  apiGet("/api/shell/shells").then(({ items }) => {
    store.shells = items;
    shells = items;
    defaultShell = shells.find((s) => s.id === "powershell") ?? shells[0] ?? DEFAULT_SHELL;
    renderPicker();
    window.__shPerf.mountApiMs = Math.round(performance.now() - _mountT0);   // 实为列表就绪耗时
  }).catch(() => {});

  // 深层扫描：秒级 PATH 全扫，仅手动触发；完成后刷新选择器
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
      name.title = s.name;
      name.addEventListener("click", () => activate(i));
      const close = document.createElement("button");
      close.type = "button";
      close.className = "sh-tab-close";
      close.textContent = "×";
      close.title = t("sh.close");
      close.addEventListener("click", (e) => { e.stopPropagation(); closeSession(i); });
      tab.append(name, close);
      tabsEl.appendChild(tab);
    });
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
      } catch { /* 布局未就绪 */ }
    });
  }

  function closeSession(i) {
    const s = sessions[i];
    if (!s) return;
    if (s._onWinResize) window.removeEventListener("resize", s._onWinResize);
    try { s.ws.close(); } catch { /* 已断开 */ }
    try { s.term.dispose(); } catch { /* 已释放 */ }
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

    const pane = document.createElement("div");
    pane.className = "sh-pane";
    const termEl = document.createElement("div");
    termEl.className = "sh-term";
    pane.appendChild(termEl);
    panesEl.appendChild(pane);

    const session = { shellId: meta.id, name: meta.name, pane, ws: null, term: null, fit: null, ended: false };

    const showEnd = (msg) => {
      session.ended = true;
      renderTabs();
      if (session.term) session.term.writeln(`\r\n\x1b[90m${msg}\x1b[0m`);
    };

    const term = new Terminal({
      fontFamily: 'Cascadia Code, "Cascadia Mono", Consolas, monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 2000,   // 缓冲越大隐藏→可见重渲染越贵，2000 行是流畅与容量的平衡
      theme: themeColors(),
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(termEl);
    // Ctrl+C 语义（VS Code/Windows Terminal 同款）：有选区=复制并清选区（下一次
    // Ctrl+C 即发 SIGINT）；无选区=xterm 默认发送 \x03。否则选区残留时反复
    // 按 Ctrl+C 永远在复制，前台程序永远无法中断（用户实测踩坑）。
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type === "keydown" && ev.ctrlKey && !ev.altKey && !ev.metaKey
          && (ev.key === "c" || ev.key === "C")) {
        if (term.hasSelection()) {
          try {
            navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
            window.__shPerf = window.__shPerf || {};
            window.__shPerf.ctrlCopy = (window.__shPerf.ctrlCopy || 0) + 1;
          } catch { /* 剪贴板不可用时静默 */ }
          term.clearSelection();
          return false;   // 已按复制处理，本次不发中断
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

    const ws = new WebSocket(`${wsProto}//${location.host}/ws/shell?shell=${encodeURIComponent(meta.id)}`);
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "output") term.write(m.data);
      else if (m.type === "exit") showEnd(`${t("sh.exited")} (code ${m.code ?? "?"})`);
    };
    ws.onclose = () => showEnd(t("sh.disconnected"));
    ws.onerror = () => { /* onclose 跟进 */ };

    // 尺寸同步：rAF 合并（一帧最多一次 fit），且仅对「当前可见的活动会话」生效——
    // 隐藏标签的 ResizeObserver 触发与 fit 都是纯浪费，也是切换标签卡顿的主因
    let rafPending = false;
    const syncSize = () => {
      window.__shPerf.sync++;
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        window.__shPerf.raf++;
        // 活动位读模块级 store：旧挂载遗留的监听器也能拿到当前真实活动会话
        if (session.ended || store.sessions[store.activeIdx] !== session) return;
        if (session.pane.style.display === "none") return;
        try {
          window.__shPerf.fit++;
          fit.fit();
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
          }
        } catch { /* 布局未就绪 */ }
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
    // 重挂载：把既有会话的 pane 元素整体移回新容器（appendChild 对已挂载
    // 节点是移动语义），xterm 缓冲/WS/结束态随之原地恢复；此前处于
    // 活动位的标签保持活动，激活路径会触发 fit + resize 重同步
    sessions.forEach((s) => panesEl.appendChild(s.pane));
    renderTabs();
    activate(Math.min(Math.max(activeIdx, 0), sessions.length - 1));
  } else if (!store.initialized) {
    // 本页首次进入：立即自动开默认会话（不等 shell 列表——ready 即上）
    openSession(defaultShell?.id ?? DEFAULT_SHELL.id);
  }
  store.initialized = true;
  window.__shPerf.mountMs = Math.round(performance.now() - _mountT0);
}
