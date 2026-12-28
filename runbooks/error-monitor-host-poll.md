# Error monitor host poller

Applies to: VantagePeers Cloud (the factory's self-repair loop).

The error monitor's log fetch runs as a HOST process on the fab-vp host under `infisical run`. The backend keeps the bookkeeping as internal functions and writes a VantagePeers task for a raised error (never a GitHub issue: the repository is public); production's backend environment carries no log credential (Pi ruling 2026-11-29, task k1720mqw5xsp23pwgf0w6vys4d8k2dba).

## Pieces

| Piece | Where | Role |
|---|---|---|
| `scripts/error-monitor-host-poll.mjs` | host | one run = one poll: reads the row, fetches the prod log stream |
| `errorMonitor:getDeploymentForHostPoll` | backend, internal | the row to poll, read by its row ID (url, repo, orchestrator, cursor) |
| `errorMonitorIngest:ingestPolled` | backend, internal | keyed by the same row ID; the same processing as the in-backend poll, writes the tasks, returns counts |
| `scripts/systemd/error-monitor-host-poll.{service,timer}` | host, TEMPLATE | every minute, not installed by a delivery |

## Period and overlap

One read a minute (pi's ruling, task k179m528pj49ndnbk2bkrj2v318dcqxp): Convex keeps about 1000 log entries, about six minutes of our traffic at rest, so a longer period can lose entries.

The script takes no lock. The systemd timer is what keeps two runs from overlapping: the service is `Type=oneshot`, so a timer firing while a run is still going starts nothing. Run the poll through `systemctl --user start error-monitor-host-poll.service`, never by hand beside an enabled timer: two concurrent runs read the same cursor and count the same failures twice.

### On a host without a systemd user session

`systemctl --user` needs a login or lingering (`loginctl show-user <user>`); fab-vp has neither. There, one crontab line takes the timer's place (pi's ruling, 2026-12-28). `flock -n` starts nothing while a run is still going, and `timeout` ends a stuck one:

```
* * * * * /usr/bin/flock -n $HOME/.cache/error-monitor-host-poll.lock /usr/bin/timeout 300 <path of vault-run> --path /fab1/root-coding-vantage-memory -- <path of node> <checkout>/scripts/error-monitor-host-poll.mjs --row-id <row _id> 2>&1 | /usr/bin/logger -t error-monitor-host-poll
```

Never both the line and an enabled timer. Give full paths, because cron's `PATH` is short. Read the runs with `journalctl -t error-monitor-host-poll`. To stop, remove the line.

## Which errors are raised

A `ConvexError` is silenced (log-only) only when it is a deliberate refusal: a code classed `refusal` in `convex/lib/errorCodeClasses.ts`, or a wrong-argument object. A code classed `fault`, an unknown code, or no code escalates, whatever the wildcard rows of `errorMonitorFilterRules` say; no write to that table is needed. A rule naming one function still wins (`errorMonitorFilters:addFilterRule`).

## When an error is raised

One occurrence is counted per polled batch and error group. The default threshold is 3.

| Linked task | Next task |
|---|---|
| none yet | when the count reaches the threshold |
| open (todo, in_progress, blocked, review, parked) | none |
| closed, cancelled, failed or deleted | when the occurrences counted since then reach the threshold; those seen while it was open do not count, and no 24h gap is needed. Titled `[RECURRING 24h+ ...]` when it comes 24h or more after the closing |

A row raised before tasks existed (an issue number, no task) is raised again only after a 24h gap followed by a full threshold of occurrences.

## Deploy order

The backend deploys first, then the checkout the host poller runs from is updated. `ingestPolled` refuses a field its validator does not declare, so a newer script against an older backend records `INGEST_FAILED` on every poll that carries a failure, and the cursor does not move. An older script against a newer backend works.

## Before the first poll

`AUTO_IRP_PAUSED` must be off, or the poll processes nothing and records `KILL_SWITCH_ACTIVE`. Read it with `convex env get AUTO_IRP_PAUSED` against the production deployment.

## Switching a deployment to the host poller

1. The `monitoredDeployments` row is set `active: false`: the in-backend cron (`pollAllDeployments`) only polls `active: true`, so the two paths never poll the same row.
2. Read the row's `_id` (it is configuration, not a credential) and put it in the service's `--row-id` argument: the host never names a deployment, repo or orchestrator, the backend reads them from the row. Install and enable the timer (commands in the timer file's header), or the crontab line above. The one credential, `CONVEX_DEPLOY_KEY_PROD_VP`, is injected by `infisical run` from `/fab1/root-coding-vantage-memory`.
3. Remove the log deploy key from the backend environment only after a clean host poll is read back (`errorMonitor:listMonitorHealth` shows the `monitorPollOk:<deployment>` marker moving).

## Changing the repository name of a row

When a monitored repository moves to another owner or is renamed, the row's `githubRepo` is corrected with `errorMonitor:setDeploymentRepo`, an internal function. It selects the row by its `_id`, changes only `githubRepo` (the active flag, cursor, URL, key variable and orchestrator stay as they are) and returns `{ before, after }`. A production run is made under a coordinator's token, once the function is deployed:

```bash
vault-run --path /fab1/root-coding-vantage-memory -- bash -c 'CONVEX_DEPLOY_KEY="$CONVEX_DEPLOY_KEY_PROD_VP" npx --no-install convex run errorMonitor:setDeploymentRepo "$1"' _ \
  '{"deploymentId":"<row _id>","expectedRepo":"<owner/name on the row now>","githubRepo":"<new owner/name>"}'
```

The key is read from the vault inside the command; it is never typed.

Where `.claude/scripts/convex-prod.sh` exists on the host, `.claude/scripts/convex-prod.sh run errorMonitor:setDeploymentRepo '<json>'` is the guarded way to run it; the function must be on the root-installed allow list first.

Read it back. `errorMonitor:listDeployments` returns only `active: true` rows and only to a verified fleet caller, so it never shows a host-polled row (`active: false`). Read that row with `.claude/scripts/convex-prod.sh data monitoredDeployments`, and check that `githubRepo` is the new name and that `active` is unchanged (`lastCursor` advances only if a host poll ran in between).

Refusals, each writing nothing: `INVALID_REPO` (the new name is not `owner/name`), `DEPLOYMENT_NOT_FOUND` (no row has this ID), `DEPLOYMENT_REPO_MISMATCH` (the row does not hold `expectedRepo`; the message gives the name it holds). An error group already in `errorLogs` keeps the repository name it was stored with.

The MCP tools `add_deployment` and `remove_deployment` are closed to clients on purpose (they are not in `mcp-server/tool-exposure.json`): they change which deployments the whole fleet monitors, and `add_deployment` also switches an existing row back on.

## Output and failure codes

One stdout line of counts: `error-monitor-host-poll ok=1 entries=N tasks_created=N tasks_open=N failures=N`. Exit 0 = clean, 1 = a failure. Every stop prints `FAILURE code=<CODE> stage=<stage>` on stderr and, when the backend answers, is recorded through `errorMonitor:recordMonitorFailure` (read with `errorMonitor:listMonitorHealth`).

Codes: `ARGS_INVALID` (missing or malformed `--row-id`), `DEPLOY_KEY_MISSING` (checked before any network call), `DEPLOYMENT_LOOKUP_FAILED`, `DEPLOYMENT_NOT_FOUND`, `DEPLOY_KEY_MALFORMED` (the key is not `<kind>:<deployment-name>|<secret>`), `DEPLOYMENT_URL_REFUSED` (the key is only sent to `https://<deployment-name>.convex.cloud`, the host of the key's own deployment, read from the name part of the key; never to another Convex deployment), `LOG_FETCH_HTTP_<status>`, `LOG_FETCH_THROWN`, `LOG_PARSE_FAILED`, `LOG_SHAPE_INVALID`, `LOG_ENTRY_MALFORMED`, `CURSOR_MISSING`, `CURSOR_INVALID`, `INGEST_FAILED`, `INGEST_RESPONSE_INVALID`.

A failure the backend records itself (kill switch, deploy window) counts in `failures` and prints no line here: read it with `errorMonitor:listMonitorHealth`.

## What it never does

Credential values never reach argv, stdout, stderr or a file. The deploy key reaches `npx convex run` only as that child's `CONVEX_DEPLOY_KEY` environment variable, and the log request's `Authorization` header. Arguments on argv are log entries (capped, batched under 60 KB), never credentials. Never run the script against real prod from a test: `scripts/__tests__/error-monitor-host-poll.test.mjs` stubs it.
