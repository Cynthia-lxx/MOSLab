/* Inspector popover cards:
 *
 * Tap a number / address / size / character / module on the page to pop a small
 * card with an interpretation.
 * Generic component: any page imports this module and calls installInspector();
 * inspectable elements are marked with the data-inspect attribute (event
 * delegation, one install works site-wide):
 *   data-inspect="n:0xA871633"     number (dec/hex both fine): radix, type, bits, timestamp reading
 *   data-inspect="a:0x000064180000" address: numeric conversion + 4K page breakdown + region/module (hooked)
 *   data-inspect="s:659456"        byte size: exact value, page count, powers of 2, reference ratios
 *   data-inspect="c:100"           character (codepoint number): name, category, escape
 *   data-inspect="m:19644:0x7FFA1230000"  module: path/size/version + explorer reveal/download
 *   data-inspect="f:19644"         image file: process image path + os.stat metadata (single on-demand call)
 *   data-inspect="t:2025-08-31T13:40:05.173+00:00"  timestamp (ISO): local time, Unix s/ms, FILETIME ticks, age
 *   data-inspect="d:3.14159"      float: decimal, scientific notation, IEEE-754 bit patterns (binary64/32)
 *   data-inspect="r:12345.6"      per-second rate: per-minute total, mean per-item latency
 *   data-inspect="temp:37"        celsius temperature: fahrenheit / kelvin conversions
 *   data-inspect="dur:8760"       duration in hours: minutes / days / years conversions
 *   data-inspect="b:hello"        string: codepoint count, UTF-8/UTF-16 bytes, hex, codepoint list
 *   data-inspect="x:4D5A9000"     hex byte run: byte count, grouping, ASCII, UTF-8 decode, decimal bytes
 *   data-inspect="p:C:\path\file" filesystem path: async /api/fs/meta stat card + explorer reveal/copy
 *
 * Address locator hook: pages can register registerAddressLocator(fn(addr:number) → Promise);
 * once registered, a: cards asynchronously add region/module location info for the target
 * process (e.g. the address space page).
 * Form follows the NTLab resedit-imgedit overlay (this component is a lightweight popover
 * version): a new card per invocation, destroyed on close; Esc/click-outside closes;
 * animation scales with --motion-scale.
 */
import { apiGet, apiPost } from "./api.js";
import { t as translate } from "./i18n.js";
import { openCalc } from "./calc.js";
import { DATA_UNITS, convertData } from "./unitconv.js";

/* ---- Constant tables ---- */

const ASCII_NAMES = [
  "NUL", "SOH", "STX", "ETX", "EOT", "ENQ", "ACK", "BEL", "BS", "TAB", "LF",
  "VT", "FF", "CR", "SO", "SI", "DLE", "DC1", "DC2", "DC3", "DC4", "NAK",
  "SYN", "ETB", "CAN", "EM", "SUB", "ESC", "FS", "GS", "RS", "US",
];

const ESCAPES = { 0: "\\0", 8: "\\b", 9: "\\t", 10: "\\n", 13: "\\r", 27: "\\e" };

// Size reference anchors (byte count -> i18n key)
const SIZE_ANCHORS = [
  [1, "1 个字符"],
  [512, "MBR 扇区"],
  [4096, "1 个内存页"],
  [65536, "区域分配粒度"],
  [1440 * 1024, '3.5" 软盘'],
  [700 * 1024 * 1024, "CD-ROM"],
  [4700 * 1024 * 1024, "DVD-5"],
  [25 * 1024 * 1024 * 1024, "蓝光单层"],
  [128 * 1024 * 1024 * 1024 * 1024, "64 位用户地址空间"],
];

const INT_TYPES = [
  ["int8", -0x80, 0x7f], ["uint8", 0, 0xff],
  ["int16", -0x8000, 0x7fff], ["uint16", 0, 0xffff],
  ["int32", -0x80000000, 0x7fffffff], ["uint32", 0, 0xffffffff],
  ["int64", -0x8000000000000000, 0x7fffffffffffffff], ["uint64", 0, 0xffffffffffffffff],
];

/* ---- Utilities ---- */

function fmtInt(n) {
  return n.toLocaleString("en-US");
}

// Parse to BigInt (64-bit precision safe); supports 0x prefix and decimal, returns null on failure
function parseBig(text) {
  const t = String(text).replace(/[() ]/g, "");
  try {
    if (/^0x[0-9a-f]+$/i.test(t)) return BigInt(t);
    if (/^\d+$/.test(t)) return BigInt(t);
  } catch { /* fallthrough */ }
  return null;
}

function fmtBig(b) {
  // < 2^53 uses localized numbers; larger values print decimal directly (rare)
  return b < 9007199254740992n ? fmtInt(Number(b)) : b.toString(10);
}

function humanSize(n) {
  // On reaching return, n is already the value in the current unit (divided by 1024 each iteration from KB up)
  for (const unit of ["B", "KB", "MB", "GB", "TB"]) {
    if (n < 1024 || unit === "TB") {
      return unit === "B" ? `${n} B` : `${n.toFixed(1)} ${unit}`;
    }
    n /= 1024;
  }
  return `${n.toFixed(1)} TB`;
}

function fmtDate(ms) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium", timeStyle: "short",
    }).format(new Date(ms));
  } catch {
    return String(ms);
  }
}

/* ---- Row builders ---- */

