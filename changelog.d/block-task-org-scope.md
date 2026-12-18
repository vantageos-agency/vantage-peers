---
section: Security
---
- **`block_task` no longer reveals another organisation's tasks (task k176242rhc7m6bxn2m9ypezq5x8frc30).** A cited `blockedOnTaskId` (and a `blockedBy` / `addDependsOn` id) that belongs to another organisation is refused exactly like a missing id (`BLOCKED_ON_TASK_NOT_FOUND`, `DEPENDENCY_NOT_FOUND`), decided by permanent org ID before status or assignee is read, so `BLOCKED_ON_TASK_CLOSED` and `BLOCKED_ON_OWN_TASK` can no longer confirm a foreign task. The reciprocal unblock and failed-prerequisite notice skip a waiter of another organisation: no status change, no message, no foreign title. Tests: `convex/__tests__/blockTaskOrgScope.test.ts`.
