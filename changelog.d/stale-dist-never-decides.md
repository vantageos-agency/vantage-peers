---
section: Fixed
---
- **A stale `mcp-server/dist` no longer decides `tool-exposure.test.ts`.** The test only built `dist/` when it was absent, so the root `npx vitest run` (no `pretest`) judged an old bundle. `ensure-fresh-dist.ts` now writes `dist/.build-stamp.json` after its own build (content hash of the resolved TypeScript version, the tsconfig inputs plus `tsconfig.json`/`package.json`, and of every file under `dist/`; `mcp-server/package.json` is untouched); `test/support/ensure-fresh-dist.ts` rebuilds on any mismatch or missing stamp (a plain `npm run build` dist counts as unproven) and throws if the build fails. Pinned by `mcp-server/test/stale-dist-never-decides.test.ts` (fresh, stale and non-compiling source).
