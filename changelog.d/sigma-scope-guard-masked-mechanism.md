---
section: Security
---
- **VantagePeers Cloud MCP isolation gate: a `filtered` door's row filter counts only when it is real code.** `scripts/count_unguarded_doors.py` (default and `--dataflow`) and `mcp-server/src/__tests__/scope-guard-coverage.test.ts` now look for the mechanism named in the door's `reason` (e.g. `scopeFilterGet(`) in the handler with comments, string and template literals blanked out. Before, a filter that had been deleted but was still mentioned in a comment or a string kept the door marked as guarded. The real tree still counts 4 unguarded doors. Test and script only, no runtime change. Reported by reviewer Minos (#1914, probe 5d38c006); task k175awsgcw9zqde0gm19m5hjen8maf4k.
