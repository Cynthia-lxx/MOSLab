/* Cross-feature object handoff (Send to …): a Burp-style "Send to" general pattern.
 *
 * Object contract:
 * - item = { type, payload }; type is registered in the TARGETS registry, payload holds
 *   only the minimal fields needed for locating the object and must be JSON-serializable
 *   (e.g. {pid, name}, {path}).
 * - The target feature decides how to consume based on type; unknown types are silently
 *   ignored (claim has already cleared the slot).
 *
 * Persistence:
 * - send() writes to localStorage in a slot per target feature (no overwriting between
 *   slots, can be sent to multiple targets in a row); the target feature claims and
 *   clears it at mount() — works across SPA navigation and full page reloads.
 * - TTL-capped (process-like objects go stale easily; expired ones are not delivered,
 *   avoiding misleading stale pids).
 * - send jumps to the target feature by default; if already there, it only persists
 *   without jumping (consumed at the next mount).
 *
 * Send entry points (declarative, installed once globally):
 * - data-send (JSON): quick-send button, left click pops a flat target list;
 * - data-handoff (JSON): container carrying the object (e.g. process rows / target
 *   pickers), right click pops a context menu (currently only "Send to ▸" + a target
 *   submenu; future actions append here); both attributes share the same object
 *   contract and can be combined.
 * - Convention: row-level click handlers skip [data-send] (same convention as [data-inspect]).
 *
 * Wiring up a new feature:
 * - Sender: add data-send='{"type":"process","payload":{...}}' to an element — done;
 * - Receiver: call claim("<feature>") at mount and consume by type;
 * - New target: register one line { feature, labelKey } in TARGETS (labelKey reuses
 *   the navigation i18n keys).
 */
import { t as translate } from "./i18n.js";

const KEY = "moslab.handoff";
const TTL_MS = 5 * 60 * 1000;

// type → target features the object can be sent to (labelKey reuses nav.js i18n keys, names match the sidebar)
export const TARGETS = {
  process: [
    { feature: "addressspace", labelKey: "nav.b.addr" },
    { feature: "scheduling", labelKey: "nav.pt.sched" },
    { feature: "wsview", labelKey: "nav.mm.wsview" },
    { feature: "wslab", labelKey: "nav.mm.wslab" },
    { feature: "sharedmem", labelKey: "nav.mm.sharedmem" },
    { feature: "syncobjects", labelKey: "nav.pt.sync" },
  ],
  // Module image (base name + optional full path + owning pid); consumed by the
  // module-centric views, which preselect the pid and flash matching rows
  module: [
    { feature: "wsview", labelKey: "nav.mm.wsview" },
    { feature: "sharedmem", labelKey: "nav.mm.sharedmem" },
    { feature: "addressspace", labelKey: "nav.b.addr" },
  ],
  // Virtual address (from addressspace/wsview region rows); the translation
  // walk demo consumes it (prefill + walk right away)
  vaddr: [
    { feature: "vmpaging", labelKey: "nav.mm.vmpaging" },
  ],
  // File path (dirtree rows / fileattr dossier); the fs pages consume it
  // (prefill + query right away)
  path: [
    { feature: "fileattr", labelKey: "nav.fs.fileattr" },
    { feature: "dirtree", labelKey: "nav.fs.dirtree" },
    { feature: "fswatch", labelKey: "nav.fs.fswatch" },
    { feature: "fsbench", labelKey: "nav.fs.fsbench" },
  ],
  // Process image / file path → future features like a PE analyzer append here:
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
  // Refresh the sidebar new-message dot immediately (when sending without jumping this is the
  // only visible feedback; when jumping, the target's mount claim clears it via syncNav)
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
    window.dispatchEvent(new Event("handoff-update"));   // clear the sidebar new-message dot after consumption
  }
  if (!item || Date.now() - (item.ts ?? 0) > TTL_MS) return null;
  return item;
}

/** Set of feature routes with objects pending consumption (expired slots don't light up). */
export function pendingTargets() {
  const now = Date.now();
  return new Set(Object.entries(read())
    .filter(([, it]) => it && now - (it.ts ?? 0) <= TTL_MS)
    .map(([feature]) => feature));
}

export function targetsFor(type) {
  return TARGETS[type] ?? [];
}

/* ---- Send menu (attached to body with fixed positioning, not clipped by overflow;
       installed once globally) ----
 * Two entry points sharing the same menu infrastructure:
 * - Left click: data-send elements (quick-send buttons) → flat "Send to" target list
 * - Right click: data-handoff elements (containers carrying objects, e.g. process rows /
 *   target pickers) → context menu, currently only "Send to ▸" + target submenu;
 *   future actions append here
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

/* Left-click quick entry: data-send button → "Jump to / Send to" target groups, placed below the button */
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

/* Right-click context entry: data-handoff container → action menu ("Jump to ▸" / "Send to ▸") + per-action target submenus */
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
      // Submenu opens to the right by default; flips left when it would cross the viewport's right edge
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
