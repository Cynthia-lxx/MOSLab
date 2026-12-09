/* SPDX-License-Identifier: GPL-3.0-or-later
 * Motion helpers — WAAPI orchestration that mirrors moslab/web/motion.css.
 * Durations are multiplied by --motion-scale so reduced-motion users get
 * instant swaps with zero JS branching at call sites.
 */

// ---------------------------------------------------------------- debug
// VERBOSE probes: set localStorage["moslab-motion-debug"]="0" to disable.
// Logs all ntl-* animation lifecycle events, transition events, and motion.js marks.
export const MOTION_DEBUG = localStorage.getItem("moslab-motion-debug") !== "0";
const T0 = performance.now();
const ts = () => `@${(performance.now() - T0).toFixed(0)}ms`;

function tagOf(el) {
  if (!(el instanceof Element)) return String(el?.constructor?.name ?? el);
  const id = el.id ? `#${el.id}` : "";
  const cls = el.classList.length ? `.${[...el.classList].join(".")}` : "";
  const shadow = el.shadowRoot ? " (shadow-host)" : "";
  return `<${el.tagName.toLowerCase()}${id}${cls}>${shadow}`;
}

if (MOTION_DEBUG) {
  const ANIM_EVENTS = ["animationstart", "animationend", "animationcancel"];
  const TRANS_EVENTS = ["transitionstart", "transitionend", "transitioncancel", "transitionrun"];
  const log = (msg) => console.debug(`[moslab:motion] ${msg}`);
  log(`instrumentation on ${ts()}`);
  for (const type of ANIM_EVENTS) {
    document.addEventListener(type, (e) => {
      const name = e.animationName ?? "";
      if (String(name).startsWith("ntl-")) log(`${type} "${name}" ← ${tagOf(e.target)} ${ts()}`);
    }, true);
  }
  for (const type of TRANS_EVENTS) {
    document.addEventListener(type, (e) => {
      log(`${type} "${e.propertyName}" ← ${tagOf(e.target)} ${ts()}`);
    }, true);
  }
  // class mutation observer (only the #content subtree, with old values)
  const content = document.getElementById("content");
  if (content) {
    new MutationObserver((muts) => {
      for (const m of muts) {
        log(`class ${tagOf(m.target)}: "${m.oldValue}" → "${m.target.getAttribute("class")}" ${ts()}`);
      }
    }).observe(content, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
  }
  // Opacity-dip probe: sample the computed opacity of .page and #content every frame;
  // a rise-then-fall (bright then dark) or an inter-frame drop over 5% confirms a flash frame
  let lastPageOp = -1;
  const sample = () => {
    const page = document.querySelector("#content .page");
    if (page) {
      const op = parseFloat(getComputedStyle(page).opacity);
      if (Number.isFinite(op)) {
        if (lastPageOp >= 0 && lastPageOp - op > 0.05) {
          log(`*** OPACITY-DIP *** ${lastPageOp.toFixed(3)} → ${op.toFixed(3)} on ${tagOf(page)} classes="${page.getAttribute("class")}" style.opacity="${page.style.opacity}" animName=${getComputedStyle(page).animationName} ${ts()}`);
        }
        lastPageOp = op;
      }
    }
    if (performance.now() - T0 < 2000) requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);

  // Layout-shift probe: the most common culprit behind a "flash" is layout shift
  // (e.g. a scrollbar appearing and squeezing content)
  if (typeof PerformanceObserver !== "undefined") {
    try {
      const po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.hadRecentInput) continue;
          const sources = (entry.sources ?? []).map((s) => tagOf(s.node)).slice(0, 6).join(", ");
          log(`LAYOUT-SHIFT value=${entry.value.toFixed(4)} ← [${sources || "no-sources"}] ${ts()}`);
        }
      });
      po.observe({ type: "layout-shift", buffered: false });
    } catch { /* unsupported */ }
  }
  // Flash-frame visual sampling: screenshots at key entrance points (for manual comparison)
  (window).__ntlMotionLog = { log, ts, tagOf };
}

// ---------------------------------------------------------------- helpers

export function motionScale() {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
  return Number.isFinite(v) ? v : 1;
}

const dur = (ms) => ms * motionScale();

/** Animate out oldEl, replace with newEl (node or factory), animate in.
 * dir: 0 = vertical fade out/in (default, two-phase: out then in); ±1 = parallel
 * tape-style page flip: the old content is pinned absolutely, the new content joins
 * the flow, both slide horizontally in sync on the same curve (their edges stay
 * joined at every moment, like flipping slides/book pages); total duration ≈ one
 * 300ms segment.
 * onReplaced(next): callback once the new content is mounted (hook assemble-in here).
 * animationend bubbles — only react to the element's OWN animation. */
