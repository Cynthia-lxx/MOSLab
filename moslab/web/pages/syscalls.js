/* Syscalls — three views: invoke console (whitelisted Nt* and Win32 actually called) /
   ntdll export census / three-layer mapping table.
 *
 * The invoke console follows the NTLab test bench layout: catalog on the left (grouped
 * by category), parameter form + result rendering on the right;
 * read-only whitelisted calls execute in this process, NTSTATUS rendered bit by bit.
 */

import { apiGet, apiPost } from "../api.js";
import { t } from "../i18n.js";
import { createTabSwitcher, assembleIn } from "../motion.js";

function appear(el) {
  el.classList.remove("sc-appear");
  void el.offsetWidth;   // reset the animation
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

/* UNIX → Win32 → Native API mapping */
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
              <button type="button" class="sc-item ${selected?.name === c.name ? "active" : ""}" data-name="${esc(c.name)}"
                      data-tip="${t("选中该调用并展开其参数表单")}">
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
  if (fresh) assembleIn(root, ":scope > * > *");   // page mount only: list column + detail column differential lift-in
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
            <span>${esc(t(a.label))}</span>
            <input type="number" id="sc-arg-${esc(a.key)}" value="${a.default}" min="${a.min}" max="${a.max}">
          </label>`).join("")}
      </div>` : ""}
    <div class="sc-actions">
      <button id="sc-run" class="ntl-action-btn" data-tip="${t("在服务器进程内执行该调用")}">${t("执行")}</button>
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
      el.querySelector("#sc-elapsed").innerHTML = `<span data-inspect="n:${r.elapsed_us}">${r.elapsed_us} µs</span>`;
      const entries = Object.entries(r.result ?? {});
      if (entries.length && entries.every(([, v]) => v === null || ["string", "number", "boolean"].includes(typeof v))) {
        out.innerHTML = `
          <table class="sc-rtable mono">
            <tbody>
              ${entries.map(([k, v], i) => {
                const numLike = v !== null && v !== "" && Number.isFinite(Number(v)) && typeof v === "number";
                const valHtml = numLike
                  ? `<span data-inspect="n:${Number(v)}">${esc(String(v))}</span>`
                  : typeof v === "string" && v !== ""
                    ? `<span data-inspect="b:${esc(v)}">${esc(v)}</span>`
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

  appear(el);   // quick fade-in of the detail panel after selecting a call (in-tab interactions don't assemble-in)
}

async function renderExports(root) {
  root.innerHTML = `
    <div class="sc-x-head">
      <input id="sc-x-search" class="dbg-input" placeholder="${t("按名称过滤…")}" spellcheck="false" value="${esc(censusSearch)}"
             title="${t("支持正则表达式，无效时按普通文本过滤")}">
      <div class="sc-chips" id="sc-x-chips"></div>
    </div>
    <div class="sc-x-meta" id="sc-x-meta">${t("加载中…")}</div>
    <div class="sc-x-table" id="sc-x-table"></div>`;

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
      return `<button type="button" class="chip ${censusCategory === c ? "active" : ""}" data-cat="${c}" data-tip="${t("按类别过滤导出普查结果")}">${esc(label)} <i>${cnt}</i></button>`;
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
              <td class="num"><span data-inspect="a:0x${Number(it.rva).toString(16).toUpperCase()}">${it.rva}</span></td>
              <td class="fwd">${it.forwarder ? `<span data-inspect="b:${esc(it.forwarder)}">${esc(it.forwarder)}</span>` : ""}</td>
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

function renderMapping(root) {
  root.innerHTML = `
    <div class="sc-lyr">
      <div class="lyr-flow mono">App → CRT → <b>Win32 API</b> → <b>Native API</b> → <span class="hl">syscall</span> → ntoskrnl.exe</div>
    </div>
    <div class="sc-x-table sc-map">
      <table class="sc-table mono">
      <thead><tr><th>UNIX</th><th>Win32 API</th><th>Native API (ntdll)</th></tr></thead>
      <tbody>
        ${MAPPING.map((r) => `
          <tr><td>${esc(r[0])}</td><td>${esc(r[1])}</td><td>${esc(r[2])}</td></tr>`).join("")}
      </tbody>
      </table>
    </div>`;
}

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${t("系统调用")}</h1>
      <p>${t("在服务器进程内调用 Nt* Native API 与 Win32 API；导出普查实时解析本机 ntdll.dll。")}</p>
    </div>
    <div class="tabbar" id="sc-tabs">
      <button type="button" data-tab="invoke" data-tip="${t("手动选择调用并填参执行")}">${t("调用台")}</button>
      <button type="button" data-tab="exports" data-tip="${t("实时解析 ntdll 导出表")}">ntdll ${t("导出普查")}</button>
      <button type="button" data-tab="mapping" data-tip="${t("查 Win32 与 Native API 的层次对照")}">${t("对照")}</button>
    </div>
    <div id="sc-body"></div>`;

  const body = el.querySelector("#sc-body");
  const tabs = el.querySelector("#sc-tabs");
  const TAB_ORDER = ["invoke", "exports", "mapping"];
  // In-page tabs: the general switcher (tape page-flip); assembling plays only on page mount.
  // invoke data arrives asynchronously; renderInvoke defers its own assembly on fresh,
  // so mount skips switcher-level assembly for this tab (avoids double animation).
  const tabSwitcher = createTabSwitcher({
    host: body,
    order: TAB_ORDER,
    assemble: true,
    assembleSelector: ":scope > *",
    shouldAssemble: (tab) => tab !== "invoke",
    render: (tab, fresh) => {
      const div = document.createElement("div");
      div.className = "sc-view";
      if (tab === "invoke") renderInvoke(div, fresh).catch((e) => console.error("render invoke:", e));
      else if (tab === "exports") renderExports(div).catch((e) => console.error("render exports:", e));
      else renderMapping(div);
      return div;
    },
  });
  const show = (tab) => {
    activeTab = tab;
    tabs.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    tabSwitcher.show(tab);
  };
  tabs.querySelectorAll("button").forEach((b) =>
    b.addEventListener("click", () => show(b.dataset.tab)));
  await show(activeTab);   // page mount (sidebar navigation): the switcher's first assemble playback
}