function kvRow(label, valueHtml, mono = true) {
  return `<div class="insp-row"><span class="k">${translate(label)}</span>`
    + `<span class="v${mono ? " mono" : ""}">${valueHtml}</span></div>`;
}

function groupBin(big, bits) {
  // Binary displayed in 8-bit groups + a per-group bit-range ruler; set bits highlighted
  const width = bits;
  const chunks = [];
  for (let hi = width - 1; hi >= 0; hi -= 8) {
    const lo = hi - 7;
    let s = "";
    for (let b = hi; b >= lo; b--) s += ((big >> BigInt(b)) & 1n).toString();
    const hl = [...s].map((c) => (c === "1" ? "<b>1</b>" : c)).join("");
    chunks.push({ label: `${hi}..${lo}`, bits: hl });
  }
  return chunks.map((c) =>
    `<span class="insp-bin-group"><span class="rng">${c.label}</span><span class="bits">${c.bits}</span></span>`
  ).join("");
}

function renderNumber(raw) {
  const B = parseBig(raw);
  if (B === null || B < 0n) {
    return `<div class="insp-empty">${translate("无法解析为非负整数")}</div>`;
  }
  const n = Number(B);
  const bits = B > 0xffffffffn ? 64 : 32;
  const fits = INT_TYPES.filter(([, lo, hi]) => n >= lo && n <= hi)
    .map(([name]) => `<code>${name}</code>`).join(" ");
  const le = [];
  let v = B;
  for (let i = 0; i < 8; i++) {
    le.push((Number(v & 0xffn)).toString(16).padStart(2, "0").toUpperCase());
    v >>= 8n;
  }
  const bytes = B <= 0xffn ? 1 : B <= 0xffffn ? 2 : B <= 0xffffffffn ? 4 : 8;
  const popcount = (B.toString(2).match(/1/g) || []).length;
  const isPow2 = B > 0n && (B & (B - 1n)) === 0n;

  let rows = "";
  rows += kvRow("十六进制", `0x${B.toString(16).toUpperCase().padStart(bytes * 2, "0")}`);
  rows += kvRow("十进制", fmtBig(B));
  rows += kvRow("八进制", `0o${B.toString(8)}`);
  rows += `<div class="insp-row col"><span class="k">${translate("二进制（{n} 位）", { n: bits })}</span>`
    + `<span class="insp-bin">${groupBin(B, bits)}</span></div>`;
  rows += kvRow(translate("字节序（小端 / {b} B）", { b: bytes }), le.slice(0, bytes).join(" "));
  if (fits) rows += kvRow("可容纳类型", fits, false);
  rows += kvRow("置位 / 是否 2 的幂", `${popcount} / ${isPow2 ? translate("是") + (B > 1n ? `（2^${B.toString(2).length - 1}）` : "") : translate("否")}`);

  // Programmer-mode width reinterpretation (Calculator sciset.cpp semantics):
  // the value is stored lossless, the low bits of each width are re-read via
  // two's-complement sign extension. Only rows where the re-reading differs
  // from the value itself are shown.
  const widthRows = [];
  for (const [w, nm] of [[8, "BYTE"], [16, "WORD"], [32, "DWORD"], [64, "QWORD"]]) {
    const mask = (1n << BigInt(w)) - 1n;
    const tr = B & mask;
    const signed = (tr >> BigInt(w - 1)) & 1n ? tr - (1n << BigInt(w)) : tr;
    if (tr === B && signed === tr) continue;
    const uHex = "0x" + tr.toString(16).toUpperCase().padStart(w / 4, "0");
    widthRows.push(kvRow(`${nm}（低 ${w} 位）`,
      `${tr.toString(10)} / ${signed.toString(10)} · ${uHex}`));
  }
  if (widthRows.length) {
    rows += `<div class="insp-row col"><span class="k">${translate("位宽重解释（补码）")}</span><span class="v"></span></div>`
      + widthRows.join("");
  }

  // Timestamp readings (shown conditionally); the first hit wins for the calculator seed
  const tsRows = [];
  let tsMs = null;
  if (B >= 100000000n && B < 4102444800n) {
    tsRows.push(kvRow("Unix 时间戳（秒）", fmtDate(Number(B) * 1000), false));
    tsMs ??= Number(B) * 1000;
  }
  if (B >= 1000000000000n && B < 4102444800000n) {
    tsRows.push(kvRow("Unix 时间戳（毫秒）", fmtDate(Number(B)), false));
    tsMs ??= Number(B);
  }
  if (B > 0xffffffffn && B < 2650467744000000000n) {
    tsRows.push(kvRow("Windows FILETIME（1601 起 100ns）", fmtDate(Number(B / 10000n) - 116444736000), false));
    tsMs ??= Number(B / 10000n - 116444736000n);
  }
  const tsTip = tsMs !== null
    ? translate("把当前时间预载进计算器")
    : translate("把当前数值预载进系统计算器");
  const tsDate = tsMs !== null ? ` data-date="${new Date(tsMs).toISOString()}"` : "";
  tsRows.push(`<div class="insp-actions"><button type="button" class="as-btn" data-act="calc" data-val="0x${B.toString(16)}"${tsDate} data-tip="${tsTip}">${translate("打开计算器")}</button></div>`);
  return rows + tsRows.join("");
}