function onceOwnAnimation(el, name, cb) {
  const dbg = (msg) => { if (MOTION_DEBUG) (window).__ntlMotionLog?.log?.(`${msg} ${ts()}`); };
  const handler = (e) => {
    if (e.target !== el) {
      dbg(`onceOwn(${name}) IGNORED bubbled "${e.animationName}" from ${tagOf(e.target)} on ${tagOf(el)}`);
      return;
    }
    if (e.animationName !== name) {
      dbg(`onceOwn(${name}) IGNORED own-anim "${e.animationName}" on ${tagOf(el)}`);
      return;
    }
    dbg(`onceOwn(${name}) MATCHED on ${tagOf(el)}`);
    el.removeEventListener("animationend", handler);
    cb();
  };
  el.addEventListener("animationend", handler);
}

const SWAP_SEQ = {
  0: { out: "ntl-swap-out", in: "ntl-swap-in", outCls: "swap-out", inCls: "swap-in", outMs: 120, inMs: 300 },
  1: { out: "ntl-swap-out-left", in: "ntl-swap-in-right", outCls: "swap-out-left", inCls: "swap-in-right", outMs: 320 },
  "-1": { out: "ntl-swap-out-right", in: "ntl-swap-in-left", outCls: "swap-out-right", inCls: "swap-in-left", outMs: 320 },
};

export function swapContent(host, makeNew, { outMs, inMs, dir = 0, onReplaced } = {}) {
  const dbg = (msg) => { if (MOTION_DEBUG) (window).__ntlMotionLog?.log?.(`swap[${tagOf(host)}] ${msg} ${ts()}`); };
  const scale = motionScale();
  const seq = SWAP_SEQ[dir > 0 ? 1 : dir < 0 ? "-1" : 0];
  const make = () => (typeof makeNew === "function" ? makeNew() : makeNew);
  dbg(`start (dir=${dir}, scale=${scale})`);
  if (host.__swapFinish) host.__swapFinish();   // rapid-click protection: finish the previous swap immediately
  if (scale === 0 || !host.firstElementChild) {
    const next = make();
    host.replaceChildren(next);
    onReplaced?.(next);
    return;
  }
  const next = make();
  if (dir === 0) {
    // Two-phase: old content fully exits before the replacement enters
    const old = host.firstElementChild;
    let done = false;
    const outDone = () => {
      if (done) return;
      done = true;
      host.replaceChildren(next);
      dbg(`content replaced → ${tagOf(next)}`);
      next.classList.add(seq.inCls);
      onceOwnAnimation(next, seq.in, () => {
        next.classList.remove(seq.inCls);
        dbg("swap-in class removed (own anim done)");
        onReplaced?.(next);
      });
    };
    old.classList.add(seq.outCls);
    onceOwnAnimation(old, seq.out, outDone);
    // safety net if the animation never fires (e.g. hidden ancestor)
    setTimeout(outDone, dur(outMs ?? seq.outMs) + 80);
  } else {
    // Parallel tape: old pinned + new in flow, sliding horizontally in sync on the same curve
    const old = host.firstElementChild;
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      host.__swapFinish = null;
      old.remove();
      next.classList.remove(seq.inCls);
      host.classList.remove("swap-parallel");
      onReplaced?.(next);
    };
    host.__swapFinish = cleanup;
    host.classList.add("swap-parallel");
    old.classList.add("swap-pin", seq.outCls);
    host.appendChild(next);
    next.classList.add(seq.inCls);
    onceOwnAnimation(old, seq.out, cleanup);
    setTimeout(cleanup, dur(outMs ?? seq.outMs) + 100);
  }
}

/** Differential assemble-in entrance: "reverse playback of falling into the void" —
 * each block lifts off from beyond the viewport bottom (measured distance from its
 * own position to off-screen), decelerating against gravity, tilted rotation
 * converging to center, landing with a physical rebound.
 * Key implementation constraints:
 * - Hide immediately (inline opacity:0) → measure the travel distance inside rAF
 *   before takeoff, preventing the flash of "paint one frame at the original
 *   position, then jump down";
 * - Large travel transiently inflates scroll ancestors' scroll range → add
 *   .motion-clip to scroll ancestors during the animation, remove after it ends;
 * - Deliberately do NOT remove .asm-in after playback (fill both holds it at
 *   identity): removing the class destroys the composited layer and re-rasterizes
 *   the whole block — visually a "flash after finishing". The assemble target is
 *   always a fresh innerHTML-rebuilt node, so leftover classes are harmless. */
