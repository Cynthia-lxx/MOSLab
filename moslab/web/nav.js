/* Two-level sidebar navigation (data-driven).
 *
 * Structure:
 * - Top level: groups (children array) or direct leaves (route).
 *   Pure-simulation entries live in the dedicated amber `sim` group
 *   ([data-group="sim"] styling in app.css), separate from real-probing groups.
 *   Groups ALWAYS start collapsed on launch (no persisted open state);
 *   clicking a group header toggles it; visiting any child route inside
 *   a group auto-expands and highlights it (in-memory only).
 * - New pages just append an entry to NAV_TREE; index.html stays untouched.
 *
 * Entry animation (motion.css ntl-nav-in) relies on --ui-index on each
 * element: buildNav runs once at startup and inlines the indices, never
 * restarting finished animations.
 *
 * Handoff new-message dots: routes with pending handoff objects light up
 * (handoff.js broadcasts handoff-update; syncNav refreshes on routing).
 *
 * Rapid-toggle detection: 2+ group toggles in the same direction within
 * 1.2s show a floating expand-all / collapse-all pill above the sidebar
 * footer (absolutely positioned, never pushes existing elements).
 */

import { pendingTargets } from "./handoff.js";
import { t as translate } from "./i18n.js";
import { icon } from "./icons.js";

export const THEMES = [
  { name: "red", hue: 0 }, { name: "orange", hue: 45 }, { name: "lime", hue: 90 },
  { name: "green", hue: 125 }, { name: "aquamarine", hue: 160 }, { name: "blue", hue: 200 },
  { name: "purple", hue: 255 }, { name: "plum", hue: 320 }, { name: "pink", hue: 333 },
];

/* WinUI3 experiment: persist a hue theme and feed it into the vendored WinUI accent
   engine. hueToHex renders each THEMES hue at fixed S/L so WinUI.accent.set derives
   its five-step ladder from it (persist=false keeps winui.* localStorage untouched). */
function hueToHex(h) {
  const s = 0.7, l = 0.45, a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * v).toString(16).padStart(2, "0");
  };
  return "#" + f(0) + f(8) + f(4);
}

export function applyTheme(name) {
  document.documentElement.dataset.theme = name;
  localStorage.setItem("moslab-theme", name);
  const hue = THEMES.find((t) => t.name === name)?.hue ?? 200;
  window.WinUI?.accent?.set(hueToHex(hue), false);
}

