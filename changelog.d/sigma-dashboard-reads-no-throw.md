---
section: Fixed
---
- **The reads a dashboard page subscribes to no longer throw at the scan cap (task k17bqmh6a4b6nw0rzab50tf98x8fyepa).** `messages:listByChannel` and `recurringTasks:list` return the rows found with `truncated: true, code: "SCAN_CAP_EXCEEDED"` (also `refused: true` when none was found); `list_recurring_tasks` says so in its text. `dashboard:getProjectSummary` judges at most 1000 tasks and 1000 missions, in creation order; when more exist it returns the counts of the rows read as `{ items, truncated: true, code }`, for the fleet reader too. `dashboard:getDashboardSummary` omits `tasksInProgress` and carries the same marker.
