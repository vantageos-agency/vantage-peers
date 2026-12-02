---
section: Fixed
---
- **`s28-gate` exits 2 when it refuses to judge, 1 when it judges a violation (Cloud; task k17d52bh2rrmt8svr6xqr48k4h8katje).** Every `S28-GATE REFUSED` line (doctor not installed, pin unreadable, content differs, no result) and every failed read (package.json, an MCP file, the tree walk: an `uncaughtException` handler) now exit 2; a site violation still exits 1, so CI reads a refusal apart from a violation (`.claude/rules/three-state-verdict.md`). Tests: the four refusal poles of `scripts/__tests__/s28-gate-doctor-content.test.mjs` assert status 2; a mutation back to exit 1 turns four tests red.
