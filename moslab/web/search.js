/* Global search — the sidebar mainstay.
 *
 * Index (built lazily on first focus, cached for the whole session):
 * - nav labels from NAV_TREE (groups + pages);
 * - every i18n dictionary entry in both languages (dotted keys carry page
 *   titles/descriptions, sentence keys carry component text — buttons, tips,
 *   table headers…);
 * - raw string literals of every page module source (fetched as static text,
 *   pages are never mounted): per-line segments, line numbers and the nearest
 *   enclosing function name, so a hit can point at "clock.js:63".
 * Pages that render a dictionary key are discovered by scanning translate()/t()
 * and data-i18n-* usages in the same sources, so component text is attributed
 * to the pages that actually show it.
 *
 * Matching:
 * - plain mode = case-insensitive substring across zh text, en text and the
 *   i18n key (so an English word finds the zh-labeled page and vice versa);
 * - regex mode (the .* toggle, persisted) or a /pattern/flags literal — the
 *   query is a regular expression; invalid patterns surface an inline error,
 *   never an exception.
 * Results rank nav > title > description > component text > source, each hit
 * showing which field matched with <mark> highlights.
 */

import { NAV_TREE } from "./nav.js";
import { DICTS, t as translate } from "./i18n.js";

/* route → module file name (calc registers pages/calcpage.js) */
const FILE_OF = { calc: "calcpage" };
const ROUTES = [];
for (const g of NAV_TREE) {
  if (g.children) for (const c of g.children) ROUTES.push({ route: c.route, group: g.key, labelKey: c.labelKey });
  else ROUTES.push({ route: g.route, group: null, labelKey: g.labelKey });
}
ROUTES.push({ route: "home", group: null, labelKey: null });
const pageRank = new Map(ROUTES.map((r, i) => [r.route, i]));

const KIND_RANK = { nav: 0, title: 1, desc: 2, label: 3, code: 4 };
const RENDER_CAP = 80;

let INDEX = null;          // { records, fileName }
let buildingPromise = null;
let lastQuery = "";
let sel = -1;              // selected row index
let hits = [];             // current flattened result rows

/* ---------- index construction ---------- */

/** String/template literal segments of a JS source, one per line, comments
 *  and template interpolations excluded (interpolation content is either
 *  dictionary keys — covered by dict records — or code, not UI text). */
function extractStrings(text) {
  const segs = [];
  let state = 0;           // 0 normal, 1 dq, 2 sq, 3 tpl, 4 line-cmt, 5 block-cmt, 6 tpl-interp
  let line = 1;
  let buf = "", bufLine = 1;
  let interpDepth = 0;
  const flush = () => {
    if (buf) { segs.push({ text: buf, line: bufLine }); buf = ""; }
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "\n") {
      line++;
      if (state === 1 || state === 2) { buf = ""; state = 0; }   // unterminated quote: give up on it
      else if (state === 3) { flush(); bufLine = line; }         // template: one segment per line
      else if (state === 4) state = 0;
      continue;
    }
    if (state === 4 || state === 5) {
      if (state === 5 && c === "*" && n === "/") { state = 0; i++; }
      continue;
    }
    if (state === 1 || state === 2) {
      if (c === "\\") { buf += text.slice(i, i + 2); i++; continue; }
      if ((state === 1 && c === '"') || (state === 2 && c === "'")) { flush(); state = 0; continue; }
      buf += c;
      continue;
    }
    if (state === 3) {
      if (c === "\\") { buf += text.slice(i, i + 2); i++; continue; }
      if (c === "`") { flush(); state = 0; continue; }
      if (c === "$" && n === "{") { flush(); state = 6; interpDepth = 0; i++; continue; }
      buf += c;
      continue;
    }
    if (state === 6) {
      if (c === "{") interpDepth++;
      else if (c === "}") { if (interpDepth === 0) { state = 3; bufLine = line; } else interpDepth--; }
      continue;
    }
    if (c === "/" && n === "/") { state = 4; i++; continue; }
    if (c === "/" && n === "*") { state = 5; i++; continue; }
    if (c === '"') { flush(); state = 1; buf = ""; bufLine = line; continue; }
    if (c === "'") { flush(); state = 2; buf = ""; bufLine = line; continue; }
    if (c === "`") { flush(); state = 3; buf = ""; bufLine = line; continue; }
  }
  flush();
  return segs;
}

