/* 系统调用 — 三视图：调用台（白名单 Nt* 与 Win32 实调）/ ntdll 导出普查 / 三层对照表。
 *
 * 调用台参考 NTLab 试验台的形态：左侧目录（按类别分组），右侧参数表单 + 结果渲染；
 * 只读白名单在本进程执行，NTSTATUS 逐位渲染。
 */

import { apiGet, apiPost } from "../api.js";
import { t } from "../i18n.js";
import { swapContent, assembleIn } from "../motion.js";

function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;   // 重置动画
  el.classList.add("sc-appear");
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;",
  }[c]));
}

const CATEGORY_LABELS = () => ({
  process: t("进程"), memory: t("内存"), file: t("文件"),
  system: t("系统"), misc: t("杂项"),
});
const CAT_ICON = { nt: "Nt*", zw: "Zw*", win32k: "NtUser/Gdi", rtl: "Rtl*", ldr: "Ldr*", other: null };

/* UNIX → Win32 → Native API 对照 */
const MAPPING = [
  ["fork()", "—", "NtCreateUserProcess"],
  ["waitpid()", "WaitForSingleObject / GetExitCodeProcess", "NtWaitForSingleObject"],
  ["execve()", "CreateProcess", "NtCreateUserProcess"],
  ["exit(status)", "ExitProcess", "NtTerminateProcess"],
  ["open(file, how, ...)", "CreateFile", "NtCreateFile"],
  ["close(fd)", "CloseHandle", "NtClose"],
  ["read(fd, buffer, nbytes)", "ReadFile", "NtReadFile"],
  ["write(fd, buffer, nbytes)", "WriteFile", "NtWriteFile"],
  ["lseek(fd, offset, whence)", "SetFilePointer", "NtQueryInformationFile / NtSetInformationFile"],
  ["stat(name, &buf)", "GetFileAttributesEx", "NtQueryInformationFile"],
  ["mkdir(name, mode)", "CreateDirectory", "NtCreateFile"],
  ["rmdir(name)", "RemoveDirectory", "NtDeleteFile"],
  ["link(name1, name2)", "CreateHardLink", "NtSetInformationFile(FileLinkInformation)"],
  ["unlink(name)", "DeleteFile", "NtDeleteFile"],
  ["mount(special, name, flag)", "—", "NtFsControlFile"],
  ["umount(special)", "—", "—"],
  ["chdir(dirname)", "SetCurrentDirectory", "NtSetInformationFile(FileDirectoryInformation)"],
  ["chmod(name, mode)", "SetFileAttributes", "NtSetInformationFile"],
  ["kill(pid, signal)", "TerminateProcess", "NtTerminateProcess"],
  ["time(&seconds)", "GetSystemTime", "NtQuerySystemTime"],
];

let activeTab = "invoke";
let catalog = null;
let selected = null;
let censusCache = null;
let censusCategory = "";
let censusSearch = "";
let searchTimer = null;

async function renderInvoke(root, fresh = false) {
  if (!catalog) catalog = await apiGet("/api/syscalls/catalog");
  const labels = CATEGORY_LABELS();
  const groups = new Map();
  for (const item of catalog.items) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }

  root.innerHTML = `
    <div class="sc-cols">
      <div class="sc-list" id="sc-list" title="${esc(t("以下调用在服务器进程内执行"))}">
        ${[...groups.entries()].map(([cat, items]) => `
          <div class="sc-cat">
            <div class="sc-cat-h">${esc(labels[cat] || cat)}</div>
            ${items.map((c) => `
              <button type="button" class="sc-item ${selected?.name === c.name ? "active" : ""}" data-name="${esc(c.name)}">
                <span class="lyr ${c.layer === "nt" ? "l-nt" : "l-w32"}">${c.layer === "nt" ? "NT" : "W32"}</span>
                <span class="nm">${esc(c.name)}</span>
              </button>`).join("")}
          </div>`).join("")}
      </div>
      <div class="sc-detail" id="sc-detail"></div>
    </div>`;

  root.querySelectorAll(".sc-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      selected = catalog.items.find((c) => c.name === btn.dataset.name);
      root.querySelectorAll(".sc-item").forEach((b) => b.classList.toggle("active", b === btn));
      renderDetail(root.querySelector("#sc-detail"));
    });
  });

  renderDetail(root.querySelector("#sc-detail"));
  if (fresh) assembleIn(root, ":scope > * > *");   // 仅页面挂载：列表列 + 详情列差速飞升
}

