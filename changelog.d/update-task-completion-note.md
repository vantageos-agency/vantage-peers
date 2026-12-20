---
section: Added
---
- **`update_task` takes `completionNote`.** The MCP tool now lists an optional `completionNote` string and forwards it to `tasks:update`, which has accepted it all along (its done gate reads `patch.completionNote ?? task.completionNote`). Before, a caller moving a task to `review` or `done` through `update_task` could not attach the evidence note: the strict tool schema refused the argument. Omitted, no key is sent and the stored note is kept. No contract bump: the argument already exists on every backend that serves a contract manifest. Pinned by `mcp-server/test/update-task-completion-note.test.ts` (task k17eq21ab8da31mhkv7n0a4dm98959b9).
