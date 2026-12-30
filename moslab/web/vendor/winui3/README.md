# vendor/winui3 — WinUI 3 for the Web (vendored)

Source: https://github.com/8888888b/winui3_web (MIT, see LICENSE), vendored from
`Refs/winui3_web/src` (4 css + 6 js, same content as dist, unminified for debuggability).

## Local wiring contract (keep pristine files, no upstream edits beyond the one patch below)

1. Two mechanical patches (keep everything else pristine, no upstream edits beyond these):
   a. `tokens.css` dark selector extended from
      `[data-theme="dark"]` to `[data-theme="dark"], [data-theme-mode="dark"]`.
      Reason: MOSLab keeps its own hue accent themes on the `data-theme` attribute
      (red/orange/…, from vendor/themes.css); the WinUI dark palette is keyed on
      `data-theme-mode="dark"` set in index.html's anti-flash bootstrap instead, so both
      systems coexist on <html> without fighting.
   b. `core.js` init(): `Theme.init()`/`Accent.init()` replaced by a passive
      `Theme.resolved = Theme.resolve(data-theme-mode)`. Reason: upstream init ran on
      DOMContentLoaded (after app.js), overwriting `data-theme` with "dark" and the
      accent with the library default; MOSLab drives both through nav.js applyTheme.
2. index.html loads the 4 css before app.css and the 6 js as defer classics; winui3's
   init() therefore resolves `data-theme-mode` → dark during the defer phase, before
   app.js re-applies the hue name.
3. MOSLab drives the accent through the library API rather than its localStorage:
   on every theme change call `WinUI.accent.set(hueToHex(hue), false)` (persist=false
   keeps the `winui.accent` localStorage key unused). `WinUI.theme` is intentionally
   left on "dark"; light/high-contrast themes are out of scope for this experiment.
