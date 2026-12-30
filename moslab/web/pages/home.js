/* Home start screen: not a sidebar tab, shown by default at startup.
 * A quiet wordmark plus quick-start tiles for the most-visited pages
 * (labels/icons reuse the sidebar tree; entries navigate by hash).
 * The stage fades in with a staggered entrance via assembleOnce. */
import { assembleOnce } from "../motion.js";
import { NAV_TREE } from "../nav.js";
import { icon } from "../icons.js";
import { t as translate } from "../i18n.js";

const QUICK = ["processes", "scheduling", "wsview", "fileattr",
               "fsbench", "diskio", "crashlab", "shell"];

export async function mount(el) {
  const tiles = [];
  for (const group of NAV_TREE) {
    for (const item of group.children ?? [group]) {
      if (QUICK.includes(item.route)) {
        tiles.push(`
          <a class="home-tile" href="#/${item.route}">
            <span class="ico" aria-hidden="true">${icon(item.ico)}</span>
            <span class="home-tile-label">${translate(item.labelKey)}</span>
          </a>`);
      }
    }
  }
  el.innerHTML = `
    <div class="home-stage">
      <div class="home-glow" aria-hidden="true"></div>
      <div class="home-brand">MOSLab</div>
      <div class="home-quick">${tiles.join("")}</div>
    </div>`;
  assembleOnce(el.querySelector(".home-stage"), ":scope > *");
}
