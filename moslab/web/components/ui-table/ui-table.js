/* SPDX-License-Identifier: GPL-3.0-or-later
 * ui-table — sortable data table styled after the vendor ui-* kit.
 *
 * Usage:
 *   table.columns = [{ key, label, type: 'text'|'hex'|'num'|'mono'|'link', width? }]
 *     type 'link' requires linkOf(row) => { kind, value, label? }; the cell renders as a
 *     clickable link, clicks dispatch 'ui-cell-activate' { detail: { row, key, kind, value } }
 *     (row activation not triggered).
 *   table.rows = [{...}, ...]
 *   table.addEventListener('ui-row-activate', e => e.detail.row)
 */

const STYLE = `
  :host { display: block; font: inherit; }
  :host([fill]) { height: 100%; min-height: 0; flex: 1 1 auto; }
  :host([fill]) .wrap { height: 100%; box-sizing: border-box; max-height: none; }
  .wrap { overflow: auto; border: 1px solid var(--ui-border, #2a2a2a); border-radius: 8px; max-height: var(--ui-table-max-height, 520px); }
  table { border-collapse: collapse; width: 100%; font-size: 12.5px; }
  thead th {
    position: sticky; top: 0; z-index: 1;
    text-align: left; padding: 8px 12px;
    background: var(--ui-surface-raised, #262626);
    color: var(--ui-text-muted, #888);
    font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase;
    cursor: pointer; user-select: none;
    border-bottom: 1px solid var(--ui-border, #2a2a2a);
    white-space: nowrap;
  }
  thead th:hover { color: var(--ui-accent); }
  thead th .arrow { margin-left: 5px; color: var(--ui-accent); font-size: 9px; }
  tbody td {
    padding: 6px 12px; border-bottom: 1px solid color-mix(in srgb, var(--ui-border) 55%, transparent);
    white-space: nowrap; max-width: 420px; overflow: hidden; text-overflow: ellipsis;
  }
  tbody tr {
    animation: table-row-in calc(260ms * var(--motion-scale, 1)) cubic-bezier(0.16, 1, 0.3, 1) both;
    animation-delay: calc(14ms * min(var(--ui-index, 0), 30) * var(--motion-scale, 1));
  }
  @keyframes table-row-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
  tbody tr { transition: background 90ms ease-out; }
  tbody tr:hover { background: color-mix(in srgb, var(--ui-accent) 7%, transparent); }
  td.num, th.num { text-align: right; }
  td.mono, td.hex { font-family: var(--moslab-font-mono, "Cascadia Code", Consolas, "Microsoft YaHei", monospace); font-size: 12px; }
  td.hex { color: var(--ui-accent-weak, #7fb2cc); }
  td .link { color: var(--ui-accent, #4aa3ff); cursor: pointer; }
  td .link:hover { text-decoration: underline; }
  td .dim { color: var(--ui-text-muted, #888); }
  .empty { padding: 18px; text-align: center; color: var(--ui-text-muted, #888); font-size: 13px; }
`;

const hex = (v) => (typeof v === "number" && Number.isFinite(v)) ? `0x${v.toString(16).toUpperCase()}` : (v ?? "");
const fmt = (v, type) => type === "hex" ? hex(v) : (v ?? "");

