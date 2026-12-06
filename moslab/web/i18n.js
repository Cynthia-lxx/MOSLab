/* i18n — 轻量双语（zh 默认 / en）。
 *
 * 约定与 vendor 组件一致：
 * - globalThis.UIReference.i18n = 当前词典（组件按 data-i18n-key 自解析）
 * - document 派发 "ui-i18n-change"（组件监听并重解析标签）
 * - 应用侧用 t(key) 取词、applyDom() 刷新 [data-i18n-key] 文本
 * - 语言持久化 localStorage("moslab-lang")，切换即时生效、刷新保持
 */

const DICTS = {
  zh: {
    "nav.settings": "设置",
    "nav.set.server": "运行参数",
    "nav.set.appearance": "外观",

    "nav.basics": "基础",
    "nav.b.syscalls": "系统调用",
    "nav.b.shell": "Shell",
    "nav.b.win32": "Win32 API",
    "nav.b.addr": "地址空间",

    "sys.title": "系统调用",
    "sh.title": "Shell",
    "w32.title": "Win32 API",
    "as.title": "地址空间",

    "ph.coming": "此模块尚未实现。",

    "app.title": "外观",
    "app.sub": "主题与语言的即时切换，偏好保存在本地浏览器。",
    "app.theme": "主题",
    "app.theme.note": "立即生效；下次打开自动恢复上次选择",
    "app.lang": "语言",
    "app.lang.note": "立即生效，侧栏与所有页面同步切换",

    "set.title": "运行参数",
    "set.sub": "客户端 / 服务器运行参数。内嵌客户端内保存即热应用；浏览器模式重启 MOSLab 后生效。",
    "set.port": "服务器端口",
    "set.port.listening": "当前监听 {port}",
    "set.console": "程序终端",
    "set.console.note": "开 = python.exe 带控制台；关 = pythonw.exe 无终端静默运行（切换时程序会自动重启）",
    "set.browser": "自动打开浏览器",
    "set.browser.note": "仅服务器模式启动时生效；内嵌客户端忽略",
    "set.mirror": "终端输出镜像",
    "set.mirror.note": "在下方以等宽代码字体实时显示服务端日志（颜色与终端一致）",
    "set.save": "保存并应用",
    "set.term.head": "服务输出 · 实时 · 回放最近 200 行",
    "set.info.console": "控制台",
    "set.info.attached": "已附加",
    "set.info.detached": "未附加",
    "set.info.mode": "运行形态",
    "set.info.client": "内嵌客户端",
    "set.info.server": "浏览器/服务器",
    "set.info.settingsfile": "设置文件",
    "set.saved.browser": "已保存——浏览器模式下重启 MOSLab 后生效",
    "set.saved.applying": "已保存，客户端热应用中…",
    "set.readfail": "读取失败：{err}",
    "set.savefail": "保存失败：{err}",
    "set.port.bad": "端口必须是 1-65535 的整数",
    "set.on": "开",
    "set.off": "关",
    "set.live": "实时",

    "加载中…": "Loading…",
    "未知错误": "Unknown error",
  },

  en: {
    "nav.settings": "Settings",
    "nav.set.server": "Runtime",
    "nav.set.appearance": "Appearance",

    "nav.basics": "Basics",
    "nav.b.syscalls": "Syscalls",
    "nav.b.shell": "Shell",
    "nav.b.win32": "Win32 API",
    "nav.b.addr": "Address Space",

    "sys.title": "Syscalls",

    /* ---- syscalls 页（中文原文作 key，此处只维护 en 映射）---- */
    "只读白名单：调用在本服务器进程内执行；名单外的 Nt* 一律拒绝。": "Read-only whitelist: calls run inside this server process; any Nt* outside the list is rejected.",
    "从左侧选择一个调用。": "Pick a call from the left.",
    "信息类": "Info class",
    "有副作用": "effect",
    "只读": "read-only",
    "执行": "Run",
    "执行中…": "Running…",
    "尚无执行结果。": "No result yet.",
    "调用失败": "Call failed",
    "按名称过滤…": "Filter by name…",
    "全部": "All",
    "符号": "Symbol",
    "类别": "Category",
    "转发": "Forwarder",
    "差异要点": "Key differences",
    "调用台": "Invoke",
    "导出普查": "Export census",
    "对照": "Mapping",
    "系统调用": "Syscalls",
    "Windows 的真实系统调用层：ntdll!Nt* Native API。三层结构见「对照」视图；本页调用均为只读白名单。": "Windows' real syscall layer: ntdll!Nt* Native API. See the Mapping view for the three-layer structure; all invocations here are read-only whitelist.",
    "共 {n} 个导出 · 命中 {m} 个 · 显示前 {lim} 个": "{n} exports · {m} matched · showing first {lim}",

    "sh.title": "Shell",
    "w32.title": "Win32 API",
    "as.title": "Address Space",

    "ph.coming": "This module is not implemented yet.",

    "app.title": "Appearance",
    "app.sub": "Instant theme and language switching; preferences are stored in this browser.",
    "app.theme": "Theme",
    "app.theme.note": "Applies immediately; restored on next launch",
    "app.lang": "Language",
    "app.lang.note": "Applies immediately across the sidebar and all pages",

    "set.title": "Runtime",
    "set.sub": "Client / server runtime options. Applied hot inside the desktop client; restart MOSLab in browser mode.",
    "set.port": "Server port",
    "set.port.listening": "listening on {port}",
    "set.console": "Program console",
    "set.console.note": "On = python.exe with console; Off = pythonw.exe silent (the app restarts itself when toggled)",
    "set.browser": "Auto-open browser",
    "set.browser.note": "Server mode only; ignored by the desktop client",
    "set.mirror": "Terminal mirror",
    "set.mirror.note": "Live server log below, monospace and colored exactly like the terminal",
    "set.save": "Save & apply",
    "set.term.head": "Server output · live · last 200 lines replayed",
    "set.info.console": "Console",
    "set.info.attached": "attached",
    "set.info.detached": "not attached",
    "set.info.mode": "Mode",
    "set.info.client": "desktop client",
    "set.info.server": "browser/server",
    "set.info.settingsfile": "Settings file",
    "set.saved.browser": "Saved — restart MOSLab to take effect in browser mode",
    "set.saved.applying": "Saved, applying in client…",
    "set.readfail": "Load failed: {err}",
    "set.savefail": "Save failed: {err}",
    "set.port.bad": "Port must be an integer between 1 and 65535",
    "set.on": "On",
    "set.off": "Off",
    "set.live": "live",

    "加载中…": "Loading…",
    "未知错误": "Unknown error",
  },
};

