/* SPDX-License-Identifier: GPL-3.0-or-later
 * Motion helpers — WAAPI orchestration that mirrors moslab/web/motion.css.
 * Durations are multiplied by --motion-scale so reduced-motion users get
 * instant swaps with zero JS branching at call sites.
 */

// ---------------------------------------------------------------- debug
// VERBOSE 探针：localStorage["moslab-motion-debug"]="0" 可关闭。
// 输出所有 ntl-* 动画生命周期事件、transition 事件与 motion.js 打点。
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
  // class 变更观察（只看 #content 子树，含旧值）
  const content = document.getElementById("content");
  if (content) {
    new MutationObserver((muts) => {
      for (const m of muts) {
        log(`class ${tagOf(m.target)}: "${m.oldValue}" → "${m.target.getAttribute("class")}" ${ts()}`);
      }
    }).observe(content, { subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
  }
  // 透明度_DIP_探针：逐帧采样 .page 与 #content 的 computed opacity，
  // 若出现「升后降」（亮了又暗）或帧间骤降 >5%，即为闪帧实锤并输出数值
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

  // 布局位移探针：「闪一下」最常见元凶是 layout shift（如滚动条出现挤压内容）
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
  // 闪帧视觉采样：入场关键点截图（手动对比用）
  (window).__ntlMotionLog = { log, ts, tagOf };
}

// ---------------------------------------------------------------- helpers

export function motionScale() {
  const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--motion-scale"));
  return Number.isFinite(v) ? v : 1;
}

const dur = (ms) => ms * motionScale();

/** Animate out oldEl, replace with newEl (node or factory), animate in.
 * dir: 0 = 纵向淡入淡出（默认，先出后入两段式）；±1 = 平行胶带式翻页：
 * 旧内容 pin 成绝对定位、新内容入流，两组同曲线同步横滑（任意时刻
 * 左右边缘相接，像翻 PPT/书页），总时长 ≈ 一段 300ms。
 * onReplaced(next): 新内容挂载完成后的回调（拼装入场等在此挂）。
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
  if (host.__swapFinish) host.__swapFinish();   // 连点保护：上一个换场立刻收尾
  if (scale === 0 || !host.firstElementChild) {
    const next = make();
    host.replaceChildren(next);
    onReplaced?.(next);
    return;
  }
  const next = make();
  if (dir === 0) {
    // 两段式：旧内容退场完毕再替换入场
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
    // 平行胶带：旧 pin + 新入流，同曲线同步横滑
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

/** 差速拼装入场：「坠入虚空的反放」——每块从视口底之外（自身位置到
 * 屏幕外的实测距离）反重力减速升空，倾角旋转归中，落位带物理回弹。
 * 关键实现约束：
 * - 立即隐形（inline opacity:0）→ rAF 内测量归位距离后再起跳，杜绝
 *   「先画一帧原始位置再跳下去」的闪现；
 * - 大位移会瞬时撑大滚动祖先的滚动范围 → 动画期间给滚动祖先加
 *   .motion-clip，播完摘除；
 * - 播完刻意不摘 .asm-in（fill both 定格在 identity）：摘类销毁合成层
 *   会整块重光栅化，视觉上就是「播完闪一下」。拼装目标每次都是
 *   innerHTML 重建的新节点，残留 class 无害。 */
export function assembleIn(container, selector = ":scope > *") {
  if (!container || motionScale() === 0) return;
  const scale = motionScale();
  const kids = [...container.querySelectorAll(selector)].slice(0, 16);   // 错峰封顶
  if (!kids.length) return;
  kids.forEach((el) => { el.style.opacity = "0"; });   // 立即隐形，等 rAF 测量起跳
  let tries = 0;
  const apply = () => {
    if (!container.isConnected) {
      if (++tries <= 10) requestAnimationFrame(apply);   // makeNew 场景：等宿主挂载
      else kids.forEach((el) => { el.style.opacity = ""; });   // 放弃起跳，恢复可见
      return;
    }
    // 大位移撑大滚动祖先滚动范围 → 动画期间临时裁剪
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
      // 起跳点 = 视口底之外（块顶到视口底的实测距离 + 旋转余量）
      const travel = Math.max(window.innerHeight - rect.top, 160) + 80;
      el.style.setProperty("--ui-index", i);
      el.style.setProperty("--asm-y", `${Math.round(travel)}px`);
      // 倾角左右交替、成对缓增（2.4°→3.6°→4.8°…封顶 ~6°）
      const side = i % 2 ? 1 : -1;
      const mag = 2.4 + Math.min(Math.floor(i / 2), 3) * 1.2;
      el.style.setProperty("--asm-rot", `${side * mag}deg`);
      // 带完整边框的块：边框不跳跃，改为飞行途中描绘出现（表单控件除外，
      // 其边框色有 focus 等语义状态不能被透明化）。
      // 滚动容器（overflow 非 visible）必须排除：描边伪元素画在 padding box
      // 外 1px 处，会被自身 overflow 连同 -1px 内衬整体裁掉（实测只剩四角
      // 圆弧），而真边框又已被透明化 → 四边全无。此类块保留真边框，
      // 随块飞入 + 0%→22% 淡入，不做描绘。
      const cs = getComputedStyle(el);
      const bw = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth]
        .map((w) => parseFloat(w) || 0);
      const scrolls = /(auto|scroll|hidden)/.test(`${cs.overflowY} ${cs.overflowX}`);
      if (!/^(INPUT|TEXTAREA|BUTTON|SELECT)$/.test(el.tagName)
          && bw.every((w) => w > 0) && !scrolls) {
        el.classList.add("asm-frame");
      }
      el.style.opacity = "";          // 交给动画的 0%→22% 淡入
      el.classList.add("asm-in");
    });
    if (clips.length) {
      setTimeout(() => clips.forEach((n) => n.classList.remove("motion-clip")),
        dur(400) + kids.length * 30 * scale + 200);
    }
  };
  requestAnimationFrame(apply);
}

