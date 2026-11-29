---
section: Changed
---
- **VantagePeers Cloud and Self-host MCP server: the 31 doors of the S-28 expand step receive the bearer's verified organisation (`REQUIRED_CONTRACT_VERSION` 39 -> 40).** The doors are registered in `DOOR_SCOPE` and their 33 call sites forward `verifiedOrg`, read from the verified context, never from an argument. Self-host upgrade note: deploy the backend of this release (contract 40) first, then this package; a backend below contract 40 is refused at start. Cloud clients have nothing to do. Pinned by `mcp-server/test/door-scope-resolver.test.ts` (each door's own validator, every call through the resolver).
