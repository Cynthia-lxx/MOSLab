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

  function renderConditions(book) {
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
    const sceneLabel = translate((SCENES.find((s) => s.key === st.scene) || {}).label || st.scene);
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
      ${renderConditions(d.book || {})}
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

  /* restore session state on mount */
  try {
    const st = await apiGet("/api/dlock/state");
    if (st.active) {
      sel.scene = st.scene || sel.scene;
      sel.order = st.order || sel.order;
      body1.querySelectorAll(".dl-scene").forEach((b) => b.classList.toggle("active", b.dataset.scene === sel.scene));
      body1.querySelectorAll(".dl-order").forEach((b) => b.classList.toggle("active", b.dataset.order === sel.order));
      refreshObs();
    }
  } catch (_e) { /* honest fallback: page stays in its default state */ }
}
