---
section: Security
---
- **`convex` 1.48.0, out of the range of GHSA-qw8j-4xj7-6f28.** Versions 1.41.0 to 1.47.0 let a website read the admin key of an anonymous local deployment by DNS rebinding and run code on the developer's machine; the root test suite starts such a deployment. 1.48.0 is the first fixed version and also clears GHSA-9mw5-7p28-rvv4. A root override carries it past the exact 1.42.1 pin of `@vantageos/agent-engine`, and `mcp-server/bun.lock` moves from 1.34.0 (GHSA-p8mc-r577-q897). 1.49.0 and later need Node 22, so they are not taken. `convex/_generated/server.*` is regenerated: it now exports a typed `env`.