export function assembleIn(container, selector = ":scope > *") {
  if (!container || motionScale() === 0) return;
  const scale = motionScale();
  const kids = [...container.querySelectorAll(selector)].slice(0, 16);   // stagger cap
  if (!kids.length) return;
  kids.forEach((el) => { el.style.opacity = "0"; });   // hide immediately, wait for rAF to measure before takeoff
  let tries = 0;
  const apply = () => {
    if (!container.isConnected) {
      if (++tries <= 10) requestAnimationFrame(apply);   // makeNew scenario: wait for the host to mount
      else kids.forEach((el) => { el.style.opacity = ""; });   // give up takeoff, restore visibility
      return;
    }
    // Large travel inflates scroll ancestors' scroll range → clip temporarily during the animation
    const clips = [];
    let node = container.parentElement;
    while (node && node !== document.documentElement) {
      const oy = getComputedStyle(node).overflowY;
      if (oy === "auto" || oy === "scroll") {
        node.classList.add("motion-clip");
        clips.push(node);
      }
      node = node.parentElement;
    }
    kids.forEach((el, i) => {
      const rect = el.getBoundingClientRect();
      // Takeoff point = beyond the viewport bottom (measured distance from the block's
      // top to the viewport bottom + rotation headroom)
      const travel = Math.max(window.innerHeight - rect.top, 160) + 80;
      el.style.setProperty("--ui-index", i);
      el.style.setProperty("--asm-y", `${Math.round(travel)}px`);
      // Tilt alternates left/right and grows in pairs (2.4°→3.6°→4.8°… capped ~6°)
      const side = i % 2 ? 1 : -1;
      const mag = 2.4 + Math.min(Math.floor(i / 2), 3) * 1.2;
      el.style.setProperty("--asm-rot", `${side * mag}deg`);
      // Blocks with full borders: the border doesn't jump; instead it's drawn in
      // during flight (form controls excluded — their border color carries focus
      // and other semantic states and must not be made transparent).
      // Scroll containers (overflow not visible) must be excluded: the drawing
      // pseudo-element paints 1px outside the padding box, which the container's
      // own overflow clips away together with the -1px inset (in practice only the
      // four corner arcs survive), while the real border is already transparent →
      // all four edges gone. Such blocks keep their real border, fly in with the
      // block + fade in 0%→22%, no border drawing.
      const cs = getComputedStyle(el);
      const bw = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth]
        .map((w) => parseFloat(w) || 0);
      const scrolls = /(auto|scroll|hidden)/.test(`${cs.overflowY} ${cs.overflowX}`);
      if (!/^(INPUT|TEXTAREA|BUTTON|SELECT)$/.test(el.tagName)
          && bw.every((w) => w > 0) && !scrolls) {
        el.classList.add("asm-frame");
      }
      el.style.opacity = "";          // leave the fade-in to the animation's 0%→22%
      el.classList.add("asm-in");
    });
    if (clips.length) {
      setTimeout(() => clips.forEach((n) => n.classList.remove("motion-clip")),
        dur(400) + kids.length * 30 * scale + 200);
    }
  };
  requestAnimationFrame(apply);
}

// ---------------------------------------------------------------- General animation conventions
// Three-layer convention (wire new pages this way; do not hand-write swap/entrance logic):
// 1. Sidebar feature switch (page mount) → assembleOnce(): blocks leap in from beyond the
//    viewport bottom + border drawing, played once;
// 2. In-page tab switch → createTabSwitcher(): parallel tape page flip, direction derived
//    automatically from order, no assemble-in;
// 3. In-page content updates (selection/data arrival) → light animations
//    (appear/pop/row-level stagger), no assemble-in.

const assembledOnce = new WeakSet();

/** Page mount assemble (convention 1): plays once per container — switching targets,
 * manual refresh, and auto refresh are naturally silent; callers need no gating flag. */
export function assembleOnce(container, selector = ":scope > *") {
  if (!container || assembledOnce.has(container)) return;
  assembledOnce.add(container);
  assembleIn(container, selector);
}

/** In-page tab switcher (convention 2): computes the swap direction from order
 * automatically and flips pages with the parallel tape.
 * The first show (= page mount) can optionally play the assemble entrance; after
 * that everything is silent.
 * - render(tab, fresh): returns the node to swap in; fresh is true only on the first
 *   show and when shouldAssemble passes (views whose data arrives asynchronously can
 *   defer assembling themselves on fresh);
 * - initial: the tab already shown at mount (triggers no swap, only the direction baseline). */
