/* calcpage — calculator (sim, pure frontend).
 *
 * The semantics live in web/calceng.js (a faithful CalcManager port: command
 * state machine, precedence double stack, context-dependent %, ± rejection,
 * BigInt programmer mode). This page is a thin shell: key commands in,
 * snapshot rendering out.
 * - standard / programmer keypads (programmer adds radix, width, bitwise ops)
 * - memory row, values persisted to localStorage
 * - history panel, clicking an entry re-fills its result
 */
import { CalcEngine } from "../calceng.js";
import { t as translate } from "../i18n.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

const MEM_KEY = "moslab-calc-mem";
const HIST_KEY = "moslab-calc-history";
const HIST_MAX = 50;

const ERR_TEXT = {
  div_zero: "除数为零",
  invalid_input: "无效输入",
  overflow: "溢出",
};

/* key descriptor: label / act / val / cls(op|fn|eq) / span / hex */
const K = (label, act, val, cls, extra = {}) => ({ label, act, val, cls, ...extra });

const KEYS_STD = [
  { n: 6, keys: [
    K("(", "paren0"), K(")", "paren1"), K("%", "percent"),
    K("CE", "ce", null, "fn"), K("C", "clear", null, "fn"), K("⌫", "back", null, "fn"),
  ] },
  { n: 4, keys: [
    K("1/x", "inv", null, "fn"), K("x²", "sqr", null, "fn"), K("√", "sqrt", null, "fn"),
    K("÷", "div", null, "op"),
  ] },
  { n: 4, keys: [K("7", "digit", 7), K("8", "digit", 8), K("9", "digit", 9), K("×", "mul", null, "op")] },
  { n: 4, keys: [K("4", "digit", 4), K("5", "digit", 5), K("6", "digit", 6), K("−", "sub", null, "op")] },
  { n: 4, keys: [K("1", "digit", 1), K("2", "digit", 2), K("3", "digit", 3), K("+", "add", null, "op")] },
  { n: 4, keys: [
    K("±", "sign", null, "fn"), K("0", "digit", 0), K(".", "point"),
    K("=", "equals", null, "eq"),
  ] },
];

const KEYS_PROG = [
  { n: 6, keys: [
    K("A", "digit", 10), K("B", "digit", 11), K("C", "digit", 12),
    K("D", "digit", 13), K("E", "digit", 14), K("F", "digit", 15),
  ] },
  { n: 6, keys: [
    K("(", "paren0"), K(")", "paren1"),
    K("CE", "ce", null, "fn"), K("C", "clear", null, "fn"), K("⌫", "back", null, "fn"),
    K("±", "sign", null, "fn"),
  ] },
  { n: 6, keys: [
    K("Lsh", "lsh", null, "op"), K("Rsh", "rsh", null, "op"), K("Mod", "mod", null, "op"),
    K("AND", "and", null, "op"), K("OR", "or", null, "op"), K("XOR", "xor", null, "op"),
  ] },
  { n: 4, keys: [K("7", "digit", 7), K("8", "digit", 8), K("9", "digit", 9), K("÷", "div", null, "op")] },
  { n: 4, keys: [K("4", "digit", 4), K("5", "digit", 5), K("6", "digit", 6), K("×", "mul", null, "op")] },
  { n: 4, keys: [K("1", "digit", 1), K("2", "digit", 2), K("3", "digit", 3), K("−", "sub", null, "op")] },
  { n: 4, keys: [
    K("0", "digit", 0, null, { span: 2 }), K("=", "equals", null, "eq"), K("+", "add", null, "op"),
  ] },
];

/* a trailing "=" means the expression finished; a new fresh-entry command
   starts a clean expression line (CalcManager restarts after =) */
function freshEntry(engine) {
  if (engine.expr[engine.expr.length - 1] === "=") engine.expr = [];
}

