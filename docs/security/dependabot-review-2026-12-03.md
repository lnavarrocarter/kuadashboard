# Dependabot review — 2026-12-03 (2.1.0)

Dependency updates for 2.1.0 on top of the integration branch (#443). They cover
the compatible group proposed in #458 and the major updates in #434, #435, #436
and #437, plus two advisories in the packaging toolchain found by `npm audit`.

| Update | Review result |
| --- | --- |
| Compatible updates (root, frontend, docs, VS Code) | Lockfiles updated within the declared ranges (for example Electron 45.6.1, Vite 8.4.1, Vue 3.5.47, Express 5.3.0, Lucide 1.87.0). npm prefers the `latest` dist-tag, which would have moved Electron Builder back from 26.18.1 to 26.18.0; the declared range is now `^26.18.1` so it never downgrades. Lucide 1.87 added an icon named `StrokeWidth`, so the icon-subset test now ignores the SVG attribute name `stroke-width`. |
| pinia 3 → 4, @pinia/testing 1 → 2 (#436, #437) | No application change was needed; all store and component tests pass. |
| Vitest 4 → 5 (#435) | jsdom's `window.localStorage` is a getter in Vitest 5, so the test setup defines the mock with `Object.defineProperty` instead of assigning it. |
| marked 12 → 18 in docs (#434) | `marked.parse` stays synchronous for the release notes component; the docs build passes. The frontend already used marked 18. |
| cross-spawn 7.0.6 → 7.1.2 | Fixes the critical advisory GHSA-ghv9-86vm-4v8m (command injection on Windows when spawning batch files). Development only, through Electron Builder and cross-env; compatible with their ranges. |
| tar | Only tar 8 fixes the remaining high advisories, and Electron Builder 26.18 asks for `^7.5.7`. Forcing tar 8 with an override was tried: packaging failed (`extract needs input or file`, tar 8 changed its extract API). tar stays on 7.5.24, the latest 7.x, until Electron Builder adopts tar 8. |

## Validation

- Backend 1458/1458, frontend 1503/1503 (Vitest 5), VS Code extension 20/20.
- Frontend production build and docs build pass.
- Linux packaging (AppImage) and `scripts/run-packaged-smoke.js` pass locally:
  packaged SQLite and the updater metadata check work. The Windows, macOS and
  Linux packaging matrix runs on the integration pull request (#443).

## Remaining advisories (all development tooling, none in the application)

`npm audit --omit=dev` reports **0** vulnerabilities in every package.

| Package | Advisory | Why it stays |
| --- | --- | --- |
| Root: `tar` 7.5.24 (high) | Several symlink/PAX parsing advisories fixed only in tar 8 | Used by Electron Builder and node-gyp at build time to extract archives they download themselves. tar 8 breaks Electron Builder (tested above). Revisit when Electron Builder moves to tar 8. |
| Root: `minimatch` via Electron Builder (6 moderate) | ReDoS / escape advisories | The only offered fix is Electron Builder 25.1.0, a downgrade that is not acceptable. |
| Frontend: `minimatch`/`glob` via `@vue/test-utils` (5 moderate) | Same family | The only offered fix is downgrading `@vue/test-utils`; tests only. |
| VS Code: `minimatch` via `@vscode/vsce` (2 moderate) | Same family | The only offered fix is downgrading `vsce`; packaging only. |