export const NAV_TREE = [
  {
    key: "basics",
    ico: "cpu",
    labelKey: "nav.basics",
    children: [
      { route: "syscalls", ico: "api", labelKey: "nav.b.syscalls" },
      { route: "shell", ico: "terminal", labelKey: "nav.b.shell" },
      { route: "win32api", ico: "brand-windows", labelKey: "nav.b.win32" },
      { route: "addressspace", ico: "layout-grid", labelKey: "nav.b.addr" },
      { route: "peview", ico: "file-code", labelKey: "nav.b.peview" },
    ],
  },
  {
    key: "pt",
    ico: "git-fork",
    labelKey: "nav.pt",
    children: [
      { route: "processes", ico: "list-details", labelKey: "nav.pt.processes" },
      { route: "syncobjects", ico: "arrows-exchange", labelKey: "nav.pt.sync" },
      { route: "scheduling", ico: "clock", labelKey: "nav.pt.sched" },
    ],
  },
  {
    key: "mm",
    ico: "memory",
    labelKey: "nav.mm",
    children: [
      { route: "wsview", ico: "zoom-scan", labelKey: "nav.mm.wsview" },
      { route: "wslab", ico: "adjustments-horizontal", labelKey: "nav.mm.wslab" },
      { route: "sharedmem", ico: "copy", labelKey: "nav.mm.sharedmem" },
      { route: "vmpaging", ico: "route", labelKey: "nav.mm.vmpaging" },
    ],
  },
  {
    // File system group (MOS chapter 4): real-probing pages (the allocation
    // sims of this chapter live in the sim group)
    key: "fs",
    ico: "folder-open",
    labelKey: "nav.fs",
    children: [
      { route: "fileattr", ico: "file-info", labelKey: "nav.fs.fileattr" },
      { route: "dirtree", ico: "route", labelKey: "nav.fs.dirtree" },
      { route: "fswatch", ico: "history", labelKey: "nav.fs.fswatch" },
      { route: "fsbench", ico: "gauge", labelKey: "nav.fs.fsbench" },
    ],
  },
  {
    // Input/Output group (MOS chapter 5): real-probing pages (the disk-arm
    // scheduling sim lives in the sim group)
    key: "io",
    ico: "plug",
    labelKey: "nav.io",
    children: [
      { route: "clock", ico: "clock", labelKey: "nav.io.clock" },
      { route: "iodev", ico: "devices", labelKey: "nav.io.iodev" },
      { route: "diskio", ico: "device-floppy", labelKey: "nav.io.diskio" },
      { route: "inputdisp", ico: "mouse", labelKey: "nav.io.inputdisp" },
      { route: "power", ico: "battery", labelKey: "nav.io.power" },
    ],
  },
  {
    // Deadlock group (MOS chapter 6): the live deadlock lab (real probing).
    key: "dl",
    ico: "unlink",
    labelKey: "nav.dl",
    children: [
      { route: "dlock", ico: "git-fork", labelKey: "nav.dl.dlock" },
    ],
  },
  {
    // Crash Lab group: dump configuration, pool tags and NotMyFault-driven
    // fault injection (the tool itself is user-provided, never bundled)
    key: "tools",
    ico: "tool",
    labelKey: "nav.tools",
    children: [
      { route: "crashlab", ico: "alert-triangle", labelKey: "nav.tools.crashlab" },
      { route: "reslimit", ico: "gauge", labelKey: "nav.tools.reslimit" },
      { route: "pooltags", ico: "list-details", labelKey: "nav.tools.pooltags" },
    ],
  },
  {
    // Dedicated group for pure-simulation entries (no real system interaction):
    // all simulation-nature features live here (amber-styled via app.css
    // [data-group="sim"]); the group stays just above Settings; three-level
    // grouping is deferred until it actually gets crowded.
    key: "sim",
    ico: "flask-2",
    labelKey: "nav.sim",
    children: [
      { route: "pagereplace", ico: "replace", labelKey: "nav.mm.pagereplace", sim: true },
      { route: "memalloc", ico: "blocks", labelKey: "nav.mm.memalloc", sim: true },
      { route: "fslayout", ico: "database", labelKey: "nav.fs.fslayout", sim: true },
      { route: "fatsim", ico: "arrows-exchange", labelKey: "nav.fs.fatsim", sim: true },
      { route: "armsched", ico: "arrows-horizontal", labelKey: "nav.io.armsched", sim: true },
      { route: "banker", ico: "coins", labelKey: "nav.dl.banker", sim: true },
      { route: "calc", ico: "calculator", labelKey: "nav.sim.calc", sim: true },
    ],
  },
  {
    key: "settings",
    ico: "settings",
    labelKey: "nav.settings",
    children: [
      { route: "settings", ico: "server-2", labelKey: "nav.set.server" },
      { route: "appearance", ico: "palette", labelKey: "nav.set.appearance" },
    ],
  },
  // Append future feature groups or leaf entries here:
  // { key: "tools", ico: "cpu", labelKey: "nav.tools", children: [...] },
];

/* Groups always start collapsed on launch (in-memory only, no persistence);
   visiting a child route still auto-expands its group via syncNav. */
const openSet = new Set();

/* Rapid-toggle detection: 2+ group toggles in the same direction within
   RAPID_WINDOW ms signal an "expand/collapse everything" intent, and the
   floating bulk button appears (it never occupies layout space). */
const RAPID_WINDOW = 1200;
const toggleTimes = [];
let bulkTimer = 0;

function navBulkButton(sidebar) {
  let btn = sidebar.querySelector(":scope > .nav-bulk");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nav-bulk";
    btn.addEventListener("click", () => {
      const open = btn.dataset.mode === "open";
      const navEl = sidebar.querySelector("#nav");
      navEl.querySelectorAll(".nav-item[data-group]").forEach((wrap) => {
        wrap.classList.toggle("open", open);
        if (open) openSet.add(wrap.dataset.group); else openSet.delete(wrap.dataset.group);
      });
      hideBulk();
    });
    sidebar.appendChild(btn);
  }
  return btn;
}

function hideBulk() {
  const sidebar = document.getElementById("sidebar");
  sidebar?.querySelector(":scope > .nav-bulk")?.classList.remove("show");
  clearTimeout(bulkTimer);
}

function showBulk(sidebar, open) {
  const btn = navBulkButton(sidebar);
  const foot = sidebar.querySelector(".sidebar-foot");
  btn.style.bottom = `${(foot?.offsetHeight ?? 120) + 14}px`;
  btn.dataset.mode = open ? "open" : "close";
  btn.textContent = translate(open ? "全部展开" : "全部收起");
  btn.classList.add("show");
  clearTimeout(bulkTimer);
  bulkTimer = setTimeout(hideBulk, 4000);
}

