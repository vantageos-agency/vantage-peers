---
section: Changed
---
- **`vantage-peers-mcp` 8.1.0 (minor), dated 2026-11-29.** `mcp-server/package.json` 8.0.0 -> 8.1.0. Minor because no tool or argument is removed, no output shape changes and no working credential is refused (README `#versioning`): a bearer with no resolvable organisation was already refused, and only the refusal's wording changes. `mcp-server/CHANGELOG.md` and the README release notes carry #1837 (S-28 as a class: one call path carrying the verified claim; 33 more calls forward the verified organisation; Self-host backend contract 39 -> 40, deploy the backend first). `docs/self-host/railway-template.md` version and contract rows follow.
