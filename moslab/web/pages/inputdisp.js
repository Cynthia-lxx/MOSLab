/* inputdisp — input & display lab (MOS 5.6 + 5.7, live).
 *
 * The page is one module with four independent zones (own render function,
 * own id prefix, own CSS segment), so it can be split into separate pages
 * later without touching the probes:
 * - Raw input stream: a backend message-pump thread feeds WM_INPUT into a
 *   ring buffer; the page polls ?since= like the fs watch stream, with kind
 *   filters, pause/clear and an events-per-second sparkline. Start/stop is
 *   explicit; the session keeps recording while you navigate away. The
 *   injection row sends SendInput events (1 px cursor nudge + mirror, inert
 *   F15 press/release) that surface in the stream like physical ones.
 * - HID devices: the raw input device list (mouse/keyboard/HID details),
 *   keyboard layouts and the system mouse-button count.
 * - Monitor topology: coords / primary flag / effective DPI per monitor, the
 *   mode list (resolution x refresh) and the EDID block from the registry.
 * - Thin client: SM_REMOTESESSION + the WTS session list (5.7, one card).
 */
import { apiGet, apiPost } from "../api.js";
import { t as translate } from "../i18n.js";

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

const errKindText = {
  raw_window_failed: "原始输入窗口线程启动失败",
  hid_enum_failed: "输入设备枚举失败",
  monitor_enum_failed: "监视器枚举失败",
};

function errText(e) {
  return translate(errKindText[e?.code] || e?.message || String(e));
}

const RAW_KIND_LABELS = {
  mouse_move: "移动", mouse_button: "按钮", wheel: "滚轮", key: "按键",
};
const RAW_BUTTON_NAMES = {
  left_down: "左键按下", left_up: "左键抬起",
  right_down: "右键按下", right_up: "右键抬起",
  middle_down: "中键按下", middle_up: "中键抬起",
};
const RAW_KEY_MSGS = {
  key_down: "按下", key_up: "抬起", sys_key_down: "系统按下", sys_key_up: "系统抬起",
};