function registerToggle(sidebar, open) {
  const now = performance.now();
  toggleTimes.push({ t: now, open });
  while (toggleTimes.length && now - toggleTimes[0].t > RAPID_WINDOW) toggleTimes.shift();
  const same = toggleTimes.filter((e) => e.open === open).length;
  if (same >= 2) showBulk(sidebar, open);
}

/** Build the two-level navigation (called once at startup). */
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
        `<span class="ico">${icon(item.ico)}</span>` +
        `<span data-i18n-key="${item.labelKey}"></span>` +
        `<span class="handoff-dot" aria-hidden="true"></span>` +
        `<span class="chev" aria-hidden="true"></span>`;
      btn.addEventListener("click", () => {
        const open = wrap.classList.toggle("open");
        if (open) openSet.add(item.key); else openSet.delete(item.key);
        registerToggle(navEl.parentElement, open);
      });
      const sub = document.createElement("div");
      sub.className = "nav-sub";
      const inner = document.createElement("div");
      inner.className = "nav-sub-inner";
      for (const child of item.children) {
        const a = document.createElement("a");
        a.href = `#/${child.route}`;
        a.dataset.route = child.route;
        // Sim entries: amber icon instead of a dot (a dot reads as a message badge);
        // the tooltip lives on the whole entry
        if (child.sim) {
          a.classList.add("sim");
          a.title = translate("纯模拟功能，不访问操作系统");
        }
        a.innerHTML = `<span class="ico">${icon(child.ico)}</span><span data-i18n-key="${child.labelKey}"></span><span class="handoff-dot" aria-hidden="true"></span>`;
        inner.appendChild(a);
      }
      sub.appendChild(inner);
      wrap.append(btn, sub);
    } else {
      const a = document.createElement("a");
      a.href = `#/${item.route}`;
      a.dataset.route = item.route;
      a.style.setProperty("--ui-index", index++);
      a.innerHTML = `<span class="ico">${icon(item.ico)}</span><span data-i18n-key="${item.labelKey}"></span><span class="handoff-dot" aria-hidden="true"></span>`;
      wrap.appendChild(a);
    }
    navEl.appendChild(wrap);
  }
  applyOpenState(navEl);
  // Refresh new-message dots immediately when handoff objects are stored/consumed
  // (syncNav only runs on route changes)
  window.addEventListener("handoff-update", () => refreshDots(navEl));
}

function applyOpenState(navEl) {
  navEl.querySelectorAll(".nav-item[data-group]").forEach((wrap) => {
    wrap.classList.toggle("open", openSet.has(wrap.dataset.group));
  });
}

/** Handoff new-message dots: add handoff-pending to routes with pending objects.
 *  A group header lights up too when any child route has pending objects — the
 *  child dot is invisible while the group card is collapsed (CSS hides the
 *  header dot again when the group is expanded, so there is no double dot). */
function refreshDots(navEl) {
  const pending = pendingTargets();
  navEl.querySelectorAll("a[data-route]").forEach((a) => {
    a.classList.toggle("handoff-pending", pending.has(a.dataset.route));
  });
  navEl.querySelectorAll(".nav-item[data-group]").forEach((wrap) => {
    const any = [...wrap.querySelectorAll(".nav-sub a[data-route]")]
      .some((a) => pending.has(a.dataset.route));
    wrap.querySelector(".nav-group-btn")?.classList.toggle("handoff-pending", any);
  });
}

/** Route change sync: auto-expand the hit group (unless `expand` is false —
 *  the initial render keeps everything collapsed), mark active / has-active. */
export function syncNav(navEl, route, { expand = true } = {}) {
  navEl.querySelectorAll(".nav-item[data-group]").forEach((wrap) => {
    const key = wrap.dataset.group;
    const item = NAV_TREE.find((n) => n.key === key);
    const hit = item?.children?.some((c) => c.route === route) ?? false;
    if (hit) {
      wrap.classList.add("has-active");
      if (expand) { wrap.classList.add("open"); openSet.add(key); }
    } else {
      wrap.classList.remove("has-active");
    }
  });
  // Clear child active state when the hit is not a leaf/group (router.js also
  // marks it; this is a fallback)
  navEl.querySelectorAll(".nav-sub a").forEach((a) => {
    a.classList.toggle("active", a.dataset.route === route);
  });
  refreshDots(navEl);
}