// Byte count from: decimal (with optional separators), 0x literal, or a
// human-readable string the page rendered itself ("643.5 MB"), 1024-based.
function parseSizeBytes(raw) {
  const t = String(raw).trim();
  if (/^0x[0-9a-f]+$/i.test(t)) {
    const B = BigInt(t);
    return B >= 0n && B <= 9007199254740992n ? Number(B) : NaN;
  }
  const hm = t.replace(/,/g, "").match(/^([\d.]+)\s*(B|KB|MB|GB|TB)$/i);
  if (hm) {
    const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[hm[2].toUpperCase()];
    const v = parseFloat(hm[1]);
    return Number.isFinite(v) && v >= 0 ? Math.round(v * mult) : NaN;
  }
  const n = parseInt(t.replace(/[() ]/g, ""), 10);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

function renderSize(raw) {
  const n = parseSizeBytes(raw);
  if (!Number.isFinite(n) || n < 0) {
    return `<div class="insp-empty">${translate("无法解析为字节数")}</div>`;
  }
  const pages = Math.ceil(n / 4096);
  const pow = Number.isInteger(Math.log2(n)) && n > 0 ? Math.log2(n) : null;
  // References: closest anchors (secondary info, tucked into the conversion row's tooltip)
  const ratios = SIZE_ANCHORS
    .map(([v, key]) => ({ key, r: n / v, abs: Math.abs(n / v - 1) }))
    .sort((a, b) => a.abs - b.abs)
    .slice(0, 2);
  const refs = ratios
    .filter((x) => x.r > 1 / 1024)
    .map((x) => {
      const r = x.r >= 1 ? x.r : 1 / x.r;
      const shown = r >= 10 ? Math.round(r) : Number(r.toFixed(2));
      return `${translate(x.key)} ≈ ×${x.r >= 1 ? fmtInt(shown) : `1/${fmtInt(shown)}`}`;
    })
    .join("；");
  let rows = "";
  const convHtml = `<span class="insp-accent">${humanSize(n)}</span>`;
  rows += kvRow("精确大小", `<span class="mono">${fmtInt(n)}</span> ${translate("字节")}`);
  rows += refs
    ? `<div class="insp-row"><span class="k">${translate("换算（1024 进制）")}</span><span class="v" title="${esc(refs)}">${convHtml}</span></div>`
    : kvRow("换算（1024 进制）", convHtml);
  rows += kvRow("4KB 页数", pages === 1 ? "1" : `${fmtInt(pages)}（${translate("页内余量")} ${fmtInt(n % 4096)}）`);
  if (pow !== null) rows += kvRow("2 的幂", `<span class="insp-accent">2^${pow}</span>`);

  // Decimal ladder + fun reference units (Windows Calculator Data category,
  // decimal 1000-based; ConversionData model from unitconv.js)
  const unitVal = (id) => convertData(n, "B") / convertData(1, id);
  const fmtUnit = (v) => v >= 1000 ? fmtInt(Math.round(v)) : String(Number(v.toPrecision(4)));
  const ladder = ["B", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
  let best = null;
  for (let i = ladder.length - 1; i >= 0; i--) {
    const v = unitVal(ladder[i]);
    if (v >= 1) { best = `${fmtUnit(v)} ${ladder[i]}`; break; }
  }
  if (!best) best = `${fmtUnit(unitVal("B"))} B`;
  rows += kvRow("十进制换算（1000 进制）", `<span class="insp-accent">${esc(best)}</span>`);
  const refs2 = DATA_UNITS.filter((u) => u.ref && u.ref)
    .map((u) => ({ u, r: unitVal(u.id) }))
    .filter((x) => x.r >= 0.5)
    .sort((a, b) => b.r - a.r)
    .slice(0, 3)
    .map((x) => `≈ ${x.r >= 10 ? fmtInt(Math.round(x.r)) : x.r.toFixed(2)} ${translate(x.u.zh)}`)
    .join(" · ");
  if (refs2) rows += kvRow("参照单位", esc(refs2), false);
  return rows;
}

function charInfo(cp) {
  if (cp <= 32 || cp === 127) {
    // Invisible characters: show the standard abbreviation (Space/DEL/control character name),
    // not the bare character wrapped in quotes
    const name = cp === 32 ? "Space" : cp === 127 ? "DEL" : (ASCII_NAMES[cp] || "control");
    return { name, glyph: cp === 32 ? "␣" : (cp === 127 ? "ⓧ" : ASCII_NAMES[cp] || "?"),
             ctrl: cp !== 32, esc: ESCAPES[cp] || null };
  }
  const ch = String.fromCharCode(cp);
  if (cp < 128) {
    return { name: `'${ch === "\\" || ch === "'" ? `\\${ch}` : ch}'`, glyph: ch, ctrl: false, esc: ESCAPES[cp] || null };
  }
  return { name: translate("非 ASCII 字符"), glyph: ch, ctrl: false, esc: null };
}

function renderChar(raw) {
  const cp = parseInt(String(raw), 10);
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) {
    return `<div class="insp-empty">${translate("无效码点")}</div>`;
  }
  const info = charInfo(cp);
  const ch = String.fromCharCode(cp);
  let rows = "";
  rows += `<div class="insp-char${info.ctrl ? " ctrl" : ""}">${esc(info.glyph)}</div>`;
  rows += kvRow("码点", `U+${cp.toString(16).toUpperCase().padStart(4, "0")}（${fmtInt(cp)}）`);
  rows += kvRow("UTF-8", [...new TextEncoder().encode(ch)]
    .map((b) => "0x" + b.toString(16).toUpperCase().padStart(2, "0")).join(" "));
  rows += kvRow("名称", `<span class="insp-accent">${esc(info.name)}</span>`, false);
  rows += kvRow("类别", info.ctrl ? translate("控制字符") : (cp < 128 ? translate("可打印") : translate("非 ASCII 字符")), false);
  if (info.esc) rows += kvRow("转义", info.esc);
  return rows;
}

function ageText(diff) {
  if (diff < 0) diff = 0;   // clock skew clamps to "just now"
  const s = Math.floor(diff / 1000);
  if (s < 60) return translate("刚刚");
  const m = Math.floor(s / 60);
  if (m < 60) return translate("{n} 分钟前", { n: fmtInt(m) });
  const h = Math.floor(m / 60);
  if (h < 24) return translate("{n} 小时前", { n: fmtInt(h) });
  const d = Math.floor(h / 24);
  if (d < 365) return translate("{n} 天前", { n: fmtInt(d) });
  return translate("约 {n} 年前", { n: Math.floor(d / 365) });
}

function renderTime(raw) {
  // Accepts the server's UTC ISO (with +00:00) and any parseable datetime text
  const ms = Date.parse(String(raw).trim().replace(" ", "T"));
  if (!Number.isFinite(ms)) {
    return `<div class="insp-empty">${translate("无法解析为时间")}</div>`;
  }
  const ticks = (BigInt(ms) + 116444736000n) * 10000n;
  const tickHex = ticks.toString(16).toUpperCase().padStart(16, "0");
  let rows = "";
  rows += kvRow("本地时间", `<span class="insp-accent">${esc(fmtDate(ms))}</span>`, false);
  rows += kvRow("Unix 时间戳（秒）", fmtInt(Math.floor(ms / 1000)));
  rows += kvRow("Unix 时间戳（毫秒）", fmtInt(ms));
  rows += kvRow("Windows FILETIME（1601 起 100ns）", `${ticks.toString(10)}<br><span class="dim">0x${tickHex}</span>`);
  rows += kvRow("距今", esc(ageText(Date.now() - ms)), false);
  rows += `<div class="insp-actions"><button type="button" class="as-btn" data-act="calc" data-date="${new Date(ms).toISOString()}" data-tip="${translate("把当前时间预载进计算器")}">${translate("打开计算器")}</button></div>`;
  return rows;
}

/* ---- float / rate / string / hex-run card renderers ---- */

function floatBitsHex(x, nbytes) {
  const dv = new DataView(new ArrayBuffer(nbytes));
  if (nbytes === 8) dv.setFloat64(0, x, true); else dv.setFloat32(0, x, true);
  return [...new Uint8Array(dv.buffer)]
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
}

/* Precision display strategies (Calculator Ratpak conv.cpp:1083-1117 +
   _snaprat): snap zero-noise near round values, force scientific notation
   when the decimal expansion exceeds double precision. */
function snapZero(x) {
  // tolerance: relative to the value, floored at 1e-12 so underflow-scale
  // noise (1e-16) snaps to zero without swallowing legit small precision
  const eps = 1e-15 * Math.max(Math.abs(x), 1e-12);
  const r = Math.round(x);
  if (Math.abs(x - r) <= eps) return r;
  // representation-noise snap (0.30000000000000004 -> 0.3)
  const s = Number(x.toPrecision(12));
  if (s !== x && Math.abs(x - s) <= eps) {
    return Object.is(s, -0) ? 0 : s;
  }
  return x;
}

function fmtNumStrategy(x) {
  if (!Number.isFinite(x)) return String(x);
  const s = snapZero(x);
  const dec = Math.abs(s) < 1e21 ? s.toString() : s.toExponential();
  const sig = dec.replace(/[-.]/g, "").replace(/e.*$/i, "").replace(/^0+/, "");
  if (sig.length > 15) return s.toExponential(10);   // beyond double precision
  return dec;
}

function renderFloat(raw) {
  const t = String(raw).trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t) || !Number.isFinite(Number(t))) {
    return `<div class="insp-empty">${translate("无法解析为有限小数")}</div>`;
  }
  const x = Number(t);
  let rows = "";
  rows += kvRow("十进制", `<span class="insp-accent">${esc(fmtNumStrategy(x))}</span>`);
  rows += kvRow("科学计数法", x.toExponential(6));
  rows += kvRow("IEEE-754 位型（64 位，小端）", floatBitsHex(x, 8));
  rows += kvRow("IEEE-754 位型（32 位，fround，小端）", floatBitsHex(Math.fround(x), 4));
  const snapped = snapZero(x);
  if (snapped !== x) {
    rows += kvRow("吸零去噪", esc(String(snapped)));
  }
  return rows;
}

