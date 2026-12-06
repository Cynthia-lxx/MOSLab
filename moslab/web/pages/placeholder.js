/* 占位页工厂：新功能模块落地前，导航条目先挂一个标题 + 未实现提示的空页。
 *
 * 用法：export const syscalls = makePage("sys.title");
 * 功能实现后把注册指向真实页面模块即可，NAV_TREE 不用动。
 */

import { t } from "../i18n.js";

export function makePage(titleKey, subKey) {
  return {
    async mount(el) {
      el.innerHTML = "";
      const frag = document.createElement("div");
      frag.innerHTML = `
        <div class="page-head">
          <h1>${t(titleKey)}</h1>
          ${subKey ? `<p>${t(subKey)}</p>` : ""}
        </div>
        <div class="panel placeholder-panel">
          <span class="ph-ico">🚧</span>
          <span data-i18n-key="ph.coming">${t("ph.coming")}</span>
        </div>`;
      el.appendChild(frag);
    },
  };
}
