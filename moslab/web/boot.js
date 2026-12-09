/* 启动进度 splash 控制器：静态骨架在 index.html（零 JS 可见），本模块接管。
 *
 * 数据源：
 * - 后端阶段：轮询 /api/boot（bootlog.snapshot，每阶段权重 2），done:true 后停止；
 * - 前端阶段：app.js 在关键节点调 boot.stage()（每阶段权重 1）；
 * - 进度 = 已完成权重 / 总权重（首个响应前按估算的后端阶段数计），封顶 99%，
 *   finish() 才到 100% 并淡出移除；
 * - ETA = 已耗时 × (1-p)/p，p > 0.08 才显示（早期估计不稳）。
 * splash 早于 i18n 模块运行，文案按 localStorage 自带双语，不走 translate()。
 */

const zh = localStorage.getItem("moslab-lang") === "zh";
const TEXT = zh
  ? {
      waiting: "正在联系后端…",
      loading: "正在加载后端模块…",
      eta: "剩余约 {s}s",
      fail: "启动出错，{m}",
      front: ["界面模块就绪", "界面骨架就绪", "首页挂载完成"],
    }
  : {
      waiting: "Contacting backend…",
      loading: "Loading backend modules…",
      eta: "~{s}s left",
      fail: "Startup failed, {m}",
      front: ["UI modules ready", "UI skeleton ready", "First page mounted"],
    };

/* 后端阶段名 → 英文显示（bootlog 打点名是中文常量，EN 用户给映射，缺失回退原文） */
const PHASE_EN = {
  "入口与依赖模块导入": "Entry & dependency imports",
  "核心配置加载": "Core config load",
  "API 路由模块导入": "API route module imports",
  "应用骨架创建": "App skeleton created",
  "核心路由挂载": "Core routes mounted",
  "静态资源挂载": "Static assets mounted",
  "客户端依赖导入": "Client dependency imports",
  "服务线程就绪": "Server thread ready",
  "后端就绪": "Backend ready",
};

const root = document.getElementById("boot-splash");
const fill = root?.querySelector(".boot-bar-fill");
const statusEl = root?.querySelector(".boot-status");
const timeEl = root?.querySelector(".boot-time");
const itemsEl = root?.querySelector(".boot-items");

const T0 = performance.now();
const SERVER_EST = 6;          // 首个 /api/boot 响应前的后端阶段数估算
const SERVER_W = 2;            // 后端阶段权重（前端阶段权重 1）
let serverPhases = [];         // [{name, ms, total}]
let serverDone = false;
let noBootApi = false;         // 旧版后端无 /api/boot：只按前端阶段推进
let stopped = false;
let wantFinish = false;   // app.js 已就绪：实际移除还要等后端 boot 数据（见 maybeFinish）
const frontStages = [];

function weightTotal() {
  const serverTotal = Math.max(serverPhases.length, noBootApi ? 0 : SERVER_EST) * SERVER_W;
  return serverTotal + TEXT.front.length;
}

function weightDone() {
  return serverPhases.length * SERVER_W + frontStages.length;
}

function phaseName(p) {
  return zh ? p.name : (PHASE_EN[p.name] ?? p.name);
}

function render() {
  if (!root) return;
  const p = Math.min(0.99, weightDone() / weightTotal());
  if (fill) fill.style.width = `${(p * 100).toFixed(1)}%`;
  const elapsed = (performance.now() - T0) / 1000;
  if (timeEl) timeEl.textContent = `${elapsed.toFixed(1)}s`;
  if (statusEl) {
    let s = serverDone || noBootApi ? TEXT.loading : TEXT.waiting;
    if (p > 0.08 && !serverDone) s += ` · ${TEXT.eta.replace("{s}", ((elapsed * (1 - p)) / p).toFixed(1))}`;
    statusEl.textContent = s;
  }
  if (itemsEl) {
    itemsEl.replaceChildren(...[...serverPhases.map((ph) => ({ name: phaseName(ph), ms: ph.ms })),
                                ...frontStages.map((name) => ({ name, ms: null }))]
      .slice(-8)
      .map((row) => {
        const div = document.createElement("div");
        div.className = "boot-item";
        const n = document.createElement("span");
        n.textContent = row.name;
        const m = document.createElement("span");
        m.className = "boot-item-ms";
        m.textContent = row.ms == null ? "✓" : `${row.ms.toFixed(0)}ms`;
        div.append(n, m);
        return div;
      }));
  }
  maybeFinish();
}

async function pollServer() {
  for (;;) {
    if (stopped || serverDone || noBootApi) return;
    try {
      const r = await fetch("/api/boot", { cache: "no-store" });
      if (r.status === 404) { noBootApi = true; render(); return; }
      if (r.ok) {
        const snap = await r.json();
        serverPhases = snap.phases ?? [];
        serverDone = Boolean(snap.done);
        render();
        if (serverDone) return;
      }
    } catch { /* 服务未就绪：下轮再试 */ }
    await new Promise((res) => setTimeout(res, 200));
  }
}

let finishTimer = 0;

function maybeFinish() {
  if (!wantFinish || stopped || !root) return;
  // 后端 boot 数据未到且未超兜底上限：再等等（慢启动是 splash 的主要覆盖对象）
  if (!serverDone && !noBootApi && performance.now() - T0 < 3000) return;
  stopped = true;
  if (fill) fill.style.width = "100%";
  if (statusEl) statusEl.textContent = zh ? "启动完成" : "Ready";
  root.classList.add("boot-done");
  finishTimer = setTimeout(() => root.remove(), 280);
}
export const boot = {
  /** 后端阶段轮询启动（不 await，Splash 自行推进） */
  server() { pollServer(); },

  /** 前端阶段打点（app.js 关键节点调用；顺序即 TEXT.front 声明顺序） */
  stage() {
    if (stopped || frontStages.length >= TEXT.front.length) return;
    frontStages.push(TEXT.front[frontStages.length]);
    render();
  },

  /** 启动完成：进度到 100%，淡出后移除 splash（重复调用幂等）。
   * 页面挂载快于后端时（慢启动场景）推迟到 serverDone / noBootApi / 3s 兜底。 */
  finish() {
    if (!root || stopped) return;
    wantFinish = true;
    maybeFinish();
  },

  /** 启动失败兜底：状态行显示错误（splash 尚在时才有意义） */
  fail(message) {
    if (!root || stopped) return;
    if (statusEl) statusEl.textContent = TEXT.fail.replace("{m}", String(message).slice(0, 120));
  },
};

/* 模块加载期的全局错误直接上报到 splash（移除后静默） */
window.addEventListener("error", (e) => boot.fail(e.message));
