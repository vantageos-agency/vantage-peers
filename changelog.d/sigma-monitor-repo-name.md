---
section: Added
---
- **The repository name of a monitored deployment can be corrected without touching anything else on the row.** `errorMonitor:setDeploymentRepo` is an internal function (no client can call it): it selects the `monitoredDeployments` row by its ID, writes only `githubRepo`, and returns `{ before, after }`. It refuses with `INVALID_REPO`, `DEPLOYMENT_NOT_FOUND` or `DEPLOYMENT_REPO_MISMATCH` (the row does not hold the `expectedRepo` the caller stated) and then writes nothing. `errorMonitor:addDeployment` was not usable for this: it selects by name and switches the row on. Procedure in `runbooks/error-monitor-host-poll.md`; tests in `convex/__tests__/errorMonitorSetDeploymentRepo.test.ts`. VantagePeers Cloud. Task k172y4wwardtnjp4k1dzcctyx18mmtj7.