function renderDetail(el) {
  if (!selected) {
    el.innerHTML = `<div class="sc-empty">${t("从左侧选择一个调用。")}</div>`;
    appear(el);
    return;
  }
  const c = selected;
  el.innerHTML = `
    <div class="sc-head">
      <h3 class="mono">${esc(c.name)}</h3>
      <span class="lyr ${c.layer === "nt" ? "l-nt" : "l-w32"}">${c.layer === "nt" ? "Native API (ntdll)" : "Win32 API (kernel32)"}</span>
      <span class="risk ${c.risk === "effect" ? "r-eff" : "r-ro"}">${c.risk === "effect" ? t("有副作用") : t("只读")}</span>
    </div>
    <p class="sc-desc">${esc(t(c.desc))}</p>
    ${c.info_class && c.info_class !== "-" ? `<div class="kv"><dd>${t("信息类")}</dd><dt class="mono">${esc(c.info_class)}</dt></div>` : ""}
    <div class="kv"><dd>${t("对应")}</dd><dt class="mono">${esc(c.equiv)}</dt></div>
    <div class="kv"><dd>UNIX</dd><dt class="mono">${esc(c.unix)}</dt></div>
    ${c.args.length ? `
      <div class="sc-args">
        ${c.args.map((a) => `
          <label class="sc-arg">
            <span>${esc(a.label)}</span>
            <input type="number" id="sc-arg-${esc(a.key)}" value="${a.default}" min="${a.min}" max="${a.max}">
          </label>`).join("")}
      </div>` : ""}
    <div class="sc-actions">
      <button id="sc-run" class="ntl-action-btn">${t("执行")}</button>
      <span class="sc-elapsed" id="sc-elapsed"></span>
    </div>
    <div class="sc-result" id="sc-result">${t("尚无执行结果。")}</div>`;

  el.querySelector("#sc-run").addEventListener("click", async () => {
    const args = {};
    for (const a of c.args) {
      const inp = el.querySelector(`#sc-arg-${a.key}`);
      args[a.key] = Number(inp.value);
    }
    const out = el.querySelector("#sc-result");
    out.textContent = t("执行中…");
    try {
      const r = await apiPost("/api/syscalls/invoke", { name: c.name, args });
      el.querySelector("#sc-elapsed").textContent = `${r.elapsed_us} µs`;
      const entries = Object.entries(r.result ?? {});
      if (entries.length && entries.every(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))) {
        out.innerHTML = `
          <table class="sc-rtable mono">
            <tbody>
              ${entries.map(([k, v], i) => {
                const numLike = v !== null && v !== "" && Number.isFinite(Number(v)) && typeof v === "number";
                const valHtml = numLike
                  ? `<span data-inspect="n:${Number(v)}">${esc(String(v))}</span>`
                  : esc(String(v));
                return `
                <tr style="--i:${Math.min(i, 16)}"><td class="k">${esc(k)}</td><td class="v">${valHtml}</td></tr>`;
              }).join("")}
            </tbody>
          </table>`;
      } else {
        out.innerHTML = `<pre class="mono">${esc(JSON.stringify(r.result, null, 2))}</pre>`;
      }
      appear(out);
    } catch (err) {
      out.innerHTML = `<div class="error-box"><b>${t("调用失败")}</b><div>${esc(err?.message ?? err)}</div></div>`;
    }
  });

  appear(el);   // 选中调用后详情面板快速淡入（tab 内交互不做跳入）
}