function rawRow(ev) {
  let detail = "";
  if (ev.kind === "mouse_move") {
    const sign = (n) => (n >= 0 ? `+${n}` : String(n));
    detail = `dx ${sign(ev.dx)} · dy ${sign(ev.dy)}`;
  } else if (ev.kind === "mouse_button") {
    detail = ev.buttons.map((b) => translate(RAW_BUTTON_NAMES[b] || b)).join(" · ");
  } else if (ev.kind === "wheel") {
    detail = `${ev.horizontal ? translate("横向") : translate("纵向")} ${ev.delta > 0 ? "+" : ""}${ev.delta}`;
  } else if (ev.kind === "key") {
    detail = `${ev.vkey} · ${translate(RAW_KEY_MSGS[ev.msg] || ev.msg)} · make ${ev.make}`;
  }
  return `<span class="id-raw-badges">` +
    (ev.inj ? `<span class="id-raw-badge id-inj-badge">${translate("注入")}</span>` : "") +
    `<span class="id-raw-badge id-k-${ev.kind}">${translate(RAW_KIND_LABELS[ev.kind] || ev.kind)}</span>` +
    `</span><span class="id-raw-detail mono">${esc(detail)}</span>`;
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("输入与显示")}<span class="page-hint" title="${esc(translate("事件流由系统原始输入驱动，开始监视后记录不随页面切换中断；HID 与监视器数据来自系统枚举，均为只读。"))}">?</span></h1>
      <p>${translate("原始输入事件流、HID 设备、监视器拓扑与远程会话的实况。")}</p>
    </div>
    <div class="id-wrap">
      <div id="id-cards"></div>
    </div>`;

  const cards = el.querySelector("#id-cards");

  /* ---- shared smart accordion (fatsim sm/lg rules) ---- */
  const sections = {};

  function registerSection(sec) {
    sections[sec.id] = sec;
    sec.querySelector(".sync-sec-head[data-sec]").addEventListener("click", () => {
      const wasOpen = sec.classList.contains("open");
      if (!wasOpen) {
        for (const s of Object.values(sections)) {
          if (s === sec) continue;
          if (sec.dataset.size === "lg" || s.dataset.size === "lg") s.classList.remove("open");
        }
      }
      sec.classList.toggle("open", !wasOpen);
      applyAccordion();
    });
  }

  function applyAccordion() {
    el.querySelector(".ft-collapse-bar")?.remove();
    for (const s of Object.values(sections)) s.style.display = "";
    const anyLgOpen = Object.values(sections).some((s) => s.dataset.size === "lg" && s.classList.contains("open"));
    if (!anyLgOpen) return;
    const closed = Object.values(sections).filter((s) => !s.classList.contains("open"));
    for (const s of closed) s.style.display = "none";
    const bar = document.createElement("div");
    bar.className = "ft-collapse-bar";
    bar.innerHTML = `<span class="ft-cb-label">${esc(translate("收起分区"))}</span>` +
      closed.map((s) => `<button type="button" data-open="${s.id}">${esc(s.querySelector("h2").textContent)}</button>`).join("");
    bar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-open]");
      if (!b) return;
      for (const s of Object.values(sections)) s.classList.remove("open");
      sections[b.dataset.open].classList.add("open");
      applyAccordion();
    });
    el.querySelector(".id-wrap").appendChild(bar);
  }

  /* ================================================================= raw input zone */
  function renderRaw() {
    const sec = document.createElement("section");
    sec.className = "sync-sec open";
    sec.dataset.size = "lg";
    sec.id = "id-sec-raw";
    sec.dataset.sec = "raw";
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="raw">
        <span class="sync-chevron"></span>
        <h2>${translate("原始输入流")}</h2>
        <span class="sync-sec-hint">${translate("系统级鼠标与键盘事件")}</span>
        <span class="sync-scan-meta mono" id="idr-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div class="id-controls">
          <button id="idr-toggle" type="button" class="as-btn" data-tip="${esc(translate("起停事件记录，会话在页面切换后继续记录"))}">${translate("开始监视")}</button>
          <button id="idr-pause" type="button" class="as-btn" data-tip="${esc(translate("暂停拉取，恢复后从停下的位置补齐"))}" disabled>${translate("暂停")}</button>
          <button id="idr-clear" type="button" class="as-btn" data-tip="${esc(translate("清空当前显示的事件列表，会话统计不变"))}">${translate("清空")}</button>
          <div class="fw-filters" id="idr-filters">
            <button type="button" class="fw-fchip on" data-f="all">${translate("全部")}</button>
            ${["mouse_move", "mouse_button", "wheel", "key"].map((k) =>
              `<button type="button" class="fw-fchip" data-f="${k}">${translate(RAW_KIND_LABELS[k])}</button>`).join("")}
          </div>
          <span id="idr-err" class="vmp-err"></span>
        </div>
        <div class="id-inject">
          <span class="k" data-tip="${esc(translate("合成事件与物理输入走同一条原始输入管道，监视中作为普通事件出现"))}">${translate("注入")}</span>
          <button id="idr-inj-move" type="button" class="as-btn" data-tip="${esc(translate("合成一次 1 px 位移与其镜像，光标停在原位"))}">${translate("光标 1 px 回弹")}</button>
          <button id="idr-inj-key" type="button" class="as-btn" data-tip="${esc(translate("合成 F15 键的按下与抬起"))}">${translate("F15 按下抬起")}</button>
          <span id="idr-inj-msg" class="fa-dim"></span>
        </div>
        <div id="idr-empty" class="panel placeholder-panel">
          <span>${translate("选定开始监视后，鼠标与键盘的原始事件会逐条出现在这里。")}</span>
        </div>
        <div id="idr-cards2" style="display:none">
          <div class="wlb-spark-row">
            <span class="k">${translate("事件速率")}</span>
            <div class="pr-curve-wrap">
              <svg class="pr-curve" viewBox="0 0 600 120" preserveAspectRatio="none">
                <line x1="0" y1="10" x2="600" y2="10" class="pr-grid"></line>
                <line x1="0" y1="62.5" x2="600" y2="62.5" class="pr-grid"></line>
                <line x1="0" y1="115" x2="600" y2="115" class="pr-grid"></line>
                <path class="pr-area c0" d="" pathLength="1"></path>
                <path class="pr-line c0" d="" pathLength="1"></path>
              </svg>
              <span class="pr-axis" style="top: 8.3%" data-ax="hi"></span>
              <span class="pr-axis" style="top: 52.1%" data-ax="mid"></span>
              <span class="pr-axis" style="top: 95.8%">0</span>
            </div>
          </div>
          <div id="idr-events" class="id-events"></div>
        </div>
      </div></div>`;
    cards.appendChild(sec);
    registerSection(sec);

    const $ = (id) => sec.querySelector("#" + id);
    const toggleBtn = $("idr-toggle");
    const pauseBtn = $("idr-pause");
    const errEl = $("idr-err");
    const eventsEl = $("idr-events");
    const metaEl = $("idr-meta");
    const linePath = sec.querySelector(".pr-line");
    const areaPath = sec.querySelector(".pr-area");
    const axHi = sec.querySelector('[data-ax="hi"]');
    const axMid = sec.querySelector('[data-ax="mid"]');

    const ROWS_MAX = 300;
    const SPARK_N = 60;
    const POLL_MS = 800;
    let running = false;
    let paused = false;
    let lastSeq = 0;
    let filter = "all";
    let pollTimer = null;
    let pollBusy = false;
    const rows = [];
    const rates = new Map();
    const matchers = [];

    function armMatcher(kind, pred) {
      matchers.push({ kind, pred, expire: Date.now() + 2500 });
    }

    function visibleRows() {
      return rows.filter((ev) => filter === "all" || ev.kind === filter);
    }

    function eventRow(ev, delayIdx) {
      const div = document.createElement("div");
      div.className = "id-raw-ev row-in" + (ev.inj ? " id-inj" : "");
      div.style.animationDelay = `${Math.min(delayIdx, 16) * 20}ms`;
      div.dataset.seq = ev.seq;
      div.innerHTML = `<span class="id-raw-ts mono">${esc(ev.ts.length > 8 ? ev.ts.slice(11, 19) : ev.ts)}</span>` + rawRow(ev);
      if (ev.inj) {
        setTimeout(() => div.classList.remove("id-inj"), 1800);
      }
      return div;
    }

    function statsLine() {
      const parts = [`${translate("共 {n} 条", { n: visibleRows().length })}`];
      if (running && !paused) parts.push(translate("监视中"));
      if (paused) parts.push(translate("已暂停"));
      if (filter !== "all") parts.push(translate(RAW_KIND_LABELS[filter]));
      metaEl.textContent = parts.join(" · ");
    }

    function renderEvents() {
      eventsEl.replaceChildren(...visibleRows().slice(-ROWS_MAX).reverse().map((ev, i) => eventRow(ev, i)));
      statsLine();
    }

    function drawSpark() {
      const now = Math.floor(Date.now() / 1000);
      const vals = [];
      for (let i = SPARK_N - 1; i >= 0; i--) vals.push(rates.get(now - i) || 0);
      const sorted = [...vals].sort((a, b) => a - b);
      const q = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.93))];
      const max = Math.max(4, q * 1.25);
      const yOf = (v) => 115 - (Math.min(v, max) / max) * 105;
      const step = 600 / (SPARK_N - 1);
      const pts = vals.map((v, i) => [i * step, yOf(v)]);
      const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
      linePath.setAttribute("d", d);
      areaPath.setAttribute("d", `${d} L600 115 L0 115 Z`);
      axHi.textContent = String(Math.round(max));
      axMid.textContent = String(Math.round(max / 2));
    }

    function ingest(fresh) {
      for (const ev of fresh) {
        const sec_ = Math.floor(new Date(ev.ts).getTime() / 1000);
        rates.set(sec_, (rates.get(sec_) || 0) + 1);
      }
      const cutoff = Math.floor(Date.now() / 1000) - SPARK_N - 5;
      for (const k of rates.keys()) if (k < cutoff) rates.delete(k);
      const now = Date.now();
      for (let i = matchers.length - 1; i >= 0; i--) {
        if (matchers[i].expire < now) matchers.splice(i, 1);
      }
      for (const ev of fresh) {
        for (let i = 0; i < matchers.length; i++) {
          const m = matchers[i];
          if (m.kind === ev.kind && m.pred(ev)) {
            ev.inj = true;
            matchers.splice(i, 1);
            break;
          }
        }
      }
      rows.push(...fresh);
      while (rows.length > ROWS_MAX * 2) rows.shift();
      const add = fresh.filter((ev) => filter === "all" || ev.kind === filter);
      const atTop = eventsEl.scrollTop <= 1;
      const prevH = eventsEl.scrollHeight;
      for (const node of [...eventsEl.children].slice(ROWS_MAX - add.length)) node.remove();
      add.slice().reverse().forEach((ev, i) => eventsEl.prepend(eventRow(ev, i)));
      if (!atTop && add.length) eventsEl.scrollTop += eventsEl.scrollHeight - prevH;
      statsLine();
    }

    async function poll() {
      if (!running || paused || pollBusy) return;
      if (!el.isConnected) {
        clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      pollBusy = true;
      try {
        const r = await apiGet("/api/inputdisp/rawinput/events", { since: lastSeq, limit: 500 });
        lastSeq = r.last_seq;
        ingest(r.events);
        drawSpark();
      } catch { /* transient pull errors stay silent */ }
      finally { pollBusy = false; }
    }

    function startPolling() {
      if (pollTimer === null) {
        pollTimer = setInterval(poll, POLL_MS);
        poll();
      }
    }

    function setRunning(on) {
      running = on;
      $("idr-empty").style.display = on ? "none" : "";
      $("idr-cards2").style.display = on ? "" : "none";
      toggleBtn.textContent = on ? translate("停止监视") : translate("开始监视");
      pauseBtn.disabled = !on;
      if (on) {
        applyAccordion();
        startPolling();
      } else {
        clearInterval(pollTimer);
        pollTimer = null;
        paused = false;
        pauseBtn.textContent = translate("暂停");
        pauseBtn.classList.remove("paused");
        statsLine();
      }
    }

    toggleBtn.addEventListener("click", async () => {
      errEl.textContent = "";
      toggleBtn.disabled = true;
      try {
        if (running) {
          await apiPost("/api/inputdisp/rawinput/stop", {});
          setRunning(false);
        } else {
          rows.length = 0;
          eventsEl.replaceChildren();
          rates.clear();
          await apiPost("/api/inputdisp/rawinput/start", {});
          lastSeq = 0;
          setRunning(true);
          renderEvents();
        }
      } catch (e) {
        errEl.textContent = errText(e);
      } finally {
        toggleBtn.disabled = false;
      }
    });

    pauseBtn.addEventListener("click", () => {
      paused = !paused;
      pauseBtn.textContent = paused ? translate("继续") : translate("暂停");
      pauseBtn.classList.toggle("paused", paused);
      statsLine();
      if (!paused) poll();
    });

    $("idr-clear").addEventListener("click", () => {
      rows.length = 0;
      renderEvents();
    });

    $("idr-filters").addEventListener("click", (e) => {
      const chip = e.target.closest(".fw-fchip");
      if (!chip) return;
      filter = chip.dataset.f;
      sec.querySelectorAll("#idr-filters .fw-fchip").forEach((c) => c.classList.toggle("on", c === chip));
      renderEvents();
    });

    const injMsg = $("idr-inj-msg");
    const injMove = $("idr-inj-move");
    const injKey = $("idr-inj-key");
    async function doInject(btn, url, expected) {
      injMsg.classList.remove("vmp-err");
      injMsg.textContent = "";
      btn.disabled = true;
      try {
        const r = await apiPost(url, {});
        expected.forEach(([kind, pred]) => armMatcher(kind, pred));
        injMsg.textContent = translate("已注入 {n} 条", { n: r.injected }) +
          (running ? "" : ` · ${translate("开启监视后可对照事件流")}`);
      } catch (e) {
        injMsg.textContent = errText(e);
        injMsg.classList.add("vmp-err");
      } finally {
        btn.disabled = false;
      }
    }
    injMove.addEventListener("click", () => doInject(injMove, "/api/inputdisp/inject/move", [
      ["mouse_move", (ev) => ev.dx === 1 && ev.dy === 0],
      ["mouse_move", (ev) => ev.dx === -1 && ev.dy === 0],
    ]));
    injKey.addEventListener("click", () => doInject(injKey, "/api/inputdisp/inject/key", [
      ["key", (ev) => ev.vkey === "0x7E" && ev.msg === "key_down"],
      ["key", (ev) => ev.vkey === "0x7E" && ev.msg === "key_up"],
    ]));

    /* resume a session started earlier (navigation round-trip) */
    (async () => {
      try {
        const snap = await apiGet("/api/inputdisp/rawinput/state");
        if (snap.running) {
          const r0 = await apiGet("/api/inputdisp/rawinput/events", { since: 0, limit: 500 });
          rows.push(...r0.events.slice(-ROWS_MAX));
          lastSeq = r0.last_seq;
          setRunning(true);
          renderEvents();
          drawSpark();
        }
      } catch { /* server unavailable; the user starts manually */ }
    })();
  }

  /* ================================================================= HID zone */
  function renderHid() {
    const sec = document.createElement("section");
    sec.className = "sync-sec";
    sec.dataset.size = "lg";
    sec.id = "id-sec-hid";
    sec.dataset.sec = "hid";
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="hid">
        <span class="sync-chevron"></span>
        <h2>${translate("HID 设备")}</h2>
        <span class="sync-sec-hint">${translate("原始输入设备清单与键盘布局")}</span>
        <span class="sync-scan-meta mono" id="idh-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div id="idh-table" class="iv-table"></div>
        <div id="idh-kv" class="fa-kv"></div>
      </div></div>`;
    cards.appendChild(sec);
    registerSection(sec);

    const table = sec.querySelector("#idh-table");
    const kv = sec.querySelector("#idh-kv");
    const meta = sec.querySelector("#idh-meta");
    const TYPE_LABELS = { mouse: "鼠标", keyboard: "键盘", hid: "HID" };
    const TYPE_CLS = { mouse: "iv-k-irq", keyboard: "iv-k-mem", hid: "iv-k-port" };

    function render(r) {
      meta.textContent = `${translate("共 {n} 条", { n: r.devices.length })} · ${r.ts}`;
      const rowsHtml = r.devices.map((d) => {
        let detail = "";
        if (d.type === "mouse") detail = `${translate("按键")} ${d.buttons ?? "—"} · ${d.sample_hz ?? "—"} Hz${d.hwheel ? ` · ${translate("横向滚轮")}` : ""}`;
        else if (d.type === "keyboard") detail = `${translate("总键数")} ${d.keys_total ?? "—"} · ${translate("指示灯")} ${d.indicators ?? "—"}`;
        else if (d.type === "hid") detail = `VID ${d.vid ?? "—"} · PID ${d.pid ?? "—"} · usage ${d.usage ?? "—"}`;
        return `<div class="fa-tr cols4 id-hid mono" title="${esc(d.name || "")}">
          <span class="id-hid-type"><span class="iv-kbadge ${TYPE_CLS[d.type] || "iv-cls"}">${translate(TYPE_LABELS[d.type] || d.type)}</span></span>
          <span class="id-hid-name" title="${esc(d.name || "")}">${esc(d.name || "—")}</span>
          <span class="id-dim">${detail}</span>
          <span class="id-dim"></span>
        </div>`;
      }).join("");
      table.innerHTML =
        `<div class="fa-thead cols4 id-hid mono"><span>${translate("类型")}</span><span>${translate("设备")}</span><span>${translate("参数")}</span><span></span></div>`
        + rowsHtml;
      kv.innerHTML = [
        [translate("鼠标键数"), String(r.mouse_buttons)],
        [translate("活动布局"), r.active_layout],
        [translate("键盘布局"), r.layouts.map((l) => l.name).join(" · ") || "—"],
      ].map(([k, v]) => `<div class="fa-kv-row"><span class="k">${esc(k)}</span><span class="v mono" title="${esc(v)}">${esc(v)}</span></div>`).join("");
    }

    (async () => {
      table.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/inputdisp/hid"));
      } catch (e) {
        table.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  /* ================================================================= monitor zone */
  function renderMonitors() {
    const sec = document.createElement("section");
    sec.className = "sync-sec";
    sec.dataset.size = "lg";
    sec.id = "id-sec-mon";
    sec.dataset.sec = "mon";
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="mon">
        <span class="sync-chevron"></span>
        <h2>${translate("监视器")}</h2>
        <span class="sync-sec-hint">${translate("拓扑、模式与 EDID")}</span>
        <span class="sync-scan-meta mono" id="idm-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div id="idm-out"></div>
      </div></div>`;
    cards.appendChild(sec);
    registerSection(sec);

    const out = sec.querySelector("#idm-out");
    const meta = sec.querySelector("#idm-meta");

    function render(r) {
      meta.textContent = `${translate("{n} 台", { n: r.count })} · ${r.ts}`;
      out.innerHTML = r.items.map((mon) => {
        const cur = mon.current ? `${mon.current.w} × ${mon.current.h} · ${mon.current.hz} Hz · ${mon.current.bpp} bpp` : "—";
        const dpi = mon.dpi_x ? `${mon.dpi_x} × ${mon.dpi_y}` : "—";
        const edid = mon.edid
          ? `${mon.edid.vendor} · ${translate("产品")} ${mon.edid.product} · ${translate("序列号")} ${mon.edid.serial32}` +
            (mon.edid.week && mon.edid.year ? ` · ${translate("生产")} ${mon.edid.year}-${String(mon.edid.week).padStart(2, "0")}` : "")
          : "—";
        const modes = (mon.modes || []).slice(0, 24).map((m) =>
          `<span class="id-mode mono">${m.w} × ${m.h} · ${m.hz} Hz</span>`).join("");
        return `<div class="id-mon-block">
          <div class="id-mon-head">
            <span class="id-mon-name mono">${esc(mon.device)}</span>
            ${mon.primary ? `<span class="iv-kbadge iv-k-irq">${translate("主屏")}</span>` : ""}
            <span class="id-dim">${esc(mon.adapter || "")}</span>
            <span class="id-dim">${translate("位置")} ${mon.left}, ${mon.top}</span>
          </div>
          <div class="fa-kv">
            <div class="fa-kv-row"><span class="k">${translate("当前分辨率")}</span><span class="v mono">${esc(cur)}</span></div>
            <div class="fa-kv-row"><span class="k">${translate("有效 DPI")}</span><span class="v mono">${esc(dpi)}</span></div>
            <div class="fa-kv-row"><span class="k">${translate("EDID")}</span><span class="v mono">${esc(edid)}</span></div>
          </div>
          <div class="id-modes">${modes}</div>
        </div>`;
      }).join("");
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/inputdisp/monitors"));
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  /* ================================================================= RDP zone */
  function renderRdp() {
    const sec = document.createElement("section");
    sec.className = "sync-sec";
    sec.dataset.size = "sm";
    sec.id = "id-sec-rdp";
    sec.dataset.sec = "rdp";
    sec.innerHTML = `
      <div class="sync-sec-head" data-sec="rdp">
        <span class="sync-chevron"></span>
        <h2>${translate("远程会话")}</h2>
        <span class="sync-sec-hint">${translate("本机远程登录与会话列表")}</span>
        <span class="sync-scan-meta mono" id="idq-meta"></span>
      </div>
      <div class="sync-sec-body"><div class="sync-sec-inner">
        <div id="idq-out"></div>
      </div></div>`;
    cards.appendChild(sec);
    registerSection(sec);

    const out = sec.querySelector("#idq-out");
    const meta = sec.querySelector("#idq-meta");
    const STATE_LABELS = {
      active: "活动", connected: "已连接", connect_query: "连接中", shadow: "阴影",
      disconnected: "已断开", idle: "空闲", listening: "监听", reset: "重置", down: "宕机", init: "初始化",
    };

    function render(r) {
      meta.textContent = r.ts;
      const remoteBadge = r.remote
        ? `<span class="iv-kbadge iv-k-port">${translate("远程会话")}</span>`
        : `<span class="iv-kbadge iv-cls">${translate("本机会话")}</span>`;
      const rows = r.sessions.map((s) => `
        <div class="fa-tr cols5 id-rdp mono">
          <span>${s.id}</span>
          <span>${esc(s.station || "—")}</span>
          <span class="id-dim">${translate(STATE_LABELS[s.state] || s.state)}</span>
          <span>${esc(s.user ? (s.domain ? `${s.domain}\\${s.user}` : s.user) : "—")}</span>
          <span class="id-dim">${esc(s.client || "")}</span>
        </div>`).join("");
      out.innerHTML = `<div class="id-remote-badge">${remoteBadge}</div>
        <div class="fa-thead cols5 id-rdp mono"><span>ID</span><span>${translate("会话")}</span><span>${translate("状态")}</span><span>${translate("用户")}</span><span>${translate("客户端")}</span></div>`
        + rows;
    }

    (async () => {
      out.innerHTML = `<span class="fa-dim">…</span>`;
      try {
        render(await apiGet("/api/inputdisp/rdp"));
      } catch (e) {
        out.innerHTML = `<span class="fa-dim">${esc(errText(e))}</span>`;
      }
    })();
  }

  renderRaw();
  renderHid();
  renderMonitors();
  renderRdp();
  applyAccordion();
}
