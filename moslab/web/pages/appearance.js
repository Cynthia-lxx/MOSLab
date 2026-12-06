/* 外观 — 主题与语言的即时切换。
 *
 * 与侧栏底部的色点/语言按钮同一套逻辑：改 [data-theme] / localStorage
 * （moslab-theme）与 i18n setLang；本页提供更大的触达面（带名称的色块）。
 */

import { THEMES } from "../nav.js";
import { t, getLang, setLang } from "../i18n.js";

export async function mount(el) {
  el.innerHTML = "";
  const frag = document.createElement("div");
  frag.innerHTML = `
    <div class="page-head">
      <h1>${t("app.title")}</h1>
      <p>${t("app.sub")}</p>
    </div>
    <div class="panel app-panel">
      <div class="app-row">
        <div class="app-label">${t("app.theme")}</div>
        <div class="app-note">${t("app.theme.note")}</div>
      </div>
      <div class="theme-grid" id="app-themes"></div>
      <div class="app-row">
        <div class="app-label">${t("app.lang")}</div>
        <div class="app-note">${t("app.lang.note")}</div>
      </div>
      <div class="lang-seg" id="app-lang"></div>
    </div>`;
  el.appendChild(frag);

  const grid = frag.querySelector("#app-themes");
  const langSeg = frag.querySelector("#app-lang");

  const paint = () => {
    const cur = document.documentElement.dataset.theme;
    grid.querySelectorAll(".theme-cell").forEach((c) =>
      c.classList.toggle("active", c.dataset.theme === cur));
    langSeg.querySelectorAll("button").forEach((b) =>
      b.classList.toggle("active", b.dataset.lang === getLang()));
  };

  for (const { name, hue } of THEMES) {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "theme-cell";
    cell.dataset.theme = name;
    cell.innerHTML =
      `<span class="sw" style="background:hsl(${hue} 100% 70%)"></span>` +
      `<span class="nm">${name[0].toUpperCase() + name.slice(1)}</span>`;
    cell.addEventListener("click", () => {
      document.documentElement.dataset.theme = name;
      localStorage.setItem("moslab-theme", name);
      paint();
    });
    grid.appendChild(cell);
  }

  for (const [code, label] of [["zh", "中文"], ["en", "English"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.lang = code;
    b.textContent = label;
    b.addEventListener("click", () => { setLang(code); paint(); });
    langSeg.appendChild(b);
  }

  paint();
}
