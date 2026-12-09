/* Tiny hash router with page exit/enter orchestration (motion.js).
 *
 * Feature-loading degeneracy: the pageOrLoader passed to register(name, pageOrLoader)
 * can be either a page module object (with mount) or a () => import(...) loader —
 * the loader only executes on the page's first visit and is cached (loaded),
 * so subsequent visits cost nothing extra.
 * Adding a feature = registering one loader: no startup cost, no burden on
 * other features.
 */

import { enterPage, exitPage } from "./motion.js";
import { applyDom } from "./i18n.js";
import { t as translate } from "./i18n.js";
import { syncNav } from "./nav.js";

const routes = new Map();
const loaded = new Map();   // name -> resolved page module (loader result cache)
const DEFAULT_ROUTE = "home";   // start screen (registered but intentionally absent from NAV_TREE)
let booted = false;         // initial render: nav groups stay collapsed per spec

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
let pendingNav = false;   // hashchange arriving mid-navigation: note it, re-render after the current render finishes
// Previously we returned early and dropped it — clicks during a slow mount were
// silently swallowed, showing as "the address bar changed but the page didn't".

/** Resolve a registered entry: run the loader once and cache it; returns the page object with mount. */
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

/** Fallback page for load/mount failures (never swallows the error, keeps content visible and navigable). */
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
  syncNav(document.getElementById("nav"), name, { expand: booted });
  booted = true;
  await exitPage(content);
  content.replaceChildren();
  // Slow-load fallback: show a spinner when a lazy module/mount takes over 250ms
  // (CSS delay before it appears, so fast pages never flash it)
  const loading = document.createElement("div");
  loading.className = "route-loading";
  loading.innerHTML = `<div class="route-loading-box"><span class="route-loading-ring"></span><span>${translate("加载中…")}</span></div>`;
  content.appendChild(loading);
  const el = document.createElement("div");
  // page-entering is attached before mount: page-waiting pauses animations and
  // page-hidden locks opacity:0 — intermediate mount states are never painted
  // at full brightness first; the gap before animation start (between removing
  // paused and animationstart) stays locked by page-hidden too, and enterPage
  // removes it on animationstart. The spinner lives outside the page container,
  // so it isn't affected by this lock.
  el.className = `page page--${name} page-entering page-waiting page-hidden`;
  content.appendChild(el);
  try {
    const page = await resolvePage(name, entry);
    await page.mount(el);
  } catch (err) {
    const fb = fallbackPage(name, err);
    await fb.mount(el);
  } finally {
    loading.remove();   // visible only on slow loads; fast pages remove it before the 250ms delay elapses, so it never shows
  }
  applyDom(el);   // refresh [data-i18n-*] right after mount in the current language (static skeleton gets translations immediately)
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
      } while (pendingNav);   // a new target arrived during render: run another round with the latest hash
    })().finally(() => { navigating = false; });
  });
  return render(content);
}
