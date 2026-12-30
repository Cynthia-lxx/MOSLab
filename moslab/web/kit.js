/* kit — centralized UI helpers shared by every page.
 *
 * One implementation per helper family lives here; pages import instead of
 * redeclaring their own copy (the pre-kit pattern: 30 local esc() definitions,
 * 10 errText(), 7 appear(), 6 fmtBytes() with diverging behavior, ...).
 * The consolidation is behavior-preserving where variants existed: options
 * carry the differences, and the per-page call sites map to the exact output
 * they had before.
 */

import { t as translate } from "./i18n.js";

/* ---- text ---- */

/** HTML-escape a value for interpolation into template markup. */
export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/** Error object -> display text. With a kind map, MoslabError codes resolve
 *  to their page wording; unknown codes and plain messages fall through. */
export function errText(e, kindText) {
  const raw = e?.message || String(e);
  if (!kindText) return raw;
  return translate(kindText[e?.code] || raw);
}

/** Re-trigger the sc-appear entrance animation on a live element. */
export function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;   /* force a reflow so the animation restarts */
  el.classList.add("sc-appear");
}

/** Thousands-separated integer. */
export function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}

/** Bytes -> MiB with one decimal (raw number, no unit; pages add their own). */
export function fmtMiB(bytes) {
  return (bytes / 1048576).toFixed(1);
}

/** ISO timestamp -> short local form, seconds precision, dash when absent. */
export function shortTime(iso) {
  return iso ? iso.replace("T", " ").replace(/\.\d+$/, "") : "—";
}

/** ISO timestamp -> inspect payload prefix (t:...), empty when absent. */
export function tInspect(iso) {
  return iso ? `t:${iso}` : "";
}

/* ---- numbers ---- */

const BYTE_LADDERS = {
  KiB: ["B", "KiB", "MiB", "GiB", "TiB"],
  KB: ["B", "KB", "MB", "GB", "TB"],
};

/** Byte size, one decimal below 100 and rounded above. Options:
 *  na      rendering for falsy input (default "0 B"; pass "—" for the
 *          dash style used by the drive pages)
 *  units   "KiB" (binary, default) or "KB" (decimal labels)
 *  max     ladder cap index (1=B .. 4=TiB), for pages that never show
 *          the large tiers */
