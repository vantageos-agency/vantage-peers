---
section: Fixed
---
- **Cloud and Self-host: the one-time webhook origin repair now stamps the old `[Deploy?] PR #<n> merged — ` reminder tasks (task k1706e1b9qegqz0rhqpxw82khx8mx3ny).** Those rows had no `origin`, so a caller listed in `automationTaskCancellers` could not cancel them; `migrations/backfill_webhook_task_origin:backfillOrigin` also takes `dryRun: true` to count them without writing. Tests: `convex/__tests__/automationTaskCancel.test.ts`.
