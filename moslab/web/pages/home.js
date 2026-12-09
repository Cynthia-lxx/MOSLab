/* Home start screen: not a sidebar tab, shown by default at startup.
 * Two centered lines (copy fixed by spec, deliberately not routed through i18n);
 * the stage fades in with a staggered entrance via assembleOnce. */
import { assembleOnce } from "../motion.js";

export async function mount(el) {
  el.innerHTML = `
    <div class="home-stage">
      <div class="home-glow" aria-hidden="true"></div>
      <div class="home-slogan">Let's get to work!</div>
      <div class="home-sub">Pick something from the left and start an experiment</div>
    </div>`;
  assembleOnce(el.querySelector(".home-stage"), ":scope > *");
}
