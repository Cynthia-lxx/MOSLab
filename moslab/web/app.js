/* MOSLab SPA bootstrap: register pages (lazy loaders), start router.
 *
 * 功能加载简并性约定：
 * - 页面一律以 () => import(...) 加载器注册——模块只在首次访问该功能时
 *   下载/解析/执行（router 缓存），启动零成本，功能间互不牵连；
 * - 页面若依赖自定义元件（vendor ui-* / 自建 ui-tree 等），由该页面模块
 *   在自身顶层 import（元件模块自带注册副作用），不在此处预注册；
 * - NT 实验相关页面（home/pe-viewer/objdir/resedit/playground）实现后
 *   按同约定注册即可。
 */

import { apiGet } from "./api.js";
import { boot } from "./boot.js";
import { register, render, start } from "./router.js";
import { applyDom, getLang, setLang } from "./i18n.js";
import { buildNav, THEMES } from "./nav.js";
import { installInspector } from "./inspector.js";
import { installTooltip } from "./tooltip.js";
import { installHandoff } from "./handoff.js";

/* 检视卡片：全局安装一次（document 级委托，任何页面的 [data-inspect] 元素均可轻触弹出） */
installInspector();
/* 自绘 tooltip：全局安装一次（document 级委托，任何页面的 [data-tip] 元素均可悬停显示） */
installTooltip();
/* 跨功能交接：全局安装一次（document 级委托，任何页面的 [data-send] 元素均可弹出「发送到」菜单） */
installHandoff();

/* ---- 启动进度：boot.splash 轮询 /api/boot，本地三阶段打点，首页挂载后收尾 ---- */
boot.stage();        // ① 界面模块就绪（本模块 ES imports 已完成）
boot.server();
register("settings", () => import("./pages/settings.js"));
register("appearance", () => import("./pages/appearance.js"));
register("syscalls", () => import("./pages/syscalls.js"));
register("shell", () => import("./pages/shell.js"));
register("win32api", () => import("./pages/win32api.js"));
register("addressspace", () => import("./pages/addressspace.js"));
register("processes", () => import("./pages/processes.js"));
register("syncobjects", () => import("./pages/syncobjects.js"));
register("scheduling", () => import("./pages/scheduling.js"));
register("classicipc", () => import("./pages/classicipc.js"));

/* ---- 侧栏底部：主题色点 + 语言切换（主题定义复用 nav.js 的 THEMES） ---- */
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

// 两级导航：构建一次，入场索引随构建内联写入（见 nav.js 注释）。
// 必须在 applyDom() 之前构建，否则导航的 [data-i18n-key] 空 span 不会被填充（无字 bug）。
buildNav(document.getElementById("nav"));

applyDom();
initSidebarControls();
boot.stage();        // ② 界面骨架就绪

const content = document.getElementById("content");
start(content)
  .then(() => boot.stage())    // ③ 首页挂载完成
  .then(() => boot.finish())
  .catch((err) => boot.fail(err));

// version info (nav stagger indices are inlined in index.html —
// post-hoc JS assignment changes animation-delay and restarts finished nav animations)
apiGet("/api/system/info").then((info) => {
  const ver = document.getElementById("ver");
  if (ver) ver.textContent = `MOSLab v${info.moslab} · Win build ${info.build}`;
}).catch(() => {});
