/* 站内自绘 tooltip：data-tip 属性驱动。
 *
 * 原生 title 在部分环境不弹（且延迟 1s 起步），这里统一走自绘：
 * - body 直挂 fixed 定位，不受任何 overflow:hidden 祖先裁剪
 * - 事件委托 mouseover/mouseout，动态重渲染的内容无需重新绑定
 * - 悬停 150ms 后显示，120ms 淡入上浮（走 --motion-scale，reduce-motion 即关）
 */
let tipEl = null;
let showTimer = 0;
let anchor = null;

function ensureEl() {
  if (!tipEl) {
    tipEl = document.createElement("div");
    tipEl.className = "app-tip";
    tipEl.style.display = "none";
    tipEl.setAttribute("role", "tooltip");
    document.body.appendChild(tipEl);
  }
  return tipEl;
}

function show(anchorEl, text) {
  if (anchor === anchorEl) return;
  anchor = anchorEl;
  const tip = ensureEl();
  tip.classList.remove("on");
  tip.textContent = text;
  tip.style.display = "";
  // 先摆到 (0,0) 量尺寸，再定位到锚点下方；放不下换上方，水平夹紧视口
  tip.style.left = "0px";
  tip.style.top = "0px";
  const r = anchorEl.getBoundingClientRect();
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  let x = r.left + r.width / 2 - tw / 2;
  x = Math.max(8, Math.min(x, window.innerWidth - tw - 8));
  let y = r.bottom + 6;
  if (y + th > window.innerHeight - 8) y = Math.max(8, r.top - th - 6);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
  requestAnimationFrame(() => tip.classList.add("on"));
}

function hide() {
  clearTimeout(showTimer);
  if (tipEl) {
    tipEl.classList.remove("on");
    tipEl.style.display = "none";
  }
  anchor = null;
}

export function installTooltip() {
  document.addEventListener("mouseover", (e) => {
    const t = e.target.closest?.("[data-tip]");
    if (!t || t === anchor) return;
    clearTimeout(showTimer);
    const text = t.dataset.tip;
    if (!text) return;
    showTimer = setTimeout(() => show(t, text), 150);
  });
  document.addEventListener("mouseout", (e) => {
    if (e.target.closest?.("[data-tip]")) hide();
  });
  // 滚动/点击即收，避免 tooltip 钉在原位
  window.addEventListener("scroll", hide, true);
  document.addEventListener("mousedown", hide, true);
}
