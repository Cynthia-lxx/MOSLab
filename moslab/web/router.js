/* Tiny hash router with page exit/enter orchestration (motion.js).
 *
 * 功能加载简并性：register(name, pageOrLoader) 的 pageOrLoader 既可以是
 * 页面模块对象（含 mount），也可以是 () => import(...) 加载器——加载器
 * 只在页面首次被访问时执行并缓存（loaded），之后访问零额外开销。
 * 新增功能=注册一个加载器，不增加启动成本，也不给其他功能添负担。
 */

import { enterPage, exitPage } from "./motion.js";
import { applyDom } from "./i18n.js";
import { t as translate } from "./i18n.js";
import { syncNav } from "./nav.js";

const routes = new Map();
const loaded = new Map();   // name -> 已解析页面模块（加载器结果缓存）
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

/** 解析注册项：加载器执行一次并缓存；返回带 mount 的页面对象。 */
async function resolvePage(name, entry) {
  if (typeof entry !== "function") return entry;
  if (loaded.has(name)) return loaded.get(name);
  const mod = await entry();
  const resolved = (mod && typeof mod.mount === "function") ? mod
    : (mod?.page && typeof mod.page.mount === "function") ? mod.page
    : null;
  if (!resolved) throw new Error(`page loader for "${name}" returned no mount()`);
  loaded.set(name, resolved);
  return resolved;
}

/** 加载/挂载失败时的兜底页（不吞错误信息，保证内容可见可导航）。 */
function fallbackPage(name, err) {
  return {
    async mount(el) {
      el.innerHTML = `
        <div class="page-head"><h1>${name}</h1></div>
        <div class="panel placeholder-panel">
          <span class="ph-ico">⚠️</span>
          <span>页面模块加载失败 / failed to load page module: ${String(err?.message ?? err)}</span>
        </div>`;
    },
  };
}

export async function render(content) {
  const name = current();
  const entry = routes.get(name) ?? routes.get(DEFAULT_ROUTE);
  document.querySelectorAll("#nav a").forEach((a) => {
    a.classList.toggle("active", a.dataset.route === name);
  });
  syncNav(document.getElementById("nav"), name);
  await exitPage(content);
  content.replaceChildren();
  // 慢加载兜底：懒加载模块/挂载耗时 > 250ms 时显示加载动画（CSS 延迟出现，快页不闪）
  const loading = document.createElement("div");
  loading.className = "route-loading";
  loading.innerHTML = `<div class="route-loading-box"><span class="route-loading-ring"></span><span>${translate("加载中…")}</span></div>`;
  content.appendChild(loading);
  const el = document.createElement("div");
  // page-entering 在 mount 之前就挂上：page-waiting 暂停动画、page-hidden
  // 锁 opacity:0 —— mount 中的中间态绝不以全亮先被绘制；起播空窗期
  // （摘 paused → animationstart 之间的延迟）也由 page-hidden 继续锁定，
  // enterPage 在 animationstart 时才摘除。加载动画独立于 page 容器，不受此锁影响。
  el.className = `page page--${name} page-entering page-waiting page-hidden`;
  content.appendChild(el);
  try {
    const page = await resolvePage(name, entry);
    await page.mount(el);
  } catch (err) {
    const fb = fallbackPage(name, err);
    await fb.mount(el);
  } finally {
    loading.remove();   // 慢加载时可见；快页在 250ms 延迟前就被移除，从未显示
  }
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
