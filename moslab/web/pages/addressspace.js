/* Address Space：只读的进程虚拟内存检查器。
 *
 * 形态（沿用 shell/win32api 范式）：
 * - 页头：标题 + hint 圆徽标 + taskmgr 式可搜索进程选择器（页头右侧，含刷新/自动刷新）
 * - 汇总：系统宏观独立排布（与进程无关）；进程数据用小表（状态/类型聚合）
 * - 区域表：滚动到底自动懒加载下一页（IntersectionObserver 哨兵），
 *   DOM 行数封顶、及时丢弃最旧页防止从头拉到尾时的累积
 * - 右栏：hex 预览（点击可读区域行）
 * - 只读哲学：全部能力基于 VirtualQueryEx/ReadProcessMemory 只读原语
 *
 * 深链：#/addressspace?pid=1234
 */
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";
import { query } from "../router.js";
import { installInspector, registerAddressLocator } from "../inspector.js";
import { assembleIn } from "../motion.js";
import "../vendor/components/ui-spinner/ui-spinner.js";

const HEX_LEN = 128;
const PAGE = 400;          // 每页区域行数
const MAX_DOM_ROWS = 800;  // 区域表 DOM 行数上限（超出丢弃最旧页）
// 测试可下调上限以触发丢弃路径：window.__asMaxRows
function maxRows() {
  return window.__asMaxRows ?? MAX_DOM_ROWS;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export async function mount(el) {
  const deepPid = Number(query().get("pid") || 0) || null;
  let targetPid = null;
  let targetName = "";
  let autoTimer = null;

  installInspector();
  registerAddressLocator(async (addr) => {
    if (!targetPid) return { found: false };
    return apiGet("/api/addrspace/locate", { pid: targetPid, addr: addr.toString(16) });
  });

  /* ---- 页头骨架（立即上屏，不 await 网络——渐进就绪） ---- */
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("地址空间")}<span class="page-hint" title="${esc(translate("只读检查器：遍历目标进程的虚拟内存区域与模块映射，支持有界内容预览；不包含任何写入能力。点击可读区域行查看内容预览。"))}">?</span></h1>
      <div class="page-head-actions">
        <div class="as-picker" id="as-picker">
          <button type="button" class="as-btn" id="as-pick-btn" title="${translate("目标进程")}">…</button>
          <div class="as-pop" id="as-pop" style="display:none">
            <input type="text" class="filter-input" id="as-search"
                   placeholder="${translate("搜索进程名或 PID")}">
            <div class="as-pop-tools">
              <button type="button" class="as-btn as-sort" data-sort="pid">${translate("按 PID")}</button>
              <button type="button" class="as-btn as-sort" data-sort="name">${translate("按映像名")}</button>
              <button type="button" class="as-btn as-sort" data-sort="desc">${translate("按进程名")}</button>
            </div>
            <div class="as-pop-head">
              <span class="pid">PID</span>
              <span>${translate("进程名")}</span>
              <span>${translate("映像名")}</span>
            </div>
            <div class="as-pop-list" id="as-pop-list"></div>
          </div>
        </div>
        <button id="as-refresh" type="button" class="as-btn" title="${translate("重新加载当前进程的区域数据")}">${translate("刷新")}</button>
        <button id="as-auto" type="button" class="as-btn" title="${translate("每 3 秒自动刷新汇总与区域表")}">${translate("自动刷新")}</button>
      </div>
    </div>
    <div class="as-wrap" style="display:none">
      <section class="as-left">
        <div id="as-summary" class="as-summary"></div>
        <div id="as-regions" class="as-regions"></div>
        <!-- 哨兵由 installSentinel 动态创建并挂进 .as-regions（innerHTML 重写后须挂回），模板不放静态副本 -->
      </section>
      <aside class="as-right">
        <div id="as-hex" class="as-hex"><p class="table-meta">${translate("点击左侧可读区域查看内容预览")}</p></div>
      </aside>
    </div>
    <div id="as-loading" class="as-loading"><ui-spinner></ui-spinner></div>
  `;

  const wrapEl = el.querySelector(".as-wrap");
  const pickBtn = el.querySelector("#as-pick-btn");
  const pop = el.querySelector("#as-pop");
  const search = el.querySelector("#as-search");
  const popList = el.querySelector("#as-pop-list");
  const refreshBtn = el.querySelector("#as-refresh");
  const autoBtn = el.querySelector("#as-auto");
  const summaryEl = el.querySelector("#as-summary");
  const regionsEl = el.querySelector("#as-regions");
  const hexEl = el.querySelector("#as-hex");

  /* ---- taskmgr 式进程选择器（可搜索、三键排序、友好名渐进加载） ---- */
  let procs = null;
  let popOpen = false;
  let sortKey = "name";   // "pid" | "name"（映像名） | "desc"（进程名/FileDescription）

  function sortProcs(items) {
    const arr = [...items];
    // 打不开的进程（access denied / 无名）一律排尾，不占首屏
    const tailKey = (p) => (p.name === "(access denied)" || !p.name ? 1 : 0);
    const byName = (a, b, k) =>
      (a[k] || "").localeCompare(b[k] || "", undefined, { sensitivity: "base" });
    if (sortKey === "pid") {
      arr.sort((a, b) => tailKey(a) - tailKey(b) || a.pid - b.pid);
    } else if (sortKey === "desc") {
      // 无进程名的排后面，同名再看映像名
      arr.sort((a, b) => tailKey(a) - tailKey(b) || (!a.desc) - (!b.desc)
        || byName(a, b, "desc") || byName(a, b, "name") || a.pid - b.pid);
    } else {
      arr.sort((a, b) => tailKey(a) - tailKey(b) || byName(a, b, "name") || a.pid - b.pid);
    }
    return arr;
  }

  function pickLabel() {
    return targetPid === null ? "…" : `${targetPid} · ${targetName || "…"}`;
  }

  function renderPickerBtn() {
    pickBtn.textContent = pickLabel();
  }

  function renderPopList(filter) {
    if (!procs) return;
    const q = (filter || "").trim().toLowerCase();
    let items = sortProcs(procs.items);
    if (q) {
      // 匹配 PID / 映像名 / 进程名（友好名）
      items = items.filter((p) =>
        String(p.pid).includes(q)
        || p.name.toLowerCase().includes(q)
        || (p.desc || "").toLowerCase().includes(q));
    }
    const rows = items.slice(0, 300).map((p) => `
      <div class="as-pop-item${p.pid === targetPid ? " sel" : ""}" data-pid="${p.pid}" data-name="${esc(p.name)}">
        <span class="pid">${p.pid}</span><span class="nm" title="${esc(p.desc || p.name)}">${esc(p.desc || p.name)}</span><span class="img" title="${esc(p.name)}">${esc(p.name)}</span>
      </div>`).join("");
    let tail = "";
    if (items.length > 300) {
      tail += `<div class="as-pop-more">${translate("还有 {n} 项，继续输入缩小范围", { n: items.length - 300 })}</div>`;
    } else if (!items.length) {
      tail += `<div class="as-pop-more">${translate("无匹配进程")}</div>`;
    }
    if (items.length && !procs.descReady) {
      tail += `<div class="as-pop-more">${translate("进程名后台加载中…")}</div>`;
    }
    popList.innerHTML = rows + tail;
    popList.querySelectorAll(".as-pop-item").forEach((d) => {
      d.addEventListener("click", () => {
        selectTarget(Number(d.dataset.pid), d.dataset.name);
        closePop();
      });
    });
  }

  function renderSortBtns() {
    pop.querySelectorAll(".as-sort").forEach((b) =>
      b.classList.toggle("on", b.dataset.sort === sortKey));
  }
  pop.querySelectorAll(".as-sort").forEach((b) => {
    b.addEventListener("click", () => {
      sortKey = b.dataset.sort;
      renderSortBtns();
      renderPopList(search.value);
    });
  });

  function openPop() {
    popOpen = true;
    pop.style.display = "";
    search.value = "";
    renderSortBtns();
    renderPopList("");
    search.focus();
  }
  function closePop() {
    popOpen = false;
    pop.style.display = "none";
  }
  pickBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    popOpen ? closePop() : openPop();
  });
  search.addEventListener("input", () => renderPopList(search.value));
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePop();
  });
  pop.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { if (popOpen) closePop(); });

  function selectTarget(pid, name) {
    targetPid = pid;
    targetName = name || "";
    renderPickerBtn();
    loadAll(true);
  }

  /* ---- 进程列表：后台加载（渐进就绪；友好名 desc_ready 后补拉一次合并） ---- */
  let descTries = 0;

  function applyProcs(r) {
    procs = { items: r.items, self: r.self, descReady: !!r.desc_ready };
  }

  function pollDesc() {
    if (!procs || procs.descReady || descTries >= 4) return;
    descTries += 1;
    setTimeout(() => {
      apiGet("/api/addrspace/processes").then((r) => {
        const had = procs;
        applyProcs(r);
        if (popOpen && !had.descReady) renderPopList(search.value);
        pollDesc();
      }).catch(() => { /* 背景补拉失败不影响主流程 */ });
    }, 2500);
  }

  apiGet("/api/addrspace/processes").then((r) => {
    applyProcs(r);
    const me = r.items.find((p) => p.pid === (targetPid ?? r.self));
    targetPid = targetPid ?? deepPid ?? r.self;
    targetName = me?.name ?? (procs.items.find((p) => p.pid === targetPid)?.name ?? "");
    renderPickerBtn();
    loadAll();
    pollDesc();
  }).catch(() => {
    pickBtn.textContent = translate("进程列表加载失败");
  });

  /* ---- 汇总：系统宏观独立排布；进程数据用小表 ---- */
  function statRow(label, val) {
    return `<tr><td class="k">${esc(label)}</td><td class="v">${esc(val)}</td></tr>`;
  }

  function renderSummary(s, animate = true) {
    const sysHtml = `
      <div class="as-sys">
        <span class="k">${translate("系统内存负载")}</span><span class="v">${s.memory_load}%</span>
        <span class="k">${translate("可用物理内存")}</span><span class="v">${esc(s.avail_phys)} / ${esc(s.total_phys)}</span>
      </div>`;
    const procHtml = `
      <div class="as-target">
        <h3>${esc(s.name)}</h3>
        <span class="as-chip${s.self ? " self" : ""}">${s.self ? translate("本进程") : `PID ${s.pid}`}</span>
      </div>
      <div class="as-mini">
        <table class="as-mini-table">
          <tbody>
            ${statRow(translate("工作集"), s.working_set_mb === null ? "—" : `${s.working_set_mb} MB`)}
            ${statRow(translate("模块"), String(s.modules))}
            ${statRow(translate("区域总数"), String(s.regions_total))}
          </tbody>
        </table>
      </div>
      <div class="as-twin">
        <table class="as-mini-table">
          <thead><tr><th colspan="2">${translate("按状态")}</th></tr></thead>
          <tbody>${Object.entries(s.by_state).map(([k, v]) => statRow(translate("状态 {k}", { k }), v)).join("")}</tbody>
        </table>
        <table class="as-mini-table">
          <thead><tr><th colspan="2">${translate("按类型")}</th></tr></thead>
          <tbody>${Object.entries(s.by_type).map(([k, v]) => statRow(translate("类型 {k}", { k }), v)).join("")}</tbody>
        </table>
      </div>`;
    summaryEl.innerHTML = sysHtml + procHtml;
    if (animate) assembleIn(summaryEl);   // 目标切换/首载：汇总卡逐块差速拼装（自动刷新不重播）
  }

  /* ---- 区域表：滚动哨兵懒加载 + 及时丢弃最旧页 ---- */
  let nextOffset = 0;
  let totalRegions = 0;
  let domRows = 0;
  let trimmed = 0;
  let loadingPage = false;

  function regionRowHtml(row) {
    const modInspect = row.module_base
      ? ` data-inspect="m:${targetPid}:${row.module_base}"` : "";
    const pt = row.protect.replace("+", "");
    return `
      <tr class="${row.readable ? "rd" : "nord"}" data-addr="${row.base}" data-rd="${row.readable ? 1 : 0}">
        <td class="mono" data-inspect="a:${row.base}">${esc(row.base)}</td>
        <td data-inspect="s:${row.size}">${esc(row.size_h)}</td>
        <td><span class="as-tag st-${esc(row.state)}">${esc(row.state)}</span></td>
        <td><span class="as-tag pt-${esc(pt)}">${esc(row.protect)}</span></td>
        <td>${esc(row.type)}</td>
        <td class="mono mod" title="${esc(row.module)}"${modInspect}>${esc(row.module)}</td>
      </tr>`;
  }

  function bindRowEvents(tr) {
    if (tr.dataset.rd !== "1") return;
    tr.addEventListener("click", () => {
      regionsEl.querySelectorAll("tr.sel").forEach((x) => x.classList.remove("sel"));
      tr.classList.add("sel");
      loadHex(tr.dataset.addr);
    });
  }

  function appendRegions(r) {
    let tbody = regionsEl.querySelector("tbody");
    if (!tbody) {
      regionsEl.innerHTML = `
        <table class="as-table">
          <thead><tr>
            <th>${translate("基址")}</th><th>${translate("大小")}</th><th>${translate("状态")}</th>
            <th>${translate("保护")}</th><th>${translate("类型")}</th><th>${translate("映射")}</th>
          </tr></thead>
          <tbody></tbody>
        </table>`;
      tbody = regionsEl.querySelector("tbody");
      regionsEl.appendChild(sentEl);   // innerHTML 重写会抹掉哨兵，必须挂回
    }
    const frag = document.createElement("tbody");
    frag.innerHTML = r.items.map(regionRowHtml).join("");
    if (asmRegions) {   // 首屏/换目标：区域表面板差速飞升（只播一次）
      asmRegions = false;
      assembleIn(regionsEl);
    }
    for (const tr of [...frag.children]) {
      bindRowEvents(tr);
      tbody.appendChild(tr);
      domRows++;
    }
    // 及时丢弃：DOM 行数超上限时移除最旧的行（从头拉到尾不累积）
    if (domRows > maxRows()) {
      const drop = domRows - maxRows();
      for (let i = 0; i < drop; i++) tbody.firstElementChild?.remove();
      domRows -= drop;
      trimmed += drop;
    }
    totalRegions = r.total;
    renderStatus();
  }

  function loadRegionsPage() {
    if (loadingPage) return;
    loadingPage = true;
    const t0 = performance.now();
    apiGet(`/api/addrspace/regions?pid=${targetPid}&offset=${nextOffset}&limit=${PAGE}`).then((r) => {
      window.__asPerf = window.__asPerf || {};
      window.__asPerf.regionsMs = Math.round(performance.now() - t0);
      totalRegions = r.total;
      if (nextOffset >= r.total && nextOffset > 0) {
        renderStatus();   // 已到底
        return;
      }
      nextOffset += r.items.length;
      appendRegions(r);
    }).catch((err) => {
      regionsEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    }).finally(() => { loadingPage = false; });
  }

  function resetRegions() {
    nextOffset = 0;
    totalRegions = 0;
    domRows = 0;
    trimmed = 0;
    regionsEl.innerHTML = "";
    installSentinel();
    loadRegionsPage();
  }

  // 滚动哨兵：必须位于滚动容器（.as-regions）内部，进入视口即加载下一页
  let io = null;
  const sentEl = document.createElement("div");
  sentEl.className = "as-sentinel";
  sentEl.innerHTML = `<span class="table-meta"></span>`;
  const statusEl = sentEl.querySelector(".table-meta");

  function installSentinel() {
    if (io) io.disconnect();
    if (sentEl.isConnected) sentEl.remove();
    regionsEl.appendChild(sentEl);
    io = new IntersectionObserver((entries) => {
      if (entries.some((en) => en.isIntersecting) && el.isConnected
          && targetPid !== null && nextOffset < (totalRegions || Number.MAX_SAFE_INTEGER)) {
        loadRegionsPage();
      }
    }, { rootMargin: "120px" });
    io.observe(sentEl);
  }

  function renderStatus() {
    statusEl.textContent = translate("已显示 {a} / {b} 个已跟踪区域", {
      a: domRows + trimmed, b: totalRegions,
    }) + (trimmed ? ` · ${translate("已丢弃 {n} 行", { n: trimmed })}` : "");
  }

  function renderHex(d) {
    const bytes = d.hex ? d.hex.split(" ").map((x) => parseInt(x, 16)) : [];
    const base = parseInt(d.addr, 16);
    const rows = [];
    for (let i = 0; i < bytes.length; i += 8) {
      const line = bytes.slice(i, i + 8);
      // 每行 8 字节：适配右栏宽度；零字节暗显
      const hexPart = line
        .map((b) => `<span${b === 0 ? ' class="z"' : ""}>${b.toString(16).padStart(2, "0")}</span>`)
        .join(" ");
      // ascii 列逐字符可检视（data-inspect 带真实字节值；不可打印显示占位点）
      const asc = line.map((b) => {
        const ch = b >= 32 && b < 127 ? String.fromCharCode(b) : ".";
        return `<span data-inspect="c:${b}">${esc(ch)}</span>`;
      }).join("");
      const off = (base + i).toString(16).padStart(12, "0");
      rows.push(`<div class="as-hexline"><span class="off" data-inspect="a:0x${off}">${off}</span>  <span class="hx">${hexPart}</span>  <span class="asc">${asc}</span></div>`);
    }
    hexEl.innerHTML = `
      <div class="as-hexhead"><span data-inspect="a:${esc(d.addr)}">${esc(d.addr)}</span> · ${d.len} ${translate("字节")} · ${translate("可打印比 {r}", { r: d.printable_ratio })}</div>
      <div class="as-hexbody">${rows.join("")}</div>`;
  }

  /* ---- 数据加载 ---- */
  let asmRegions = false;      // 区域表首屏拼装标记（appendRegions 消费）
  let hexRevealed = false;     // 预览面板只做一次飞升
  function loadAll(reset = true, animate = true) {
    if (!targetPid) return;
    wrapEl.style.display = "";
    el.querySelector("#as-loading").style.display = "none";
    asmRegions = animate;
    if (animate && !hexRevealed) {
      hexRevealed = true;
      assembleIn(el.querySelector(".as-right"));   // 右栏预览面板整块飞升
    }
    apiGet(`/api/addrspace/summary?pid=${targetPid}`).then((s) => {
      targetName = s.name;
      renderPickerBtn();
      renderSummary(s, animate);
    }).catch((err) => {
      summaryEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
    if (reset) {
      resetRegions();   // 内部已调用 loadRegionsPage
    } else {
      loadRegionsPage();
    }
  }

  function loadHex(addr) {
    hexEl.innerHTML = `<ui-spinner></ui-spinner>`;
    apiGet(`/api/addrspace/hex?pid=${targetPid}&addr=${addr}&length=${HEX_LEN}`).then(renderHex).catch((err) => {
      hexEl.innerHTML = `<div class="error-box"><span class="code">${esc(err.code ?? "error")}</span> — ${esc(err.message ?? err)}</div>`;
    });
  }

  refreshBtn.addEventListener("click", () => loadAll(true));

  autoBtn.addEventListener("click", () => {
    const on = autoBtn.classList.toggle("on");
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    if (on) {
      autoTimer = setInterval(() => {
        // 页面已被 router 换掉时自清理（无 unmount 钩子的兜底）
        if (!el.isConnected) { clearInterval(autoTimer); autoTimer = null; return; }
        loadAll(true, false);   // 自动刷新静默换数据，不重播入场
      }, 3000);
    }
  });

  // 深链直接带 pid：不等进程列表，先按 pid 拉数据（渐进就绪）
  if (deepPid) {
    targetPid = deepPid;
    loadAll();
  }
}