// Compact number formatting for rate rows: grouped above 1000 (1 decimal kept),
// 4 significant digits below that, scientific past a million.
function fmtRate(x) {
  const a = Math.abs(x);
  if (a >= 1e6) return x.toExponential(3);
  if (a >= 1000) return x.toLocaleString("en-US", { maximumFractionDigits: 1 });
  return String(Number(x.toPrecision(4)));
}

function renderRate(raw) {
  const x = Number(String(raw).replace(/[() ]/g, ""));
  if (!Number.isFinite(x) || x <= 0) {
    return `<div class="insp-empty">${translate("无法解析为每秒速率")}</div>`;
  }
  const per = 1000 / x;
  const perStr = per >= 1000 ? `${fmtRate(per / 1000)} s`
    : per >= 1 ? `${fmtRate(per)} ms` : `${fmtRate(per * 1000)} µs`;
  let rows = "";
  rows += kvRow("每秒", `<span class="insp-accent">${fmtRate(x)}</span>`);
  rows += kvRow("每分钟", fmtRate(x * 60));
  rows += kvRow("平均每项耗时", perStr);
  return rows;
}

function renderTemp(raw) {
  const c = parseFloat(String(raw));
  if (!Number.isFinite(c)) {
    return `<div class="insp-empty">${translate("无法解析为摄氏温度")}</div>`;
  }
  let rows = "";
  rows += kvRow("摄氏", `<span class="insp-accent">${c} °C</span>`);
  rows += kvRow("华氏", `${(c * 9 / 5 + 32).toFixed(1)} °F`);
  rows += kvRow("开尔文", `${(c + 273.15).toFixed(2)} K`);
  return rows;
}

