/* Two-level sidebar navigation (data-driven).
 *
 * 结构约定：
 * - 第一级：分组（children 数组）或直达叶子（route）。
 *   分组默认收起（只显示第一级）；点击组头展开/收起；
 *   访问组内任一子路由时自动展开并高亮，展开状态持久化到 localStorage。
 * - 新页面在 NAV_TREE 追加条目即可，无需改 index.html。
 *
 * 入场动画（motion.css 的 ntl-nav-in）依赖元素上的 --ui-index：
 * buildNav 只在启动时构建一次并内联写入索引，不会重置已结束的动画。
 *
 * 跨功能交接新消息点：有 待消费 handoff 对象 的功能路由亮点
 * （handoff.js 落盘/消费时广播 handoff-update，syncNav 与该事件都会刷新）。
 */

import { pendingTargets } from "./handoff.js";

export const THEMES = [
  { name: "red", hue: 0 }, { name: "orange", hue: 45 }, { name: "lime", hue: 90 },
  { name: "green", hue: 125 }, { name: "aquamarine", hue: 160 }, { name: "blue", hue: 200 },
  { name: "purple", hue: 255 }, { name: "plum", hue: 320 }, { name: "pink", hue: 333 },
];

export const NAV_TREE = [
  {
    key: "basics",
    ico: "◈",
    labelKey: "nav.basics",
    children: [
      { route: "syscalls", ico: "⌘", labelKey: "nav.b.syscalls" },
      { route: "shell", ico: "❯_", labelKey: "nav.b.shell" },
      { route: "win32api", ico: "⊞", labelKey: "nav.b.win32" },
      { route: "addressspace", ico: "▦", labelKey: "nav.b.addr" },
    ],
  },
  {
    key: "pt",
    ico: "❖",
    labelKey: "nav.pt",
    children: [
      { route: "processes", ico: "▣", labelKey: "nav.pt.processes" },
      { route: "syncobjects", ico: "⇄", labelKey: "nav.pt.sync" },
      { route: "scheduling", ico: "◷", labelKey: "nav.pt.sched" },
      { route: "classicipc", ico: "⊚", labelKey: "nav.pt.classic" },
    ],
  },
  {
    key: "settings",
    ico: "⚙",
    labelKey: "nav.settings",
    children: [
      { route: "settings", ico: "🖧", labelKey: "nav.set.server" },
      { route: "appearance", ico: "✦", labelKey: "nav.set.appearance" },
    ],
  },
  // 后续功能模块在此追加分组或叶子条目：
  // { key: "tools", ico: "⚡", labelKey: "nav.tools", children: [...] },
];

const OPEN_KEY = "moslab-nav-open";

function loadOpenSet() {
  try {
    const v = JSON.parse(localStorage.getItem(OPEN_KEY) || "[]");
    return new Set(Array.isArray(v) ? v : []);
  } catch {
    return new Set();
  }
}

function saveOpenSet(set) {
  localStorage.setItem(OPEN_KEY, JSON.stringify([...set]));
}

const openSet = loadOpenSet();

/** 构建两级导航（启动时调用一次）。 */
export function buildNav(navEl) {
  navEl.replaceChildren();
  let index = 0;
  for (const item of NAV_TREE) {
    const wrap = document.createElement("div");
    wrap.className = "nav-item";
    if (item.children) {
      wrap.dataset.group = item.key;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nav-group-btn";
      btn.style.setProperty("--ui-index", index++);
      btn.innerHTML =
        `<span class="ico">${item.ico}</span>` +
        `<span data-i18n-key="${item.labelKey}"></span>` +
        `<span class="chev" aria-hidden="true"></span>`;
      btn.addEventListener("click", () => {
        const open = wrap.classList.toggle("open");
        if (open) openSet.add(item.key); else openSet.delete(item.key);
        saveOpenSet(openSet);
      });
      const sub = document.createElement("div");
      sub.className = "nav-sub";
      const inner = document.createElement("div");
      inner.className = "nav-sub-inner";
      for (const child of item.children) {
        const a = document.createElement("a");
        a.href = `#/${child.route}`;
        a.dataset.route = child.route;
        a.innerHTML = `<span class="ico">${child.ico}</span><span data-i18n-key="${child.labelKey}"></span><span class="handoff-dot" aria-hidden="true"></span>`;
        inner.appendChild(a);
      }
      sub.appendChild(inner);
      wrap.append(btn, sub);
    } else {
      const a = document.createElement("a");
      a.href = `#/${item.route}`;
      a.dataset.route = item.route;
      a.style.setProperty("--ui-index", index++);
      a.innerHTML = `<span class="ico">${item.ico}</span><span data-i18n-key="${item.labelKey}"></span><span class="handoff-dot" aria-hidden="true"></span>`;
      wrap.appendChild(a);
    }
    navEl.appendChild(wrap);
  }
  applyOpenState(navEl);
  // handoff 落盘/消费时即时刷新新消息点（syncNav 只在路由变化时跑）
  window.addEventListener("handoff-update", () => refreshDots(navEl));
}

function applyOpenState(navEl) {
  navEl.querySelectorAll(".nav-item[data-group]").forEach((wrap) => {
    wrap.classList.toggle("open", openSet.has(wrap.dataset.group));
  });
}

/** 交接新消息点：有待消费对象的功能路由加 handoff-pending。 */
function refreshDots(navEl) {
  const pending = pendingTargets();
  navEl.querySelectorAll("a[data-route]").forEach((a) => {
    a.classList.toggle("handoff-pending", pending.has(a.dataset.route));
  });
}

/** 路由变化时同步：自动展开命中分组、标记 active 与 has-active。 */
export function syncNav(navEl, route) {
  navEl.querySelectorAll(".nav-item[data-group]").forEach((wrap) => {
    const key = wrap.dataset.group;
    const item = NAV_TREE.find((n) => n.key === key);
    const hit = item?.children?.some((c) => c.route === route) ?? false;
    if (hit) {
      wrap.classList.add("open", "has-active");
      if (!openSet.has(key)) { openSet.add(key); saveOpenSet(openSet); }
    } else {
      wrap.classList.remove("has-active");
    }
  });
  // 非 leaf/group 命中时清理 child active（router.js 也会标，这里兜底）
  navEl.querySelectorAll(".nav-sub a").forEach((a) => {
    a.classList.toggle("active", a.dataset.route === route);
  });
  refreshDots(navEl);
}
