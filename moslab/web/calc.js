/* Programmer calculator / date-time tool (overlay panel, behavior modeled on
   Windows Calculator's programmer mode):
 *
 * - Expression evaluation: BigInt precision, supports + - * / % (integer division
 *   truncates toward zero), nested parentheses, bitwise & | ^ ~ << >>, and
 *   radix literals 0x / 0o / 0b plus decimal;
 * - Word sizes BYTE/WORD/DWORD/QWORD (8/16/32/64): results wrap to the word size,
 *   DEC is sign-interpreted per word size;
 * - Four-radix simultaneous display (HEX/DEC/OCT/BIN, binary grouped in 4 bits);
 * - Date tab: Unix seconds/milliseconds ↔ date-time (local/UTC/ISO) two-way
 *   conversion + date/time add and subtract.
 *
 * Open via openCalc(initialValue?, { tab?, dateInput? }?) — initialValue preloads the
 * programmer panel (decimal or 0x hex); tab selects the starting panel ("prog"/"date")
 * and dateInput seeds the date panel (ISO 8601 recommended, plain Unix numbers work too).
 * Form follows the NTLab resedit-imgedit overlay: new instance per call, closing
 * exit animation, closed by Esc/backdrop.
 */
import { t as translate } from "./i18n.js";
import { createTabSwitcher } from "./motion.js";

/* ---- BigInt expression evaluation (integers) ---- */

function tokenize(src) {
  const s = String(src).replace(/[ ‘’\u00a0]/g, "").replace(/，/g, ",");
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/[0-9]/.test(c) || (c === "0" && /[xob]/i.test(s[i + 1] || ""))) {
      const m = /^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d+)/.exec(s.slice(i));
      if (!m) return null;
      toks.push({ t: "num", v: m[1].replace(/_/g, "") });
      i += m[1].length;
    } else if (/[A-Fa-f]/.test(c) && !/[gl-zG-LN-Z]/.test(s.slice(i, i + 8))) {
      // Lenient input for bare hex letters (A-F) in a pure-hex context: only when nothing else could match
      return null;
    } else if ("+-*/%()".includes(c)) {
      toks.push({ t: c });
      i++;
    } else if (s.startsWith("<<", i) || s.startsWith(">>", i)) {
      toks.push({ t: s.slice(i, i + 2) });
      i += 2;
    } else if ("&|^~".includes(c)) {
      toks.push({ t: c });
      i++;
    } else if (c === "n" && (i + 1 >= s.length || /[\s)]/.test(s[i + 1]))) {
      // n = placeholder for the current unsigned value (kept for extensibility)
      toks.push({ t: "num", v: "0" });
      i++;
    } else {
      return null;
    }
  }
  return toks;
}

