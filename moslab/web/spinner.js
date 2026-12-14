/* Shared loading spinner (standing rule: any awaiting container shows a
 * visible animated state, never a bare "…"). Pages drop spinnerHTML() into
 * the container while data is in flight; styles live in app.css next to the
 * other shared primitives (.ui-spinner), duration scales with --motion-scale
 * and reduce-motion disables the rotation.
 */
export function spinnerHTML() {
  return `<span class="ui-spinner" role="status" aria-label="loading"></span>`;
}
