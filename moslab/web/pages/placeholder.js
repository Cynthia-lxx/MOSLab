/* Placeholder page factory: before a new feature module lands, the nav entry points to
   an empty page with a title + not-implemented notice.
 *
 * Usage: export const syscalls = makePage("sys.title");
 * Once the feature is implemented, point the registration at the real page module;
 * NAV_TREE needs no changes.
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