// Duration in hours (power-on time, uptime): conversions grow with magnitude,
// days/years rows only appear once they read as more than the source unit.
function renderDur(raw) {
  const h = Number(String(raw).replace(/[() ]/g, ""));
  if (!Number.isFinite(h) || h < 0) {
    return `<div class="insp-empty">${translate("无法解析为小时数")}</div>`;
  }
  const days = h / 24;
  let rows = "";
  rows += kvRow("小时", `<span class="insp-accent">${fmtInt(Math.round(h))}</span>`);
  rows += kvRow("分钟", fmtInt(Math.round(h * 60)));
  rows += kvRow("换算（天）", days.toLocaleString("en-US", { maximumFractionDigits: 2 }));
  if (days >= 30) rows += kvRow("换算（年）", (h / 8760).toLocaleString("en-US", { maximumFractionDigits: 2 }));
  return rows;
}

function renderString(raw) {
  const s = String(raw);
  if (!s) {
    return `<div class="insp-empty">${translate("空字符串")}</div>`;
  }
  const cps = [...s];
  const utf8 = new TextEncoder().encode(s);
  const hexList = [...utf8].map((b) => b.toString(16).padStart(2, "0").toUpperCase());
  const hexShown = hexList.length > 48
    ? `${hexList.slice(0, 48).join(" ")} <span class="dim">… +${hexList.length - 48}</span>`
    : hexList.join(" ");
  const cpShown = cps.length > 16
    ? `${cps.slice(0, 16).map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`).join(" ")} <span class="dim">… +${cps.length - 16}</span>`
    : cps.map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
  let rows = "";
  rows += kvRow("字符数（码点）", `${cps.length}`);
  rows += kvRow("UTF-8 字节数", `${utf8.length}`);
  rows += kvRow("UTF-16 字节数", `${s.length * 2}`);
  rows += `<div class="insp-row col"><span class="k">${translate("UTF-8 十六进制")}</span><span class="v mono">${hexShown}</span></div>`;
  rows += `<div class="insp-row col"><span class="k">${translate("码点序列")}</span><span class="v mono">${cpShown}</span></div>`;
  return rows;
}

function renderHexBytes(raw) {
  const clean = String(raw).replace(/[\s:]/g, "");
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2) {
    return `<div class="insp-empty">${translate("无法解析为十六进制字节序列")}</div>`;
  }
  const bytes = (clean.match(/../g) || []).map((h) => parseInt(h, 16));
  const shown = bytes.length > 48 ? bytes.slice(0, 48) : bytes;
  const rest = bytes.length - shown.length;
  const suffix = rest > 0 ? ` <span class="dim">… +${rest}</span>` : "";
  const grouped = shown.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(" ");
  const ascii = shown.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : "·")).join("");
  let utf8Text = "";
  try {
    utf8Text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
  } catch { /* not a valid UTF-8 sequence */ }
  let rows = "";
  rows += kvRow("字节数", `${bytes.length}`);
  rows += `<div class="insp-row col"><span class="k">${translate("规范分组")}</span><span class="v mono">${grouped}${suffix}</span></div>`;
  rows += kvRow("ASCII", esc(ascii) + (rest > 0 ? suffix : ""), false);
  rows += kvRow("UTF-8 解码", utf8Text ? esc(utf8Text) + (rest > 0 ? suffix : "") : translate("非 UTF-8 序列"), false);
  rows += kvRow("十进制", `${shown.join(", ")}${suffix}`, false);
  rows += hexTypeRows(shown);
  return rows;
}

/* ---- ImHex data-inspector type interpretations over the leading bytes ---- */

function hexTypeRows(bytes) {
  const n = bytes.length;
  const uLE = (m, off = 0) => {
    if (n < off + m) return null;
    let v = 0n;
    for (let i = 0; i < m; i++) v |= BigInt(bytes[off + i]) << BigInt(8 * i);
    return v;
  };
  const uBE = (m, off = 0) => {
    if (n < off + m) return null;
    let v = 0n;
    for (let i = 0; i < m; i++) v = (v << 8n) | BigInt(bytes[off + i]);
    return v;
  };
  const signExt = (v, bits) => (v & (1n << BigInt(bits - 1)))
    ? v - (1n << BigInt(bits)) : v;
  const f32FromBits = (bits) => {
    if (bits === null) return null;
    const ab = new ArrayBuffer(4);
    new Uint32Array(ab)[0] = Number(bits);
    return new Float32Array(ab)[0];
  };
  const fmtF = (x) => !Number.isFinite(x) ? x.toString() : String(Number(x.toPrecision(8)));
  let out = `<div class="insp-row col"><span class="k">${translate("类型解读")}</span><span class="v"></span></div>`;
  const row = (label, val) => {
    if (val) out += kvRow(label, val);
  };

  // u24/i24, u48/i48 (LE + BE)
  for (const [bits, kind] of [[24, "u24 / i24"], [48, "u48 / i48"]]) {
    const m = bits / 8;
    if (n >= m) {
      const le = uLE(m), be = uBE(m);
      const mask = (1n << BigInt(bits)) - 1n;
      row(kind + "（小端）", esc(`${le.toString(10)} / ${signExt(le & mask, bits).toString(10)}`));
      row(kind + "（大端）", esc(`${be.toString(10)} / ${signExt(be, bits).toString(10)}`));
    }
  }
  // bfloat16 / fp24 (LE + BE, exponent-aligned float32 reinterpretation)
  if (n >= 2) row("bfloat16（小端）", esc(fmtF(f32FromBits(uLE(2) << 16n))));
  if (n >= 3) row("fp24（小端）", esc(fmtF(f32FromBits(uLE(3) << 8n))));
  if (n >= 2) row("bfloat16（大端）", esc(fmtF(f32FromBits(uBE(2) << 16n))));
  if (n >= 3) row("fp24（大端）", esc(fmtF(f32FromBits(uBE(3) << 8n))));
  // fixed point s15.16
  if (n >= 4) {
    const s32 = signExt(uLE(4), 32);
    row("定点 s15.16（小端）", esc((Number(s32) / 65536).toString(10)));
  }
  // LEB128 (uleb128 / sleb128)
  {
    let v = 0n, shift = 0n, i = 0, done = false;
    for (; i < Math.min(n, 10); i++) {
      const b = bytes[i];
      v |= BigInt(b & 0x7F) << shift;
      shift += 7n;
      if (!(b & 0x80)) { done = true; i += 1; break; }
    }
    if (done) {
      let s = signExt(v, Number(shift) >= 64 ? 64 : Number(shift));
      row("LEB128（uleb / sleb）", esc(`${v.toString(10)} / ${s.toString(10)}`));
    }
  }
  // GUID (mixed endian: fields 1-3 little-endian, field 4 big-endian)
  if (n >= 16) {
    const h = (v, w) => v.toString(16).toUpperCase().padStart(w, "0");
    const d4 = bytes.slice(8, 16).map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join("");
    const guid = `${h(uLE(4), 8)}-${h(uLE(2, 4), 4)}-${h(uLE(2, 6), 4)}-${d4.slice(0, 4)}-${d4.slice(4)}`;
    row("GUID", esc(guid));
  }
  // RGBA8 color (byte order R,G,B,A)
  if (n >= 4) {
    const [r, g, b, a] = bytes;
    row("RGBA8 颜色",
      `<span class="insp-color" style="background: rgba(${r},${g},${b},${(a / 255).toFixed(3)})"></span>`
      + `#${[r, g, b, a].map((x) => x.toString(16).padStart(2, "0").toUpperCase()).join("")}`);
  }
  // UTF-16LE string
  {
    let u16 = "";
    try {
      u16 = new TextDecoder("utf-16le", { fatal: true }).decode(new Uint8Array(bytes.slice(0, n & ~1)));
    } catch { /* not valid UTF-16LE */ }
    const printable = u16 && [...u16].every((c) => c === "\t" || (c >= " " && c !== "\x7f"));
    row("UTF-16LE 字符串", printable ? esc(u16) : translate("非可打印 UTF-16LE"));
  }
  return out;
}