export function createTabSwitcher({ host, order = [], render, initial = null, assemble = false, assembleSelector = ":scope > *", shouldAssemble = null }) {
  let current = initial;
  let pending = assemble;
  const show = (tab) => {
    const prevIdx = order.indexOf(current);
    const nowIdx = order.indexOf(tab);
    const dir = current !== null && prevIdx >= 0 && nowIdx >= 0 ? Math.sign(nowIdx - prevIdx) : 0;
    const fresh = pending;
    pending = false;
    current = tab;
    swapContent(host, () => render(tab, fresh), {
      dir,
      onReplaced: fresh && (!shouldAssemble || shouldAssemble(tab)) ? (n) => assembleIn(n, assembleSelector) : undefined,
    });
    return tab;
  };
  return { show, get current() { return current; } };
}

/** Assign --ui-index to children so .motion-stagger / ui-table rows can stagger. */
export function assignIndices(container, selector = ":scope > *") {
  container.querySelectorAll(selector).forEach((el, i) => el.style.setProperty("--ui-index", i));
}

/** Entrance for a freshly rendered page. The container only does a subtle
 * fade; each page adds its own flavour via .page--<name> rules in motion.css
 * (per-region directions/rhythms, per motion.json). */
export function enterPage(el) {
  const dbg = (msg) => { if (MOTION_DEBUG) (window).__ntlMotionLog?.log?.(`enterPage ${msg} ${ts()}`); };
  const scale = motionScale();
  // The router already attached page-entering (page-waiting + page-hidden) before mount;
  // removing page-waiting here starts playback, while page-hidden keeps opacity locked
  // at 0 until the animation actually starts, eliminating the full-brightness flash
  // during the "paused removed → animationstart" gap.
  if (scale === 0) {
    el.classList.remove("page-entering", "page-waiting", "page-hidden");
    el.closest("#content")?.classList.add("ready");
    dbg("reduced motion → classes removed immediately");
    return;
  }
  dbg(`start page-in on ${tagOf(el)} (scale=${scale}, waiting=${el.classList.contains("page-waiting")})`);
  // Force one style invalidation so paused→running starts from frame 0
  void el.offsetWidth;
  el.classList.remove("page-waiting");
  // .ready lifts the CSS-level pre-hiding of #content; page-hidden still locks opacity 0
  // at this moment, so nothing leaks bright before the animation starts (including the
  // case where the first frame lands before the module runs)
  el.closest("#content")?.classList.add("ready");
  // CSS conformance probe: if the page-hidden/visibility rules are missing due to a stale
  // cache, computed opacity here will be 1 — directly exposing a "new JS / old CSS" mismatch
  if (MOTION_DEBUG) {
    const cs = getComputedStyle(el);
    const content = el.closest("#content");
    dbg(`post-ready computed: page.opacity=${cs.opacity}, content.visibility=${content ? getComputedStyle(content).visibility : "?"} (both must be 0/hidden if css current)`);
  }
  dbg(".ready added (content still locked by page-hidden)");
  onceOwnAnimation(el, "ntl-page-in", () => {
    el.classList.remove("page-entering", "page-hidden");
    dbg("page-in done → page-entering/page-hidden removed");
  });
  // safety net: reveal as a fallback if the animation is slow to start or never completes
  setTimeout(() => {
    if (el.classList.contains("page-entering") || el.classList.contains("page-hidden")) {
      el.classList.remove("page-entering", "page-hidden");
      dbg("classes removed (safety timeout)");
    }
  }, dur(220) + 200);
}

/** Exit animation; resolves when done (or immediately under reduced motion). */
export function exitPage(el) {
  return new Promise((resolve) => {
    const dbg = (msg) => { if (MOTION_DEBUG) (window).__ntlMotionLog?.log?.(`exitPage ${msg} ${ts()}`); };
    const scale = motionScale();
    if (!el.firstElementChild || scale === 0) { dbg("skip (empty or reduced)"); return resolve(); }
    const inner = el.firstElementChild;
    inner.classList.add("page-exiting");
    dbg(`add .page-exiting on ${tagOf(inner)}`);
    let done = false;
    const finish = () => { if (!done) { done = true; dbg("exit resolved"); resolve(); } };
    onceOwnAnimation(inner, "ntl-page-out", finish);
    setTimeout(finish, dur(180) + 80);
  });
}