function evaluate(src) {
  const toks = tokenize(src);
  if (!toks || !toks.length) return null;
  let pos = 0;
  const peek = () => toks[pos];

  function parseOr() {
    let l = parseXor();
    while (peek()?.t === "|") { pos++; l = { op: "|", l, r: parseXor() }; }
    return l;
  }
  function parseXor() {
    let l = parseAnd();
    while (peek()?.t === "^") { pos++; l = { op: "^", l, r: parseAnd() }; }
    return l;
  }
  function parseAnd() {
    let l = parseShift();
    while (peek()?.t === "&") { pos++; l = { op: "&", l, r: parseShift() }; }
    return l;
  }
  function parseShift() {
    let l = parseAdd();
    while (peek()?.t === "<<" || peek()?.t === ">>") {
      const op = peek().t; pos++;
      l = { op, l, r: parseAdd() };
    }
    return l;
  }
  function parseAdd() {
    let l = parseMul();
    while (peek()?.t === "+" || peek()?.t === "-") {
      const op = peek().t; pos++;
      l = { op, l, r: parseMul() };
    }
    return l;
  }
  function parseMul() {
    let l = parseUnary();
    while (peek()?.t === "*" || peek()?.t === "/" || peek()?.t === "%") {
      const op = peek().t; pos++;
      l = { op, l, r: parseUnary() };
    }
    return l;
  }
  function parseUnary() {
    const tk = peek();
    if (tk?.t === "-") { pos++; return { op: "neg", e: parseUnary() }; }
    if (tk?.t === "+") { pos++; return parseUnary(); }
    if (tk?.t === "~") { pos++; return { op: "~", e: parseUnary() }; }
    return parseAtom();
  }
  function parseAtom() {
    const tk = peek();
    if (tk?.t === "(") {
      pos++;
      const e = parseOr();
      if (peek()?.t !== ")") return null;
      pos++;
      return e;
    }
    if (tk?.t === "num") {
      pos++;
      const v = tk.v;
      return { op: "lit", v: /^0[xX]/.test(v) ? BigInt(v) : /^0[oO]/.test(v) ? BigInt(v.replace(/^0[oO]/, "0o")) : /^0[bB]/.test(v) ? BigInt(v.replace(/^0[bB]/, "0b")) : BigInt(v) };
    }
    return null;
  }

  const ast = parseOr();
  if (ast === null || pos !== toks.length) return null;

  function ev(node) {
    switch (node.op) {
      case "lit": return node.v;
      case "neg": return -ev(node.e);
      case "~": return ~ev(node.e);
      case "+": return ev(node.l) + ev(node.r);
      case "-": return ev(node.l) - ev(node.r);
      case "*": return ev(node.l) * ev(node.r);
      case "/": {
        const d = ev(node.r);
        if (d === 0n) throw new Error(translate("除以零"));
        return ev(node.l) / d;   // BigInt / truncates toward zero
      }
      case "%": {
        const d = ev(node.r);
        if (d === 0n) throw new Error(translate("除以零"));
        return ev(node.l) % d;
      }
      case "&": return ev(node.l) & ev(node.r);
      case "|": return ev(node.l) | ev(node.r);
      case "^": return ev(node.l) ^ ev(node.r);
      case "<<": {
        const s = Number(ev(node.r));
        if (s < 0 || s > 4096) throw new Error(translate("移位数无效"));
        return ev(node.l) << BigInt(s);
      }
      case ">>": {
        const s = Number(ev(node.r));
        if (s < 0 || s > 4096) throw new Error(translate("移位数无效"));
        return ev(node.l) >> BigInt(s);   // arithmetic right shift
      }
      default: return null;
    }
  }
  try {
    return ev(ast);
  } catch (err) {
    err._userVisible = true;
    throw err;
  }
}

/* ---- Word-size handling ---- */

function applyWidth(v, bits) {
  const mask = (1n << BigInt(bits)) - 1n;
  return ((v % (1n << BigInt(bits))) + (1n << BigInt(bits))) & mask;   // wraps negatives too
}

function signedOf(u, bits) {
  const sign = 1n << BigInt(bits - 1);
  return u & sign ? u - (1n << BigInt(bits)) : u;
}

/* ---- Date utilities ---- */

const FT_EPOCH_OFFSET = 116444736000;   // FILETIME(100ns since 1601) → unix ms delta (seconds*1000)

function fmtDateTime(d, utc = false) {
  const dtf = new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    timeZone: utc ? "UTC" : undefined, hour12: false,
  });
  return dtf.format(d) + (utc ? " UTC" : "");
}

function parseDateInput(s) {
  const t = String(s).trim();
  if (!t) return null;
  // Pure digits: unix seconds (~10 digits) or milliseconds (~13 digits)
  if (/^-?\d+$/.test(t)) {
    const n = Number(t);
    if (n >= 1e12) return new Date(n);
    if (n >= 1e9 || (n >= 0 && n < 1e12 && t.length >= 9)) return new Date(n * 1000);
    return new Date(n * 1000);
  }
  const d = new Date(t);
  return isNaN(d.getTime()) ? null : d;
}

/* ---- overlay ---- */

let overlay = null;

function el(tag, cls, text) {
  const d = document.createElement(tag);
  if (cls) d.className = cls;
  if (text != null) d.textContent = text;
  return d;
}

