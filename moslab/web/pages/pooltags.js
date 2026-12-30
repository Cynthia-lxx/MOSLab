/* pooltags — system-wide pool usage by tag (the read-only face of the
 * NotMyFault leak route): NtQuerySystemInformation(SystemPoolTagInformation)
 * enumerates every pool tag with allocs/frees/used for paged and nonpaged
 * pool. A server-side baseline snapshot enables per-tag deltas, which is the
 * comparison loop the Crash Lab leak run feeds (baseline before a leak, then
 * watch the Leak tag grow). Refresh is an explicit button press, no polling;
 * the table is a keyed incremental update (row DOM is never rebuilt, so
 * transitions fire per the motion rules).
 */
import { apiGet, apiPost, apiSend } from "../api.js";
import { t as translate } from "../i18n.js";
import { errText, esc, fmtBytes, fmtInt } from "../kit.js";

export async function mount(el) {
  el.innerHTML = `
    <div class="page-head">
      <h1>${translate("池标记")}<span class="page-hint" data-i18n-tip="系统全量池标记枚举，只读观察；设为基线后可看每个标记相对基线的增减，配合崩溃实验室的泄漏运行做注入对照。">?</span></h1>
      <p>${translate("分页&非分页池按标记的全量清单与基线对照。")}</p>
    </div>
    <div class="pt-mem-line mono" id="pt-mem"></div>
    <div class="pt-actions">
      <button type="button" class="as-btn" id="pt-refresh">${translate("刷新")}</button>
      <button type="button" class="as-btn" id="pt-base">${translate("设为基线")}</button>
      <button type="button" class="as-btn" id="pt-clear" disabled>${translate("清除基线")}</button>
      <input class="dbg-input" id="pt-filter" type="search" placeholder="${translate("过滤标记")}">
      <span class="fa-dim" id="pt-note"></span>
    </div>
    <div class="pt-table" id="pt-table">
      <div class="pt-head mono">
        <span>${translate("标记")}</span><span>${translate("分页 已用")}</span>
        <span>${translate("分页 分配")}</span><span>${translate("非分页 已用")}</span>
        <span>${translate("非分页 分配")}</span><span>${translate("Δ 基线")}</span>
      </div>
      <div id="pt-rows"></div>
      <div class="fa-dim" id="pt-empty">${esc(translate("尚无快照"))}</div>
    </div>`;

  const rowsHost = el.querySelector("#pt-rows");
  const emptyEl = el.querySelector("#pt-empty");
  const memEl = el.querySelector("#pt-mem");
  const noteEl = el.querySelector("#pt-note");
  const filterIn = el.querySelector("#pt-filter");
  const baseBtn = el.querySelector("#pt-base");
  const clearBtn = el.querySelector("#pt-clear");
  const rowEls = new Map();   // tag -> row element (keyed incremental update)
  let allRows = [];
  let deltaMap = null;        // tag -> {paged_used, nonpaged_used, ...}
  let lastTime = "";

  baseBtn.addEventListener("click", async () => {
    try {
      const r = await apiPost("/api/pooltags/baseline", {});
      noteEl.textContent = `${translate("基线已设")} ${r.time}`;
      await refresh();
    } catch (e) { noteEl.textContent = errText(e); }
  });
  clearBtn.addEventListener("click", async () => {
    try {
      await apiSend("DELETE", "/api/pooltags/baseline");
      noteEl.textContent = "";
      await refresh();
    } catch (e) { noteEl.textContent = errText(e); }
  });
  el.querySelector("#pt-refresh").addEventListener("click", refresh);
  filterIn.addEventListener("input", renderRows);

  function runRow(tag) {
    const tr = document.createElement("div");
    tr.className = "pt-row";
    tr.innerHTML = `
      <span class="pt-tag mono"></span>
      <span class="mono pt-pu"></span><span class="mono pt-pa"></span>
      <span class="mono pt-nu"></span><span class="mono pt-na"></span>
      <span class="mono pt-delta"></span>`;
    return tr;
  }

  function updateRow(tr, r, d) {
    tr.querySelector(".pt-tag").textContent = r.tag;
    tr.querySelector(".pt-pu").textContent = fmtBytes(r.paged_used);
    tr.querySelector(".pt-pa").textContent = fmtInt(r.paged_allocs);
    tr.querySelector(".pt-nu").textContent = fmtBytes(r.nonpaged_used);
    tr.querySelector(".pt-na").textContent = fmtInt(r.nonpaged_allocs);
    const dEl = tr.querySelector(".pt-delta");
    if (d) {
      const total = d.paged_used + d.nonpaged_used;
      dEl.textContent = `${total >= 0 ? "+" : ""}${fmtBytes(total)}`;
      dEl.classList.toggle("up", total > 0);
      dEl.classList.toggle("down", total < 0);
    } else {
      dEl.textContent = "";
      dEl.classList.remove("up", "down");
    }
    tr.dataset.leak = r.tag === "Leak" ? "1" : "0";
    const hidden = filterIn.value && !r.tag.toLowerCase().includes(filterIn.value.toLowerCase());
    tr.style.display = hidden ? "none" : "";
  }

  function renderRows() {
    const seen = new Set();
    let shown = 0;
    for (const r of allRows) {
      seen.add(r.tag);
      let tr = rowEls.get(r.tag);
      if (!tr) {
        tr = runRow(r.tag);
        tr.style.animationDelay = `${Math.min(rowEls.size * 20, 320)}ms`;
        tr.classList.add("mos-fade");
        rowEls.set(r.tag, tr);
        rowsHost.appendChild(tr);
      }
      const hidden = filterIn.value && !r.tag.toLowerCase().includes(filterIn.value.toLowerCase());
      tr.style.display = hidden ? "none" : "";
      if (!hidden) shown++;
      updateRow(tr, r, deltaMap?.[r.tag]);
    }
    for (const [tag, tr] of [...rowEls]) {
      if (!seen.has(tag)) { tr.remove(); rowEls.delete(tag); }
    }
    emptyEl.style.display = shown ? "none" : "";
    if (lastTime) {
      memEl.textContent = `${translate("分页")} ${(allRows.reduce((s, r) => s + r.paged_used, 0) / 1073741824).toFixed(2)} GB · ${translate("非分页")} ${(allRows.reduce((s, r) => s + r.nonpaged_used, 0) / 1073741824).toFixed(2)} GB · ${translate("标记")} ${allRows.length} · ${lastTime}`;
    }
  }

  async function refresh() {
    let data;
    try {
      data = await apiGet("/api/pooltags");
    } catch (e) { noteEl.textContent = errText(e); return; }
    allRows = data.rows || [];
    deltaMap = data.delta;
    lastTime = data.time;
    clearBtn.disabled = !data.baseline;
    baseBtn.disabled = !!data.baseline;
    noteEl.textContent = data.baseline
      ? `${translate("基线已设")} ${data.baseline.time}`
      : "";
    renderRows();
  }
  refresh();
}
