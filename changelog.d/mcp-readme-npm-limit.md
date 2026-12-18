---
section: Changed
---
- **VantagePeers Cloud and Self-host: the MCP package README fits the npm page again (standard C-36, task k17dxx8fpzh04kmyy99g4pketd8hd60a).** `mcp-server/README.md` was 73187 bytes; npm cuts a README at 65536, so its last 7651 bytes were missing from the package page. The release notes of 8.0.0 and earlier move to `mcp-server/docs/release-notes.md` (linked from the README's Release notes section, which keeps the current release); the README is 52420 bytes. No wording changes; the moved notes' anchors point back to the README sections.
