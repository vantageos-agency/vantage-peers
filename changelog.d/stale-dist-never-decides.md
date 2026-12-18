---
section: Fixed
---
- **A stale `mcp-server/dist` no longer decides `tool-exposure.test.ts`.** The test only built `dist/` when it was absent, so the root `npx vitest run` (no `pretest`) judged an old bundle. The build now writes `dist/.build-stamp.json` (content hash of the tsconfig inputs plus `tsconfig.json`/`package.json`, and of `dist/server.js`); `test/support/ensure-fresh-dist.ts` rebuilds on any mismatch or missing stamp and throws if the build fails. Pinned by `mcp-server/test/stale-dist-never-decides.test.ts` (fresh, stale and non-compiling source).
