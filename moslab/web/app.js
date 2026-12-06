/* MOSLab SPA bootstrap: import vendor elements, register pages, start router.
 *
 * NT 实验相关的页面（home/pe-viewer/objdir/resedit/playground）暂不注册——
 * 对应前端组件（vendor + 自建 ui-tree/ui-table/ui-codeview）已作为可调用
 * 资源就位，import 即注册 Custom Element，需要时直接 import 使用。
 */

// vendor custom elements (ES modules self-register on import)
import "./vendor/components/ui-button/ui-button.js";
import "./vendor/components/ui-tabs/ui-tabs.js";
import "./vendor/components/ui-textbox/ui-textbox.js";
import "./vendor/components/ui-spinner/ui-spinner.js";
import "./vendor/components/ui-scroll/ui-scroll.js";

// first-party elements (备用：已注册，不在当前页面中呈现)
import "./components/ui-tree/ui-tree.js";
import "./components/ui-table/ui-table.js";
import "./components/ui-codeview/ui-codeview.js";

import { apiGet } from "./api.js";
import { current, register, render, start } from "./router.js";
import { applyDom, getLang, setLang, t } from "./i18n.js";
import * as settings from "./pages/settings.js";

register("settings", settings);

/* ---- 侧栏底部：主题色点 + 语言切换 ---- */
const THEMES = [
  { name: "red", hue: 0 }, { name: "orange", hue: 45 }, { name: "lime", hue: 90 },
  { name: "green", hue: 125 }, { name: "aquamarine", hue: 160 }, { name: "blue", hue: 200 },
  { name: "purple", hue: 255 }, { name: "plum", hue: 320 }, { name: "pink", hue: 333 },
];

function initSidebarControls() {
  const dots = document.getElementById("theme-dots");
  const langBtn = document.getElementById("lang-btn");
  if (!dots || !langBtn) return;

  const sync = () => {
    const cur = document.documentElement.dataset.theme;
    dots.querySelectorAll(".theme-dot").forEach((d) =>
      d.classList.toggle("active", d.dataset.theme === cur));
    langBtn.textContent = getLang() === "zh" ? "EN" : "中";
  };

  THEMES.forEach(({ name, hue }) => {
    const dot = document.createElement("button");
    dot.type = "button";
    dot.className = "theme-dot";
    dot.dataset.theme = name;
    dot.title = name[0].toUpperCase() + name.slice(1);
    dot.style.background = `hsl(${hue} 100% 70%)`;
    dot.addEventListener("click", () => {
      document.documentElement.dataset.theme = name;
      localStorage.setItem("moslab-theme", name);
      sync();
    });
    dots.appendChild(dot);
  });

  langBtn.addEventListener("click", () => {
    setLang(getLang() === "zh" ? "en" : "zh");
    sync();
  });

  document.addEventListener("ui-i18n-change", sync);
  sync();

  // 语言切换后重挂有译文的页面
  const content = document.getElementById("content");
  document.addEventListener("ui-i18n-change", () => render(content));
}

applyDom();
initSidebarControls();

const content = document.getElementById("content");
start(content);

// version info (nav stagger indices are inlined in index.html —
// post-hoc JS assignment changes animation-delay and restarts finished nav animations)
apiGet("/api/system/info").then((info) => {
  const ver = document.getElementById("ver");
  if (ver) ver.textContent = `MOSLab v${info.moslab} · Win build ${info.build}`;
}).catch(() => {});