/** Rough per-line enclosing-function names (top-level declarations only). */
function contextMap(text) {
  const ctx = new Map();
  let depth = 0;
  let name = "";
  const head = (l) => {
    let m = l.match(/(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
    if (m) return m[1];
    m = l.match(/(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/);
    if (m) return m[1];
    m = l.match(/^\s*(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=\s*\(/);
    if (m) return m[1];
    m = l.match(/^\s{2,}([A-Za-z0-9_$]+)\s*\([^()]*\)\s*\{\s*$/);
    if (m) return m[1];
    return null;
  };
  text.split("\n").forEach((l, i) => {
    if (depth <= 0) {
      const h = head(l);
      if (h) name = h;
    }
    ctx.set(i + 1, name);
    depth += (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
    if (depth <= 0) { depth = 0; name = ""; }
  });
  return ctx;
}

async function buildIndex() {
  const sources = new Map();
  await Promise.all(ROUTES.map(async ({ route }) => {
    try {
      const res = await fetch(`/pages/${FILE_OF[route] ?? route}.js`, { cache: "force-cache" });
      if (res.ok) sources.set(route, await res.text());
    } catch { /* unreachable page module: skipped */ }
  }));

  /* which page renders which dictionary key */
  const keyPages = new Map();
  const useRe = /(?:\btranslate|\bt)\(\s*"((?:[^"\\]|\\.)+)"|\bdata-i18n(?:-key|-tip|-ph|-title)?="([^"]+)"/g;
  for (const [route, text] of sources) {
    let m;
    useRe.lastIndex = 0;
    while ((m = useRe.exec(text))) {
      const key = m[1] ?? m[2];
      if (!keyPages.has(key)) keyPages.set(key, new Set());
      keyPages.get(key).add(route);
    }
  }

  const records = [];
  /* nav labels (dict records skip nav.* keys to avoid duplicates) */
  for (const g of NAV_TREE) {
    if (g.children) {
      records.push({ kind: "nav", key: g.labelKey, zh: DICTS.zh[g.labelKey] ?? g.labelKey, en: DICTS.en[g.labelKey] ?? "", page: null, group: g.key, rank: 0 });
      for (const c of g.children) {
        records.push({ kind: "nav", key: c.labelKey, zh: DICTS.zh[c.labelKey] ?? c.labelKey, en: DICTS.en[c.labelKey] ?? "", page: c.route, group: g.key, rank: pageRank.get(c.route) });
      }
    } else {
      records.push({ kind: "nav", key: g.labelKey, zh: DICTS.zh[g.labelKey] ?? g.labelKey, en: DICTS.en[g.labelKey] ?? "", page: g.route, group: null, rank: pageRank.get(g.route) });
    }
  }
  /* dictionary entries (title / description / component text).
     zh dict only holds entries whose zh text differs from the key (plus dotted
     keys); sentence keys live in the en dict with the zh text as the key —
     so the index walks the union of both key sets. */
  for (const key of new Set([...Object.keys(DICTS.zh), ...Object.keys(DICTS.en)])) {
    if (key.startsWith("nav.") || key.startsWith("srch.")) continue;
    let kind = "label";
    if (/\.title$/.test(key)) kind = "title";
    else if (/\.sub$/.test(key)) kind = "desc";
    const pages = [...(keyPages.get(key) ?? [])].sort((a, b) => pageRank.get(a) - pageRank.get(b));
    const page = pages[0] ?? null;
    records.push({
      kind, key,
      zh: DICTS.zh[key] ?? key, en: DICTS.en[key] ?? "",
      page, group: page ? ROUTES[pageRank.get(page)].group : null,
      rank: page != null ? pageRank.get(page) : 99,
    });
  }
  /* raw source strings */
  for (const { route, group } of ROUTES) {
    const text = sources.get(route);
    if (!text) continue;
    const file = `${FILE_OF[route] ?? route}.js`;
    const ctx = contextMap(text);
    for (const seg of extractStrings(text)) {
      const s = seg.text.trim();
      if (s.length < 2) continue;
      if (Object.hasOwn(DICTS.zh, s)) continue;   // already covered by its dict record
      if (/^[\s\p{P}\p{S}]+$/u.test(s)) continue; // punctuation / symbols only
      if (/^[A-Za-z0-9_.$#-]{1,4}$/.test(s)) continue;
      records.push({ kind: "code", key: null, zh: s, en: "", file, line: seg.line, ctx: ctx.get(seg.line) ?? "", page: route, group, rank: pageRank.get(route) });
    }
  }
  INDEX = { records, ROUTES };
}

function ensureIndex() {
  if (INDEX) return Promise.resolve();
  if (!buildingPromise) {
    buildingPromise = buildIndex()
      .catch(() => { INDEX = { records: [], ROUTES }; })
      .finally(() => { buildingPromise = null; });
  }
  return buildingPromise;
}

/* ---------- matching ---------- */

function compileQuery(q, regexMode) {
  const slash = q.match(/^\/(.+)\/([a-z]*)$/);
  if (slash) return new RegExp(slash[1], slash[2] || "i");
  if (regexMode) return new RegExp(q, "i");
  return new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

/** First match + all highlight ranges within a window of `max` chars. */
function snippet(text, re, max) {
  const m = re.exec(text);
  if (!m) return null;
  let start = 0;
  let end = text.length;
  if (text.length > max) {
    start = Math.max(0, m.index - 36);
    end = Math.min(text.length, start + max);
  }
  const gre = new RegExp(re.source, re.flags + "g");
  gre.lastIndex = start;
  const marks = [];
  let mm;
  while ((mm = gre.exec(text)) && mm.index < end) {
    if (!mm[0]) { gre.lastIndex++; continue; }
    marks.push([Math.max(0, mm.index - start), Math.min(end, mm.index + mm[0].length) - start]);
    if (marks.length >= 12) break;
  }
  const lead = start > 0 ? 1 : 0;
  return {
    text: (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : ""),
    marks: marks.map(([a, b]) => [a + lead, b + lead]),
    pos: m.index,
  };
}

function matchRecord(rec, re, qLower) {
  const out = [];
  let firstPos = Infinity;
  let exact = false;
  const fields = rec.kind === "code"
    ? [["zh", rec.zh]]
    : [["zh", rec.zh], ["en", rec.en], ["key", rec.key]];
  for (const [field, text] of fields) {
    if (!text) continue;
    if (text.toLowerCase() === qLower) exact = true;
    const sn = snippet(text, re, field === "key" || field === "ctx" ? 90 : 150);
    if (sn) { out.push({ field, ...sn }); firstPos = Math.min(firstPos, sn.pos); }
  }
  return out.length ? { rec, hits: out, firstPos, exact } : null;
}

function runSearch(q, regexMode) {
  if (!INDEX || !q) return { total: 0, rows: [], error: null };
  let re;
  try { re = compileQuery(q, regexMode); }
  catch (err) { return { total: 0, rows: [], error: String(err?.message ?? err) }; }
  const qLower = q.toLowerCase();
  const rows = [];
  INDEX.records.forEach((rec, idx) => {
    const hit = matchRecord(rec, re, qLower);
    if (hit) rows.push({ ...hit, idx });
  });
  rows.sort((a, b) =>
    (b.exact - a.exact)
    || (KIND_RANK[a.rec.kind] - KIND_RANK[b.rec.kind])
    || ((a.rec.rank ?? 99) - (b.rec.rank ?? 99))
    || (a.firstPos - b.firstPos)
    || (a.idx - b.idx));
  return { total: rows.length, rows, error: null };
}

/* ---------- UI ---------- */

const MODE_KEY = "moslab-search-regex";
let panel = null;
let input = null;
let listEl = null;
let countEl = null;
let modeBtn = null;
let closeTimer = 0;

function regexMode() {
  return localStorage.getItem(MODE_KEY) === "1";
}

function buildPanel() {
  panel = document.createElement("div");
  panel.className = "search-panel";
  panel.hidden = true;
  const head = document.createElement("div");
  head.className = "sp-head";
  countEl = document.createElement("span");
  countEl.className = "sp-count";
  head.append(countEl);
  const list = document.createElement("div");
  list.className = "sp-list";
  list.setAttribute("role", "listbox");
  listEl = list;
  const foot = document.createElement("div");
  foot.className = "sp-foot";
  const hint = document.createElement("span");
  hint.className = "sp-hint";
  hint.dataset.i18nKey = "srch.hints";
  hint.textContent = translate("srch.hints");
  foot.append(hint);
  panel.append(head, list, foot);
  panel.addEventListener("click", (e) => {
    const hit = e.target.closest(".sp-hit");
    if (hit) go(hits[Number(hit.dataset.idx)]);
  });
  document.getElementById("sidebar").appendChild(panel);
}

function pageLabel(rec) {
  if (rec.page == null) return "";
  const entry = ROUTES.find((r) => r.route === rec.page);
  return entry?.labelKey ? translate(entry.labelKey) : rec.page;
}

function renderSnippet(el, sn) {
  let cur = 0;
  for (const [a, b] of sn.marks) {
    if (a > cur) el.appendChild(document.createTextNode(sn.text.slice(cur, a)));
    const mark = document.createElement("mark");
    mark.textContent = sn.text.slice(a, b);
    el.appendChild(mark);
    cur = b;
  }
  if (cur < sn.text.length) el.appendChild(document.createTextNode(sn.text.slice(cur)));
}

function renderResults(res) {
  hits = res.rows.slice(0, RENDER_CAP);
  sel = -1;
  countEl.replaceChildren();
  if (res.error) {
    const err = document.createElement("span");
    err.className = "sp-error";
    err.textContent = translate("srch.invalid", { m: res.error });
    countEl.append(err);
    listEl.replaceChildren();
    return;
  }
  countEl.append(document.createTextNode(translate("srch.results", { n: res.total })));
  if (!res.total) {
    const empty = document.createElement("div");
    empty.className = "sp-empty";
    empty.textContent = translate("srch.none");
    listEl.replaceChildren(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  hits.forEach((row, i) => {
    const rec = row.rec;
    const el = document.createElement("div");
    el.className = "sp-hit";
    el.style.setProperty("--i", Math.min(i, 16));
    el.dataset.idx = i;
    if (rec.page != null) el.dataset.page = rec.page;

    const top = document.createElement("div");
    top.className = "sp-hit-top";
    const kind = document.createElement("span");
    kind.className = `sp-kind sp-kind-${rec.kind}`;
    kind.textContent = translate(`srch.kind.${rec.kind}`);
    top.append(kind);
    const loc = document.createElement("span");
    loc.className = "sp-loc";
    if (rec.kind === "code") {
      loc.textContent = `${rec.file}:${rec.line}${rec.ctx ? " · " + rec.ctx : ""}`;
    } else {
      const parts = [pageLabel(rec), rec.key && rec.key !== rec.zh ? rec.key : ""].filter(Boolean);
      loc.textContent = parts.join(" · ");
    }
    top.append(loc);
    el.append(top);

    for (const h of row.hits.slice(0, 2)) {
      const line = document.createElement("div");
      line.className = h.field === "en" ? "sp-snippet sp-en" : "sp-snippet";
      renderSnippet(line, h);
      el.append(line);
    }
    frag.appendChild(el);
  });
  if (res.total > RENDER_CAP) {
    const more = document.createElement("div");
    more.className = "sp-more";
    more.textContent = translate("srch.more", { n: res.total - RENDER_CAP });
    frag.appendChild(more);
  }
  listEl.replaceChildren(frag);
}

function moveSel(delta) {
  if (!listEl) return;
  const rows = [...listEl.querySelectorAll(".sp-hit")];
  if (!rows.length) return;
  sel = sel < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, sel + delta));
  rows.forEach((r, i) => r.classList.toggle("sel", i === sel));
  rows[sel].scrollIntoView({ block: "nearest" });
}

function go(row) {
  const page = row?.rec.page;
  close();
  if (page != null) location.hash = `#/${page}`;
}

function place() {
  const box = document.getElementById("nav-search").getBoundingClientRect();
  const left = Math.min(box.right + 10, window.innerWidth - 486);
  panel.style.left = `${Math.max(10, left)}px`;
  panel.style.top = `${box.bottom + 8}px`;
  panel.style.maxHeight = `${Math.max(240, window.innerHeight - box.bottom - 24)}px`;
}

function open() {
  clearTimeout(closeTimer);
  place();
  panel.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => panel.classList.add("open")));
}

function close() {
  if (!panel || panel.hidden) return;
  panel.classList.remove("open");
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => { panel.hidden = true; }, 130);
}

function refreshLabels() {
  if (!countEl) return;
  countEl.replaceChildren(document.createTextNode(translate("srch.results", { n: hits.length })));
  const hint = panel?.querySelector(".sp-hint");
  if (hint) hint.textContent = translate("srch.hints");
}

function onQuery() {
  const q = input.value.trim();
  lastQuery = q;
  if (!q) { close(); return; }
  ensureIndex().then(() => {
    if (input.value.trim() !== q) return;   // stale build round
    if (!panel) buildPanel();
    const res = runSearch(q, regexMode());
    renderResults(res);
    open();
  });
}

/** Install the sidebar search box + floating results panel (called once). */
export function installSearch() {
  const box = document.getElementById("nav-search");
  input = box.querySelector("#search-input");
  modeBtn = box.querySelector("#search-mode");
  if (!input || !modeBtn) return;

  const syncMode = () => {
    const on = regexMode();
    modeBtn.classList.toggle("on", on);
    modeBtn.dataset.tip = translate(on ? "srch.mode.regex.tip" : "srch.mode.plain.tip");
    modeBtn.setAttribute("aria-pressed", String(on));
  };
  syncMode();
  modeBtn.addEventListener("click", () => {
    localStorage.setItem(MODE_KEY, regexMode() ? "0" : "1");
    syncMode();
    onQuery();
    input.focus();
  });

  input.addEventListener("input", onQuery);
  input.addEventListener("focus", () => ensureIndex());
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); moveSel(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); moveSel(-1); }
    else if (e.key === "Enter") {
      const target = sel >= 0 ? hits[sel] : hits[0];
      go(target);
    } else if (e.key === "Escape") {
      if (panel && !panel.hidden) close(); else input.blur();
    }
  });

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      input.focus();
      input.select();
    }
  });
  document.addEventListener("mousedown", (e) => {
    if (panel && !panel.hidden && !panel.contains(e.target) && !box.contains(e.target)) close();
  });
  document.addEventListener("ui-i18n-change", () => { syncMode(); refreshLabels(); });
}
