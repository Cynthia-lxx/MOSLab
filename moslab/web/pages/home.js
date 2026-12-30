/* Home start screen: not a sidebar tab, shown by default at startup.
 * A quiet wordmark plus quick-start tiles for the most-visited pages
 * (labels/icons reuse the sidebar tree; entries navigate by hash).
 * The stage fades in with a staggered entrance via assembleOnce. */
import { assembleOnce } from "../motion.js";
import { NAV_TREE } from "../nav.js";
import { icon } from "../icons.js";
import { apiGet } from "../api.js";
import { t as translate } from "../i18n.js";

const QUICK = ["shell", "win32api", "peview", "crashlab",
               "processes", "fsbench", "fileattr", "reslimit"];
/* the frequency order kicks in only after enough navigation history exists */
const FAMILIARITY_THRESHOLD = 20;

/* Initial tiles plus everything reachable in the sidebar tree, so usage
   stats can name any page without the home screen knowing it in advance */
function routeIndex() {
  const map = new Map();
  for (const group of NAV_TREE) {
    for (const item of group.children ?? [group]) map.set(item.route, item);
  }
  return map;
}

export async function mount(el) {
  const index = routeIndex();
  let routes = QUICK;
  try {
    const usage = await apiGet("/api/system/usage/top?limit=8");
    if (usage.total >= FAMILIARITY_THRESHOLD && usage.routes.length) {
      const known = usage.routes.map((r) => r.route).filter((r) => index.has(r));
      routes = [...new Set([...known, ...QUICK])].slice(0, 8);
    }
  } catch { /* usage stats are best-effort; defaults stand */ }

  const tiles = routes.map((route) => {
    const item = index.get(route);
    return `
      <a class="home-tile" href="#/${route}">
        <span class="ico" aria-hidden="true">${icon(item.ico)}</span>
        <span class="home-tile-label">${translate(item.labelKey)}</span>
      </a>`;
  });
  el.innerHTML = `
    <div class="home-stage">
      <div class="home-glow" aria-hidden="true"></div>
      <div class="home-brand">MOSLab</div>
      <div class="home-quick">${tiles.join("")}</div>
    </div>`;
  assembleOnce(el.querySelector(".home-stage"), ":scope > *");
}