function renderProg(body, state, update) {
  body.replaceChildren();
  const st = state;

  const disp = el("div", "calc-disp");
  const refs = {};
  const rows = [
    ["HEX", st.u.toString(16).toUpperCase(), "hex"],
    ["DEC", st.signed < 0n ? `−${(-st.signed).toLocaleString("en-US")}` : BigInt(st.signed).toLocaleString("en-US"), "dec"],
    ["OCT", "0o" + st.u.toString(8), "oct"],
    ["BIN", (st.u.toString(2).match(/.{1,4}/g) || ["0"]).join(" "), "bin"],
  ];
  for (const [k, v, key] of rows) {
    const row = el("div", "calc-disp-row" + (k === st.activeRadix ? " on" : ""));
    row.appendChild(el("span", "calc-disp-k", k));
    const val = el("span", "calc-disp-v mono", v);
    val.title = translate("点击复制");
    val.addEventListener("click", () => navigator.clipboard?.writeText(val.textContent.replace(/\s+/g, "")).catch(() => {}));
    row.appendChild(val);
    refs[key] = val;
    disp.appendChild(row);
  }
  body.appendChild(disp);

  // Word-size chips
  const widths = el("div", "calc-widths");
  for (const b of [8, 16, 32, 64]) {
    const label = { 8: "BYTE", 16: "WORD", 32: "DWORD", 64: "QWORD" }[b];
    const chip = el("button", "as-btn calc-wchip" + (st.bits === b ? " on" : ""), label);
    chip.type = "button";
    chip.addEventListener("click", () => { st.bits = b; update(); });
    widths.appendChild(chip);
  }
  body.appendChild(widths);

  // Expression input + history area
  const hist = el("div", "calc-hist mono");
  for (const item of st.history.slice(0, 5)) {
    const h = el("div", "calc-hist-row", `${item.expr} = ${item.res}`);
    h.title = translate("点击带入");
    h.addEventListener("click", () => { input.value = item.expr; input.focus(); });
    hist.appendChild(h);
  }
  body.appendChild(hist);

  const errEl = el("div", "calc-err", st.error || "");
  if (st.error) errEl.classList.add("show");
  refs.err = errEl;
  body.appendChild(errEl);

  const input = el("input", "filter-input calc-expr");
  input.type = "text";
  input.spellcheck = false;
  input.placeholder = translate("支持 + − × ÷ %（整除） 括号 << >> & | ^ ~、0x/0o/0b 字面量");
  input.value = st.expr;
  body.appendChild(input);

  // Hex keycap helpers
  const keys = el("div", "calc-keys");
  for (const k of ["0x", "(", ")", "<<", ">>", "&", "|", "^", "~", " % "]) {
    const b = el("button", "as-btn calc-key", k.trim() || k);
    b.type = "button";
    b.addEventListener("click", () => {
      const p = input.selectionStart ?? input.value.length;
      input.value = input.value.slice(0, p) + k + input.value.slice(p);
      input.focus();
      run(false);
    });
    keys.appendChild(b);
  }
  body.appendChild(keys);

  function run(clearErr = true) {
    st.expr = input.value;
    if (!input.value.trim()) { st.error = ""; update(false); return; }
    try {
      const v = evaluate(input.value);
      if (v === null) { st.error = translate("无法解析表达式"); update(false); return; }
      if (clearErr) st.error = "";
      st.value = v;
      pushHistory(st, input.value.trim(), v, st.bits);
      update(false);
    } catch (e) {
      st.error = e._userVisible ? e.message : translate("无法解析表达式");
      update(false);
    }
  }
  input.addEventListener("input", () => { st.expr = input.value; tryLive(st, input.value, refs); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); run(); }
  });
}

function pushHistory(st, expr, v, bits) {
  const u = applyWidth(v, bits);
  const res = `${u.toString(16).toUpperCase()}h / ${signedOf(u, bits)}`;
  if (st.history[0]?.expr === expr) return;
  st.history.unshift({ expr, res });
  st.history = st.history.slice(0, 8);
}

