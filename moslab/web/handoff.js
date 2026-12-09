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
 * - 任何元素标注 data-send（JSON 字符串）即获得「发送到」菜单；
 *   菜单由 document 级委托弹出，内容重渲染无需重绑。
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
  if (jump) {
    const cur = location.hash.replace(/^#\/?/, "").split("?")[0];
    if (cur !== feature) location.hash = `#/${feature}`;
  }
}

export function claim(feature) {
  const bag = read();
  const item = bag[feature];
  if (item) { delete bag[feature]; write(bag); }
  if (!item || Date.now() - (item.ts ?? 0) > TTL_MS) return null;
  return item;
}

export function targetsFor(type) {
  return TARGETS[type] ?? [];
}

/* ---- 发送菜单（body 直挂 fixed，不受 overflow 裁剪；全局安装一次） ---- */
let menuEl = null;
let menuAnchor = null;

function closeMenu() {
  menuEl?.remove();
  menuEl = null;
  menuAnchor = null;
}

function openMenu(btn) {
  let item;
  try { item = JSON.parse(btn.dataset.send); } catch { return; }
  const targets = targetsFor(item.type);
  if (!targets.length) return;
  menuAnchor = btn;
  menuEl = document.createElement("div");
  menuEl.className = "handoff-menu";
  menuEl.innerHTML = `
    <div class="handoff-menu-title">${translate("发送到")}</div>
    ${targets.map((t) => `
      <button type="button" class="handoff-menu-item" data-feature="${t.feature}">
        ${translate(t.labelKey)}
      </button>`).join("")}`;
  document.body.appendChild(menuEl);
  // 定位在触发按钮下方，水平夹紧视口；放不下换上方
  const r = btn.getBoundingClientRect();
  menuEl.style.left = "0px";
  menuEl.style.top = "0px";
  const mw = menuEl.offsetWidth;
  const mh = menuEl.offsetHeight;
  let x = r.left + r.width / 2 - mw / 2;
  x = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
  let y = r.bottom + 6;
  if (y + mh > window.innerHeight - 8) y = Math.max(8, r.top - mh - 6);
  menuEl.style.left = `${x}px`;
  menuEl.style.top = `${y}px`;
  menuEl.querySelectorAll(".handoff-menu-item").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const feature = b.dataset.feature;
      send(item, feature);
      closeMenu();
    });
  });
  requestAnimationFrame(() => menuEl?.classList.add("on"));
}

export function installHandoff() {
  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-send]");
    if (btn && btn !== menuAnchor) {
      e.stopPropagation();
      closeMenu();
      openMenu(btn);
      return;
    }
    closeMenu();
  });
  window.addEventListener("scroll", closeMenu, true);
}