export async function mount(el) {
  const engine = new CalcEngine();
  engine.memory = loadMem();
  const hist = loadHist();

  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("计算器")}<span class="page-hint" title="${esc(translate("CalcManager 命令状态机语义"))}">?</span></h1>
      <p>${translate("CalcManager 语义的标准与程序员计算器")}</p>
    </div>
    <div class="pw-wrap">
      <section class="sync-sec open" data-size="sm" data-sec="calc">
        <div class="sync-sec-head" data-sec="calc">
          <span class="sync-chevron"></span>
          <h2>${esc(translate("计算器"))}</h2>
          <span class="sync-sec-hint"></span>
          <span class="sync-sec-meta mono"></span>
        </div>
        <div class="sync-sec-body"><div class="sync-sec-inner">
          <div class="cp-shell">
            <div class="cp-main">
              <div class="cp-toolbar">
                <button type="button" class="as-btn cp-mode on" data-mode="std">${esc(translate("标准"))}</button>
                <button type="button" class="as-btn cp-mode" data-mode="prog">${esc(translate("程序员"))}</button>
                <span class="cp-progopts">
                  <select class="cp-bits mono" title="${esc(translate("位宽"))}">
                    <option value="64">QWORD</option>
                    <option value="32">DWORD</option>
                    <option value="16">WORD</option>
                    <option value="8">BYTE</option>
                  </select>
                  <button type="button" class="as-btn cp-radix" data-r="16">HEX</button>
                  <button type="button" class="as-btn cp-radix on" data-r="10">DEC</button>
                  <button type="button" class="as-btn cp-radix" data-r="8">OCT</button>
                  <button type="button" class="as-btn cp-radix" data-r="2">BIN</button>
                </span>
              </div>
              <div class="cp-expr mono"></div>
              <div class="cp-display mono" title="${esc(translate("点击复制"))}"></div>
              <div class="cp-memrow">
                <button type="button" class="as-btn cp-mem" data-m="mc">MC</button>
                <button type="button" class="as-btn cp-mem" data-m="mr">MR</button>
                <button type="button" class="as-btn cp-mem" data-m="madd">M+</button>
                <button type="button" class="as-btn cp-mem" data-m="msub">M−</button>
                <button type="button" class="as-btn cp-mem" data-m="ms">MS</button>
                <span class="cp-memvals mono"></span>
              </div>
              <div class="cp-keypad"></div>
            </div>
            <div class="cp-history">
              <div class="cp-hist-head">
                <span class="fa-dim">${esc(translate("历史"))}</span>
                <button type="button" class="as-btn cp-hist-clear">${esc(translate("清空"))}</button>
              </div>
              <div class="cp-hist-list"></div>
            </div>
          </div>
        </div></div>
      </section>
    </div>`;

  sectionToggle(el.querySelector(".sync-sec"));
  const keypadEl = el.querySelector(".cp-keypad");
  const exprEl = el.querySelector(".cp-expr");
  const dispEl = el.querySelector(".cp-display");
  const memvalsEl = el.querySelector(".cp-memvals");
  const histListEl = el.querySelector(".cp-hist-list");
  const progoptsEl = el.querySelector(".cp-progopts");
  const bitsSel = el.querySelector(".cp-bits");

  let lastDisp = null;

  /* ------------------------------------------------------------ helpers */

  function loadMem() {
    try {
      const raw = JSON.parse(localStorage.getItem(MEM_KEY) || "[]");
      return raw.map((s) => (/^[+-]?\d{16,}$/.test(String(s)) ? BigInt(s) : Number(s)));
    } catch { return []; }
  }
  function saveMem() {
    localStorage.setItem(MEM_KEY, JSON.stringify(engine.memory.map(String)));
  }
  function loadHist() {
    try { return JSON.parse(localStorage.getItem(HIST_KEY) || "[]"); } catch { return []; }
  }
  function saveHist() {
    localStorage.setItem(HIST_KEY, JSON.stringify(hist));
  }

  function sectionToggle(sec) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      sec.classList.toggle("open");
    });
  }

  /* ------------------------------------------------------------ keypad */

  function buildKeypad() {
    keypadEl.innerHTML = "";
    for (const row of (engine.mode === "prog" ? KEYS_PROG : KEYS_STD)) {
      const div = document.createElement("div");
      div.className = `cp-row cp-${row.n}`;
      for (const key of row.keys) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "cp-key" + (key.cls ? " " + key.cls : "");
        b.textContent = key.label;
        b.dataset.act = key.act;
        if (key.val !== null && key.val !== undefined) b.dataset.val = key.val;
        if (key.span) b.style.gridColumn = `span ${key.span}`;
        b.addEventListener("click", () => dispatch(key.act, key.val));
        div.appendChild(b);
      }
      keypadEl.appendChild(div);
    }
  }

  /* ------------------------------------------------------------ dispatch */

  function dispatch(act, val) {
    freshEntryGuard(act);
    switch (act) {
      case "digit": engine.digit(val); break;
      case "point": engine.point(); break;
      case "back": engine.backspace(); break;
      case "sign": engine.signToggle(); break;
      case "ce": engine.clearEntry(); break;
      case "clear": engine.clear(); break;
      case "paren0": engine.leftParen(); break;
      case "paren1": engine.rightParen(); break;
      case "percent": engine.percent(); break;
      case "inv": engine.unary("inv"); break;
      case "sqr": engine.unary("sqr"); break;
      case "sqrt": engine.unary("sqrt"); break;
      case "equals": {
        const r = engine.equals();
        if (!engine.error && r !== undefined) {
          // snapshot after the fold: the trailing operand is only pushed
          // into the expression line inside equals()
          const full = engine.expr.join(" ").replace(/ =$/, "");
          if (full) {
            hist.unshift({ e: full, r: engine.display });
            if (hist.length > HIST_MAX) hist.length = HIST_MAX;
            saveHist();
            renderHist();
          }
        }
        break;
      }
      default: engine.binary(act); break;   // add sub mul div mod and or xor lsh rsh
    }
    render();
  }

  function freshEntryGuard(act) {
    if (["digit", "point", "paren0", "inv", "sqr", "sqrt", "percent",
      "add", "sub", "mul", "div", "mod", "and", "or", "xor", "lsh", "rsh",
      "equals"].includes(act)) freshEntry(engine);
  }

  /* ------------------------------------------------------------ render */

  function render() {
    exprEl.textContent = engine.expr.join(" ");
    if (engine.error) {
      dispEl.textContent = translate(ERR_TEXT[engine.error] || engine.error);
      dispEl.classList.add("cp-err");
      delete dispEl.dataset.inspect;
    } else {
      dispEl.textContent = engine.display;
      dispEl.classList.remove("cp-err");
      try {
        const v = engine.acc ? engine.parse(engine.display) : engine.X;
        dispEl.dataset.inspect = "n:" + (typeof v === "bigint" ? v.toString() : String(v));
      } catch { delete dispEl.dataset.inspect; }
    }
    if (dispEl.textContent !== lastDisp) {
      lastDisp = dispEl.textContent;
      dispEl.classList.remove("cp-flash");
      void dispEl.offsetWidth;
      dispEl.classList.add("cp-flash");
    }

    // radix-dependent key availability (programmer mode only)
    const dis = (v) => {
      if (engine.mode !== "prog") return false;
      if (v >= 10) return engine.radix < 16;
      if (engine.radix === 2) return v >= 2;
      if (engine.radix === 8) return v >= 8;
      return false;
    };
    keypadEl.querySelectorAll(".cp-key[data-val]").forEach((b) => {
      b.classList.toggle("cp-dis", dis(Number(b.dataset.val)));
    });

    renderMem();
  }

  function renderMem() {
    memvalsEl.textContent = engine.memory.length
      ? engine.memory.map((v) => (typeof v === "bigint" ? v.toString() : String(v))).slice(0, 4).join("  ")
      : "";
  }

  function renderHist() {
    if (!hist.length) {
      histListEl.innerHTML = `<div class="cp-empty">${esc(translate("暂无记录"))}</div>`;
      return;
    }
    histListEl.innerHTML = hist.map((h, i) => `
      <div class="cp-hist-item" data-i="${i}" title="${esc(translate("点击回填结果"))}">
        <div class="cp-hist-e">${esc(h.e)}</div>
        <div class="cp-hist-r">${esc(h.r)}</div>
      </div>`).join("");
    histListEl.querySelectorAll(".cp-hist-item").forEach((item) => {
      item.addEventListener("click", () => {
        const h = hist[Number(item.dataset.i)];
        if (!h) return;
        freshEntry(engine);
        engine.display = h.r;
        engine.acc = true;
        render();
      });
    });
  }

  /* ------------------------------------------------------------ wiring */

  el.querySelectorAll(".cp-mode").forEach((btn) => btn.addEventListener("click", () => {
    if (btn.classList.contains("on")) return;
    el.querySelectorAll(".cp-mode").forEach((b) => b.classList.toggle("on", b === btn));
    engine.setMode(btn.dataset.mode);
    progoptsEl.classList.toggle("show", engine.mode === "prog");
    buildKeypad();
    render();
  }));

  el.querySelectorAll(".cp-radix").forEach((btn) => btn.addEventListener("click", () => {
    el.querySelectorAll(".cp-radix").forEach((b) => b.classList.toggle("on", b === btn));
    engine.setRadix(Number(btn.dataset.r));
    render();
  }));

  bitsSel.addEventListener("change", () => {
    engine.setBits(Number(bitsSel.value));
    render();
  });

  el.querySelectorAll(".cp-mem").forEach((btn) => btn.addEventListener("click", () => {
    const m = btn.dataset.m;
    if (m === "mc") engine.memClear();
    else if (m === "mr") engine.memRecall();
    else if (m === "madd") engine.memAdd(false);
    else if (m === "msub") engine.memAdd(true);
    else if (m === "ms") engine.memStore();
    saveMem();
    render();
  }));

  memvalsEl.addEventListener("click", (ev) => {
    const list = engine.memory.map((v) => (typeof v === "bigint" ? v.toString() : String(v)));
    const idx = engine.memory.length
      ? list.slice(0, 4).indexOf(ev.target.textContent.trim()) : -1;
    if (idx < 0 || !engine.memory.length) return;
    const v = engine.memory[idx];
    freshEntry(engine);
    engine.display = engine.mode === "prog" ? v.toString(10) : String(v);
    engine.acc = true;
    render();
  });

  el.querySelector(".cp-hist-clear").addEventListener("click", () => {
    hist.length = 0;
    saveHist();
    renderHist();
  });

  dispEl.addEventListener("click", () => {
    if (engine.error) return;
    navigator.clipboard?.writeText(engine.display.replace(/[ \u202f]/g, "")).catch(() => {});
  });

  /* keyboard: active only while the calc route is open and focus is not in a field */
  const KEYMAP = {
    ".": ["point"], "+": ["add"], "-": ["sub"], "*": ["mul"], "/": ["div"],
    "%": ["percent"], "(": ["paren0"], ")": ["paren1"],
    Enter: ["equals"], "=": ["equals"], Backspace: ["back"],
    Delete: ["ce"], Escape: ["clear"],
  };
  for (let d = 0; d <= 9; d++) KEYMAP[String(d)] = ["digit", d];
  const onKey = (ev) => {
    if (!location.hash.startsWith("#/calc")) return;
    const tg = ev.target;
    if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
    if (tg instanceof HTMLElement &&
        (["INPUT", "SELECT", "TEXTAREA"].includes(tg.tagName) || tg.isContentEditable)) return;
    let m = KEYMAP[ev.key];
    if (!m && engine.mode === "prog" && engine.radix === 16 && /^[a-fA-F]$/.test(ev.key)) {
      m = ["digit", 10 + ev.key.toLowerCase().charCodeAt(0) - 97];
    }
    if (!m) return;
    ev.preventDefault();
    dispatch(m[0], m[1]);
  };
  if (mount.__onKey) document.removeEventListener("keydown", mount.__onKey);
  mount.__onKey = onKey;
  document.addEventListener("keydown", onKey);

  buildKeypad();
  renderHist();
  render();
}
