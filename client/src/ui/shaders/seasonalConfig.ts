/**
 * Master switch for the temporary New Year / Christmas WebGPU decoration.
 *
 * Flip to `false` to turn off all seasonal UI and avoid loading `vendor-shaders`
 * in one line.
 *
 * Full removal checklist (mid-January):
 * 1. Delete `client/src/ui/shaders/` and `client/src/styles/shader-fx.css`.
 * 2. Remove the `@import './styles/shader-fx.css';` line in `client/src/styles.css`,
 *    the `vendor-shaders` chunk line in `client/vite.config.ts`, the 2 lines in
 *    `client/src/i18n/ru.ts`, and the single-line `ui/shaders` imports/tags in:
 *    - `client/src/App.tsx` + `local-edition/overrides/client/src/App.tsx`
 *    - `client/src/projects/ProjectsScreen.tsx` + `local-edition/overrides/client/src/projects/ProjectsScreen.tsx`
 *    - `client/src/spaces/canvas/CanvasSpace.tsx` + `local-edition/overrides/client/src/spaces/canvas/CanvasSpace.tsx`
 *    - `client/src/spaces/canvas/konva/KonvaCanvas.tsx`
 *    - `client/src/spaces/canvas/PromptBar.tsx`
 * 3. Remove `src/ui/shaders/shaderPreferences.test.ts` from `client/package.json`
 *    and run `npm --prefix client uninstall shaders`.
 */
export const SEASONAL_NEWYEAR_ENABLED = false
