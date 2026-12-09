/* In-app self-drawn tooltip, driven by the data-tip attribute.
 *
 * Native title doesn't pop in some environments (and takes 1s+ to show),
 * so everything here is self-drawn:
 * - attached directly to body with fixed positioning, not clipped by any
 *   overflow:hidden ancestor
 * - event delegation via mouseover/mouseout, dynamically re-rendered
 *   content needs no rebinding
 * - shows after 150ms hover, 120ms fade-in + float-up (uses --motion-scale,
 *   disabled under reduce-motion)
 */
let tipEl = null;
let showTimer = 0;
let anchor = null;

function ensureEl() {
  if (!tipEl) {
    tipEl = document.createElement("div");
    tipEl.className = "app-tip";
    tipEl.style.display = "none";
    tipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tipEl);
  }
  return tipEl;
}

function show(anchorEl, text) {
  if (anchor === anchorEl) return;
  anchor = anchorEl;
  const tip = ensureEl();
  tip.classList.remove("on");
  tip.textContent = text;
  tip.style.display = "";
  // Park at (0,0) to measure, then position below the anchor; flip above if
  // it doesn't fit, clamped horizontally to the viewport
  tip.style.left = "0px";
  tip.style.top = "0px";
  const r = anchorEl.getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let x = r.left + r.width / 2 - tw / 2;
  x = Math.max(8, Math.min(x, window.innerWidth - tw - 8));
  let y = r.bottom + 6;
  if (y + th > window.innerHeight - 8) y = Math.max(8, r.top - th - 6);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
  requestAnimationFrame(() => tip.classList.add("on"));
}

function hide() {
  clearTimeout(showTimer);
  if (tipEl) {
    tipEl.classList.remove("on");
    tipEl.style.display = "none";
  }
  anchor = null;
}

export function installTooltip() {
  document.addEventListener("mouseover", (e) => {
    const t = e.target.closest?.("[data-tip]");
    if (!t || t === anchor) return;
    clearTimeout(showTimer);
    const text = t.dataset.tip;
    if (!text) return;
    showTimer = setTimeout(() => show(t, text), 150);
  });
  document.addEventListener("mouseout", (e) => {
    if (e.target.closest?.("[data-tip]")) hide();
  });
  // Hide on scroll/click so the tooltip doesn't stay pinned in place
  window.addEventListener("scroll", hide, true);
  document.addEventListener("mousedown", hide, true);
}