// ---------------------------------------------------------------- 通用动画范式
// 三层约定（新页面照此接线，勿再手写换场/入场逻辑）：
// 1. 侧边栏功能切换（页面挂载）→ assembleOnce()：块从视口底外跳入 + 外框描绘，只播一次；
// 2. 页内 tab 切换 → createTabSwitcher()：平行胶带翻页，自动按 order 定方向，不跳入；
// 3. 页内内容更新（选中项/数据到达）→ 轻动画（appear/pop/行级错峰），不做跳入。

const assembledOnce = new WeakSet();

/** 页面挂载拼装（范式 1）：同容器只播一次——换目标/手动刷新/自动刷新
 * 天然静默，调用方无需自维护门控标志。 */
export function assembleOnce(container, selector = ":scope > *") {
  if (!container || assembledOnce.has(container)) return;
  assembledOnce.add(container);
  assembleIn(container, selector);
}

/** 页内 tab 切换器（范式 2）：按 order 自动计算换场方向、平行胶带翻页。
 * 首次 show（= 页面挂载）可选播拼装入场，之后一律静默。
 * - render(tab, fresh)：返回换入节点；fresh 仅首次 show 且通过 shouldAssemble
 *   时为 true（数据异步到达的视图可在 fresh 时自行延迟拼装）；
 * - initial：挂载时已显示的 tab（不触发换场，只作为方向计算基准）。 */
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
  // router 已在 mount 前挂好 page-entering(page-waiting + page-hidden)；
  // 这里摘除暂停起播；page-hidden 继续锁 opacity:0 直到动画真正起播，
  // 消灭「摘除 paused → animationstart」空窗期的全亮闪帧。
  if (scale === 0) {
    el.classList.remove("page-entering", "page-waiting", "page-hidden");
    el.closest("#content")?.classList.add("ready");
    dbg("reduced motion → classes removed immediately");
    return;
  }
  dbg(`start page-in on ${tagOf(el)} (scale=${scale}, waiting=${el.classList.contains("page-waiting")})`);
  // 强制一次样式失效，确保 paused→running 从第 0 帧起播
  void el.offsetWidth;
  el.classList.remove("page-waiting");
  // .ready 解除 CSS 层的 #content 预隐藏；此刻 page-hidden 仍锁 opacity 0，
  // 动画起播前不会漏亮（含首帧早于模块执行的场景）
  el.closest("#content")?.classList.add("ready");
  // CSS 符合性探针：page-hidden/visibility 规则若因旧缓存缺失，
  // 此处 computed opacity 会是 1 —— 直接暴露「JS 新 / CSS 旧」错位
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
  // safety net：动画迟迟不起播或没跑完时兜底显形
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
