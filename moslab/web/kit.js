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
