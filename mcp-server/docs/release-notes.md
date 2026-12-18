# VantagePeers MCP server — release notes, 8.0.0 and before

The current release is described in the package [README](../README.md#release-notes); every change is in [CHANGELOG.md](../CHANGELOG.md). This page keeps the earlier release notes out of the README so the npm package page shows it whole (npm cuts a README at 65536 bytes; standard C-36).

## 8.0.0

_Applies to: Cloud and Self-host._ A major release: `claim_upload` refuses a master bearer that presents no organisation, which 7.2.0 accepted; Self-host requires backend contract 39. No tool or argument is removed and no output shape changes.

- Breaking, Cloud and Self-host: `claim_upload` refuses a master bearer that resolves no organisation with `AUTH_NO_ORG_ID`; the backend door refuses a service-account call with no organisation with `RBAC_DENIED`. Seats, Clerk sessions and a master presenting an organisation are served as before. Upgrade note: a master that claims uploads presents the organisation the upload belongs to (#1828).
- Self-host: the backend contract required moves from 38 to 39; the called functions are unchanged. Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 39 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1826).
- Cloud and Self-host: `update_briefing_note` forwards the caller's verified organisation; the door applies it inside the write; answers unchanged (#1826).
- Cloud and Self-host: a denied door scope on a `ui://` read is refused typed before any backend call, and the caller's claim is set after every other argument (#1831). The after-read scope checks of `list_memories`, `list_episodes`, `get_profile` and `get_fix_pattern` are kept and pinned per caller class (#1832).

## 7.2.0

_Applies to: Cloud and Self-host._ A minor release: Self-host requires backend contract 38, and four tools forward the caller's verified organisation to doors that now decide it inside the read; no tool or argument is removed, no success becomes an error, and no working credential is refused.

- Self-host: the backend contract required moves from 36 to 38, with 155 called functions (unchanged); deploy the backend first (see [Backend compatibility check](../README.md#backend-compatibility-check)). Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 38 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1821, #1822).
- Cloud and Self-host: `list_memories`, `list_episodes`, `get_profile` and `get_fix_pattern` forward the caller's verified organisation; the doors apply it inside the read and every answer is unchanged, except that `get_fix_pattern` on a pattern outside the caller's roster, already refused with `RBAC_DENIED`, now carries the door's refusal text (#1821).
- Cloud and Self-host: `get_mission_template` forwards the caller's roster for a caller with no verified organisation; answers unchanged (#1822).
- Cloud and Self-host: the `ui://` resources use the tools' wrapped client, so `ui://vp/v1/memory-quote` carries the caller's verified agent ID; `list_blocked_on_me` states the claim at its call; answers unchanged (#1820).
- Cloud and Self-host: `get_tool_usage` with no argument from a master seat holding a verified agent ID reads that agent's own usage instead of answering `caller-unidentified` (#1824).

## 7.1.0

_Applies to: Cloud and Self-host._ A minor release: 26 more tools return `structuredContent` with a declared `outputSchema`, and Self-host requires backend contract 36; no tool or argument is removed, and no text, success or error changes.

- Cloud and Self-host: the mandate tools (#1810), the business-unit tools (#1812), the issue tools (#1814) and `validate_okf_bundle`, `soft_delete_mission_template`, `add_deployment`, `remove_deployment`, `list_errors`, `get_error`, `validate_task_payload` and `get_repo_mapping` (#1816) declare an `outputSchema` and answer a `structuredContent` that is the same object as their JSON text. Every registered tool now has one, and a registration without one fails at registration.
- Self-host: the backend contract required moves from 34 to 36, with 155 called functions (unchanged); deploy the backend first (see [Backend compatibility check](../README.md#backend-compatibility-check)). Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 36 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1813, #1818).
- Cloud and Self-host: `get_mission_template` forwards the caller's verified organisation to `missionTemplates:getByName`, which applies it inside the read with the same rule as the after-read filter; that filter stays, so every caller's answer is unchanged (#1818).
- Cloud and Self-host: `get_issue` and `issue_stats` check the caller's scope before the master-only read; a caller that is not the fleet master gets the answer it got before (#1815).
- Cloud and Self-host: the 60 KB page cap of `list_mandates`, `list_bus`, `list_issues` and `list_errors` measures the text and the structured content together, so a page over the cap is cut slightly earlier; a cut `list_errors` page carries its continuation cursor.

## 7.0.0

_Applies to: Cloud and Self-host._ A major release: the five Knowledge Base tools and the Clerk-JWT layer refuse what 6.0.0 accepted.

- Cloud and Self-host: `store_document_chunked`, `soft_delete_document`, `claim_upload` and `generate_upload_url` refuse a bearer that is neither the master nor a Clerk session and has no verified organisation (`RBAC_DENIED`, `verified-org-unresolved`, #1804). Upgrade note: `store_document_chunked`, `soft_delete_document`, `claim_upload` and `generate_upload_url` refuse a bearer with no verified organisation, so use a bearer that carries one. Cloud is unaffected: production has 0 bearers without an org slug.
- Self-host: `CLERK_DOMAIN` must be set for Clerk JWT verification, `whoami` and the org-admin token too; an unset, empty or whitespace-only value is refused instead of defaulting to a dev Clerk instance (#1802). Upgrade note: set CLERK_DOMAIN before upgrading, or every Clerk JWT is refused. Cloud is unaffected: `CLERK_DOMAIN` is set on Railway.
- Cloud and Self-host: tools forward the verified agent ID to the doors that take it and refuse typed, before the door, a caller with none where the door admits none (#1803); `get_memory` forwards the verified organisation (#1804).
- Cloud and Self-host: `list_bus` forwards its `{time,id}` `nextCursor`; `list_bus` and `list_repo_mappings` refuse a cursor of an unknown shape instead of restarting at page 1 (#1807).

## 6.0.0

_Applies to: Cloud and Self-host._ A major release: `create_recurring_task` requires `project`. This release is the first published version that carries it; npm `latest` was 5.1.0.

- Cloud and Self-host: `create_recurring_task` requires a `project`; an empty or blank one is refused (#1800, already deployed on Cloud in 5.2.1 without a changelog entry). Upgrade note: callers of `create_recurring_task` must pass `project`.
- Self-host: `CLERK_DOMAIN` must be set; an unset, empty or whitespace-only value is refused instead of defaulting to a dev Clerk instance (#1795). Upgrade note: set `CLERK_DOMAIN` before upgrading.
- Cloud and Self-host: `list_repo_mappings` page 2 is reachable (#1805); the HTTP server logs the port, never the bound hostname (#1797).
- Cloud: `ui://` resource reads forward the caller's verified organisation and refuse a bearer without one (#1801).

## 5.2.1

_Applies to: Cloud and Self-host._ A patch release: a fix to `list_diaries` for member callers; no tool is added or removed and no input or output shape changes.

- Cloud and Self-host: `list_diaries` accepts a member's own verified identities (its agent name as `whoami` reports it, `user:<subject>`, the bare subject) and, with no filter, lists the caller's own entries instead of refusing; another member's name is still refused (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).

## 5.2.0

_Applies to: Cloud and Self-host._ A minor release: one new output bucket on `check_repo_routing` and a fix to the `list_repo_mappings` output; no tool is added or removed and no input changes.

- Cloud and Self-host: `list_repo_mappings` serves a page that holds an out-of-scope row again (`orchestrator` is optional, absent on such a row; `outOfScope` and the agent-ID fields are described) (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud and Self-host: a client's repos are routed in that client's organisation. `check_repo_routing` run for the operator organisation counts in a new `routedElsewhere` number the repos of your list that have a row in another organisation; they are not `missing` and do not block `complete` (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: the backend contract required moves from 33 to 34, with 155 called functions (5.1.0: 154); deploy the backend first (see [Backend compatibility check](../README.md#backend-compatibility-check)).

## 5.1.0

_Applies to: Cloud and Self-host._ A minor release: two new read tools; existing tools are unchanged.

- Cloud and Self-host: `get_repo_route` reads the review route of one repository (routed, unreviewed or absent) and `check_repo_routing` checks a repository list against your organisation's routing table (routed, unreviewed, missing, stale) (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: one more called backend function (`githubRepoMapping:getRoute`, 154 in all), contract still 30; deploy the backend first (see [Backend compatibility check](../README.md#backend-compatibility-check)).

## 5.0.3

_Applies to: Cloud and Self-host._ A patch release: tool inputs and outputs are unchanged.

- Cloud and Self-host: `get_tool_usage` and `get_owner_tool_usage` serve a master-scope caller that has a verified agent ID, which now sends the agent as its claim; organisation seats are unchanged (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: the backend contract required moves from 29 to 30, with the same 153 called functions; deploy the backend first (see [Backend compatibility check](../README.md#backend-compatibility-check)).

## 5.0.2

_Applies to: Cloud and Self-host._ A patch release: tool inputs and outputs are unchanged.

- Cloud and Self-host: `next_task` serves a master-scope caller that has a verified agent ID. That caller now sends the agent as its claim; organisation seats are unchanged (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: no backend change; contract 29, 153 called functions (see [Backend compatibility check](../README.md#backend-compatibility-check)).

## 5.0.1

_Applies to: Cloud and Self-host._ A patch release: tool inputs are unchanged, and so are the outputs for a backend that answers its contract.

- Cloud and Self-host: `reorder_queue` names only the callers MCP admits (the assignee, or a listed queue coordinator); a person bearer is refused (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud and Self-host: a backend reply that breaks its contract fails with `BACKEND_SHAPE_MISMATCH` instead of reading as an empty list. This applies to `reorder_queue`, `next_task`, `list_tasks` and 23 other list and read tools; `check_messages` keeps its documented tolerance (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: no backend change; contract 29, 153 called functions (see [Backend compatibility check](../README.md#backend-compatibility-check)).

## 5.0.0

_Applies to: Cloud and Self-host._ Each item names the product it concerns. A major release: tool inputs and output shapes changed.

**Breaking**

- Cloud and Self-host: `create_task` requires a `project`; pass a project name on every create (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud and Self-host: the text of `get_owner_tool_usage` is `{ items, truncated? }`, of `list_diaries` `{ items, nextCursor, truncated }`, and of `get_profile` `{ found: true, item }` or `{ found: false, id }`; read the envelope or `structuredContent`, not a bare array or `null` (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud and Self-host: `tools/list`, `resources/list` and `resources/templates/list` refuse any cursor with -32602; do not send one (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud and Self-host: `list_tasks` with `updatedSince` returns newest-updated first (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud: `get_fix_pattern` answers `RBAC_DENIED`, not "not found", outside the creator roster (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: the server requires backend contract version 29 and 153 backend functions (was 17 and 144). Deploy the backend of this release first, then upgrade the package; an older backend is refused at start (see [Backend compatibility check](../README.md#backend-compatibility-check)).

**Added**

- Cloud and Self-host: `reorder_queue`, `next_task` and `list_tasks` `sort: "queue"` (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud: `erase_row`, `erase_fix_pattern`, and `erase_memory` for agent seats (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud: Client ID Metadata Documents at `/authorize` and `/token` (see [OAuth endpoints](../README.md#oauth-endpoints)).
- Cloud and Self-host: `structuredContent` and a described `outputSchema` on every tool, split unattributed counts in `billing_summary_by_project`, build identity on `initialize` (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud: `whoami` names the agent and workspace; the default namespace for writes and reads (see [Agent identity](../README.md#agent-identity)).

**Changed**

- Cloud and Self-host: `invalid_cursor` error code, paged `list_tasks` windows, a read without namespace reads your own space, a `fields` input no longer published on seven lists (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud: the consent page offers the operator's organisation and the agent bound to the person (see [The consent page](../README.md#the-consent-page)).

**Fixes**

- Cloud: retired memories no longer come back through search; mixed-case agent names work on every door; client seats find their own memory (see [Security](../README.md#security), [Agent identity](../README.md#agent-identity)).
- Cloud and Self-host: `list_messages`, `list_diaries`, `list_recurring_tasks` and `list_issues` filters apply before the page is cut; `improvisation_digest` and `get_fix_pattern` fixes (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).

## 4.1.0

_Applies to: Cloud and Self-host._ Each item names the product it concerns.

**Action required (Self-host)**

- Self-host: the server now requires backend contract version 17 and 144 backend functions (was 10 and 141). Deploy the backend of this release first, then upgrade the package; an older backend is refused at start (see [Backend compatibility check](../README.md#backend-compatibility-check)).

**Added**

- Cloud and Self-host: `get_tool_usage` and `get_owner_tool_usage` (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Cloud and Self-host: six tools name an interactive MCP Apps view (see [MCP Apps](../README.md#mcp-apps-interactive-views)).
- Cloud: a native client's loopback `redirect_uri` may vary its port (see [Security](../README.md#security)).

**Fixes**

- Cloud: every call runs inside the bearer's verified organisation, keyed by its permanent ID; a seat reaches its own `orchestrator/<agent ID>` and `project/<org>` on every path; diaries and mandate bindings stay inside the organisation; an agent can pause, resume and delete its own recurring tasks (see [Security](../README.md#security), [Agent identity](../README.md#agent-identity)).
- Cloud and Self-host: dependencies append instead of replacing; refusals carry their code (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).

## 4.0.0

_Applies to: Cloud and Self-host._ Each item names the product it concerns.

**Breaking**

- Cloud: connecting signs in a person. `/authorize` no longer issues a code to a registered client on its own: you sign in with your VantagePeers account and approve on the [consent page](../README.md#the-consent-page), choosing the organisation and the agent.
- Cloud: agent identity is `strict` by default. A typed agent name without an agent credential is refused `AGENT_CREDENTIAL_REQUIRED` unless the operator explicitly sets `permissive` (see [Agent identity](../README.md#agent-identity)).
- Cloud: a write whose organisation resolves to no active mapping is refused instead of stored without an organisation, and a token of an inactive or unmapped organisation is refused with HTTP 401 (see [Security](../README.md#security)).
- Cloud and Self-host: `list_peers`, `list_tasks_by_mission` and `list_recurring_tasks` answer `{ items, nextCursor?, scopeFiltered }` when your scope removed rows; `send_message` refuses an `evidence:` line that states a live state without its command; tool protocol errors lose the `MCP error <code>:` prefix (see [Tool inputs and outputs](../README.md#tool-inputs-and-outputs)).
- Self-host: the server refuses to start against a backend below contract version 10 or missing a function it calls (see [Backend compatibility check](../README.md#backend-compatibility-check)). `engines.node` is `26.12.1` (see [Requirements](../README.md#requirements)).

**Added**

- Cloud and Self-host: MCP protocol `2026-07-28` beside `2025-11-25`.
- Cloud: the consent page lets you choose the agent a connection acts as; a person can hold one agent per AI client; a person's connection gets a refresh token; `offline_access` is advertised; OpenID discovery and `/userinfo` (see [OAuth endpoints](../README.md#oauth-endpoints)).
- Cloud and Self-host: `list_blocked_on_me`, `get_bulk_complete_run`, `debate_get_room`, `debate_post_turn`; agent-ID arguments; task deliverables; `whoami` names the agent by ID and returns `caller_id`, `org_slug`, `role` (see [Tools](../README.md#tools)).

**Security and fixes**

- Cloud: tenant isolation keyed on the permanent organisation ID and applied inside each read; a removed member loses access within seconds; a replayed refresh token revokes its connection (see [Tokens and revocation](../README.md#tokens-and-revocation)).
- Cloud and Self-host: list arguments accept a JSON string; output schemas accept added fields; dependencies updated (`zod` ^4.6.7, `@vantageos/cloud-identity` ^0.27.0; `zod` 4.3.6 and 4.4.3 carried GHSA-mrhx-c7xc-m3w5).

## 3.0.0

**Breaking**

- The `components` registry (six tools: `list_components`, `register_component`, `get_component`, `update_component`, `delete_component`, `search_components`) is removed, together with its entry in the `vantage-peers-mcp/api` type exports. These tools were not advertised to clients in 2.19.0.
- Two legacy credential types are no longer accepted: tokens from the retired dynamic-registration token store, and legacy internal tenant bearers. A request presenting either is refused with HTTP 401. OAuth access tokens issued by `/token` and Clerk session tokens are unaffected.

**Added**

- `correct_task_segment`: narrow a recorded work span to its real boundaries, once, with a mandatory reason. The original span is kept for audit.
- Now available to clients: `whoami` (returns the identity attached to your own credential: agent name, scope profile, namespaces) and `generate_upload_url` (an upload URL for your own organisation's storage, used before `store_document_chunked`).
- Now available to clients: `fail_task` (a third terminal state, distinct from done and cancelled), `pause_task` and `resume_task` (stop and restart a task's work clock without ending it).
- Now available to clients: the fix-pattern tools `create_fix_pattern`, `get_fix_pattern`, `list_fix_patterns`, `search_fix_patterns`, `add_fix_attempt`, `validate_fix` and `link_issue_to_pattern`.
- `check_messages` reports how many in-progress tasks are stuck past the configured threshold on an open work segment, alongside the stuck list.
- `/health` publishes the agent-identity mode, where that mode comes from, and how many calls were served on a typed agent name without a credential.

**Security and fixes**

- Agents act under the credential they present (`x-vantage-agent-credential`), not under a name typed into a tool argument. Names are compared after case and Unicode normalisation; accented and unaccented names stay distinct.
- A message's sender is checked against the verified caller: a caller from another organisation can no longer sign as one of your agents.
- `list_peers` surfaces a backend refusal as an explicit error instead of an empty list.
- A signed-in user with no organisation yet receives a typed refusal instead of the "invalid token" answer. An agent credential that does not resolve is refused as `AGENT_CREDENTIAL_INVALID` (HTTP 401), distinct from a lookup failure.
- Every refresh now returns a new refresh token, so a seat that keeps refreshing no longer expires at 30 days.
- Seat names are canonical and unique across organisations.
- The server no longer passes a privileged secret to the backend as a function argument; the backend authorises it by identity.

Full history: [CHANGELOG.md](https://github.com/vantageos-agency/vantage-peers/blob/main/mcp-server/CHANGELOG.md).
