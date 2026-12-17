/* dlock — deadlock lab (MOS 6.1-6.4.3, live).
 *
 * Two sections, both small independent toggles (no accordion mutex — the page
 * is not viewport-filling):
 * - Formation & observation (6.1.2 resource acquisition, 6.2.1 four
 *   conditions, 6.3 ostrich reality): scene child spawn (mutex / comm /
 *   SRWLock, reverse vs same order, acquisition gap), thread-state table,
 *   the child's hold/wait bookkeeping, four-condition chips, heartbeat
 *   counter as the ostrich reading (host survives, nothing detects or
 *   recovers).
 * - Detection & recovery (6.4.1/6.4.2 detection on live data, 6.4.3
 *   recovery): WCT wait-chain walk with cycle verdict, the 6.4.2 algorithm
 *   over the collected allocation/request matrix, message-wait cycle for the
 *   comm scene, kill = the only clean recovery with verified result.
 *
 * Compute discipline: every observation/walk/detection is an explicit button
 * action; nothing polls in the background.
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";
import { createProcPicker } from "../procPicker.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function errText(e) {
  return translate(e?.message || String(e));
}

const SCENES = [
  { key: "mutex", label: "互斥体", desc: "两线程两把命名互斥体" },
  { key: "comm", label: "通信", desc: "两个队列互等消息" },
  { key: "srw", label: "SRWLock", desc: "两线程两把读写锁" },
];

const REASON_NAMES = { 6: "用户请求", 37: "键控事件" };
const POLICY_NAMES = {
  none: "阻塞基线", ordered: "固定全序", trylock: "try-lock 退避", twophase: "两阶段加锁",
};

/* wait-for edges from the child's bookkeeping: waiter -> owner of the
   awaited object (locks) or the thread that should have sent (queues) */
function waitEdges(book) {
  const edges = {};
  const senders = book.senders || {};
  for (const [tid, obj] of Object.entries(book.wait || {})) {
    for (const [otid, lst] of Object.entries(book.hold || {})) {
      if (lst.includes(obj)) edges[tid] = otid;
    }
    if (!edges[tid] && senders[obj]) edges[tid] = senders[obj];
  }
  return edges;
}

function cycleNodes(edges) {
  for (const start of Object.keys(edges)) {
    const seen = new Set();
    let cur = start;
    while (edges[cur] && !seen.has(cur)) {
      seen.add(cur);
      cur = edges[cur];
      if (cur === start) return [...seen];
    }
  }
  return [];
}