let lang = localStorage.getItem("moslab-lang") === "zh" ? "zh" : "en";

export function t(key, params) {
  let s = DICTS[lang][key] ?? DICTS.zh[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  }
  return s;
}

export function getLang() {
  return lang;
}

/** 切换语言：更新 UIReference 全局词典 → 刷 [data-i18n-key] → 派发组件级刷新事件。 */
export function setLang(next) {
  if (!DICTS[next] || next === lang) return lang;
  lang = next;
  localStorage.setItem("moslab-lang", lang);
  globalThis.UIReference = { ...(globalThis.UIReference ?? {}), i18n: DICTS[lang] };
  applyDom();
  document.dispatchEvent(new CustomEvent("ui-i18n-change"));
  return lang;
}

/** 刷新 i18n 标记的 DOM：
 * - [data-i18n-key] → textContent（有 Shadow Root 的组件自解析，跳过）
 * - [data-i18n-ph]  → placeholder（输入框）
 * - [data-i18n-title] → title 属性 */
export function applyDom(root = document) {
  root.querySelectorAll("[data-i18n-key]").forEach((el) => {
    if (el.shadowRoot) return;   // ui-button/ui-tabs 等组件按 ui-i18n-change 自刷新
    el.textContent = t(el.dataset.i18nKey);
  });
  root.querySelectorAll("[data-i18n-ph]").forEach((el) => {
    el.setAttribute("placeholder", t(el.dataset.i18nPh));
  });
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.dataset.i18nTitle));
  });
}

globalThis.UIReference = { ...(globalThis.UIReference ?? {}), i18n: DICTS[lang] };