function tryLive(st, expr, refs) {
  // Live-refresh the display rows and error line while typing (no DOM rebuild, no cursor disturbance)
  try {
    const v = evaluate(expr);
    if (v !== null) { st.value = v; st.error = ""; }
    else if (expr.trim()) st.error = translate("无法解析表达式");
  } catch (e) {
    st.error = e._userVisible ? e.message : translate("无法解析表达式");
  }
  st.u = applyWidth(st.value, st.bits);
  st.signed = signedOf(st.u, st.bits);
  refs.dec.textContent = st.signed < 0n
    ? `−${(-st.signed).toLocaleString("en-US")}`
    : BigInt(st.signed).toLocaleString("en-US");
  refs.hex.textContent = st.u.toString(16).toUpperCase();
  refs.oct.textContent = "0o" + st.u.toString(8);
  refs.bin.textContent = (st.u.toString(2).match(/.{1,4}/g) || ["0"]).join(" ");
  refs.err.textContent = st.error || "";
  refs.err.classList.toggle("show", !!st.error);
}

function renderDate(body, state) {
  body.replaceChildren();
  const st = state;
  body.appendChild(el("p", "table-meta", translate("输入 Unix 时间戳（秒/毫秒自动识别）或日期时间字符串，双向转换")));

  const dir = el("div", "calc-date-dir");
  const input = el("input", "filter-input calc-expr");
  input.type = "text";
  input.spellcheck = false;
  input.value = st.dateInput;
  input.placeholder = translate("Unix 秒 / 毫秒，或 2026-12-07 14:30:00");
  dir.appendChild(input);
  body.appendChild(dir);

  const out = el("div", "calc-date-out mono");
  body.appendChild(out);
  const adj = el("div", "calc-date-adj");
  body.appendChild(adj);

  function refresh() {
    st.dateInput = input.value;
    out.replaceChildren();
    adj.replaceChildren();
    const d = parseDateInput(input.value);
    if (!d) {
      out.appendChild(el("div", "calc-err" + (input.value.trim() ? " show" : ""), input.value.trim() ? translate("无法解析为日期/时间戳") : ""));
      return;
    }
    const ms = d.getTime();
    const rows = [
      ["Unix (s)", String(Math.floor(ms / 1000))],
      ["Unix (ms)", String(ms)],
      ["ISO 8601", d.toISOString()],
      [translate("本地时间"), fmtDateTime(d)],
      ["UTC", fmtDateTime(d, true)],
      ["FILETIME", `${(ms + FT_EPOCH_OFFSET) * 10000}`],
    ];
    for (const [k, v] of rows) {
      const row = el("div", "calc-date-row");
      row.appendChild(el("span", "calc-disp-k", k));
      const val = el("span", "calc-disp-v", v);
      val.title = translate("点击复制");
      val.addEventListener("click", () => navigator.clipboard?.writeText(v).catch(() => {}));
      row.appendChild(val);
      out.appendChild(row);
    }
    // Add/subtract calculator
    adj.appendChild(el("span", "calc-adj-label", translate("加减")));
    const num = el("input", "filter-input calc-adj-num");
    num.type = "text";
    num.value = st.adjNum;
    const unit = el("select", "calc-adj-unit");
    for (const [val, label] of [["d", translate("天")], ["h", translate("小时")], ["m", translate("分钟")], ["s", translate("秒")]]) {
      const o = el("option", "", label);
      o.value = val;
      if (st.adjUnit === val) o.selected = true;
      unit.appendChild(o);
    }
    const res = el("span", "calc-adj-res mono");
    const apply = () => {
      st.adjNum = num.value;
      st.adjUnit = unit.value;
      const n = Number(num.value);
      if (!num.value.trim() || !Number.isFinite(n)) { res.textContent = ""; return; }
      const mult = { d: 86400000, h: 3600000, m: 60000, s: 1000 }[unit.value];
      const r = new Date(ms + n * mult);
      res.textContent = fmtDateTime(r) + `  (+${Math.round(n * mult)} ms → ${Math.floor(r.getTime() / 1000)})`;
    };
    num.addEventListener("input", apply);
    unit.addEventListener("change", apply);
    adj.append(num, unit, res);
    apply();
  }
  input.addEventListener("input", refresh);
  refresh();
}