function kvRow(label, value, title) {
  return `<div class="fa-kv-row"${title ? ` title="${esc(title)}"` : ""}><span class="k">${esc(label)}</span><span class="v mono">${value}</span></div>`;
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("死锁实验台")}<span class="page-hint" title="${esc(translate("场景运行在独立子进程内, 结束场景是唯一的干净恢复路径。"))}">?</span></h1>
      <p>${translate("死锁形成、观测、检测与恢复的实况。")}</p>
    </div>
    <div class="pw-wrap">
      <div id="dl-cards"></div>
    </div>`;

  const cards = el.querySelector("#dl-cards");
  const sel = { scene: "mutex", order: "reverse", delay: 300 };

  function registerSection(sec) {
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      sec.classList.toggle("open");
    });
  }

  function makeSection(id, name, title, meta, open) {
    const sec = document.createElement("section");
    sec.className = "sync-sec" + (open ? " open" : "");
    sec.dataset.size = "sm";
    sec.id = id;
    sec.dataset.sec = name;
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="${name}">
        <span class="sync-chevron"></span>
        <h2>${esc(title)}</h2>
        <span class="sync-sec-hint"></span>
        <span class="sync-sec-meta mono">${meta || ""}</span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner"></div></div>`;
    cards.appendChild(sec);
    registerSection(sec);
    return sec.querySelector(".sync-sec-inner");
  }

  /* ================================================================ section 1 */
  const body1 = makeSection("dl-sec-form", "form", translate("死锁形成与观测"), "", true);
  body1.innerHTML = `
    <div class="dl-scenes motion-stagger">
      ${SCENES.map((s) => `
        <button type="button" class="as-btn dl-scene${s.key === sel.scene ? " active" : ""}" data-scene="${s.key}">
          <span class="dl-scene-name">${esc(translate(s.label))}</span>
          <span class="dl-scene-desc">${esc(translate(s.desc))}</span>
        </button>`).join("")}
    </div>
    <div class="dl-cfg">
      <div class="dl-cfg-group">
        <span class="fa-dim">${esc(translate("获取顺序"))}</span>
        <button type="button" class="as-btn dl-order${sel.order === "reverse" ? " active" : ""}" data-order="reverse">${esc(translate("逆序"))}</button>
        <button type="button" class="as-btn dl-order${sel.order === "same" ? " active" : ""}" data-order="same">${esc(translate("同序"))}</button>
      </div>
      <div class="dl-cfg-group dl-gap">
        <span class="fa-dim">${esc(translate("获取间隔"))}</span>
        <input type="range" class="dl-delay" min="0" max="1000" step="50" value="${sel.delay}">
        <span class="mono dl-delay-val">${sel.delay} ms</span>
      </div>
      <button type="button" class="as-btn dl-start">${esc(translate("启动场景"))}</button>
      <button type="button" class="as-btn dl-obs-btn">${esc(translate("刷新观测"))}</button>
    </div>
    <div id="dl-obs" class="dl-fade"></div>`;

  body1.querySelectorAll(".dl-scene").forEach((btn) => btn.addEventListener("click", () => {
    sel.scene = btn.dataset.scene;
    body1.querySelectorAll(".dl-scene").forEach((b) => b.classList.toggle("active", b === btn));
  }));
  body1.querySelectorAll(".dl-order").forEach((btn) => btn.addEventListener("click", () => {
    sel.order = btn.dataset.order;
    body1.querySelectorAll(".dl-order").forEach((b) => b.classList.toggle("active", b === btn));
  }));
  const delayVal = body1.querySelector(".dl-delay-val");
  body1.querySelector(".dl-delay").addEventListener("input", (ev) => {
    sel.delay = Number(ev.target.value);
    delayVal.textContent = `${sel.delay} ms`;
  });

  const obsBox = body1.querySelector("#dl-obs");

  function renderConditions(book, scene) {
    if (scene === "strategy" || scene === "rw") return "";
    const edges = waitEdges(book);
    const cycle = cycleNodes(edges);
    const anyHold = Object.values(book.hold || {}).some((l) => l.length);
    const anyWait = Object.keys(book.wait || {}).length > 0;
    if (sel.scene === "comm" || (book.senders && Object.keys(book.senders).length)) {
      return `<div class="dl-conds">
        <span class="iv-kbadge ${cycle.length ? "iv-k-mem" : "iv-cls"}">${cycle.length ? esc(translate("消息环成立")) : esc(translate("消息等待无环"))}</span>
        <span class="fa-dim">${esc(translate("通信死锁走消息等待图, 不在资源条件模型内"))}</span>
      </div>`;
    }
    const chip = (label, on, why) =>
      `<span class="iv-kbadge ${on ? "iv-k-mem" : "iv-cls"}" title="${esc(why)}">${esc(label)}</span>`;
    return `<div class="dl-conds">
      ${chip(translate("互斥"), true, translate("每类资源单实例, 排他占有"))}
      ${chip(translate("占有并等待"), anyHold && anyWait, translate("持锁线程同时阻塞在其他锁上"))}
      ${chip(translate("不可抢占"), true, translate("内核对象只能由持有者释放"))}
      ${chip(translate("环路等待"), cycle.length > 0, translate("等待图出现环, 逆序获取成立, 同序不成立"))}
    </div>`;
  }

  function renderObs(d) {
    if (!d.active) {
      obsBox.innerHTML = `<div class="fa-dim">${esc(translate("场景未运行, 选择场景与获取顺序后启动"))}</div>`;
      return;
    }
    const st = d.state || {};
    const sceneNames = {
      mutex: "互斥体", comm: "通信", srw: "SRWLock",
      strategy: "策略对照", rw: "读写饥饿",
    };
    const sceneLabel = translate(sceneNames[st.scene] || st.scene);
    const threadRows = (d.threads || []).map((x) => `
      <div class="fa-tr cols4 dl-thread mono">
        <span>${esc(x.tag)}</span>
        <span>${x.tid ?? "—"}</span>
        <span>${x.blocked ? esc(translate("等待")) : x.state === null ? esc(translate("已退出")) : `代码 ${x.state}`}</span>
        <span>${x.waitReason === null || x.waitReason === undefined ? "—" : esc(translate(REASON_NAMES[x.waitReason]) || `代码 ${x.waitReason}`)}</span>
      </div>`).join("");
    const holdChips = Object.entries(d.book?.hold || {}).map(([tid, lst]) =>
      `<span class="iv-kbadge iv-k-irq">${esc(tid)} · ${esc(lst.join(" "))}</span>`).join("");
    const waitChips = Object.entries(d.book?.wait || {}).map(([tid, obj]) =>
      `<span class="iv-kbadge iv-k-mem">${esc(tid)} → ${esc(obj)}</span>`).join("");
    const notes = {
      mutex: translate("等待链走查覆盖此场景, 完整链环可见"),
      comm: translate("等待链走查只见单节点, 判环依赖消息等待图"),
      srw: translate("等待链走查不覆盖读写锁, 检测依赖簿记与线程状态"),
      strategy: translate("策略对照场景的读数在策略分区"),
      rw: translate("读写饥饿负载的读数在活锁与饥饿分区"),
    };
    obsBox.innerHTML = `
      <div class="dl-state-line">
        <span class="iv-kbadge iv-k-irq">${esc(sceneLabel)}</span>
        <span class="iv-kbadge ${st.order === "reverse" ? "iv-k-mem" : "iv-cls"}">${esc(translate(st.order === "reverse" ? "逆序" : "同序"))}</span>
        <span class="mono">${esc(translate("间隔"))} ${st.delay_ms} ms</span>
        <span class="mono">PID ${st.pid}</span>
        <span class="mono">${esc(translate("已运行"))} ${st.elapsed ?? "—"} s</span>
        <span class="mono" title="${esc(translate("场景进程的存活计数, 死锁期间持续递增"))}">${esc(translate("心跳"))} ${d.book?.hb ?? "—"}</span>
      </div>
      <div class="fa-thead cols4 dl-thread mono"><span>${translate("线程")}</span><span>TID</span><span>${translate("状态")}</span><span>${translate("等待原因")}</span></div>
      ${threadRows || `<div class="fa-dim">${esc(translate("无线程数据"))}</div>`}
      <div class="dl-book">
        <div class="dl-book-row"><span class="fa-dim">${esc(translate("持有"))}</span>${holdChips || `<span class="fa-dim">—</span>`}</div>
        <div class="dl-book-row"><span class="fa-dim">${esc(translate("等待"))}</span>${waitChips || `<span class="fa-dim">—</span>`}</div>
      </div>
      ${renderConditions(d.book || {}, st.scene)}
      <div class="fa-dim dl-note">${esc(notes[st.scene] || "")}</div>`;
  }

  async function refreshObs() {
    obsBox.innerHTML = `<span class="fa-dim">…</span>`;
    try {
      renderObs(await apiGet("/api/dlock/observation"));
    } catch (e) {
      obsBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    }
  }

  body1.querySelector(".dl-start").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await apiPost("/api/dlock/scene", { scene: sel.scene, order: sel.order, delay_ms: sel.delay });
      await refreshObs();
    } catch (e) {
      obsBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });
  body1.querySelector(".dl-obs-btn").addEventListener("click", refreshObs);

  /* ================================================================ section 2 */
  const body2 = makeSection("dl-sec-detect", "detect", translate("等待链检测与恢复"), "", true);
  body2.innerHTML = `
    <div class="dl-cfg">
      <button type="button" class="as-btn dl-wct-btn">${esc(translate("等待链走查"))}</button>
      <button type="button" class="as-btn dl-det-btn">${esc(translate("检测算法"))}</button>
      <button type="button" class="as-btn dl-kill risk-mid">${esc(translate("结束并复位"))}</button>
    </div>
    <div id="dl-wct" class="dl-fade"></div>
    <div id="dl-det" class="dl-fade"></div>
    <div id="dl-rec" class="dl-fade"></div>`;

  const wctBox = body2.querySelector("#dl-wct");
  const detBox = body2.querySelector("#dl-det");
  const recBox = body2.querySelector("#dl-rec");

  function renderWct(d) {
    const tagOf = (tid) => {
      const st = d.tids || [];
      return tid === st[0] ? "t1" : tid === st[1] ? "t2" : String(tid);
    };
    const dead = d.deadlock;
    const nodes = (d.nodes || []).map((n, i) => {
      const inner = n.typeName === "Thread"
        ? `${esc(translate("线程"))} ${esc(tagOf(n.tid))} · ${n.tid}`
        : `${esc(translate("互斥体"))} ${esc(n.name || "—")}`;
      return `<span class="dl-node${n.typeName === "Thread" ? " dl-node-thread" : " dl-node-lock"}">${inner}</span>`
        + (i < (d.nodes || []).length - 1 ? `<span class="dl-arrow">→</span>` : "");
    }).join("");
    wctBox.innerHTML = `
      <div class="dl-verdict">
        <span class="iv-kbadge ${dead ? "iv-k-mem" : "iv-cls"}">${dead ? esc(translate("死锁成立")) : esc(translate("未见环"))}</span>
        <span class="mono">${esc(translate("节点"))} ${d.count} · ${esc(translate("环"))} ${d.cycle}</span>
        ${dead ? `<span class="fa-dim">${esc(translate("链尾回到链首, 等待无出口"))}</span>` : ""}
      </div>
      <div class="dl-chain mono">${nodes || `<span class="fa-dim">${esc(translate("无链数据"))}</span>`}</div>`;
  }

  function renderDetect(d) {
    function matTable(title, rowsData, mark, emptyMark, headLabel) {
      const head = `<div class="fa-thead dl-mat-head mono"><span>${esc(headLabel)}</span>${d.objects.map((o) => `<span class="mono">${esc(o)}</span>`).join("")}</div>`;
      const rows = Object.entries(rowsData).map(([tid, row]) => `
        <div class="fa-tr dl-mat-row mono"><span>${esc(tid)}</span>${row.map((v) =>
          `<span class="${v ? "dl-own" : ""}">${v ? mark : emptyMark}</span>`).join("")}
        </div>`).join("");
      return `<div class="dl-mat-block"><div class="fa-dim dl-mat-title">${esc(title)}</div>${head}${rows || `<div class="fa-dim">${esc(translate("无矩阵数据"))}</div>`}</div>`;
    }
    const availRow = `<div class="fa-tr dl-mat-row mono"><span class="fa-dim">${esc(translate("可用"))}</span>${d.avail.map((v) => `<span>${v ? 1 : 0}</span>`).join("")}</div>`;
    const steps = (d.steps || []).map((s) =>
      `<div class="fa-tr dl-step mono"><span>${esc(s.tid)}</span><span class="fa-dim">${esc(translate("可完成并释放"))}</span></div>`).join("");
    const msgEdges = Object.entries(d.messageEdges || {}).map(([a, b]) =>
      `<span class="iv-kbadge iv-k-mem">${esc(a)} → ${esc(b)}</span>`).join("");
    detBox.innerHTML = `
      <div class="dl-verdict">
        <span class="iv-kbadge ${d.deadlock ? "iv-k-mem" : "iv-cls"}">${d.deadlock ? esc(translate("死锁成立")) : esc(translate("无死锁"))}</span>
        <span class="mono">${esc(translate("死锁集合"))} ${(d.deadlocked || []).join(", ") || "—"}</span>
        ${d.messageCycle ? `<span class="iv-kbadge iv-k-mem">${esc(translate("消息环"))}</span>` : ""}
      </div>
      ${matTable(translate("分配矩阵"), d.alloc, "■", "·", "")}
      ${availRow}
      ${matTable(translate("请求矩阵"), d.req, "□", "", "")}
      ${steps || ""}
      ${msgEdges ? `<div class="dl-book-row"><span class="fa-dim">${esc(translate("消息等待"))}</span>${msgEdges}</div>` : ""}`;
  }

  body2.querySelector(".dl-wct-btn").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    wctBox.innerHTML = `<span class="fa-dim">…</span>`;
    try {
      renderWct(await apiGet("/api/dlock/wct"));
    } catch (e) {
      wctBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });

  body2.querySelector(".dl-det-btn").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    detBox.innerHTML = `<span class="fa-dim">…</span>`;
    try {
      renderDetect(await apiGet("/api/dlock/detect"));
    } catch (e) {
      detBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });

  async function killScene() {
    recBox.innerHTML = `<span class="fa-dim">…</span>`;
    try {
      const r = await apiPost("/api/dlock/recover", { action: "kill" });
      recBox.innerHTML = `
        <div class="fa-kv">
          ${kvRow(translate("已终止"), r.verified_gone ? esc(translate("系统快照已确认")) : esc(translate("系统快照未见进程")))}
          ${kvRow(translate("恢复对照"), esc(translate("线程级终止不释放锁, 场景复位唯一干净路径为整杀子进程")), translate("已阻塞线程的超时与外部终止都改变不了内核对象的持有状态"))}
        </div>`;
      await refreshObs();
    } catch (e) {
      recBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    }
  }
  body2.querySelector(".dl-kill").addEventListener("click", killScene);

  /* ================================================================ section 3: prevention policies (6.6 / 6.7.1) */
  const body3 = makeSection("dl-sec-policy", "policy", translate("预防策略对照"), "", true);
  body3.innerHTML = `
    <div class="dl-scenes motion-stagger">
      ${[["none", "阻塞基线", "逆序意图, 无预防, 死锁基线"],
         ["ordered", "固定全序", "破坏环路等待"],
         ["trylock", "try-lock 退避", "破坏占有并等待与不可抢占"],
         ["twophase", "两阶段加锁", "任一失败全释放重来"]].map(([k, n, d2]) => `
        <button type="button" class="as-btn dl-scene dl-pol${k === "none" ? " active" : ""}" data-policy="${k}">
          <span class="dl-scene-name">${esc(translate(n))}</span>
          <span class="dl-scene-desc">${esc(translate(d2))}</span>
        </button>`).join("")}
    </div>
    <div class="dl-cfg">
      <div class="dl-cfg-group dl-gap">
        <span class="fa-dim">${esc(translate("任务轮数"))}</span>
        <input type="range" class="dl-rounds" min="1" max="50" step="1" value="10">
        <span class="mono dl-rounds-val">10</span>
      </div>
      <div class="dl-cfg-group dl-gap">
        <span class="fa-dim">${esc(translate("重试退避"))}</span>
        <input type="range" class="dl-backoff" min="0" max="200" step="10" value="50">
        <span class="mono dl-backoff-val">50 ms</span>
      </div>
      <button type="button" class="as-btn dl-pol-start">${esc(translate("运行负载"))}</button>
      <button type="button" class="as-btn dl-pol-obs">${esc(translate("刷新读数"))}</button>
    </div>
    <div id="dl-pol" class="dl-fade"></div>`;
  const polBox = body3.querySelector("#dl-pol");
  const pol = { policy: "none", rounds: 10, backoff: 50 };
  const roundsVal = body3.querySelector(".dl-rounds-val");
  const backoffVal = body3.querySelector(".dl-backoff-val");
  body3.querySelectorAll(".dl-pol").forEach((btn) => btn.addEventListener("click", () => {
    pol.policy = btn.dataset.policy;
    body3.querySelectorAll(".dl-pol").forEach((b) => b.classList.toggle("active", b === btn));
  }));
  body3.querySelector(".dl-rounds").addEventListener("input", (ev) => {
    pol.rounds = Number(ev.target.value);
    roundsVal.textContent = `${pol.rounds}`;
  });
  body3.querySelector(".dl-backoff").addEventListener("input", (ev) => {
    pol.backoff = Number(ev.target.value);
    backoffVal.textContent = `${pol.backoff} ms`;
  });

  function renderPolicy(d) {
    if (!d.active || d.state.scene !== "strategy") {
      polBox.innerHTML = `<div class="fa-dim">${esc(translate("负载未运行, 选择策略后运行"))}</div>`;
      return;
    }
    const ex = d.book?.extra || {};
    const done = ex.done || {};
    const retries = ex.retries || {};
    const rounds = Number(d.state.extra?.rounds || pol.rounds);
    const allDone = ["t1", "t2"].every((t) => (done[t] || 0) >= rounds);
    const blocked = (d.threads || []).every((t) => t.blocked);
    const verdict = allDone
      ? [translate("全部完成"), "iv-k-irq"]
      : blocked && (done.t1 || 0) === 0
        ? [translate("死锁基线成立, 计数不动"), "iv-k-mem"]
        : [(retries.t1 || 0) + (retries.t2 || 0) > (done.t1 || 0) + (done.t2 || 0)
            ? translate("零推进为主, 重试远多于完成") : translate("推进中"), "iv-cls"];
    polBox.innerHTML = `
      <div class="dl-verdict">
        <span class="iv-kbadge ${verdict[1]}">${esc(verdict[0])}</span>
        <span class="mono">${esc(translate("策略"))} ${esc(translate(POLICY_NAMES[d.state.extra?.policy] || d.state.extra?.policy || "none"))} · ${esc(translate("退避"))} ${d.state.extra?.backoff_ms ?? 50} ms</span>
      </div>
      <div class="fa-thead cols4 dl-thread mono"><span>${translate("线程")}</span><span>${translate("完成轮")}</span><span>${translate("重试")}</span><span>${translate("状态")}</span></div>
      ${(d.threads || []).map((t) => `
        <div class="fa-tr cols4 dl-thread mono">
          <span>${esc(t.tag)}</span>
          <span>${done[t.tag] ?? 0} / ${rounds}</span>
          <span>${retries[t.tag] ?? 0}</span>
          <span>${t.blocked ? esc(translate("等待")) : t.state === null ? esc(translate("已退出")) : `代码 ${t.state}`}</span>
        </div>`).join("")}`;
  }

  async function refreshPolicy() {
    polBox.innerHTML = `<span class="fa-dim">…</span>`;
    try {
      renderPolicy(await apiGet("/api/dlock/observation"));
    } catch (e) {
      polBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    }
  }
  body3.querySelector(".dl-pol-start").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await apiPost("/api/dlock/scene", {
        scene: "strategy", order: pol.policy === "ordered" ? "same" : "reverse",
        delay_ms: 100,         extra: { policy: pol.policy, rounds: pol.rounds, backoff_ms: pol.backoff },
      });
      await new Promise((r) => setTimeout(r, 300));
      await refreshPolicy();
    } catch (e) {
      polBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });
  body3.querySelector(".dl-pol-obs").addEventListener("click", refreshPolicy);

  /* ================================================================ section 4: livelock & starvation (6.7.3 / 6.7.4) */
  const body4 = makeSection("dl-sec-live", "live", translate("活锁与饥饿"), "", true);
  body4.innerHTML = `
    <div class="dl-cfg">
      <button type="button" class="as-btn dl-live-start risk-mid">${esc(translate("活锁负载"))}</button>
      <div class="dl-cfg-group dl-gap">
        <span class="fa-dim">${esc(translate("读者数"))}</span>
        <input type="range" class="dl-readers" min="1" max="4" step="1" value="3">
        <span class="mono dl-readers-val">3</span>
      </div>
      <button type="button" class="as-btn dl-rw-start">${esc(translate("读写饥饿负载"))}</button>
      <button type="button" class="as-btn dl-live-obs">${esc(translate("刷新读数"))}</button>
    </div>
    <div id="dl-live" class="dl-fade"></div>`;
  const liveBox = body4.querySelector("#dl-live");
  const rw = { readers: 3 };
  let lastCpu = {};
  body4.querySelector(".dl-readers").addEventListener("input", (ev) => {
    rw.readers = Number(ev.target.value);
    body4.querySelector(".dl-readers-val").textContent = `${rw.readers}`;
  });

  function renderLive(d) {
    if (!d.active) {
      liveBox.innerHTML = `<div class="fa-dim">${esc(translate("负载未运行"))}</div>`;
      return;
    }
    const st = d.state || {};
    if (st.scene === "rw") {
      const ex = d.book?.extra || {};
      const readerCells = (ex.readers || []).map((c, i) => `<span class="iv-kbadge iv-k-irq">R${i + 1} · ${c}</span>`).join("");
      liveBox.innerHTML = `
        <div class="dl-verdict">
          <span class="iv-kbadge ${(ex.writer_wait_max_ms || 0) > 1000 ? "iv-k-mem" : "iv-cls"}">${(ex.writer_wait_max_ms || 0) > 1000 ? esc(translate("写者长时等待, 饥饿形态")) : esc(translate("写者等待在短时区间"))}</span>
          <span class="mono">${esc(translate("已运行"))} ${st.elapsed ?? "—"} / ${ex.duration_s ?? "—"} s</span>
        </div>
        <div class="dl-book-row"><span class="fa-dim">${esc(translate("读者获取"))}</span>${readerCells || "—"}</div>
        <div class="dl-book-row"><span class="fa-dim">${esc(translate("写者获取"))}</span><span class="iv-kbadge iv-k-mem">${ex.writer ?? 0}</span></div>
        <div class="fa-kv">
          ${kvRow(translate("写者最近阻塞"), `${ex.writer_wait_last_ms ?? 0} ms`)}
          ${kvRow(translate("写者最长阻塞"), `${ex.writer_wait_max_ms ?? 0} ms`, translate("写者在阻塞获取前打点, 获得后结算, 覆盖真阻塞时长"))}
        </div>`;
      return;
    }
    /* livelock metering (strategy scene): CPU burn with stalled progress */
    const ex = d.book?.extra || {};
    const rows = (d.threads || []).map((t) => {
      const prev = lastCpu[t.tid];
      const drift = prev === undefined ? null : Math.round(((t.cpuTime || 0) - prev) * 1000);
      lastCpu[t.tid] = t.cpuTime || 0;
      return `
        <div class="fa-tr cols4 dl-thread mono">
          <span>${esc(t.tag)}</span>
          <span>${ex.done?.[t.tag] ?? 0}</span>
          <span>${ex.retries?.[t.tag] ?? 0}</span>
          <span>${t.cpuTime ?? "—"} s${drift === null ? "" : ` (+${drift} ms)`}</span>
        </div>`;
    }).join("");
    const burning = (d.threads || []).some((t) => t.cpuTime > 0.1);
    liveBox.innerHTML = `
      <div class="dl-verdict">
        <span class="iv-kbadge ${burning ? "iv-k-mem" : "iv-cls"}">${burning ? esc(translate("CPU 持续消耗, 推进停滞, 活锁形态")) : esc(translate("线程阻塞且 CPU 静止, 死锁形态"))}</span>
        <span class="fa-dim">${esc(translate("死锁对照读数, 阻塞态 CPU 时间不动, 活锁态 CPU 飙升"))}</span>
      </div>
      <div class="fa-thead cols4 dl-thread mono"><span>${translate("线程")}</span><span>${translate("完成轮")}</span><span>${translate("重试")}</span><span>CPU</span></div>
      ${rows}`;
  }

  async function refreshLive() {
    liveBox.innerHTML = `<span class="fa-dim">…</span>`;
    try {
      renderLive(await apiGet("/api/dlock/observation"));
    } catch (e) {
      liveBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    }
  }
  body4.querySelector(".dl-live-start").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await apiPost("/api/dlock/scene", {
        scene: "strategy", order: "reverse", delay_ms: 0,
        extra: { policy: "twophase", rounds: 1000000000, backoff_ms: 0 },
      });
      await new Promise((r) => setTimeout(r, 400));
      await refreshLive();
    } catch (e) {
      liveBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });
  body4.querySelector(".dl-rw-start").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      await apiPost("/api/dlock/scene", {
        scene: "rw", order: "same", delay_ms: 0,
        extra: { readers: rw.readers, duration_s: 30 },
      });
      await new Promise((r) => setTimeout(r, 400));
      await refreshLive();
    } catch (e) {
      liveBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });
  body4.querySelector(".dl-live-obs").addEventListener("click", refreshLive);

  /* ================================================================ section 5: cross-process wait-chain patrol (batch 4) */
  const body5 = makeSection("dl-sec-sys", "sys", translate("真机等待链巡检"), "", false);
  body5.innerHTML = `
    <div class="dl-cfg">
      <span id="dl-sys-pick"></span>
      <button type="button" class="as-btn dl-sys-btn">${esc(translate("巡检等待链"))}</button>
      <span class="fa-dim">${esc(translate("对目标进程的线程逐个走等待链, 受限线程如实显示"))}</span>
    </div>
    <div id="dl-sys" class="dl-fade"></div>`;
  const sysBox = body5.querySelector("#dl-sys");
  const sysPicker = createProcPicker({ host: body5.querySelector("#dl-sys-pick"), lazy: true });

  function sysNode(n, opts = {}) {
    const inner = n.typeName === "Thread"
      ? `${esc(translate("线程"))} ${n.tid}`
      : `${esc(n.typeName)}${n.name ? ` · ${esc(n.name)}` : ""}`;
    const tip = `${n.statusName || ""}${n.statusName ? " · " : ""}${translate("状态代码")} ${n.status}`;
    return `<span class="dl-node${n.typeName === "Thread" ? " dl-node-thread" : " dl-node-lock"}${opts.cycle ? " dl-node-cycle" : ""}" title="${esc(tip)}">${inner}</span>`;
  }

  /* Chains with identical node sequences collapse into one group (an idle
     process yields many trivial single-node chains); each group renders as a
     vertical indented chain, cycle nodes marked red (WCT cycle = node count
     inside the ring, so the tail `cycle` nodes are the ring). */
  function renderInspect(d) {
    const groups = new Map();
    for (const c of d.chains || []) {
      const sig = (c.nodes || []).map((n) =>
        n.typeName === "Thread" ? `T${n.tid}` : `O:${n.typeName}:${n.name || ""}`).join(">");
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push(c);
    }
    const groupRows = [...groups.values()].map((chains, i) => {
      const first = chains[0];
      const nodes = first.nodes || [];
      const ringStart = first.deadlock ? Math.max(0, nodes.length - (first.cycle || 0)) : nodes.length;
      const rootChips = chains.length === 1
        ? (nodes[0] ? sysNode(nodes[0]) : `<span class="dl-node dl-node-thread">TID ${first.tid}</span>`)
        : `<span class="dl-node dl-node-thread" title="${esc(chains.map((c) => c.tid).join(", "))}">${esc(translate("线程 ×{n}", { n: chains.length }))}</span>`;
      const tidList = chains.length > 1 && chains.length <= 4
        ? ` <span class="fa-dim mono">${chains.map((c) => c.tid).join(", ")}</span>` : "";
      const cycleBadge = first.deadlock
        ? ` <span class="iv-kbadge iv-warn">${esc(translate("环含 {n} 节点", { n: first.cycle }))}</span>` : "";
      const idleNote = nodes.length <= 1 && !first.deadlock
        ? ` <span class="fa-dim">${esc(translate("无等待对象"))}</span>` : "";
      const tail = nodes.slice(1).map((n, j) => `
        <div class="dl-tree-row" style="animation-delay: ${Math.min(i * 4 + j, 16) * 20}ms">
          <span class="dl-tree-elbow mono">└─</span>
          ${sysNode(n, { cycle: first.deadlock && j + 1 >= ringStart })}
        </div>`).join("");
      return `
      <div class="dl-sys-row dl-tree-group mono row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms">
        <div class="dl-tree-root">${rootChips}${tidList}${cycleBadge}${idleNote}</div>
        ${tail ? `<div class="dl-tree-branch">${tail}</div>` : ""}
      </div>`;
    }).join("");
    const restrictChips = (d.restricted || []).map((r) =>
      `<span class="iv-kbadge iv-cls" title="${esc(r.err || "")}">${esc(translate("受限"))} TID ${r.tid}</span>`).join("");
    const truncNote = d.truncated
      ? `<span class="fa-dim">${esc(translate("线程多于走查上限, 已覆盖前 {n} 个", { n: d.limit }))}</span>` : "";
    /* differential view: consecutive patrol snapshots on the same target —
       threads holding the identical chain across runs are persistent
       blockers, transient waits drop out (persist counter resets) */
    const tl = d.timeline || { runs: 0, tids: [] };
    let diffHtml = "";
    if (tl.runs < 2) {
      diffHtml = `<div class="fa-dim dl-note">${esc(translate("差分 {n} 次快照", { n: tl.runs }))}${tl.runs === 1 ? ` · ${esc(translate("再巡检一次开始对照"))}` : ""}</div>`;
    } else {
      const rows = (tl.tids || []).filter((x) => x.persist >= 2 || x.deadlock).slice(0, 16).map((x) =>
        `<span class="iv-kbadge ${x.deadlock ? "iv-warn" : x.persist >= 3 ? "iv-warn" : "iv-cls"}"
               title="${esc(translate("差分按相邻快照累积, 点击巡检逐次计入"))}">TID ${x.tid} · ${esc(translate("连续 {n} 次同链", { n: x.persist }))}${x.deadlock ? ` · ${esc(translate("环检出"))}` : ""}</span>`).join("");
      const suspects = (tl.tids || []).filter((x) => x.persist >= 3 && x.stable && !x.deadlock).length;
      diffHtml = `
      <div class="dl-verdict">
        <span class="iv-kbadge iv-cls">${esc(translate("差分 {n} 次快照", { n: tl.runs }))}</span>
        ${tl.stable ? `<span class="mono fa-dim">${esc(translate("链全程稳定"))}</span>` : ""}
        ${suspects ? `<span class="mono">${esc(translate("持续阻塞嫌疑 {n} 线程", { n: suspects }))}</span>` : ""}
      </div>
      ${rows ? `<div class="dl-book-row"><span class="fa-dim">${esc(translate("持续等待线程"))}</span>${rows}</div>` : `<div class="fa-dim dl-note">${esc(translate("无持续等待线程"))}</div>`}
      <div class="fa-dim dl-note">${esc(translate("差分按相邻快照累积, 点击巡检逐次计入"))}</div>`;
    }
    sysBox.innerHTML = `
      <div class="dl-verdict">
        <span class="iv-kbadge ${d.deadlock ? "iv-warn" : "iv-cls"}">${d.deadlock ? esc(translate("死锁成立")) : esc(translate("未见环"))}</span>
        <span class="mono">${esc(translate("线程总数"))} ${d.totalThreads} · ${esc(translate("走查"))} ${(d.chains || []).length} · ${esc(translate("链组"))} ${groups.size} · ${esc(translate("受限"))} ${(d.restricted || []).length}</span>
        ${d.deadlock ? `<span class="mono">${esc(translate("死锁线程"))} ${(d.deadlockTids || []).join(", ")}</span>` : ""}
      </div>
      ${diffHtml}
      ${groupRows || `<div class="fa-dim">${esc(translate("无线程数据"))}</div>`}
      ${restrictChips ? `<div class="dl-book-row"><span class="fa-dim">${esc(translate("受限线程"))}</span>${restrictChips}</div>` : ""}
      ${truncNote}
      <div class="fa-dim dl-note">${esc(translate("系统进程与其他会话进程受限属正常观察, 打开失败的线程不参与判环"))}</div>`;
  }

  body5.querySelector(".dl-sys-btn").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    const { pid } = sysPicker.getTarget();
    sysBox.innerHTML = `<span class="fa-dim">…</span>`;
    if (!pid) {
      sysBox.innerHTML = `<span class="fa-dim">${esc(translate("先选择目标进程"))}</span>`;
      return;
    }
    btn.disabled = true;
    try {
      renderInspect(await apiGet(`/api/dlock/inspect?pid=${pid}&limit=16`));
    } catch (e) {
      sysBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });

  /* ================================================================ section 6: hang and crash archive (WER records) */
  const body6 = makeSection("dl-sec-wer", "wer", translate("挂起与崩溃档案"), "", false);
  body6.innerHTML = `
    <div class="dl-cfg">
      <button type="button" class="as-btn dl-wer-btn">${esc(translate("读取事件日志"))}</button>
      <span id="dl-wer-count" class="mono"></span>
      <span class="fa-dim">${esc(translate("Windows 错误报告存档的挂起与崩溃记录"))}</span>
    </div>
    <div id="dl-wer" class="dl-fade"></div>`;
  const werBox = body6.querySelector("#dl-wer");
  const werCount = body6.querySelector("#dl-wer-count");

  const WER_TYPE_BADGE = {
    hang: ["iv-k-port", "挂起"],
    crash: ["iv-warn", "崩溃"],
    report: ["iv-cls", "报告"],
  };

  function renderWer(d) {
    werCount.textContent = `${translate("共 {n} 条", { n: d.total })}${d.capped ? ` · ${translate("已截断")}` : ""}`;
    const rows = (d.items || []).map((it, i) => {
      const [cls, label] = WER_TYPE_BADGE[it.type] || ["iv-cls", it.type];
      const tip = Object.entries(it.detail || {})
        .map(([k, v]) => `${k} = ${v}`).join("\n");
      return `
      <tr class="mono row-in" style="animation-delay: ${Math.min(i, 16) * 20}ms"
          title="${esc(tip)}">
        <td><span data-inspect="t:${esc(it.ts)}">${esc(it.ts.slice(0, 19).replace("T", " "))}</span></td>
        <td><span class="iv-kbadge ${cls}">${esc(translate(label))}</span></td>
        <td>${esc(it.app || "—")}</td>
        <td>${it.code ? `<span data-inspect="n:${esc(parseInt(it.code, 16) || 0)}">${esc(it.code)}</span>` : "—"}</td>
        <td>${esc(it.module || "—")}</td>
        <td class="dl-wer-path">${esc(it.path || "—")}</td>
      </tr>`;
    }).join("");
    werBox.innerHTML = rows ? `
      <table class="proc-table mono dl-wer-table">
        <thead><tr>
          <th>${esc(translate("时间"))}</th><th>${esc(translate("类型"))}</th>
          <th>${esc(translate("进程"))}</th><th>${esc(translate("异常代码"))}</th>
          <th>${esc(translate("模块"))}</th><th>${esc(translate("路径"))}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>`
      : `<div class="fa-dim">${esc(translate("无挂起或崩溃记录"))}</div>`;
  }

  body6.querySelector(".dl-wer-btn").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    werBox.innerHTML = `<ui-spinner></ui-spinner>`;
    try {
      renderWer(await apiGet("/api/dlock/wer?limit=200"));
    } catch (e) {
      werBox.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
    } finally {
      btn.disabled = false;
    }
  });

  /* restore session state on mount */
  try {
    const st = await apiGet("/api/dlock/state");
    if (st.active) {
      sel.scene = st.scene || sel.scene;
      sel.order = st.order || sel.order;
      body1.querySelectorAll(".dl-scene").forEach((b) => b.classList.toggle("active", b.dataset.scene === sel.scene));
      body1.querySelectorAll(".dl-order").forEach((b) => b.classList.toggle("active", b.dataset.order === sel.order));
      refreshObs();
      if (st.scene === "strategy" || st.scene === "rw") {
        if (st.scene === "strategy") {
          pol.policy = st.extra?.policy || pol.policy;
          body3.querySelectorAll(".dl-pol").forEach((b) => b.classList.toggle("active", b.dataset.policy === pol.policy));
        } else if (st.extra?.readers) {
          rw.readers = st.extra.readers;
          const r = body4.querySelector(".dl-readers");
          r.value = rw.readers;
          body4.querySelector(".dl-readers-val").textContent = `${rw.readers}`;
        }
        refreshLive();
        refreshPolicy();
      }
    }
  } catch (_e) { /* honest fallback: page stays in its default state */ }
}
