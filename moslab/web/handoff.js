/* 跨功能对象交接（Send to …）：Burp 式「发送到」的通用范式。
 *
 * 对象契约：
 * - item = { type, payload }；type 在 TARGETS 注册表登记，payload 只放
 *   定位所需的最小字段且必须可 JSON 序列化（如 {pid, name}、{path}）。
 * - 目标功能按 type 决定消费方式，不认识的 type 静默忽略（claim 已清槽）。
 *
 * 持久化：
 * - send() 按目标功能分槽写入 localStorage（互不覆盖，可连续发给多个目标）；
 *   目标功能挂载时 claim() 领取并清除——SPA 导航与整页刷新后均可达。
 * - 带 TTL（进程类对象易失效，过期不投递，避免陈旧 pid 误导）。
 * - send 默认跳转到目标功能；若当前已在该功能则只落盘不跳转（等下次挂载消费）。
 *
 * 发送入口（声明式，全局装一次）：
 * - data-send（JSON）：快捷发送按钮，左键弹平铺目标列表；
 * - data-handoff（JSON）：携带对象的容器（如进程行/目标选择器），右键弹
 *   上下文菜单（当前动作仅「发送到 ▸」+ 目标子菜单，未来动作在此追加）；
 *   两个属性共用同一对象契约，可同时标注。
 * - 惯例：行级点击处理器跳过 [data-send]（与 [data-inspect] 同惯例）。
 *
 * 接入新功能：
 * - 发送方：元素加 data-send='{"type":"process","payload":{...}}' 即完成；
 * - 接收方：挂载时 claim("<feature>")，按 type 消费；
 * - 新目标：TARGETS 登记一行 { feature, labelKey }（labelKey 复用导航 i18n 键）。
 */
import { t as translate } from "./i18n.js";

const KEY = "moslab.handoff";
const TTL_MS = 5 * 60 * 1000;

// type → 可发送的目标功能（labelKey 复用 nav.js 的 i18n 键，名称与侧栏一致）
export const TARGETS = {
  process: [
    { feature: "addressspace", labelKey: "nav.b.addr" },
    { feature: "scheduling", labelKey: "nav.pt.sched" },
  ],
  // 进程映像/文件路径 → PE 分析器等未来功能在此追加：
  // image: [{ feature: "peviewer", labelKey: "nav.b.pe" }],
};

function read() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}
function write(bag) {
  localStorage.setItem(KEY, JSON.stringify(bag));
}

export function send(item, feature, { jump = true } = {}) {
  if (!item || !item.type) return;
  const bag = read();
  bag[feature] = { type: item.type, payload: item.payload ?? {}, ts: Date.now() };
  write(bag);
  // 侧边栏新消息点即时刷新（发送不跳转时这是唯一可见反馈；跳转时目标挂载 claim 后由 syncNav 清点）
  window.dispatchEvent(new Event("handoff-update"));
  if (jump) {
    const cur = location.hash.replace(/^#\/?/, "").split("?")[0];
    if (cur !== feature) location.hash = `#/${feature}`;
  }
}

export function claim(feature) {
  const bag = read();
  const item = bag[feature];
  if (item) {
    delete bag[feature];
    write(bag);
    window.dispatchEvent(new Event("handoff-update"));   // 消费后清侧边栏新消息点
  }
  if (!item || Date.now() - (item.ts ?? 0) > TTL_MS) return null;
  return item;
}

/** 当前有待消费对象的功能路由集合（过期槽不点亮）。 */
export function pendingTargets() {
  const now = Date.now();
  return new Set(Object.entries(read())
    .filter(([, it]) => it && now - (it.ts ?? 0) <= TTL_MS)
    .map(([feature]) => feature));
}

export function targetsFor(type) {
  return TARGETS[type] ?? [];
}

/* ---- 发送菜单（body 直挂 fixed，不受 overflow 裁剪；全局安装一次） ----
 * 两个入口，共用同一菜单基建：
 * - 左键：data-send 元素（快捷发送按钮）→ 平铺「发送到」目标列表
 * - 右键：data-handoff 元素（携带对象的容器，如进程行/目标选择器）
 *   → 上下文菜单，当前动作只有「发送到 ▸」+ 目标子菜单；未来动作在此追加
 */
let menuEl = null;
let menuAnchor = null;

function closeMenu() {
  menuEl?.remove();
  menuEl = null;
  menuAnchor = null;
}

function targetButtons(item, jump) {
  return targetsFor(item.type).map((t) => `
    <button type="button" class="handoff-menu-item" data-feature="${t.feature}" data-jump="${jump ? 1 : 0}">
      ${translate(t.labelKey)}
    </button>`).join("");
}

function bindFeatureClicks(item) {
  menuEl.querySelectorAll("[data-feature]").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      send(item, b.dataset.feature, { jump: b.dataset.jump === "1" });
      closeMenu();
    });
  });
}