export class UiTableElement extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._columns = [];
    this._rows = [];
    this._sortKey = null;
    this._sortDir = 1;
    /** async () => rowsToAppend[] | null (null = no more data, stop triggering) */
    this.onLoadMore = null;
    this._loadingMore = false;
    this._exhausted = false;
    const style = document.createElement("style");
    style.textContent = STYLE;
    this._wrap = document.createElement("div");
    this._wrap.className = "wrap";
    this._wrap.addEventListener("scroll", () => this._maybeLoadMore());
    this.shadowRoot.append(style, this._wrap);
    this._onI18nChange = () => this._render();          // refresh the empty-state copy on language switch
    document.addEventListener("ui-i18n-change", this._onI18nChange);
  }

  disconnectedCallback() {
    document.removeEventListener("ui-i18n-change", this._onI18nChange);
  }

  set columns(cols) { this._columns = cols ?? []; this._render(); }
  get columns() { return this._columns; }

  set rows(rows) { this._rows = rows ?? []; this._render(); }
  get rows() { return this._rows; }

  /** Incremental append (keeps the current sorted view). */
  appendRows(rows) {
    this._rows.push(...(rows ?? []));
    this._render();
  }

  _maybeLoadMore() {
    if (!this.onLoadMore || this._loadingMore || this._exhausted) return;
    const el = this._wrap;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 150) {
      this._loadMore();
    }
  }

  async _loadMore() {
    this._loadingMore = true;
    try {
      const more = await this.onLoadMore();
      if (more == null) { this._exhausted = true; return; }
      if (more.length) this.appendRows(more);
    } finally {
      this._loadingMore = false;
      this._maybeLoadMore(); // the viewport may still not be filled after appending
    }
  }

  _sorted() {
    if (!this._sortKey) return this._rows;
    const col = this._columns.find((c) => c.key === this._sortKey);
    const num = col && (col.type === "num" || col.type === "hex");
    return [...this._rows].sort((a, b) => {
      let x = a[this._sortKey], y = b[this._sortKey];
      if (num) return ((x ?? 0) - (y ?? 0)) * this._sortDir;
      x = String(x ?? ""); y = String(y ?? "");
      return x.localeCompare(y) * this._sortDir;
    });
  }

  _render() {
    if (!this._columns.length) {
      this._wrap.replaceChildren();
      return;
    }
    if (!this._rows.length) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = globalThis.UIReference?.i18n?.["（无数据）"] ?? "（无数据）";
      this._wrap.replaceChildren(empty);
      return;
    }
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const trh = document.createElement("tr");
    for (const col of this._columns) {
      const th = document.createElement("th");
      if (col.type === "num" || col.type === "hex") th.classList.add("num");
      th.textContent = col.label;
      if (this._sortKey === col.key) {
        const arrow = document.createElement("span");
        arrow.className = "arrow";
        arrow.textContent = this._sortDir > 0 ? "▲" : "▼";
        th.appendChild(arrow);
      }
      th.addEventListener("click", () => {
        if (this._sortKey === col.key) this._sortDir *= -1;
        else { this._sortKey = col.key; this._sortDir = 1; }
        this._render();
      });
      trh.appendChild(th);
    }
    thead.appendChild(trh);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    let rowIndex = 0;
    for (const row of this._sorted()) {
      const tr = document.createElement("tr");
      tr.style.setProperty("--ui-index", rowIndex++);
      for (const col of this._columns) {
        const td = document.createElement("td");
        if (col.type === "num" || col.type === "hex") td.classList.add("num");
        if (col.type === "mono" || col.type === "hex") td.classList.add(col.type === "hex" ? "hex" : "mono");
        const value = fmt(row[col.key], col.type);
        if (value === "" || value == null) {
          const dim = document.createElement("span");
          dim.className = "dim";
          dim.textContent = "—";
          td.appendChild(dim);
        } else if (col.type === "link" && typeof col.linkOf === "function") {
          const info = col.linkOf(row);
          if (info && info.value != null) {
            const link = document.createElement("span");
            link.className = "link";
            link.textContent = info.label ?? String(value);
            link.addEventListener("click", (e) => {
              e.stopPropagation();
              this.dispatchEvent(new CustomEvent("ui-cell-activate", {
                bubbles: true, composed: true,
                detail: { row, key: col.key, kind: info.kind, value: info.value },
              }));
            });
            td.appendChild(link);
          } else {
            const dim = document.createElement("span");
            dim.className = "dim";
            dim.textContent = "—";
            td.appendChild(dim);
          }
        } else {
          td.textContent = String(value);
        }
        tr.appendChild(td);
      }
      tr.addEventListener("dblclick", () => this.dispatchEvent(new CustomEvent("ui-row-activate", {
        bubbles: true, composed: true, detail: { row },
      })));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    this._wrap.replaceChildren(table);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("ui-table")) {
  customElements.define("ui-table", UiTableElement);
}
export default UiTableElement;
