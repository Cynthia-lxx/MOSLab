/* Boot progress splash controller: the static skeleton lives in index.html
   (visible with zero JS), this module takes over.
 *
 * Data sources:
 * - Backend phases: poll /api/boot (bootlog.snapshot, weight 2 per phase), stop after done:true;
 * - Frontend phases: app.js calls boot.stage() at key points (weight 1 per stage);
 * - progress = completed weight / total weight (before the first response, based on the
 *   estimated number of backend phases), capped at 99%; only finish() reaches 100%
 *   and fades the splash out;
 * - ETA = elapsed × (1-p)/p, shown only when p > 0.08 (early estimates are unstable).
 * The splash runs before the i18n module, so its copy is bilingual inline from
 * localStorage and does not go through translate().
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

/* Backend phase names come from bootlog marks (English constants now),
   so they render as-is in both languages. */

const root = document.getElementById("boot-splash");
const fill = root?.querySelector(".boot-bar-fill");
const statusEl = root?.querySelector(".boot-status");
const timeEl = root?.querySelector(".boot-time");
const itemsEl = root?.querySelector(".boot-items");

const T0 = performance.now();
const SERVER_EST = 6;          // estimated number of backend phases before the first /api/boot response
const SERVER_W = 2;            // backend phase weight (frontend stage weight is 1)
let serverPhases = [];         // [{name, ms, total}]
let serverExpected = 0;        // backend-declared phase total (bootlog.expect); 0 = not declared
let serverDone = false;
let noBootApi = false;         // older backend without /api/boot: advance on frontend stages only
let stopped = false;
let wantFinish = false;   // app.js is ready: actual removal still waits for backend boot data (see maybeFinish)
const frontStages = [];

function weightTotal() {
  const est = Math.max(serverPhases.length, serverExpected || (noBootApi ? 0 : SERVER_EST));
  return est * SERVER_W + TEXT.front.length;
}

function weightDone() {
  return serverPhases.length * SERVER_W + frontStages.length;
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
    itemsEl.replaceChildren(...[...serverPhases.map((ph) => ({ name: ph.name, ms: ph.ms })),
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
        serverExpected = Number(snap.expected) || serverExpected;
        serverDone = Boolean(snap.done);
        render();
        if (serverDone) return;
      }
    } catch { /* service not ready: retry next round */ }
    await new Promise((res) => setTimeout(res, 200));
  }
}

let finishTimer = 0;

function maybeFinish() {
  if (!wantFinish || stopped || !root) return;
  // Backend boot data not yet in and fallback cap not reached: keep waiting
  // (slow startups are the main scenario the splash covers)
  if (!serverDone && !noBootApi && performance.now() - T0 < 3000) return;
  stopped = true;
  if (fill) fill.style.width = "100%";
  if (statusEl) statusEl.textContent = zh ? "启动完成" : "Ready";
  root.classList.add("boot-done");
  finishTimer = setTimeout(() => root.remove(), 280);
}
export const boot = {
  /** Start backend phase polling (not awaited; the splash advances on its own) */
  server() { pollServer(); },

  /** Frontend stage mark (called by app.js at key points; order matches TEXT.front declaration order) */
  stage() {
    if (stopped || frontStages.length >= TEXT.front.length) return;
    frontStages.push(TEXT.front[frontStages.length]);
    render();
  },

  /** Startup finished: progress to 100%, fade out then remove the splash (idempotent).
   * If the page mounts faster than the backend (slow-start scenario), defer until
   * serverDone / noBootApi / the 3s fallback. */
  finish() {
    if (!root || stopped) return;
    wantFinish = true;
    maybeFinish();
  },

  /** Startup failure fallback: show the error in the status line (only meaningful while the splash is up) */
  fail(message) {
    if (!root || stopped) return;
    if (statusEl) statusEl.textContent = TEXT.fail.replace("{m}", String(message).slice(0, 120));
  },
};

/* Global errors during module loading are reported directly to the splash (silent after removal) */
window.addEventListener("error", (e) => boot.fail(e.message));
