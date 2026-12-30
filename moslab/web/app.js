/* MOSLab SPA bootstrap: register pages (lazy loaders), start router.
 *
 * Feature-loading degeneracy convention:
 * - Pages are always registered as () => import(...) loaders — the module is only
 *   downloaded/parsed/executed when that feature is first visited (router caches it),
 *   zero startup cost, features are fully independent;
 * - If a page depends on custom elements (vendor ui-* / self-built ui-tree etc.),
 *   the page module imports them at its own top level (element modules carry their
 *   own registration side effects); no pre-registration here;
 * - NT experiment pages (home/pe-viewer/objdir/resedit/playground) can be
 *   registered under the same convention once implemented.
 */

import { apiGet, apiPost } from "./api.js";
import { boot } from "./boot.js";
import { register, render, start } from "./router.js";
import { applyDom, getLang, setLang } from "./i18n.js";
import { applyTheme, buildNav, THEMES } from "./nav.js";
import { installSearch } from "./search.js";
import { installInspector } from "./inspector.js";
import { installTooltip } from "./tooltip.js";
import { installHandoff } from "./handoff.js";
import { initAdminButton } from "./elevate.js";

/* Inspector cards: installed once globally (document-level delegation, [data-inspect]
   elements on any page pop a card on tap) */
installInspector();
/* Self-drawn tooltip: installed once globally (document-level delegation, [data-tip]
   elements on any page show it on hover) */
installTooltip();
/* Cross-feature handoff: installed once globally (document-level delegation, [data-send]
   elements on any page pop the "Send to" menu) */
installHandoff();

/* ---- Boot progress: boot.splash polls /api/boot, three local stage marks,
       finishing after the first page mounts ---- */
boot.stage();        // (1) UI modules ready (this module's ES imports complete)
boot.server();
register("settings", () => import("./pages/settings.js"));
register("reslimit", () => import("./pages/reslimit.js"));
register("pooltags", () => import("./pages/pooltags.js"));
register("appearance", () => import("./pages/appearance.js"));
register("syscalls", () => import("./pages/syscalls.js"));
register("shell", () => import("./pages/shell.js"));
register("win32api", () => import("./pages/win32api.js"));
register("addressspace", () => import("./pages/addressspace.js"));
register("peview", () => import("./pages/peview.js"));
register("processes", () => import("./pages/processes.js"));
register("syncobjects", () => import("./pages/syncobjects.js"));
register("scheduling", () => import("./pages/scheduling.js"));
register("pagereplace", () => import("./pages/pagereplace.js"));
register("memalloc", () => import("./pages/memalloc.js"));
register("wsview", () => import("./pages/wsview.js"));
register("wslab", () => import("./pages/wslab.js"));
register("sharedmem", () => import("./pages/sharedmem.js"));
register("vmpaging", () => import("./pages/vmpaging.js"));
register("fileattr", () => import("./pages/fileattr.js"));
register("dirtree", () => import("./pages/dirtree.js"));
register("fswatch", () => import("./pages/fswatch.js"));
register("fsbench", () => import("./pages/fsbench.js"));
register("clock", () => import("./pages/clock.js"));
register("iodev", () => import("./pages/iodev.js"));
register("diskio", () => import("./pages/diskio.js"));
register("inputdisp", () => import("./pages/inputdisp.js"));
register("power", () => import("./pages/power.js"));
register("armsched", () => import("./pages/armsched.js"));
register("fslayout", () => import("./pages/fslayout.js"));
register("fatsim", () => import("./pages/fatsim.js"));
register("dlock", () => import("./pages/dlock.js"));
register("crashlab", () => import("./pages/crashlab.js"));
register("banker", () => import("./pages/banker.js"));
register("calc", () => import("./pages/calcpage.js"));
register("home", () => import("./pages/home.js"));   // start screen, no nav entry

/* ---- Sidebar footer: theme color dots + language switch (theme definitions reuse nav.js THEMES) ---- */
function initSidebarControls() {
  const dots = document.getElementById("theme-dots");
  const langBtn = document.getElementById("lang-btn");
  if (!dots || !langBtn) return;

  const sync = () => {
    const cur = document.documentElement.dataset.theme;
    dots.querySelectorAll(".theme-dot").forEach((d) =>
      d.classList.toggle("active", d.dataset.theme === cur));
    langBtn.textContent = getLang() === "zh" ? "EN" : "中";
  };

  THEMES.forEach(({ name, hue }) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "theme-dot";
    dot.dataset.theme = name;
    dot.title = name[0].toUpperCase() + name.slice(1);
    dot.style.background = `hsl(${hue} 100% 70%)`;
    dot.addEventListener("click", () => {
      applyTheme(name);
      sync();
    });
    dots.appendChild(dot);
  });

  langBtn.addEventListener("click", () => {
    setLang(getLang() === "zh" ? "en" : "zh");
    sync();
  });

  document.addEventListener("ui-i18n-change", sync);
  sync();

  // Re-mount translated pages after a language switch
  const content = document.getElementById("content");
  document.addEventListener("ui-i18n-change", () => render(content));
}

// Two-level navigation: built once, entry animation indices inlined during the build
// (see nav.js comments).
// Must be built before applyDom(), otherwise the nav's empty [data-i18n-key] spans
// never get filled (missing-text bug).
buildNav(document.getElementById("nav"));
installSearch();

applyDom();
applyTheme(document.documentElement.dataset.theme || "blue");  // seed accent ladder for the restored hue

/* Window activation mirror: system acrylic falls back to the solid color when
   the window deactivates (title-bar behavior the web base must follow) */
document.documentElement.dataset.windowActive = "1";
window.addEventListener("focus", () => { document.documentElement.dataset.windowActive = "1"; });
window.addEventListener("blur", () => { document.documentElement.dataset.windowActive = "0"; });

/* Page usage recording: one bump per actual route change (consecutive visits
   to the same page and the start screen don't count), feeding the home
   screen's frequency-ordered quick-start tiles */
let lastUsageRoute = "home";
window.addEventListener("hashchange", () => {
  const route = location.hash.replace(/^#\/?/, "").split("/")[0].split("?")[0].toLowerCase() || "home";
  if (route === lastUsageRoute || route === "home") return;
  lastUsageRoute = route;
  apiPost("/api/system/usage", { route }).catch(() => { /* usage is best-effort */ });
});
initSidebarControls();
initAdminButton();   // sidebar 管理员 chip (UAC restart), hidden when already admin
boot.stage();        // (2) UI skeleton ready

const content = document.getElementById("content");
start(content)
  .then(() => boot.stage())    // (3) first page mounted
  .then(() => boot.finish())
  .catch((err) => boot.fail(err));

// version info (nav stagger indices are inlined in index.html —
// post-hoc JS assignment changes animation-delay and restarts finished nav animations)
apiGet("/api/system/info").then((info) => {
  const ver = document.getElementById("ver");
  if (ver) ver.textContent = `MOSLab v${info.moslab} · Win build ${info.build}`;
}).catch(() => {});
