---
section: Added
---
- **Tracked, resumable, self-driving backfills.** A `migrationRuns` table (fleet-internal, no public door) records each page's counters and cursor in the same transaction as the page's writes. `migrations/backfill_org_stamp:start` and `migrations/clerkOrgIdCoverage:start` create or resume (`resumeRunId`) a run that schedules its own pages; `migrations/migrationRuns:status` reads progress, percent, rows/min and ETA at any moment. A page that throws marks the run failed with its error and a resume continues from the stored cursors. The caller-walked `run` / `backfill` entry points are unchanged (task k179smk9ssqq37y3fw69t80gdh8fvqqv).
- **A dead driver is visible.** `migrations/migrationRuns:status` reads a run whose last page is older than two minutes as `stalled` (with `stalledForMs`, no ETA and no rows/min) instead of a live `running`; `start {resumeRunId}` continues it.