export function openCalc(initialValue, { tab = "prog", dateInput = "" } = {}) {
  if (overlay) return;
  const root = el("div", "calc-overlay");
  root.setAttribute("role", "dialog");
  const backdrop = el("div", "calc-backdrop");
  const panel = el("div", "calc-panel");
  const head = el("div", "calc-head");
  head.appendChild(el("h3", "", translate("计算器")));
  const close = el("button", "calc-close as-btn", "✕");
  close.type = "button";
  head.appendChild(close);
  panel.appendChild(head);

  const st = {
    value: 0n, bits: 64, signed: 0n, u: 0n,
    expr: "", error: "", history: [],
    activeRadix: "DEC", tab: tab === "date" ? "date" : "prog",
    dateInput: dateInput ? String(dateInput) : "", adjNum: "", adjUnit: "d", body: null,
  };
  if (initialValue) {
    try {
      const v = evaluate(String(initialValue).replace(/[()]/g, ""));
      if (v !== null) { st.value = applyWidth(v, st.bits); st.expr = String(initialValue); }
    } catch { /* open empty if the initial value fails to parse */ }
  }
  st.u = applyWidth(st.value, st.bits);
  st.signed = signedOf(st.u, st.bits);

  const tabs = el("div", "calc-tabs");
  const tabProg = el("button", "as-btn calc-tab", translate("程序员"));
  const tabDate = el("button", "as-btn calc-tab", translate("日期 / 时间"));
  for (const [b, key] of [[tabProg, "prog"], [tabDate, "date"]]) {
    b.type = "button";
    b.addEventListener("click", () => {
      if (st.tab === key) return;
      st.tab = key;
      syncTabBtns();
      tabSwitcher.show(key);
    });
    tabs.appendChild(b);
  }
  panel.appendChild(tabs);
  const body = el("div", "calc-body");
  const content = el("div", "calc-content");   // swap host: swapContent moves this unit as one parallel "tape"
  body.appendChild(content);
  panel.appendChild(body);
  st.body = content;

  /** Standard wiring per the motion conventions: tab switches go through createTabSwitcher
   * (tape page-flip, no assemble-in); internal rebuilds like open/word-size chips replace
   * content directly via rebuild. All paths render through the .calc-stack wrapper:
   * the host always has a single child so the tape can carry the old content away whole. */
  function syncTabBtns() {
    tabProg.classList.toggle("on", st.tab === "prog");
    tabDate.classList.toggle("on", st.tab === "date");
  }
  function buildInto(host) {
    if (st.tab === "prog") {
      st.u = applyWidth(st.value, st.bits);
      st.signed = signedOf(st.u, st.bits);
      renderProg(host, st, update);
    } else renderDate(host, st);
    return host;
  }
  function newStack() {
    const d = document.createElement("div");
    d.className = "calc-stack";
    return buildInto(d);
  }
  const tabSwitcher = createTabSwitcher({
    host: content,
    order: ["prog", "date"],
    initial: st.tab,
    render: (tab) => {
      st.tab = tab;
      return newStack();
    },
  });
  function rebuild() {
    syncTabBtns();
    content.replaceChildren(newStack());
  }
  function update(rerender = true) {
    rebuild();
    if (!rerender) {
      const inp = content.querySelector(".calc-expr");
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    }
  }

  function requestClose() {
    document.removeEventListener("keydown", onKey, true);
    root.classList.add("closing");
    setTimeout(() => root.remove(), 160);
    overlay = null;
  }
  function onKey(e) {
    if (e.key === "Escape") requestClose();
  }
  close.addEventListener("click", requestClose);
  backdrop.addEventListener("click", requestClose);
  document.addEventListener("keydown", onKey, true);

  root.append(backdrop, panel);
  document.body.appendChild(root);
  overlay = root;
  rebuild();
}