function renderAddressBase(raw) {
  // 0x prefix (or any hex letter) reads as hex; plain digits read as decimal,
  // so on-disk offsets / LBA numbers displayed in decimal work the same way.
  const text = String(raw).replace(/[() ]/g, "");
  const B = parseBig(/0x/i.test(text) || /[a-f]/i.test(text) ? (/^0x/i.test(text) ? text : `0x${text}`) : text);
  if (B === null || B < 0n) {
    return `<div class="insp-empty">${translate("无法解析为地址")}</div>`;
  }
  const n = Number(B);
  let rows = "";
  rows += kvRow("十六进制", `0x${B.toString(16).toUpperCase().padStart(12, "0")}`);
  rows += kvRow("十进制", fmtBig(B));
  rows += kvRow("4KB 页 / 页内偏移", `#${fmtInt(n >> 12)} + 0x${(n & 0xfff).toString(16).toUpperCase()}`);
  return rows;
}

/* ---- Address locator hook and module card ---- */

let addressLocator = null;   // fn(addr:number) -> Promise<{found,...}>

export function registerAddressLocator(fn) {
  addressLocator = fn;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

async function fillAddress(rowsEl, addr) {
  if (!addressLocator) return;
  try {
    const loc = await addressLocator(addr);
    if (!rowsEl.isConnected) return;
    if (!loc || !loc.found) {
      rowsEl.insertAdjacentHTML("beforeend",
        kvRow("所在区域", translate("未在已枚举区域中"), false));
      return;
    }
    const g = loc.region;
    rowsEl.insertAdjacentHTML("beforeend", `
      <div class="insp-sep"></div>
      ${kvRow("所在区域", `<span class="mono">0x${g.base.slice(2).replace(/^0+/, "") || "0"}</span> … ${g.size_h}`)}
      ${kvRow("区域偏移", `<span class="mono">+0x${loc.region_offset.toString(16).toUpperCase()}</span>`)}
      ${kvRow("区域属性", `<span class="as-tag st-${esc(g.state)}">${esc(g.state)}</span> <span class="as-tag">${esc(g.protect)}</span> <span class="as-tag">${esc(g.type)}</span>`, false)}
      ${loc.module ? kvRow("所属模块", `<span class="insp-accent">${esc(loc.module.name)}</span>`
        + ` <span class="dim">+0x${loc.module.offset.toString(16).toUpperCase()}</span>`) : ""}
    `);
  } catch {
    if (rowsEl.isConnected) {
      rowsEl.insertAdjacentHTML("beforeend", kvRow("所在区域", translate("定位失败"), false));
    }
  }
}

// Explorer reveal + clipboard copy, shared by every path-bearing card
function addPathActions(rowsEl, path) {
  rowsEl.querySelector('[data-act="explore"]').addEventListener("click", async () => {
    try {
      await apiPost("/api/system/explore", { path });
    } catch { /* explorer reveal failure, stay silent */ }
  });
  rowsEl.querySelector('[data-act="copy"]').addEventListener("click", async (e) => {
    try {
      await navigator.clipboard.writeText(path);
      e.target.textContent = translate("已复制");
      setTimeout(() => { if (e.target.isConnected) e.target.textContent = translate("复制路径"); }, 1200);
    } catch { /* clipboard unavailable, stay silent */ }
  });
}

async function fillModule(rowsEl, pid, base) {
  try {
    const info = await apiGet("/api/addrspace/module", { pid, base });
    if (!rowsEl.isConnected) return;
    const verRows = Object.entries(info.version || {})
      .map(([k, v]) => kvRow(k, esc(v), false)).join("");
    rowsEl.innerHTML = `
      <div class="insp-modname mono">${esc(info.name)}</div>
      <div class="insp-path mono">${esc(info.path)}</div>
      <div class="insp-sep"></div>
      ${kvRow("映像大小", info.size ? humanSize(info.size) : "—")}
      ${info.file ? kvRow("文件大小", humanSize(info.file.size)) : ""}
      ${info.file ? kvRow("修改时间", fmtDate(info.file.mtime * 1000), false) : ""}
      ${verRows ? `<div class="insp-sep"></div>${verRows}` : ""}
      <div class="insp-actions">
        <button type="button" class="as-btn" data-act="explore" data-tip="${translate("在文件资源管理器中打开该路径")}">${translate("在资源管理器中显示")}</button>
        <button type="button" class="as-btn" data-act="copy" data-tip="${translate("复制完整路径到剪贴板")}">${translate("复制路径")}</button>
        <a class="as-btn" href="/api/addrspace/module-file?pid=${pid}&base=${base}" download data-tip="${translate("下载该模块文件")}">${translate("下载")}</a>
      </div>`;
    addPathActions(rowsEl, info.path);
  } catch (err) {
    if (rowsEl.isConnected) {
      rowsEl.innerHTML = `<div class="insp-empty">${esc(err.message || translate("加载失败"))}</div>`;
    }
  }
}

async function fillImage(rowsEl, pid) {
  try {
    const info = await apiGet("/api/procs/image", { pid });
    if (!rowsEl.isConnected) return;
    if (!info.path) {
      rowsEl.innerHTML = `<div class="insp-empty">${translate("映像路径不可用")}</div>`;
      return;
    }
    rowsEl.innerHTML = `
      <div class="insp-path mono">${esc(info.path)}</div>
      <div class="insp-sep"></div>
      ${kvRow("文件大小", info.size !== undefined ? humanSize(info.size) : "—")}
      ${info.modified ? kvRow("修改时间", fmtDate(info.modified * 1000), false) : ""}
      ${info.created ? kvRow("创建时间", fmtDate(info.created * 1000), false) : ""}
      <div class="insp-actions">
        <button type="button" class="as-btn" data-act="explore" data-tip="${translate("在文件资源管理器中打开该路径")}">${translate("在资源管理器中显示")}</button>
        <button type="button" class="as-btn" data-act="copy" data-tip="${translate("复制完整路径到剪贴板")}">${translate("复制路径")}</button>
      </div>`;
    addPathActions(rowsEl, info.path);
  } catch (err) {
    if (rowsEl.isConnected) {
      rowsEl.innerHTML = `<div class="insp-empty">${esc(err.message || translate("加载失败"))}</div>`;
    }
  }
}

// p: filesystem path card, one millisecond-scale /api/fs/meta stat on demand
async function fillPath(rowsEl, rawPath) {
  try {
    const info = await apiGet("/api/fs/meta", { path: rawPath });
    if (!rowsEl.isConnected) return;
    const isDir = (info.attributes?.flags || []).includes("DIRECTORY");
    rowsEl.innerHTML = `
      <div class="insp-path mono">${esc(info.path)}</div>
      <div class="insp-sep"></div>
      ${kvRow("种类", isDir ? translate("目录") : esc(info.type?.name || translate("文件")), false)}
      ${!isDir ? kvRow("文件大小", info.size ? humanSize(info.size) : "0 B") : ""}
      ${kvRow("创建时间", info.times?.creation ? esc(fmtDate(Date.parse(info.times.creation))) : "—", false)}
      ${kvRow("修改时间", info.times?.last_write ? esc(fmtDate(Date.parse(info.times.last_write))) : "—", false)}
      ${info.link_count !== undefined ? kvRow("链接数", `${info.link_count}`) : ""}
      ${info.volume_serial ? kvRow("卷序列号", info.volume_serial) : ""}
      ${info.file_index !== undefined ? kvRow("文件索引", fmtBig(BigInt(info.file_index))) : ""}
      <div class="insp-actions">
        <button type="button" class="as-btn" data-act="explore" data-tip="${translate("在文件资源管理器中打开该路径")}">${translate("在资源管理器中显示")}</button>
        <button type="button" class="as-btn" data-act="copy" data-tip="${translate("复制完整路径到剪贴板")}">${translate("复制路径")}</button>
      </div>`;
    addPathActions(rowsEl, info.path);
  } catch (err) {
    if (rowsEl.isConnected) {
      rowsEl.innerHTML = `<div class="insp-empty">${esc(err.message || translate("无法读取路径信息"))}</div>`;
    }
  }
}

/* ---- popover lifecycle ---- */let popEl = null;
let anchorEl = null;
let currentKey = "";

function ensurePop() {
  if (popEl) return popEl;
  popEl = document.createElement("div");
  popEl.className = "insp-pop";
  popEl.style.display = "none";
  document.body.appendChild(popEl);
  return popEl;
}

function positionPop(anchor) {
  if (!popEl || popEl.style.display === "none") return;
  const r = anchor.getBoundingClientRect();
  popEl.style.visibility = "hidden";
  popEl.style.display = "block";
  const pw = popEl.offsetWidth, ph = popEl.offsetHeight;
  let x = Math.min(Math.max(8, r.left), window.innerWidth - pw - 8);
  let y = r.bottom + 6;
  if (y + ph > window.innerHeight - 8) y = Math.max(8, r.top - ph - 6);
  popEl.style.left = `${Math.round(x)}px`;
  popEl.style.top = `${Math.round(y)}px`;
  popEl.style.visibility = "";
}

function closePop() {
  if (!popEl || popEl.style.display === "none") return;
  const el = popEl;
  popEl = null;
  anchorEl = null;
  currentKey = "";
  el.classList.add("closing");
  setTimeout(() => el.remove(), 140);
  document.removeEventListener("keydown", onKey, true);
}

function onKey(e) {
  if (e.key === "Escape") closePop();
}

function openPop(anchor, type, value) {
  closePop();
  const pop = ensurePop();
  anchorEl = anchor;
  currentKey = `${type}:${value}`;
  const rows = document.createElement("div");
  rows.className = "insp-rows";
  if (type === "n") rows.innerHTML = renderNumber(value);
  else if (type === "s") rows.innerHTML = renderSize(value);
  else if (type === "c") rows.innerHTML = renderChar(value);
  else if (type === "t") rows.innerHTML = renderTime(value);
  else if (type === "d") rows.innerHTML = renderFloat(value);
  else if (type === "r") rows.innerHTML = renderRate(value);
  else if (type === "temp") rows.innerHTML = renderTemp(value);
  else if (type === "dur") rows.innerHTML = renderDur(value);
  else if (type === "b") rows.innerHTML = renderString(value);
  else if (type === "x") rows.innerHTML = renderHexBytes(value);
  else if (type === "a") {
    rows.innerHTML = renderAddressBase(value);
    const B = parseBig(String(value).replace(/[() ]/g, ""));
    if (B !== null && B >= 0n) fillAddress(rows, Number(B));
  } else if (type === "m") {
    const [pid, base] = String(value).split(":");
    rows.innerHTML = `<div class="insp-empty">${translate("加载中…")}</div>`;
    fillModule(rows, pid, base);
  } else if (type === "f") {
    rows.innerHTML = `<div class="insp-empty">${translate("加载中…")}</div>`;
    fillImage(rows, value);
  } else if (type === "p") {
    rows.innerHTML = `<div class="insp-empty">${translate("加载中…")}</div>`;
    fillPath(rows, value);
  } else {
    rows.innerHTML = `<div class="insp-empty">${translate("未知检视类型")}</div>`;
  }
  pop.innerHTML = "";
  pop.appendChild(rows);
  // Calculator button: a data-date seed (timestamp readings) opens the date panel
  // preloaded with that time; otherwise the numeric value preloads the programmer panel
  const calcBtn = rows.querySelector('button[data-act="calc"]');
  if (calcBtn) {
    calcBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const dv = e.currentTarget.dataset.date;
      if (dv) openCalc(null, { tab: "date", dateInput: dv });
      else openCalc(e.currentTarget.dataset.val);
    });
  }
  pop.style.display = "block";
  pop.classList.remove("closing");
  positionPop(anchor);
  document.addEventListener("keydown", onKey, true);
}

function onDocClick(e) {
  const trg = e.target.closest("[data-inspect]");
  if (trg) {
    const key = trg.dataset.inspect;
    if (popEl && currentKey === key && anchorEl === trg) {
      closePop();               // tapping the same element = toggle
    } else {
      // type = up to the first colon (multi-letter types like temp/dur supported),
      // value = everything after it (m:/p: values may themselves contain colons)
      const i = key.indexOf(":");
      openPop(trg, key.slice(0, i), key.slice(i + 1));
    }
    return;                     // no stopPropagation: row-level clicks (e.g. hex preview) still work
  }
  if (popEl && !popEl.contains(e.target)) closePop();
}

function onScroll() {
  if (popEl && anchorEl && anchorEl.isConnected) {
    requestAnimationFrame(() => positionPop(anchorEl));
  } else if (popEl) {
    closePop();
  }
}

export function installInspector() {
  if (installInspector.done) return;
  installInspector.done = true;
  document.addEventListener("click", onDocClick, true);
  document.addEventListener("scroll", onScroll, true);
}
