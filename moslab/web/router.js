/* Tiny hash router with page exit/enter orchestration (motion.js). */

import { enterPage, exitPage } from "./motion.js";
import { applyDom } from "./i18n.js";
import { syncNav } from "./nav.js";

const routes = new Map();
const DEFAULT_ROUTE = "settings";

export function register(name, page) {
  routes.set(name, page);
}

export function current() {
  const hash = location.hash.replace(/^#\/?/, "");
  const path = hash.split("?")[0] || DEFAULT_ROUTE;
  return (path.split("/")[0] || DEFAULT_ROUTE).toLowerCase();
}

/** Query part of the current hash, e.g. "#/settings?tab=server" → ?tab=server. */
export function query() {
  const hash = location.hash.replace(/^#\/?/, "");
  const q = hash.split("?")[1] || "";
  return new URLSearchParams(q);
}

let navigating = false;
let pendingNav = false;   // 导航进行中到达的 hashchange：记一笔，当前渲染完成后补渲染
// 之前直接 return 丢弃——慢 mount 期间用户的点击被静默吞掉，
// 表现为「地址栏变了但页面不动」。

export async function render(content) {
  const name = current();
  const page = routes.get(name) ?? routes.get(DEFAULT_ROUTE);
  document.querySelectorAll("#nav a").forEach((a) => {
    a.classList.toggle("active", a.dataset.route === name);
  });
  syncNav(document.getElementById("nav"), name);
  await exitPage(content);
  content.replaceChildren();
  const el = document.createElement("div");
  // page-entering 在 mount 之前就挂上：page-waiting 暂停动画、page-hidden
  // 锁 opacity:0 —— mount 中的中间态（如 loading spinner）绝不以全亮先被
  // 绘制；起播空窗期（摘 paused → animationstart 之间的延迟）也由
  // page-hidden 继续锁定，enterPage 在 animationstart 时才摘除。
  el.className = `page page--${name} page-entering page-waiting page-hidden`;
  content.appendChild(el);
  await page.mount(el);
  applyDom(el);   // 挂载后立即按当前语言刷新 [data-i18n-*]（静态骨架直接出译文）
  enterPage(el);
}

export function start(content) {
  window.addEventListener("hashchange", () => {
    if (navigating) { pendingNav = true; return; }
    navigating = true;
    (async () => {
      do {
        pendingNav = false;
        await render(content);
      } while (pendingNav);   // 渲染期间又来了新目标：用最新 hash 补一轮
    })().finally(() => { navigating = false; });
  });
  return render(content);
}