async function renderExports(root, fresh = false) {
  root.innerHTML = `
    <div class="sc-x-head">
      <input id="sc-x-search" class="dbg-input" placeholder="${t("按名称过滤…")}" spellcheck="false" value="${esc(censusSearch)}">
      <div class="sc-chips" id="sc-x-chips"></div>
    </div>
    <div class="sc-x-meta" id="sc-x-meta">${t("加载中…")}</div>
    <div class="sc-x-table" id="sc-x-table"></div>`;
  if (fresh) assembleIn(root);   // 仅页面挂载：普查骨架差速飞升（表格数据到达后另有 appear）

  const chipsEl = root.querySelector("#sc-x-chips");
  const tableEl = root.querySelector("#sc-x-table");
  const metaEl = root.querySelector("#sc-x-meta");

  async function load() {
    const q = new URLSearchParams();
    if (censusSearch) q.set("search", censusSearch);
    if (censusCategory) q.set("category", censusCategory);
    const data = await apiGet(`/api/syscalls/exports?${q}`);
    if (!censusCache) censusCache = data;

    chipsEl.innerHTML = ["", ...Object.keys(data.counts)].map((c) => {
      const label = c === "" ? t("全部") : (CAT_ICON[c] || c);
      const cnt = c === "" ? data.total_exports : data.counts[c];
      return `<button type="button" class="chip ${censusCategory === c ? "active" : ""}" data-cat="${c}">${esc(label)} <i>${cnt}</i></button>`;
    }).join("");
    chipsEl.querySelectorAll(".chip").forEach((ch) =>
      ch.addEventListener("click", () => { censusCategory = ch.dataset.cat; load(); }));

    metaEl.textContent = t("共 {n} 个导出 · 命中 {m} 个 · 显示前 {lim} 个")
      .replaceAll("{n}", data.total_exports).replaceAll("{m}", data.matched).replaceAll("{lim}", data.items.length);

    tableEl.innerHTML = `
      <table class="sc-table mono">
        <thead><tr><th>${t("符号")}</th><th>${t("类别")}</th><th>Ordinal</th><th>RVA</th><th>${t("转发")}</th></tr></thead>
        <tbody>
          ${data.items.map((it) => `
            <tr>
              <td>${esc(it.name || "—")}</td>
              <td><span class="lyr ${it.category === "nt" ? "l-nt" : it.category === "zw" ? "l-zw" : "l-ot"}">${esc(CAT_ICON[it.category] || t("其他"))}</span></td>
              <td class="num">${it.ordinal}</td>
              <td class="num">${it.rva}</td>
              <td class="fwd">${it.forwarder ? esc(it.forwarder) : ""}</td>
            </tr>`).join("")}
        </tbody>
      </table>`;
    appear(tableEl);
    appear(chipsEl);
  }

  root.querySelector("#sc-x-search").addEventListener("input", (e) => {
    censusSearch = e.target.value.trim();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(load, 200);
  });

  await load();
}

function renderMapping(root, fresh = false) {
  root.innerHTML = `
    <div class="sc-lyr">
      <div class="lyr-flow mono">App → CRT → <b>Win32 API</b> → <b>Native API</b> → <span class="hl">syscall</span> → ntoskrnl.exe</div>
    </div>
    <table class="sc-table mono sc-map">
      <thead><tr><th>UNIX</th><th>Win32 API</th><th>Native API (ntdll)</th></tr></thead>
      <tbody>
        ${MAPPING.map((r) => `
          <tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td></tr>`).join("")}
      </tbody>
    </table>`;
  if (fresh) assembleIn(root);   // 仅页面挂载：对照视图差速飞升
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${t("系统调用")}</h1>
      <p>${t("在服务器进程内调用 Nt* Native API 与 Win32 API；导出普查实时解析本机 ntdll.dll。")}</p>
    </div>
    <div class="tabbar" id="sc-tabs">
      <button type="button" data-tab="invoke">${t("调用台")}</button>
      <button type="button" data-tab="exports">ntdll ${t("导出普查")}</button>
      <button type="button" data-tab="mapping">${t("对照")}</button>
    </div>
    <div id="sc-body"></div>`;

  const body = el.querySelector("#sc-body");
  const tabs = el.querySelector("#sc-tabs");
  const TAB_ORDER = ["invoke", "exports", "mapping"];
  const show = (tab, fresh = false) => {
    const prev = TAB_ORDER.indexOf(activeTab);
    const now = TAB_ORDER.indexOf(tab);
    const dir = activeTab && prev >= 0 && now >= 0 ? Math.sign(now - prev) : 0;
    activeTab = tab;
    tabs.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    // 渲染器放进 makeNew：swapContent 的替换是异步完成的（旧内容退场后），
    // 必须填充真正会被换入的那个 div
    swapContent(body, () => {
      const div = document.createElement("div");
      div.className = "sc-view";
      // 拼装只在页面挂载（侧边栏导航）时播；tab 间切换只走胶带滑动
      if (tab === "invoke") renderInvoke(div, fresh).catch((e) => console.error("render invoke:", e));
      else if (tab === "exports") renderExports(div, fresh).catch((e) => console.error("render exports:", e));
      else renderMapping(div, fresh);
      return div;
    }, { dir });
  };
  tabs.querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => show(b.dataset.tab)));
  await show(activeTab, true);   // 页面挂载（侧边栏导航）：播拼装入场
}
