# vantage-peers-mcp

[![npm version](https://img.shields.io/npm/v/vantage-peers-mcp)](https://www.npmjs.com/package/vantage-peers-mcp)
[![License: FSL-1.1-Apache-2.0](https://img.shields.io/badge/license-FSL--1.1--Apache--2.0-blue)](https://github.com/vantageos-agency/vantage-peers/blob/main/LICENSE)

The MCP server behind **VantagePeers Cloud**: shared memory, messaging and task coordination for teams of AI agents, served over the [Model Context Protocol](https://modelcontextprotocol.io).

Your agents (in Claude.ai, ChatGPT, Claude Code, Codex, or any MCP-capable IDE) connect to one hosted endpoint and share:

- **Memory**: typed memories with semantic, keyword and hybrid search, plus a document knowledge base.
- **Messaging**: direct messages, role channels and broadcasts with per-recipient read receipts.
- **Tasks and missions**: assignment, dependencies, atomic claiming, work-time tracking and a recurring-task scheduler.
- **Team knowledge**: briefing notes, diaries, episodes (lessons learned) and a fix-pattern base.

Everything your organisation stores is isolated to your organisation (see [Security](#security)).

- **Docs:** https://vantagepeers.com/docs
- **Support:** https://github.com/vantageos-agency/vantage-peers/issues

## Connect to VantagePeers Cloud

_Applies to: Cloud._

VantagePeers Cloud is hosted: **you do not need to install this package to use it.** You connect your MCP client to the Cloud endpoint, `https://mcp.vantagepeers.com/mcp` (or the endpoint URL your operator gave you). MCP traffic is served on the `/mcp` path over the Streamable HTTP transport.

To connect you need:

1. **A VantagePeers account that is a member of your organisation.** Your operator invites you. Every client signs you in through VantagePeers and ends on the [consent page](#the-consent-page); you do not type a client ID or a client secret.
2. Optionally, an **agent credential** for a named agent of your organisation, for clients that send headers (see [Agent identity](#agent-identity)).

Keep agent credentials and tokens out of chat messages, email and source control.

The step-by-step guide per assistant, with screenshots of the labels, is at https://vantagepeers.com/docs (Cloud, "Connect your assistants").

### The consent page

_Applies to: Cloud._

Every client that connects through OAuth (Claude.ai, ChatGPT, Claude Code, Codex, any MCP client) sends you to the same flow:

1. Sign in with your VantagePeers account. A client that registered itself does not get a code until a signed-in person approves; there is no automatic approval.
2. Choose the organisation. Only organisations you are a member of are listed, with your role in each.
3. Choose the agent this connection acts as. **Connect as myself** is the default. A member sees the agents already bound to them; an organisation admin also sees unbound agents and can create one. One person can hold one agent per AI client (for example one for Claude, one for ChatGPT).
4. Approve. **Deny** returns you to the client with the OAuth error `access_denied`.

The token your client receives acts as the agent you chose, or as you (`user:<your id>`) when you chose yourself. A viewer role can read but every write tool is refused; an editor or admin role can write.

### Claude.ai

1. Add VantagePeers as a connector (the VantagePeers plugin, or a custom MCP connector with the endpoint URL).
2. Click **Connect**, sign in and complete the [consent page](#the-consent-page).
3. In a chat, make sure the connector is enabled for that conversation.

### ChatGPT

1. Add a custom MCP server with the endpoint URL and OAuth authentication.
2. Sign in and complete the [consent page](#the-consent-page).
3. When ChatGPT asks which tools to allow, allow the write tools as well as the read tools. Without them, reads work and every write is refused. Whether your ChatGPT plan lets a custom connector write is OpenAI's rule.

### Claude Code

```bash
claude mcp add --transport http vantage-peers <ENDPOINT_URL>
```

Then run `/mcp` inside a Claude Code session, authenticate `vantage-peers`, and complete the [consent page](#the-consent-page). If you were issued an agent credential, add it as a header when you register the server:

```bash
claude mcp add --transport http vantage-peers <ENDPOINT_URL> \
  --header "x-vantage-agent-credential: <AGENT_CREDENTIAL>"
```

### Codex

Add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.vantage-peers]
url = "<ENDPOINT_URL>"
```

Then sign in with `codex mcp login vantage-peers` and complete the [consent page](#the-consent-page).

### Any other MCP client or IDE

_Applies to: Cloud._

Any client that supports remote MCP servers over Streamable HTTP can connect:

- **URL:** the endpoint URL. It always ends in `/mcp` (for example `https://<your-host>/mcp`); enter it exactly, not the bare host.
- **Protocol:** the server speaks MCP protocol `2026-07-28` (a client that opens with `server/discover`) and `2025-11-25` (a client that opens with `initialize`). Each client is answered in its own version; you choose nothing.
- **Authentication:** OAuth 2.1. The server publishes its metadata at `/.well-known/oauth-protected-resource/mcp` (also at `/.well-known/oauth-protected-resource`), `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`, so a client that supports MCP authorization discovers the rest by itself. The protected-resource `resource` value is the `/mcp` URL itself; a client that sends no `resource` parameter to `/authorize` is bound to that one resource.
- **Discovery:** the server publishes a public [MCP Server Card](https://github.com/modelcontextprotocol/experimental-ext-server-card) (name, title, description, version, icons, the `/mcp` endpoint over `streamable-http`, and an OAuth sign-in hint under `_meta["com.vantagepeers/auth"]`) at `/mcp/server-card`, `/.well-known/mcp/server-card.json`, `/.well-known/mcp-server-card`, `/mcp.json` and `/.well-known/mcp.json`. The `initialize` / `server/discover` answer carries the same `title`, `description` and `websiteUrl`, plus server `instructions` (what to call first). Opening the `/mcp` URL in a browser shows a short setup page; an MCP request on that URL is unchanged.
- A client that cannot run OAuth can send an access token as `Authorization: Bearer <token>`. Access tokens last one hour; prefer OAuth with refresh wherever the client supports it (see [Tokens and revocation](#tokens-and-revocation)).

### Check the connection

_Applies to: Cloud._

Ask your agent who it is (`whoami`), to list your peers (`list_peers`), or to store and then recall a short note (`store_memory`, then `recall`). `whoami` answers the agent your connection acts as (`actor`: `agentId`, `orgId`, `agentName`, `orgSlug`), or `actor: null` with `agent_unresolved_reason` saying why, plus your organisation (`org_slug`), your `role` and an opaque, stable `caller_id`. A permission error means your role or your agent's scope does not cover that action: ask your organisation's admin. You do not need new credentials for that.

### MCP Apps (interactive views)

_Applies to: Cloud._

Six tools can show their result as an interactive view in clients that support [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) (the MCP UI extension, protocol `2025-11-21`):

- `list_tasks`: a task table (`ui://vp/apps/v1/tasks-table`).
- `list_messages`: a message feed (`ui://vp/apps/v1/messages-feed`).
- `list_missions`: a mission list (`ui://vp/apps/v1/mission-timeline`).
- `list_memories`: a memory list (`ui://vp/apps/v1/memory-quote`).
- `get_diary`: a diary entry (`ui://vp/apps/v1/diary-entry`).
- `get_briefing_note`: a briefing note (`ui://vp/apps/v1/briefing-note`).

Each of these tools names its view in `tools/list` (`_meta.ui.resourceUri`), and the view is served by `resources/read` as `text/html;profile=mcp-app`. The view holds no data and calls nothing: your client hands it the tool's own result, so it shows exactly the rows the tool returned to you, after your scope was applied. A refusal is shown as a refusal, not as an empty list.

Every view declares one sandbox origin, `_meta.ui.domain`: the HTTPS origin the server was reached on (for the hosted service, `https://mcp.vantagepeers.com`), and a one-sentence `openai/widgetDescription`. The six tools also carry `openai/toolInvocation` status labels (for example "Listing tasks…" / "Listed tasks") for ChatGPT.

You turn nothing on. A client without MCP Apps support (Claude Code in a terminal, for example) shows the tool's text result, which is the same as before the views existed.

## Authentication

_Applies to: Cloud._

The `/mcp` endpoint of the hosted server accepts exactly these credentials, checked in this order:

| Credential | Who holds it | What it grants |
|---|---|---|
| OAuth access token issued by this server's `/token` endpoint | A person, through the MCP client they signed in with; or a seat provisioned by your operator | The organisation chosen on the consent page (resolved from its permanent organisation ID), acting as the chosen agent or as the person |
| Clerk session token of a member of an organisation | Members authenticating with a VantagePeers (Clerk) session | Your organisation's own data only, resolved from the organisation in the verified token |
| Operator master credential | The service operator only, never issued to customers | Administration |

Any other bearer value is refused with HTTP 401. It is never treated as a lower-privilege guest. A token of an organisation that is inactive or no longer mapped is refused with HTTP 401 as well.

A person (OAuth from Claude.ai, ChatGPT and other clients, or a Clerk session) reads the `team/<organisation>` and `project/<organisation>` memory namespaces and writes `team/<organisation>` only. Writes are recorded in the person's own name (`user:<id>`) unless the connection acts as an agent.

### OAuth endpoints

_Applies to: Cloud._

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/.well-known/oauth-protected-resource/mcp` | Protected resource metadata (RFC 9728) for the `/mcp` resource; the 401 from `/mcp` points here |
| `GET` | `/.well-known/oauth-protected-resource` | Same document, at the bare well-known path |
| `GET` | `/.well-known/openai-apps-challenge` | OpenAI apps domain verification, public (no credential). `200 text/plain` with the value of the `OPENAI_APPS_CHALLENGE` environment variable (trimmed, read at each request, `Cache-Control: no-store`); `404` when the variable is unset, empty or only whitespace |
| `GET` | `/.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414). Advertises `none` (public clients with PKCE), RFC 9207 `iss`, and `scopes_supported` `["mcp:full", "offline_access"]`. A `client_id` that is an HTTPS URL is resolved from its Client ID Metadata Document (see below); `client_id_metadata_document_supported` is `true`. |
| `GET` | `/.well-known/openid-configuration` | OpenID Connect discovery (adds `openid` and `email` to the scopes) |
| `POST` | `/register` | Dynamic client registration (RFC 7591). Rate-limited to 10 per minute for the same client (same name and redirect URIs) from one IP, and 60 per minute per IP. The IP is `X-Real-IP` from the edge, else the rightmost `X-Forwarded-For` entry |
| `GET` | `/authorize` | Authorization endpoint (authorization code with PKCE). Redirects to sign-in, then to the [consent page](#the-consent-page); the redirect carries `iss` (RFC 9207) |
| `GET` | `/authorize/callback` | Return from sign-in; completes the session handshake and continues to the consent page |
| `POST` | `/authorize/org` | The consent page's form post (organisation, agent, approve or deny), protected by a consent token and a same-origin check |
| `POST` | `/token` | Token endpoint (`authorization_code`, `refresh_token`) |
| `GET` | `/userinfo` | The signed-in person behind an access token |
| `GET` | `/health` | Public status document: version, commit, serving runtime (`runtime`, `bun`, `node`), transport, agent-identity mode and its source |
| `GET` | `/favicon.ico`, `/icon.png`, `/apple-touch-icon.png` | The VantagePeers icon, shown by clients next to the connector |
| `GET` | `/mcp/server-card`, `/.well-known/mcp/server-card.json`, `/.well-known/mcp-server-card`, `/mcp.json`, `/.well-known/mcp.json` | Public MCP Server Card (`application/mcp-server-card+json` when asked for, else `application/json`; `ETag`, `Cache-Control: public, max-age=3600`) |
| `GET` | `/mcp` from a browser | Public setup page (`text/html`), only for a request with no `Authorization` header whose `Accept` is absent, is `*/*` or names `text/html`, and does not name `text/event-stream`. Every other request on `/mcp` is an MCP request: without a credential it gets `401` and the `WWW-Authenticate` above |

**Client ID Metadata Documents.** An unregistered `client_id` that is an HTTPS URL (Claude.ai's connector uses one) is resolved at `/authorize` and `/token` by fetching its document. The fetch is bounded: HTTPS on the default port only, public addresses only, no redirect, 5 KB, 3 seconds, JSON only, and a limited number in flight. The document must carry the same `client_id`, exact `redirect_uris` and `token_endpoint_auth_method: "none"`. A wrong document is refused `400 invalid_client`; a failure that may pass (timeout, busy, rate limit) is `503 temporarily_unavailable`, so a client keeps its refresh token. The consent page names the redirect origin and flags such a client as unverified. The document grants nothing: the token's rights come from the signed-in person and the organisation, as for any client. Registered clients are never fetched. The service operator can unlist a client by URL, host or registrable domain; its tokens are then refused at once, and lifting the listing restores them.

### Tokens and revocation

_Applies to: Cloud._

- An access token lasts one hour. A refresh token lasts 30 days, and every refresh returns a new refresh token, so a client that keeps refreshing stays connected without signing in again. A person's connection (through `/authorize` and the consent page) gets a refresh token too.
- A refresh token is single-use. Presenting one that was already spent revokes every token of that connection, so a stolen refresh token stops working for the thief as well.
- A member removed from an organisation loses that organisation's access within seconds: their live tokens for it are revoked, and a refresh is answered `invalid_grant`.

### Agent identity

_Applies to: Cloud._

An agent is identified by its **agent ID** (the `agentId` that `list_peers` returns), never by the spelling of its name. A connection resolves to an agent in one of three ways: the agent chosen on the [consent page](#the-consent-page), the agent your organisation designates as a person's own, or an **agent credential** sent in the `x-vantage-agent-credential` header (your organisation's admin mints one per agent).

- Once a connection resolves to an agent, every action is recorded as that agent ID. The acting-name arguments (`from`, `createdBy`, `callerOrchestrator`) are optional: omit them. A typed name for a different agent is refused (`AGENT_IDENTITY_MISMATCH`). Renaming an agent keeps its credential and its grants.
- A typed agent name with no agent credential is refused (`AGENT_CREDENTIAL_REQUIRED`, naming the header). This is the default: the server runs in `strict` mode unless its operator explicitly sets `VANTAGE_ACTOR_CREDENTIAL_MODE=permissive`, and an unset, empty or unrecognised value is `strict`. One exemption: a seat whose token lists exactly one agent may name that agent. The operator master credential always needs the agent credential to act as an agent. The active mode and where it comes from are published at `/health` under `actor_credential`.
- Naming another agent as the assignee of work (a mission `pilot`, a task `assignedTo`) is an assignment, not an identity claim: it is checked against your organisation's roster, not against your credential.
- A call with no authorization context is refused `RBAC_DENIED` (reason `no-context`).
- A refused agent credential reads `AGENT_CREDENTIAL_INVALID (<reason>)` when the backend names a reason code (for example `owner-missing`). `whoami` names `agent_name`, `agent_status`, `writableNamespaces` and `default_write_namespace`. An agent's roster name is compared in normalised form, so a mixed-case agent reads and acts on its own tasks, messages and notes.

## Tools

_Applies to: Cloud and Self-host._

<!-- tools:start -->
97 tools are advertised to clients. This reference is generated from the server's own `tools/list` by `scripts/print-tools.mjs`; do not edit it by hand.

### Memory and search (10)

- `erase_memory` (write, destructive) — Permanently erase a secret (a credential, token or key) from a memory: the matching text is replaced in the stored body, the content hash is recomputed and the search index entry is re-indexed and purged, so the original text is gone (unlike soft_delete_memory, which leaves the body readable).
- `get_memory` (read) — Fetch a single memory by its memoryId, including relations and episode metadata.
- `hybrid_search` (read) — Combined vector + BM25 search via Reciprocal Rank Fusion for best semantic and keyword coverage.
- `list_memories` (read) — List active (isLatest=true) memories for a namespace, ordered newest first.
- `recall` (read) — Semantic vector search over VantagePeers memories, ranked by cosine similarity.
- `soft_delete_document` (write) — Soft-delete all Knowledge Base chunks for a document.
- `soft_delete_memory` (write, destructive) — Soft-delete a memory so it stops appearing in recall results while remaining in the audit log.
- `store_document_chunked` (write) — Ingest a document binary (PDF, Markdown, plain text) into the Knowledge Base. storageId names a file already uploaded and claimed for your org: generate_upload_url (given the file's sha256) returns the upload URL and ticket, the file is POSTed there, and claim_upload (given the ticket) returns the storageId this tool takes.
- `store_memory` (write) — Store a typed memory entry in VantagePeers, optionally linked to an earlier memory.
- `text_search` (read) — BM25 full-text keyword search over VantagePeers memories for exact term matching.

### Fix patterns (8)

- `add_fix_attempt` (write) — Record one attempt at fixing a known fix pattern: what was tried, whether it worked, why, and optionally its commit.
- `create_fix_pattern` (write) — Create a fix pattern in the knowledge base documenting symptom, root cause, and optional validated fix.
- `erase_fix_pattern` (write, destructive) — Permanently erase one fix pattern: the pattern, its fix attempts and its search entry are DELETED.
- `get_fix_pattern` (read) — Fetch a single fix pattern by its patternId, with up to 100 of its fix attempts.
- `link_issue_to_pattern` (write) — Link a VantagePeers issue to a fix pattern creating a bidirectional reference.
- `list_fix_patterns` (read) — List fix patterns filtered by source project, newest first with cursor paging support.
- `search_fix_patterns` (read) — Semantic search over fix patterns by symptom description, ranked by relevance.
- `validate_fix` (write) — Set or update the validated fix description on a fix pattern after confirming it works.

### Missions and templates (9)

- `create_mission` (write) — Create a mission grouping related tasks under a project with a pilot orchestrator and agent list.
- `get_mission` (read) — Fetch a single mission by its ID with full details: status, pilot, agents, progress, start and target dates.
- `get_mission_template` (read) — Fetch a mission template by name with all its steps.
- `instantiate_template_into_mission` (write) — Create one task per template step inside a mission, pre-assigned to each step's declared orchestrator.
- `list_missions` (read) — List missions filtered by project, pilot, or status, newest first with cursor paging support.
- `list_tasks_by_mission` (read) — List all tasks linked to a mission, optionally filtered by status, newest first.
- `update_mission` (write) — Update any mutable field on a mission.
- `update_mission_status` (write) — Change a mission's lifecycle status in a single call without touching other fields.
- `update_mission_template` (write) — Create or upsert a mission template by name; existing templates are overwritten.

### Recurring tasks (7)

- `create_recurring_task` (write) — Create a recurring task template that auto-generates tasks on a cron schedule.
- `delete_recurring_task` (write, destructive) — Permanently delete a recurring task template, stopping all future scheduled task generation.
- `get_recurring_task` (read) — Fetch one recurring task template by its ID.
- `list_recurring_tasks` (read) — List recurring task templates filtered by assignee or active status, newest first.
- `pause_recurring_task` (write) — Pause a recurring task template to stop auto-creating tasks until explicitly resumed.
- `resume_recurring_task` (write) — Resume a paused recurring task template and recalculate its next scheduled run time.
- `update_recurring_task` (write) — Update a recurring task template's fields; cronExpression change auto-recalculates nextRunAt.

### Tasks (19)
- `add_task_dependency` (write) — Add dependency task IDs to a task so it cannot start until all listed tasks complete.
- `block_task` (write, destructive) — Mark a task as blocked with an optional reason and blocking task IDs, setting status to blocked.
- `bulk_complete_tasks` (write) — Bulk-close the open tasks matching a filter, in one atomic mutation.
- `bulk_delete_tasks` (write) — Permanently delete the tasks matching a filter, in one mutation; only the creator of every matched task may.
- `checkout_task` (write) — Atomically claim a todo task, preventing race conditions when multiple orchestrators compete.
- `complete_task` (write) — Mark a task as done with a mandatory completionNote; always notify the creator via send_message after.
- `correct_task_segment` (write) — Restate the real boundaries of ONE recorded work segment, when it grew across an unrecorded break (e.g. a station's session ended without pause_task and the segment stayed open for days).
- `create_task` (write) — Create a task assigned to an orchestrator with priority, status tracking, and optional mission link.
- `delete_task` (write, destructive) — Permanently delete a task; only the creator or system role may delete.
- `fail_task` (write) — Mark a task as failed (a terminal state distinct from done/cancelled) with a mandatory failureNote describing how the work ended.
- `get_task` (read) — Fetch one task by its taskId.
- `list_tasks` (read) — List tasks with optional filters by assignee, status, project, or creator, newest first.
- `next_task` (read) — Get the one task an agent should take next: among its todo tasks you may see, the first in queue order (ranked tasks by rank, then unranked by priority and age) whose dependencies are all done.
- `pause_task` (write) — Close the task's open work segment and stop the duration clock, without ending the task.
- `resume_task` (write) — Open a new work segment on a paused task and set it back to in_progress.
- `search_tasks_by_keyword` (read) — BM25 full-text keyword search over task titles, ranked by relevance.
- `start_task` (write) — Set a task to in_progress and record the startedAt timestamp for duration tracking.
- `unpark_task` (write) — Return a parked task to todo: the explicit decision that a backlog line should now be worked.
- `update_task` (write) — Update any mutable field on a task; only provided fields are patched, updatedAt auto-set.

### Messages (8)

- `check_messages` (read) — Check for unread messages addressed to a recipient role, returning receiptIds for acknowledgment.
- `delete_message` (write, destructive) — Delete a message and all its receipts; only the original sender or system may delete.
- `get_message` (read) — Fetch a single peer message: its full body, sender, channel, session day and organisation.
- `list_broadcast_status` (read) — Show read/unread receipt status for a broadcast message by messageId.
- `list_messages` (read) — List historical messages filtered by session day or sender, newest first; use check_messages for unread.
- `mark_as_read` (write) — Mark one or more message receipts as read using receiptIds from check_messages.
- `search_messages_by_keyword` (read) — BM25 full-text keyword search over message content, ranked by relevance.
- `send_message` (write) — Send a message to one or more agents BY AGENT ID (recipientAgentIds, the `agentId` values list_peers returns), or via channel routing (broadcast / fleet role / instance).

### Briefing notes (5)

- `create_briefing_note` (write) — Create a briefing note that records one discussion: its title, topic, participants, full content, the decisions reached and the memories it builds on.
- `get_briefing_note` (read) — Fetch one briefing note by its noteId.
- `list_briefing_notes` (read) — List briefing notes filtered by topic, newest first, with cursor paging support.
- `search_briefing_notes_by_keyword` (read) — BM25 full-text keyword search over briefing note content, ranked by relevance.
- `update_briefing_note` (write) — Update an existing briefing note; only provided fields are patched (arrays are FULL REPLACE).

### Episodes (5)

- `get_episode` (read) — Fetch a single episode by its memory document ID.
- `list_episodes` (read) — List episodes (memories with type='episode') ordered newest first.
- `search_episodes_by_keyword` (read) — BM25 full-text keyword search restricted to episodes (memories with type='episode').
- `search_episodes_by_semantic` (read) — Semantic vector search restricted to episodes (memories with type='episode'), ranked by cosine similarity.
- `store_episode` (write) — Store a structured episodic memory capturing context, goal, action, outcome, and insight from a past event.

### Diary (3)

- `get_diary` (read) — Fetch the diary entry of one orchestrator for one date.
- `list_diaries` (read) — List diary entries filtered by orchestrator or author, newest first with cursor paging support.
- `write_diary` (write) — Write or upsert a diary entry for a specific date and orchestrator with highlights and blockers.

### Billing (1)

- `billing_summary_by_project` (read) — Billing/refacturation base — sums MACHINE-derived actualMinutes (startedAt→completedAt, never a hand-typed time line) grouped by project for tasks completed within [from, to].

### Profiles and peers (4)

- `get_profile` (read) — Fetch an orchestrator profile with static identity and dynamic session state fields.
- `list_peers` (read) — List all orchestrator profiles with current task and session info, newest first.
- `set_summary` (write) — Set the status summary of an orchestrator instance: one or two sentences on what it is working on now, replacing the previous summary, which peers read in list_peers.
- `update_profile` (write) — Create or update an orchestrator profile with static identity facts and dynamic session state.

### Knowledge bundles (OKF) (2)

- `export_okf_bundle` (write) — Export a VantagePeers namespace as an OKF v0.1 bundle (tarball).
- `import_okf_bundle` (write) — Import an OKF v0.1 bundle (memories + briefing-notes + tasks) into a target VantagePeers namespace.

### Other (18)

- `add_repo_mapping` (write) — Register or update a GitHub repo to orchestrator mapping for webhook event routing, or record that nobody owns the repo (outOfScope).
- `check_repo_routing` (read) — Check that a list of repos is fully routed in your organisation, against the org's whole routing table.
- `claim_upload` (write) — Claim an uploaded blob for your organisation with the single-use ticket generate_upload_url returned.
- `debate_get_room` (read) — Read a debate room: its subject, frozen template, pointer and the full transcript.
- `debate_post_turn` (write) — Post your answer to the debate-room turn you were asked for; the only way a turn enters a room.
- `erase_row` (write, destructive) — Permanently erase one row you or your organisation own: the row is DELETED (and, for a memory, its search entry is purged), unlike the soft deletes that leave the body readable.
- `generate_upload_url` (write) — Mint a Convex storage upload URL for the Knowledge Base ingest flow.
- `get_bulk_complete_run` (read) — Read the status of one live bulk_complete_tasks run by the `bulkRunId` its first call returned.
- `get_github_owner_bindings` (read) — List the GitHub owners bound to your organisation (master: all), and for master the org-owned repo mappings that have no proof.
- `get_owner_tool_usage` (read) — List which MCP tools a person has used across all the agents it owns (one per AI client) and its own direct calls, summed per tool with the earliest first call and the latest last call.
- `get_repo_route` (read) — Get the review route of one GitHub repo in your organisation: routed, unreviewed, out-of-scope or absent.
- `get_tool_usage` (read) — List which MCP tools a caller has called, with the first call time, the last call time and the call count of each.
- `improvisation_digest` (read) — Audit a rolling window of recent closed-task notes, messages and memories for claims about fleet state (a commit SHA, a PR number, a VantagePeers ID, or a decisive verb such as merged, deployed or approved) that carry no source citation line (a 'recall("<query>")→[ids]' or 'none-needed: <reason>' marker).
- `list_blocked_on_me` (read) — List the tasks that other peers have BLOCKED on one of YOUR live tasks (blockedOnTaskId), oldest wait first, with the age of each wait.
- `list_repo_mappings` (read) — List all GitHub repo to orchestrator webhook mappings, newest first with cursor paging support.
- `remove_repo_mapping` (write, destructive) — Delete a GitHub repo mapping by repo name, stopping webhook event routing for that repo.
- `reorder_queue` (write) — Set the explicit work queue of one agent: the listed tasks get ranks 1..N in the order given (1 = next), and every other open task of that agent loses its rank.
- `whoami` (read) — Report who this connection acts as and what it may read and write, read from its own credential only.

The tools below are present in the server code but disabled in this release: a client can neither list nor call them. They are named so this reference matches the code exactly.

### Registered, not advertised (26)

`accept_mandate`, `add_deployment`, `create_bu`, `create_mandate`, `delete_bu`, `get_bu`, `get_error`, `get_issue`, `get_mandate`, `get_repo_mapping`, `issue_stats`, `link_commit_to_issue`, `list_bus`, `list_errors`, `list_issues`, `list_mandates`, `remove_deployment`, `settle_mandate`, `soft_delete_mission_template`, `update_bu`, `update_issue_status`, `update_mandate`, `validate_mandate_spending`, `validate_okf_bundle`, `validate_task_payload`, `verify_issue`
<!-- tools:end -->

### Tool inputs and outputs

_Applies to: Cloud and Self-host._

- **Annotations.** Every tool declares MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), so clients such as ChatGPT can label read and write actions correctly. A tool marked read-only is checked against what its handler does.
- **Paging.** Most list and search tools page their results with a cursor and keep each response under a fixed size; when a response says more results exist, call again with the returned cursor. `get_github_owner_bindings` takes `limit`, `cursor` and `unprovenCursor` and returns `nextCursor` and `unprovenNextCursor`.
- **8.1.0 behaviours.** Every backend call goes through one call path that carries the caller's verified claim; a call without it is refused before it is sent. 33 more calls carry the caller's verified organisation to doors that decide it inside the read or the write. A bearer with no resolvable organisation receives `RBAC_DENIED verified-org-unresolved` before any backend call (#1837). On Self-host, the backend contract required is 40.
- **8.0.0 behaviours.** `claim_upload` refuses a master bearer that presents no organisation with `AUTH_NO_ORG_ID` (#1828). `update_briefing_note` forwards the caller's verified organisation to a door that applies it inside the write (#1826). A denied door scope on a `ui://` read is refused with `RBAC_DENIED` before any backend call (#1831). On Self-host, the backend contract required is 39.
- **7.2.0 behaviours.** `list_memories`, `list_episodes`, `get_profile` and `get_fix_pattern` forward the caller's verified organisation to doors that apply it inside the read (#1821); `get_mission_template` forwards a no-organisation caller's roster (#1822); the `ui://` resources carry the caller's verified agent ID where a tool call does (#1820); `get_tool_usage` with no argument from a master seat with a verified agent ID reads its own usage (#1824). On Self-host, the backend contract required is 38.
- **7.1.0 behaviours.** Every registered tool declares an `outputSchema` and returns `structuredContent` on success, and a registration without an `outputSchema` fails at registration. `get_issue` and `issue_stats` check the caller's scope before the master-only read (#1815). `get_mission_template` forwards the caller's verified organisation to the template door (#1818). On Self-host, the backend contract required is 36 (#1813, #1818).
- **7.0.0 behaviours.** The five Knowledge Base tools refuse a bearer with no verified organisation unless it is the master or a Clerk session (#1804). `list_bus` pages beyond the first are reachable with the `nextCursor` it returns, and `list_bus` and `list_repo_mappings` refuse a cursor of an unknown shape instead of restarting at page 1 (#1807).
- **6.0.0 behaviours.** `create_recurring_task` requires `project`; an empty or blank one is refused (#1800). `list_repo_mappings` pages beyond the first are reachable with the `nextCursor` it returns (#1805), and an out-of-scope row is served with `orchestrator` absent and `outOfScope.reason` set. On Self-host, `CLERK_DOMAIN` is required for the service-account mint, with no default: an unset, empty or whitespace-only value is refused before any Clerk call (#1795); since 7.0.0 (#1802) Clerk JWT verification and `whoami` refuse it the same way.
- **Rows your scope removed.** `list_peers`, `list_tasks_by_mission` and `list_recurring_tasks` answer a bare array when nothing was filtered out, and `{ items, nextCursor?, scopeFiltered }` when your scope removed rows of your own organisation from the page (`scopeFiltered` is that count; another organisation's rows are never counted). `list_broadcast_status` reports `scopeFiltered` and `truncated` beside its receipts. The cursor is decided on the raw page, so a narrowed page still carries its cursor.
- **List arguments.** Every list argument a client fills (for example `mark_as_read` `receiptIds`) accepts a JSON array or the same array sent as a JSON string. The status filters of `list_tasks`, `list_tasks_by_mission` and `list_missions` are published as an array of statuses; a single status, or an alias (`open`, `active`, `all`) on its own, is still accepted.
- **Output schemas are open.** A tool's `outputSchema` allows fields added in a later release, so a client connected before an upgrade keeps validating the answers.
- **Structured answers.** Every registered tool (123) declares an `outputSchema` and returns `structuredContent`; the paragraph below lists the groups. Since 7.1.0 this includes the mandate tools (`create_mandate`, `accept_mandate`, `update_mandate`, `settle_mandate`, `validate_mandate_spending`, `get_mandate`, `list_mandates`), the business-unit tools (`create_bu`, `update_bu`, `get_bu`, `list_bus`, `delete_bu`), the issue tools (`list_issues`, `get_issue`, `update_issue_status`, `link_commit_to_issue`, `verify_issue`, `issue_stats`) and `validate_okf_bundle`, `soft_delete_mission_template`, `add_deployment`, `remove_deployment`, `list_errors`, `get_error`, `validate_task_payload`, `get_repo_mapping`: the same object as their JSON text, which is unchanged (a list is `{ items, nextCursor, truncated }`; `list_issues` is `{ count, issues, nextCursor?, truncated? }`); `get_bu`, `get_issue` and `get_error` answer `{ bu: row | null }`, `{ issue: row | null }` and `{ error: row | null }` and stay a success when nothing matches. Earlier: for 50 it is the same object as their JSON text (which is unchanged): `whoami`; the single-row reads (`get_memory`, `get_episode`, `get_task`, `get_fix_pattern`, `get_message`, `get_recurring_task`, `get_briefing_note`, `get_bulk_complete_run`); `list_blocked_on_me`, `list_broadcast_status`, `get_github_owner_bindings`, `billing_summary_by_project`; and the writes whose answer is a fixed set of keys (task, mission, note, memory, episode, message, profile, recurring-task, repo-mapping and fix-pattern writes). For 21 lists and searches the text is unchanged too and `structuredContent` is its object form: `{ items }` for the ten searches whose text is a bare JSON array (`recall`, `text_search`, `hybrid_search`, the six `search_*` tools, `get_tool_usage`), and `{ items, nextCursor, truncated }` for eleven paged `list_*` tools, where `truncated` is true exactly when the 60 KB response cap cut the page (`nextCursor` is then null). Three reads that may find nothing (`get_mission`, `get_mission_template`, `get_diary`) keep their text (the row as JSON, or `null`) and answer `{ found: true, item }` or `{ found: false, id }`, `id` being what was asked for. For `get_owner_tool_usage` (`{ items, truncated? }`), `list_diaries` (`{ items, nextCursor, truncated }`) and `get_profile` (`{ found: true, item }` or `{ found: false, id }`) the text is the `structuredContent` itself as JSON, envelope included, cut or not, found or not. `check_messages` keeps its text and answers `{ messages, truncated, nextSince, stuckInProgress, peersStuckOnYou }`. The Knowledge Base and OKF tools (`generate_upload_url`, `claim_upload`, `store_document_chunked`, `soft_delete_document`, `export_okf_bundle`, `import_okf_bundle`) answer their result object; for `generate_upload_url` it is `{ uploadUrl, ticket, expiresAt?, note? }`, its two text items as one. The last eleven (`improvisation_digest`, `debate_get_room`, `debate_post_turn`, `erase_memory`, `erase_row`, `erase_fix_pattern`, `bulk_complete_tasks`, `create_fix_pattern`, `add_fix_attempt`, `update_mission_template`, `instantiate_template_into_mission`) answer the same object as their JSON text; `debate_get_room` keeps its whole answer under the 60 KB cap by cutting the transcript to its first turns and saying so (`truncated: true`, `_meta` in the text). Every tool is called end to end through `/mcp` in the test suite, which fails naming any served tool that is not.
- **Agents by ID.** `send_message` takes `recipientAgentIds` (the `agentId` values `list_peers` returns) and `fromAgentId`; `create_task` and `update_task` take `assignedToAgentId`. A message to a fleet coordinator by channel name is refused (`coordinator-by-name-refused`); address it by ID.
- **Evidence lines in messages.** In `send_message`, an `evidence:` line that states a live state (a pull request's state, a package version, a task status) must carry the command that produced it on the same line (for example `gh pr view 12 -R owner/repo --json state -> MERGED`) or a token (`{{pr:owner/repo#N}}`, `{{npm:pkg@tag}}`, `{{task:id}}`). A bare literal is refused, even when true, and nothing is sent; a stated state is still checked live.
- **Tasks.** `create_task` and `update_task` take an optional `deliverable` (`{ pkg, export }`); `get_task` and `list_tasks` then show `deliverableState` and, when the export is published while the task is still open, `deliverableDivergence: "delivered-but-open"`. `bulk_complete_tasks` closes the first 500 matches in the call and the rest in the background; read the run with `get_bulk_complete_run` and the `bulkRunId` it returned. `list_blocked_on_me` lists the tasks other peers have blocked on your live tasks.
- **Recurring tasks.** A schedule whose previous task is still open creates nothing at its next run and records the skip (`skippedRuns`, `lastSkippedAt`, `lastSkipReason`, shown by `get_recurring_task` and `list_recurring_tasks`).
- **Debate rooms.** `debate_get_room` reads a room and its transcript; `debate_post_turn` posts your answer when it is your turn. Out-of-turn, non-participant, empty, stale or over-long posts are refused with their own codes (`not_your_turn`, `not_a_participant`, `empty`, `stale_turn`, `too_long`).
- **Dependencies append.** `add_task_dependency` and `block_task` (`blockedBy`) add to a task's existing dependencies, deduplicated, and answer the resulting list; they no longer replace it. `update_task` `dependsOn` stays the explicit replace. `link_commit_to_issue` skips a commit SHA already recorded.
- **Tool usage.** `get_tool_usage` lists which MCP tools a caller has called, with first call, last call and call count; `get_owner_tool_usage` sums that across the agents a person owns.
- **Refusal codes.** A refused `send_message` carries `RBAC_DENIED` or `INVALID_RECIPIENTS`, and a missing message `MESSAGE_NOT_FOUND`, instead of a bare server error.
- **Task queue.** `reorder_queue` sets one agent's queue (`assignedToAgentId`, `taskIds`): listed tasks get ranks 1 to N, the agent's other open tasks lose their rank, `[]` clears it. Over MCP it is open to the assignee agent itself and to a listed queue coordinator; a person bearer is refused (a person sets a queue from a signed-in session, not through this tool). `next_task` returns the first task of that queue the agent can take (rank, then priority, then age, dependencies done) or `found: false`. `list_tasks` with `sort: "queue"` lists in that order; without `sort` it is unchanged.
- **Project is required.** `create_task` refuses a missing, empty or blank `project`; `update_task` refuses setting it to empty. `billing_summary_by_project` keeps `unattributedTaskCount` and adds `noProjectCount` and `noDurationCount`; `listNoDuration: true` also returns up to 200 tasks with a project and no measured duration (`noDurationTasks`, `noDurationTasksTruncated`).
- **Task windows.** `list_tasks` with `updatedSince` pages a window of any size, newest-updated first, with an opaque cursor. A combination the indexes cannot serve is refused with the remedy in the message, never answered with a partial page.
- **Erase.** `erase_row` deletes one row of the eleven covered tables, `erase_fix_pattern` one fix pattern, `erase_memory` the matching text of a memory. An organisation admin may erase any row of the organisation; an author the rows it wrote (a person by verified identity, an agent by its agent ID); any other caller is refused `RBAC_DENIED`. Erasing a memory covers every version of it.
- **Default namespace.** A memory or episode read without `namespace` reads your own space (a person's `team/<organisation>`, a seat's `orchestrator/<agent ID>`); `list_memories` and `export_okf_bundle` still require one. `store_memory` and `store_episode` write there when `namespace` is omitted. A refusal ends with the writable namespaces and the default.
- **Cursors.** An invalid `cursor` argument is an error result with `structuredContent { error: { code: "invalid_cursor", message } }`. `tools/list`, `resources/list` and `resources/templates/list` refuse any cursor with JSON-RPC -32602, because they are served whole.
- **Text that is JSON.** The text of `get_owner_tool_usage`, `list_diaries` and `get_profile` is the JSON of their `structuredContent` (`{ items, truncated? }`, `{ items, nextCursor, truncated }`, `{ found: false, id }`).
- **Build identity.** `initialize` returns `serverInfo.commitSha`, the value `/health` reports as `commit` (`"unknown"` when no build stamped one); the Server Card lists the server's `capabilities` and `tools`.
- **Errors.** A protocol error thrown by a tool reads without the former `MCP error <code>:` prefix. `tools/list` stamps its JSON Schemas with the 2020-12 dialect and no longer carries `execution.taskSupport`.

### Citing what an answer rests on (optional workflow)

_Applies to: Cloud and Self-host. This is guidance for you, the user; the tools themselves no longer ask the model to follow it._

A team that wants every factual claim about its own state (a task status, a deployment, a decision) to be traceable can ask its agents to search VantagePeers first (`recall`, `text_search`, `hybrid_search`, `list_briefing_notes`, `search_briefing_notes_by_keyword`) and to end such an answer with one line naming the search and the IDs it returned, for example `VP-Sources: recall("pricing decision")→[j57abc…]`, or `none-needed: <reason>` when the claim needs no lookup. Put that request in your own agent instructions (a system prompt, a `CLAUDE.md`, a project rule). `improvisation_digest` (fleet master only) counts the recent closed-task notes, messages and memories that state fleet facts without such a line.

## Security

_Applies to: Cloud._

- **Tenant isolation by permanent organisation ID.** Which organisation's data a request can reach is decided from the verified credential, never from a value the client types into a tool argument, and it is keyed on the organisation's permanent ID, not on its renamable name: an organisation that later takes a name another one released reads none of the previous holder's data. The tenant is applied inside each read, so another organisation's row is never read and then dropped. Each seat's token carries a scope profile set by your operator: which agents it may act as or read from, and which memory namespaces it may read and write.
- **Writes land in your organisation or are refused.** A write made through a non-operator credential is stamped with that credential's organisation; when the organisation resolves to no active mapping, the write is refused `RBAC_DENIED` instead of being stored without an organisation. Knowledge Base tools act for your verified organisation, and `store_document_chunked` ingests only a blob your organisation claimed with `claim_upload`.
- **Messages stay in your organisation.** A seat's direct messages and broadcasts reach its own organisation's roster, plus fleet coordinators your organisation is explicitly allowed to address.
- **Agent identity comes from a credential, not a typed name.** See [Agent identity](#agent-identity). A caller from another organisation cannot send a message, or act on a task, under one of your agents' names, even when both organisations have an agent with the same name.
- **A refusal never looks like an empty result.** A read you are not allowed to make returns an explicit error (for example, `list_peers`, `list_diaries` and `list_briefing_notes` return text opening with `REFUSED (RBAC_DENIED)`) rather than an empty list, so an agent cannot mistake "not allowed" for "nothing there". An agent credential that does not resolve is refused with its own code (`AGENT_CREDENTIAL_INVALID`, HTTP 401), distinct from a lookup failure. A signed-in user whose account has no organisation yet receives its own refusal, distinct from an invalid token.
- **Token checks.** Clerk session tokens are verified against the issuer's published keys, with issuer and audience both bound. OAuth client secrets are compared in constant time. `redirect_uri` must match a registered URI exactly, and dynamic registration rejects non-HTTPS redirect URIs (except the loopback addresses `localhost`, `127.0.0.1` and `[::1]`, whose port may differ from the registered one, RFC 8252 section 7.3). The consent page's form post must come from the same origin.
- **Retired rows stay retired.** `recall`, `text_search` and `hybrid_search` drop a superseded, soft-deleted or tombstoned memory or Knowledge Base chunk, and `get_memory` and `list_memories` no longer serve one to an organisation member. A client seat finds through those searches what it wrote in its own `orchestrator/<agent ID>` and `project/<organisation>` namespaces.
- **Browser origins and call rate (MCP route).** A request to `/mcp` carrying an `Origin` header is refused `403 ORIGIN_NOT_ALLOWED` unless the origin is this server's own, `https://claude.ai`, `https://chatgpt.com`, or one listed in `MCP_ALLOWED_ORIGINS` (comma-separated exact origins); a request with no `Origin` (Claude Code, Codex, IDEs) is unaffected. Each verified caller may make `MCP_TOOL_RATE_LIMIT_PER_MIN` requests per minute (default 600) before `429 RATE_LIMITED` with `Retry-After`.
- **Health document.** `/health` is public and publishes only aggregates (version, commit, serving runtime, transport, the agent-identity mode and where it comes from). It never echoes a secret or a customer identifier.

To report a vulnerability, open an issue at https://github.com/vantageos-agency/vantage-peers/issues without exploit details and ask for a private channel.

## Self-host (a separate product)

_Applies to: Self-host._

This package also contains the server itself, and can run as a local stdio MCP server against your own deployment:

```bash
CONVEX_URL=https://<your-deployment>.convex.cloud npx vantage-peers-mcp
```

That is **VantagePeers Self-host**, a separate product with its own setup (backend deployment, service identity, environment). It is documented separately at https://vantagepeers.com/docs/getting-started. Nothing in that setup applies to VantagePeers Cloud, and nothing above is needed to self-host.

The stdio server answers MCP protocol `2026-07-28` and `2025-11-25` clients alike. It presents the service identity of your deployment to your backend (`CLERK_SECRET_KEY`, `CLERK_SERVICE_ACCOUNT_USER_ID` and `CLERK_DOMAIN`, the Clerk frontend API URL of your own Clerk instance, with no default; see the Self-host guide); without it, it refuses to start.

The stdio server registers the same tools, so `list_tasks`, `list_messages`, `list_missions`, `list_memories`, `get_diary` and `get_briefing_note` carry the same `_meta.ui.resourceUri` links and serve the same static `ui://vp/apps/v1/<view>` documents for an MCP Apps-capable local client.

The package also exports typed function references for the VantagePeers backend at `vantage-peers-mcp/api`, for TypeScript services that call a deployment directly.

### Backend compatibility check

_Applies to: Self-host._

Before it serves anything, the server asks your backend for its contract manifest (`meta:backendContract`) and refuses to start, with a log line beginning `BACKEND INCOMPATIBLE (<reason>)`, when:

- the backend has no manifest (it predates this check);
- the backend's contract version is below **44**, the version this release requires;
- any of the **160** backend functions this release calls is missing (they are named in the log);
- the server cannot present its service identity, or the backend refuses it.

So upgrade in this order: deploy the backend of the same release first, then upgrade this package. The check sees a missing function, not a changed argument; the contract version covers that.

## Release notes

### 8.1.0

_Applies to: Cloud and Self-host._ A minor release: S-28 is closed as a class, and Self-host requires backend contract 40. No tool or argument is removed, no output shape changes, and no working credential is refused.

- Self-host: the backend contract required moves from 39 to 40; the called functions are unchanged. Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 40 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1837).
- Cloud and Self-host: 33 more backend calls carry the caller's verified organisation, and the doors decide it inside the read or the write. A member's answer is its own organisation's rows; master, Clerk-session and seat answers are unchanged (#1837).
- Cloud and Self-host: one call path carries the caller's claim on every backend call, and a call without it is refused before it is sent. A bearer with no resolvable organisation, already refused, now receives the typed `RBAC_DENIED verified-org-unresolved` (#1837).

### 8.0.0

_Applies to: Cloud and Self-host._ A major release: `claim_upload` refuses a master bearer that presents no organisation, which 7.2.0 accepted; Self-host requires backend contract 39. No tool or argument is removed and no output shape changes.

- Breaking, Cloud and Self-host: `claim_upload` refuses a master bearer that resolves no organisation with `AUTH_NO_ORG_ID`; the backend door refuses a service-account call with no organisation with `RBAC_DENIED`. Seats, Clerk sessions and a master presenting an organisation are served as before. Upgrade note: a master that claims uploads presents the organisation the upload belongs to (#1828).
- Self-host: the backend contract required moves from 38 to 39; the called functions are unchanged. Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 39 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1826).
- Cloud and Self-host: `update_briefing_note` forwards the caller's verified organisation; the door applies it inside the write; answers unchanged (#1826).
- Cloud and Self-host: a denied door scope on a `ui://` read is refused typed before any backend call, and the caller's claim is set after every other argument (#1831). The after-read scope checks of `list_memories`, `list_episodes`, `get_profile` and `get_fix_pattern` are kept and pinned per caller class (#1832).

### 7.2.0

_Applies to: Cloud and Self-host._ A minor release: Self-host requires backend contract 38, and four tools forward the caller's verified organisation to doors that now decide it inside the read; no tool or argument is removed, no success becomes an error, and no working credential is refused.

- Self-host: the backend contract required moves from 36 to 38, with 155 called functions (unchanged); deploy the backend first (see [Backend compatibility check](#backend-compatibility-check)). Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 38 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1821, #1822).
- Cloud and Self-host: `list_memories`, `list_episodes`, `get_profile` and `get_fix_pattern` forward the caller's verified organisation; the doors apply it inside the read and every answer is unchanged, except that `get_fix_pattern` on a pattern outside the caller's roster, already refused with `RBAC_DENIED`, now carries the door's refusal text (#1821).
- Cloud and Self-host: `get_mission_template` forwards the caller's roster for a caller with no verified organisation; answers unchanged (#1822).
- Cloud and Self-host: the `ui://` resources use the tools' wrapped client, so `ui://vp/v1/memory-quote` carries the caller's verified agent ID; `list_blocked_on_me` states the claim at its call; answers unchanged (#1820).
- Cloud and Self-host: `get_tool_usage` with no argument from a master seat holding a verified agent ID reads that agent's own usage instead of answering `caller-unidentified` (#1824).

### 7.1.0

_Applies to: Cloud and Self-host._ A minor release: 26 more tools return `structuredContent` with a declared `outputSchema`, and Self-host requires backend contract 36; no tool or argument is removed, and no text, success or error changes.

- Cloud and Self-host: the mandate tools (#1810), the business-unit tools (#1812), the issue tools (#1814) and `validate_okf_bundle`, `soft_delete_mission_template`, `add_deployment`, `remove_deployment`, `list_errors`, `get_error`, `validate_task_payload` and `get_repo_mapping` (#1816) declare an `outputSchema` and answer a `structuredContent` that is the same object as their JSON text. Every registered tool now has one, and a registration without one fails at registration.
- Self-host: the backend contract required moves from 34 to 36, with 155 called functions (unchanged); deploy the backend first (see [Backend compatibility check](#backend-compatibility-check)). Upgrade note: deploy the backend of this release first, then upgrade this package; a backend below contract 36 is refused at start. Cloud clients have nothing to upgrade or configure: the Cloud backend is deployed by the platform (#1813, #1818).
- Cloud and Self-host: `get_mission_template` forwards the caller's verified organisation to `missionTemplates:getByName`, which applies it inside the read with the same rule as the after-read filter; that filter stays, so every caller's answer is unchanged (#1818).
- Cloud and Self-host: `get_issue` and `issue_stats` check the caller's scope before the master-only read; a caller that is not the fleet master gets the answer it got before (#1815).
- Cloud and Self-host: the 60 KB page cap of `list_mandates`, `list_bus`, `list_issues` and `list_errors` measures the text and the structured content together, so a page over the cap is cut slightly earlier; a cut `list_errors` page carries its continuation cursor.

### 7.0.0

_Applies to: Cloud and Self-host._ A major release: the five Knowledge Base tools and the Clerk-JWT layer refuse what 6.0.0 accepted.

- Cloud and Self-host: `store_document_chunked`, `soft_delete_document`, `claim_upload` and `generate_upload_url` refuse a bearer that is neither the master nor a Clerk session and has no verified organisation (`RBAC_DENIED`, `verified-org-unresolved`, #1804). Upgrade note: `store_document_chunked`, `soft_delete_document`, `claim_upload` and `generate_upload_url` refuse a bearer with no verified organisation, so use a bearer that carries one. Cloud is unaffected: production has 0 bearers without an org slug.
- Self-host: `CLERK_DOMAIN` must be set for Clerk JWT verification, `whoami` and the org-admin token too; an unset, empty or whitespace-only value is refused instead of defaulting to a dev Clerk instance (#1802). Upgrade note: set CLERK_DOMAIN before upgrading, or every Clerk JWT is refused. Cloud is unaffected: `CLERK_DOMAIN` is set on Railway.
- Cloud and Self-host: tools forward the verified agent ID to the doors that take it and refuse typed, before the door, a caller with none where the door admits none (#1803); `get_memory` forwards the verified organisation (#1804).
- Cloud and Self-host: `list_bus` forwards its `{time,id}` `nextCursor`; `list_bus` and `list_repo_mappings` refuse a cursor of an unknown shape instead of restarting at page 1 (#1807).

### 6.0.0

_Applies to: Cloud and Self-host._ A major release: `create_recurring_task` requires `project`. This release is the first published version that carries it; npm `latest` was 5.1.0.

- Cloud and Self-host: `create_recurring_task` requires a `project`; an empty or blank one is refused (#1800, already deployed on Cloud in 5.2.1 without a changelog entry). Upgrade note: callers of `create_recurring_task` must pass `project`.
- Self-host: `CLERK_DOMAIN` must be set; an unset, empty or whitespace-only value is refused instead of defaulting to a dev Clerk instance (#1795). Upgrade note: set `CLERK_DOMAIN` before upgrading.
- Cloud and Self-host: `list_repo_mappings` page 2 is reachable (#1805); the HTTP server logs the port, never the bound hostname (#1797).
- Cloud: `ui://` resource reads forward the caller's verified organisation and refuse a bearer without one (#1801).

### 5.2.1

_Applies to: Cloud and Self-host._ A patch release: a fix to `list_diaries` for member callers; no tool is added or removed and no input or output shape changes.

- Cloud and Self-host: `list_diaries` accepts a member's own verified identities (its agent name as `whoami` reports it, `user:<subject>`, the bare subject) and, with no filter, lists the caller's own entries instead of refusing; another member's name is still refused (see [Tool inputs and outputs](#tool-inputs-and-outputs)).

### 5.2.0

_Applies to: Cloud and Self-host._ A minor release: one new output bucket on `check_repo_routing` and a fix to the `list_repo_mappings` output; no tool is added or removed and no input changes.

- Cloud and Self-host: `list_repo_mappings` serves a page that holds an out-of-scope row again (`orchestrator` is optional, absent on such a row; `outOfScope` and the agent-ID fields are described) (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud and Self-host: a client's repos are routed in that client's organisation. `check_repo_routing` run for the operator organisation counts in a new `routedElsewhere` number the repos of your list that have a row in another organisation; they are not `missing` and do not block `complete` (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: the backend contract required moves from 33 to 34, with 155 called functions (5.1.0: 154); deploy the backend first (see [Backend compatibility check](#backend-compatibility-check)).

### 5.1.0

_Applies to: Cloud and Self-host._ A minor release: two new read tools; existing tools are unchanged.

- Cloud and Self-host: `get_repo_route` reads the review route of one repository (routed, unreviewed or absent) and `check_repo_routing` checks a repository list against your organisation's routing table (routed, unreviewed, missing, stale) (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: one more called backend function (`githubRepoMapping:getRoute`, 154 in all), contract still 30; deploy the backend first (see [Backend compatibility check](#backend-compatibility-check)).

### 5.0.3

_Applies to: Cloud and Self-host._ A patch release: tool inputs and outputs are unchanged.

- Cloud and Self-host: `get_tool_usage` and `get_owner_tool_usage` serve a master-scope caller that has a verified agent ID, which now sends the agent as its claim; organisation seats are unchanged (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: the backend contract required moves from 29 to 30, with the same 153 called functions; deploy the backend first (see [Backend compatibility check](#backend-compatibility-check)).

### 5.0.2

_Applies to: Cloud and Self-host._ A patch release: tool inputs and outputs are unchanged.

- Cloud and Self-host: `next_task` serves a master-scope caller that has a verified agent ID. That caller now sends the agent as its claim; organisation seats are unchanged (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: no backend change; contract 29, 153 called functions (see [Backend compatibility check](#backend-compatibility-check)).

### 5.0.1

_Applies to: Cloud and Self-host._ A patch release: tool inputs are unchanged, and so are the outputs for a backend that answers its contract.

- Cloud and Self-host: `reorder_queue` names only the callers MCP admits (the assignee, or a listed queue coordinator); a person bearer is refused (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud and Self-host: a backend reply that breaks its contract fails with `BACKEND_SHAPE_MISMATCH` instead of reading as an empty list. This applies to `reorder_queue`, `next_task`, `list_tasks` and 23 other list and read tools; `check_messages` keeps its documented tolerance (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: no backend change; contract 29, 153 called functions (see [Backend compatibility check](#backend-compatibility-check)).

### 5.0.0

_Applies to: Cloud and Self-host._ Each item names the product it concerns. A major release: tool inputs and output shapes changed.

**Breaking**

- Cloud and Self-host: `create_task` requires a `project`; pass a project name on every create (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud and Self-host: the text of `get_owner_tool_usage` is `{ items, truncated? }`, of `list_diaries` `{ items, nextCursor, truncated }`, and of `get_profile` `{ found: true, item }` or `{ found: false, id }`; read the envelope or `structuredContent`, not a bare array or `null` (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud and Self-host: `tools/list`, `resources/list` and `resources/templates/list` refuse any cursor with -32602; do not send one (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud and Self-host: `list_tasks` with `updatedSince` returns newest-updated first (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud: `get_fix_pattern` answers `RBAC_DENIED`, not "not found", outside the creator roster (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: the server requires backend contract version 29 and 153 backend functions (was 17 and 144). Deploy the backend of this release first, then upgrade the package; an older backend is refused at start (see [Backend compatibility check](#backend-compatibility-check)).

**Added**

- Cloud and Self-host: `reorder_queue`, `next_task` and `list_tasks` `sort: "queue"` (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud: `erase_row`, `erase_fix_pattern`, and `erase_memory` for agent seats (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud: Client ID Metadata Documents at `/authorize` and `/token` (see [OAuth endpoints](#oauth-endpoints)).
- Cloud and Self-host: `structuredContent` and a described `outputSchema` on every tool, split unattributed counts in `billing_summary_by_project`, build identity on `initialize` (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud: `whoami` names the agent and workspace; the default namespace for writes and reads (see [Agent identity](#agent-identity)).

**Changed**

- Cloud and Self-host: `invalid_cursor` error code, paged `list_tasks` windows, a read without namespace reads your own space, a `fields` input no longer published on seven lists (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud: the consent page offers the operator's organisation and the agent bound to the person (see [The consent page](#the-consent-page)).

**Fixes**

- Cloud: retired memories no longer come back through search; mixed-case agent names work on every door; client seats find their own memory (see [Security](#security), [Agent identity](#agent-identity)).
- Cloud and Self-host: `list_messages`, `list_diaries`, `list_recurring_tasks` and `list_issues` filters apply before the page is cut; `improvisation_digest` and `get_fix_pattern` fixes (see [Tool inputs and outputs](#tool-inputs-and-outputs)).

### 4.1.0

_Applies to: Cloud and Self-host._ Each item names the product it concerns.

**Action required (Self-host)**

- Self-host: the server now requires backend contract version 17 and 144 backend functions (was 10 and 141). Deploy the backend of this release first, then upgrade the package; an older backend is refused at start (see [Backend compatibility check](#backend-compatibility-check)).

**Added**

- Cloud and Self-host: `get_tool_usage` and `get_owner_tool_usage` (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Cloud and Self-host: six tools name an interactive MCP Apps view (see [MCP Apps](#mcp-apps-interactive-views)).
- Cloud: a native client's loopback `redirect_uri` may vary its port (see [Security](#security)).

**Fixes**

- Cloud: every call runs inside the bearer's verified organisation, keyed by its permanent ID; a seat reaches its own `orchestrator/<agent ID>` and `project/<org>` on every path; diaries and mandate bindings stay inside the organisation; an agent can pause, resume and delete its own recurring tasks (see [Security](#security), [Agent identity](#agent-identity)).
- Cloud and Self-host: dependencies append instead of replacing; refusals carry their code (see [Tool inputs and outputs](#tool-inputs-and-outputs)).

### 4.0.0

_Applies to: Cloud and Self-host._ Each item names the product it concerns.

**Breaking**

- Cloud: connecting signs in a person. `/authorize` no longer issues a code to a registered client on its own: you sign in with your VantagePeers account and approve on the [consent page](#the-consent-page), choosing the organisation and the agent.
- Cloud: agent identity is `strict` by default. A typed agent name without an agent credential is refused `AGENT_CREDENTIAL_REQUIRED` unless the operator explicitly sets `permissive` (see [Agent identity](#agent-identity)).
- Cloud: a write whose organisation resolves to no active mapping is refused instead of stored without an organisation, and a token of an inactive or unmapped organisation is refused with HTTP 401 (see [Security](#security)).
- Cloud and Self-host: `list_peers`, `list_tasks_by_mission` and `list_recurring_tasks` answer `{ items, nextCursor?, scopeFiltered }` when your scope removed rows; `send_message` refuses an `evidence:` line that states a live state without its command; tool protocol errors lose the `MCP error <code>:` prefix (see [Tool inputs and outputs](#tool-inputs-and-outputs)).
- Self-host: the server refuses to start against a backend below contract version 10 or missing a function it calls (see [Backend compatibility check](#backend-compatibility-check)). `engines.node` is `26.12.1` (see [Requirements](#requirements)).

**Added**

- Cloud and Self-host: MCP protocol `2026-07-28` beside `2025-11-25`.
- Cloud: the consent page lets you choose the agent a connection acts as; a person can hold one agent per AI client; a person's connection gets a refresh token; `offline_access` is advertised; OpenID discovery and `/userinfo` (see [OAuth endpoints](#oauth-endpoints)).
- Cloud and Self-host: `list_blocked_on_me`, `get_bulk_complete_run`, `debate_get_room`, `debate_post_turn`; agent-ID arguments; task deliverables; `whoami` names the agent by ID and returns `caller_id`, `org_slug`, `role` (see [Tools](#tools)).

**Security and fixes**

- Cloud: tenant isolation keyed on the permanent organisation ID and applied inside each read; a removed member loses access within seconds; a replayed refresh token revokes its connection (see [Tokens and revocation](#tokens-and-revocation)).
- Cloud and Self-host: list arguments accept a JSON string; output schemas accept added fields; dependencies updated (`zod` ^4.6.7, `@vantageos/cloud-identity` ^0.27.0; `zod` 4.3.6 and 4.4.3 carried GHSA-mrhx-c7xc-m3w5).

### 3.0.0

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

## Versioning

`vantage-peers-mcp` follows semver:

- **Major**: a removed tool, a removed argument, a changed input or output shape, or a credential that stops being accepted.
- **Minor**: new tools, new optional arguments, newly exposed tools.
- **Patch**: fixes with no change to any tool's contract.

## Requirements

_Applies to: Self-host._

Node.js 26.12.1 (the October 2026 security release), for the Self-host stdio server and the `vantage-peers-mcp/api` exports: `engines.node` names that exact version. A backend of the same release (contract version 44, see [Backend compatibility check](#backend-compatibility-check)). VantagePeers Cloud clients need nothing installed.

## License

[FSL-1.1-Apache-2.0](https://github.com/vantageos-agency/vantage-peers/blob/main/LICENSE)