function place(x, y) {
  menuEl.style.left = "0px";
  menuEl.style.top = "0px";
  const mw = menuEl.offsetWidth;
  const mh = menuEl.offsetHeight;
  const cx = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
  const cy = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
  menuEl.style.left = `${cx}px`;
  menuEl.style.top = `${cy}px`;
  requestAnimationFrame(() => menuEl?.classList.add("on"));
}

/* 左键快捷入口：data-send 按钮 → 「跳转到 / 发送到」两组目标，定位于按钮下方 */
function openSendMenu(btn) {
  let item;
  try { item = JSON.parse(btn.dataset.send); } catch { return; }
  if (!targetsFor(item.type).length) return;
  menuAnchor = btn;
  menuEl = document.createElement("div");
  menuEl.className = "handoff-menu";
  menuEl.innerHTML = `
    <div class="handoff-menu-title">${translate("跳转到")}</div>
    ${targetButtons(item, true)}
    <div class="handoff-menu-title">${translate("发送到")}</div>
    ${targetButtons(item, false)}`;
  document.body.appendChild(menuEl);
  bindFeatureClicks(item);
  menuEl.addEventListener("contextmenu", (ev) => ev.preventDefault());
  const r = btn.getBoundingClientRect();
  place(r.left + r.width / 2 - 75, r.bottom + 6);
}

/* 右键上下文入口：data-handoff 容器 → 动作菜单（「跳转到 ▸」/「发送到 ▸」）+ 各自的目标子菜单 */
function openCtxMenu(el, item, x, y) {
  menuAnchor = el;
  menuEl = document.createElement("div");
  menuEl.className = "handoff-menu ctx";
  menuEl.innerHTML = `
    <button type="button" class="handoff-menu-item action" data-jump="1">
      ${translate("跳转到")} <span class="sub-arrow">▸</span>
    </button>
    <div class="handoff-submenu" data-jump="1" hidden>${targetButtons(item, true)}</div>
    <button type="button" class="handoff-menu-item action" data-jump="0">
      ${translate("发送到")} <span class="sub-arrow">▸</span>
    </button>
    <div class="handoff-submenu" data-jump="0" hidden>${targetButtons(item, false)}</div>`;
  document.body.appendChild(menuEl);
  menuEl.querySelectorAll(".action").forEach((act) => {
    const sub = menuEl.querySelector(`.handoff-submenu[data-jump="${act.dataset.jump}"]`);
    const show = () => {
      menuEl.querySelectorAll(".handoff-submenu").forEach((x) => { x.hidden = true; });
      sub.hidden = false;
      // 子菜单默认右伸；超出视口右缘则左翻
      const sr = sub.getBoundingClientRect();
      sub.classList.toggle("flip", sr.right > window.innerWidth - 8);
    };
    act.addEventListener("click", (ev) => {
      ev.stopPropagation();
      sub.hidden ? show() : (sub.hidden = true);
    });
    act.addEventListener("mouseenter", show);
  });
  bindFeatureClicks(item);
  menuEl.addEventListener("contextmenu", (ev) => ev.preventDefault());
  place(x, y);
}

export function installHandoff() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-send]");
    if (btn && btn !== menuAnchor) {
      e.stopPropagation();
      closeMenu();
      openSendMenu(btn);
      return;
    }
    if (!e.target.closest?.(".handoff-menu")) closeMenu();
  });
  document.addEventListener("contextmenu", (e) => {
    const el = e.target.closest?.("[data-handoff]");
    if (!el) return;
    let item;
    try { item = JSON.parse(el.dataset.handoff); } catch { return; }
    if (!targetsFor(item.type).length) return;
    e.preventDefault();
    closeMenu();
    openCtxMenu(el, item, e.clientX, e.clientY);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMenu();
  });
  window.addEventListener("scroll", closeMenu, true);
}
