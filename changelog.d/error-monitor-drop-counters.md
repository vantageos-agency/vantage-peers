---
section: Added
---
- **VantagePeers Cloud and Self-host: every deliberate drop on the error-monitor path is now counted (task k1791sn8wqtpw4g3n7gthva6w98krdea).** Inactive or zero polled deployments, filter skips (default, pending alias, stored rule), log-only filters, working refusals, transient errors, a comment posted instead of a new issue, and the webhook routing refusals each increment a durable per-deployment counter keyed by predicate, read as `drops` by `errorMonitor:listMonitorHealth`. No drop predicate changed: each site drops exactly what it dropped before. The log-only comments in `errorMonitorFilters.ts` now say that no `errorLogs` row is written. Additive only: new optional `drops` field, new `monitorDrop:` rows in `errorMonitorConfig`, no schema change.