export function fmtBytes(n, opts = {}) {
  const { na = "0 B", units = "KiB", max = 4 } = opts;
  if (!n) return na;
  const ladder = BYTE_LADDERS[units] || BYTE_LADDERS.KiB;
  let v = Number(n), u = 0;
  while (v >= 1024 && u < Math.min(max, ladder.length - 1)) { v /= 1024; u++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${ladder[u]}`;
}

/** Byte size with the dash-for-absent rendering (drive/IO pages). */
export function fmtBytesNA(n, opts = {}) {
  return fmtBytes(n, { na: "—", ...opts });
}

/* ---- hex ---- */

/** Address form, 0x-prefixed, uppercase, zero-padded to w digits (default 14). */
export function hexAddr(n, w = 14) {
  return "0x" + BigInt(n).toString(16).toUpperCase().padStart(w, "0");
}

/** Short hex field, no prefix, uppercase, zero-padded (FAT entry rendering). */
export function hexPad(n, w) {
  return n.toString(16).toUpperCase().padStart(w, "0");
}

/* ---- randomness ---- */

/** mulberry32 PRNG: deterministic per seed, shared by the simulation pages. */
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---- smart accordion ---- */

/** Smart accordion for the sync-sec section layout (the fatsim reference
 *  semantics): opening an lg section collapses everything else, opening a
 *  small one only collapses the lg sections; any open lg set merges all
 *  closed sections into one collapsible bar row.
 *
 *  sections: { key: element }. Options:
 *  openAttr    section field carried by the bar buttons, "id" (default) or
 *              "dataSec"; the bar maps it back through `prefix` to a key
 *  prefix      stripped from data-open to get the map key ("" keeps it raw)
 *  mount       selector for the bar mount point ("" places it after .page-head)
 *  mountMode   "append" into the mount (default) or "after" it
 *  onBarOpen   (sec) => void, run after a bar button opens a section
 *  afterToggle (sec) => void, run after a head click toggles its section
 *
 *  Returns { apply, wire, wireAll }: pages keep an `applyAccordion` alias of
 *  apply so existing call sites stay untouched; wireAll binds every static
 *  .sync-sec-head, wire binds one section (dynamic registration). */
export function accordion(root, sections, {
  openAttr = "id",
  prefix = "",
  mount = null,
  mountMode = "append",
  onBarOpen = null,
  afterToggle = null,
} = {}) {
  const openKey = (sec) => (openAttr === "dataSec" ? sec.dataset.sec : sec.id);
  const keyOf = (open) => (prefix ? open.slice(prefix.length) : open);

  const apply = () => {
    root.querySelector(".ft-collapse-bar")?.remove();
    for (const s of Object.values(sections)) s.style.display = "";
    const anyLgOpen = Object.values(sections).some((s) => s.dataset.size === "lg" && s.classList.contains("open"));
    if (!anyLgOpen) return;
    const closed = Object.values(sections).filter((s) => !s.classList.contains("open"));
    for (const s of closed) s.style.display = "none";
    const bar = document.createElement("div");
    bar.className = "ft-collapse-bar";
    bar.innerHTML = `<span class="ft-cb-label">${esc(translate("收起分区"))}</span>` +
      closed.map((s) => `<button type="button" data-open="${openKey(s)}">${esc(s.querySelector("h2").textContent)}</button>`).join("");
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-open]");
      if (!b) return;
      for (const s of Object.values(sections)) s.classList.remove("open");
      const sec = sections[keyOf(b.dataset.open)];
      if (!sec) return;
      sec.classList.add("open");
      apply();
      onBarOpen?.(sec);
    });
    if (mount) {
      const host = root.querySelector(mount);
      if (mountMode === "after") host?.after(bar); else host?.appendChild(bar);
    }
  };

  const wire = (sec) => {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) {
          if (s === sec) continue;
          /* opening an lg section closes everything; a small one only
             collapses the lg sections, other small ones stay as they are */
          if (sec.dataset.size === "lg" || s.dataset.size === "lg") s.classList.remove("open");
        }
      }
      sec.classList.toggle("open", !wasOpen);
      apply();
      afterToggle?.(sec);
    });
  };

  const wireAll = () => {
    root.querySelectorAll(".sync-sec-head[data-sec]").forEach((head) => wire(head.closest(".sync-sec")));
  };

  return { apply, wire, wireAll };
}

/** Independent section toggle for all-sm layouts: no mutex, no merge bar. */
export function wireToggle(sec) {
  sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => sec.classList.toggle("open"));
}

/** WinUI pivot tabs replacing accordion sections. Discovers top-most .sync-sec
 *  descendants of root, builds a .tabbar strip (labels from each section's h2,
 *  hint text carried over as data-tip), shows one section at a time.
 *  afterSwitch(sec) fires on user switches only (not on the initial show).
 *  mount/mountMode place the strip (default: prepended to root). */
export function sectionTabs(root, { afterSwitch = null, mount = null, mountMode = "prepend" } = {}) {
  const all = [...root.querySelectorAll(".sync-sec")];
  const secs = all.filter((s) => !s.parentElement.closest(".sync-sec")   /* top-most only */
                        && s.querySelector(".sync-sec-head[data-sec]")); /* real toggle sections only */
  if (!secs.length) return null;
  const bar = document.createElement("div");
  bar.className = "tabbar sec-tabbar";
  const show = (sec, animate = true) => {
    for (const s of secs) {
      const on = s === sec;
      s.style.display = on ? "" : "none";
      s.classList.toggle("open", on);   /* .open drives .sync-sec-body expansion */
    }
    for (const b of bar.children) b.classList.toggle("active", b._sec === sec);
    if (animate) {
      sec.classList.remove("sec-swap-in");
      void sec.offsetWidth;   /* restart the swap-in animation */
      sec.classList.add("sec-swap-in");
      afterSwitch?.(sec);     /* user switches only (initial mount renders eagerly) */
    }
  };
  secs.forEach((sec) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = sec.querySelector("h2")?.textContent ?? sec.dataset.sec ?? "";
    const tip = sec.querySelector(".sync-sec-hint")?.dataset.tip;
    if (tip) b.dataset.tip = tip;
    b._sec = sec;
    b.addEventListener("click", () => show(sec));
    bar.appendChild(b);
    /* Pivot mode hides the toggle title, but a head that carries live
       controls or readouts (buttons, JS-updated spans) must stay visible —
       hiding it wholesale used to orphan actions like the scheduling
       Sample button after the accordion-to-pivot conversion */
    const head = sec.querySelector(".sync-sec-head");
    const hasLive = [...head.children].some((c) => c.tagName === "BUTTON" || c.id);
    if (hasLive) head.classList.add("sec-head-kept");
    else head.style.display = "none";
    sec.classList.add("sec-tab");
  });
  const host = mount ? root.querySelector(mount) : root;
  if (host) {
    if (mountMode === "append") host.appendChild(bar);
    else if (mountMode === "after") host.after(bar);
    else if (mountMode === "before") host.before(bar);
    else host.prepend(bar);
  }
  show(secs[0], false);
  return { show };
}

/** Exclusive accordion (mutex, no bar) for pages whose tall sections fill
 *  the viewport: opening one section closes the others. */
export function wireExclusive(root, sections) {
  root.querySelectorAll(".sync-sec-head[data-sec]").forEach((head) => {
    head.addEventListener("click", () => {
      const key = head.dataset.sec;
      const open = !sections[key].classList.contains("open");
      for (const [, sec] of Object.entries(sections)) sec.classList.toggle("open", false);
      sections[key].classList.toggle("open", open);
    });
  });
}

/* ---- misc ---- */

/** File name from a path with either separator. */
export function modBase(path) {
  return String(path || "").split(/[\\/]/).pop();
}

/** Two-step destructive-action confirm: first click arms (2.5 s window),
 *  second click executes. */
export function armConfirm(btn, fn) {
  if (btn.classList.contains("armed")) {
    btn.classList.remove("armed");
    btn.textContent = btn.dataset.label;
    fn();
    return;
  }
  btn.dataset.label = btn.textContent;
  btn.classList.add("armed");
  btn.textContent = translate("确认执行");
  setTimeout(() => {
    if (btn.classList.contains("armed")) {
      btn.classList.remove("armed");
      btn.textContent = btn.dataset.label;
    }
  }, 2500);
}

/* ---- live event stream: capped newest-first container with diff updates ---- */

/**
 * Maintains a capped, newest-first event list (fswatch / inputdisp style)
 * where retained rows keep their DOM node, so entrance animations never
 * replay for rows already on screen. Three entry paths, three treatments:
 *   renderAll   full (re)build with the staggered full entrance (row-in)
 *   addBatch    live ingest, only genuinely new rows animate (row-diff-in,
 *               subtler than the full entrance), retained rows untouched
 *   applyFilter visibility toggles only; newly revealed rows get the diff
 *               entrance, everything else stays exactly as it was
 * makeRow(ev) must stamp el.dataset.seq (pages already do) and must NOT add
 * any entrance class itself. Entrance classes self-remove on finish, so rows
 * can be re-shown or reordered later without replaying anything.
 */
export function streamRows(container, { makeRow, cap = 300 }) {
  const nodes = new Map();   // seq -> { el, ev }
  const release = (e) => e.target.classList?.remove("row-in", "row-diff-in");
  container.addEventListener("animationend", release);
  container.addEventListener("animationcancel", release);

  function trim() {
    while (container.children.length > cap) {
      const el = container.lastElementChild;
      nodes.delete(el.dataset.seq);
      el.remove();
    }
  }

  /** insert one row at the top; retained rows carry no animation, safe to move */
  function mount(el, ev, { entrance = "", delay = 0, off = false } = {}) {
    el.dataset.seq = String(ev.seq);
    const prev = nodes.get(el.dataset.seq);
    if (prev && prev.el !== el) prev.el.remove();
    if (entrance) {
      el.classList.remove("row-in", "row-diff-in");
      void el.offsetWidth;
      el.classList.add(entrance);
      if (delay) el.style.animationDelay = `${delay}ms`;
    }
    el.classList.toggle("row-off", off);
    nodes.set(el.dataset.seq, { el, ev });
    container.prepend(el);
    return el;
  }

  /** full (re)build: initial mount or session resume; staggered full entrance */
  function renderAll(evs, visible) {
    nodes.clear();
    container.replaceChildren();
    let i = 0;
    for (const ev of [...evs].slice(-cap).reverse()) {   // newest first
      const el = makeRow(ev);
      el.dataset.seq = String(ev.seq);
      const off = !visible(ev);
      if (!off) {
        el.classList.add("row-in");
        el.style.animationDelay = `${Math.min(i, 16) * 20}ms`;
        i++;
      }
      el.classList.toggle("row-off", off);
      nodes.set(el.dataset.seq, { el, ev });
      container.append(el);
    }
  }

  /** live ingest: evs oldest→newest; prepending in order leaves the newest
   *  on top (also fixes the reversed batch order the inline version had).
   *  Filtered-out rows are kept hidden so a later filter switch reveals
   *  them without rebuilding. Returns the number of visible rows added. */
  function addBatch(evs, visible) {
    if (!evs.length) return 0;
    const atTop = container.scrollTop <= 1;
    const prevH = container.scrollHeight;
    const n = evs.length;
    let shown = 0;
    evs.forEach((ev, j) => {
      const off = !visible(ev);
      if (!off) shown++;
      mount(makeRow(ev), ev, {
        entrance: off ? "" : "row-diff-in",
        delay: off ? 0 : Math.min(n - 1 - j, 16) * 20,   // newest animates first
        off,
      });
    });
    trim();
    if (!atTop && shown) container.scrollTop += container.scrollHeight - prevH;
    return shown;
  }

  /** filter switch: toggle visibility over retained rows only; rows that
   *  become visible get the diff entrance, nothing else re-animates */
  function applyFilter(visible) {
    let revealed = 0;
    for (const el of container.children) {
      const rec = nodes.get(el.dataset.seq);
      if (!rec) continue;
      const show = visible(rec.ev);
      if (show && el.classList.contains("row-off")) {
        el.classList.remove("row-off");
        el.classList.remove("row-in", "row-diff-in");
        void el.offsetWidth;
        el.classList.add("row-diff-in");
        revealed++;
      } else if (!show && !el.classList.contains("row-off")) {
        el.classList.add("row-off");
      }
    }
    return revealed;
  }

  /** drop everything (clear button, restart) */
  function reset() {
    nodes.clear();
    container.replaceChildren();
  }

  return { renderAll, addBatch, applyFilter, reset };
}
