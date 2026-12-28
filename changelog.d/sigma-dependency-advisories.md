---
section: Security
---
- **vite, cross-spawn and ws leave the ranges of their published advisories (task k1799e4jd9d4ek0qsczgc327td8my227).** The overrides move vite to `~8.3.8` (GHSA-p4f5-76q4-ffq7, critical, a development server open to the network), cross-spawn to `^7.1.1` (GHSA-ghv9-86vm-4v8m, critical, on Windows) and ws to `^8.23.0` (GHSA-37g9-w4hg-h9qr, high), in the root and in `mcp-server`, with both lockfiles regenerated. `bun audit` reports no critical advisory in either.
