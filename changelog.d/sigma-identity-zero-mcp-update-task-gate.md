---
section: Changed
---
- **`update_task` no longer judges the new assignee in the MCP server.** Whether a reassignment target belongs to the caller's organisation is decided by the `tasks:update` door alone. The caller admitted and refused is the same; a refused reassignment now reads `RBAC_DENIED ... assignee-not-on-roster` in place of the MCP server's `Forbidden: ... is not a member of the caller's organisation` text, and no longer lists the organisation's roster (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).
