# GitHub owner binding and webhook events (VantagePeers Cloud)

Scope: VantagePeers Cloud (multi-tenant). Not applicable to Self-host.

A repository is routed to an organisation only on proof from GitHub, never on a
first claim. Without it, one organisation could map `other-org/newrepo` and
receive that organisation's issues.

## How our owners are bound

The deployment admin binds a GitHub owner to the operator organisation. No
client can call this door. It asks GitHub with the backend's own `GITHUB_TOKEN`
whether that token administers the owner:

- for a user account, `GET /user` must return the owner's login;
- for an organisation, `GET /user/memberships/orgs/<owner>` must answer state
  `active` and role `admin`.

Anything else is refused with `OWNER_BIND_REFUSED` and a reason, and nothing is
written. The operator organisation is found from `client_org_mapping`; it is
never an argument. The door is a dry run unless `apply` is true.

```
# 1. dry run (writes nothing); read otherOrgMappings before applying
npx convex run --prod githubOwnerBinding:bindOperatorOwner '{"owner":"vantageos-agency"}'
# 2. bind
npx convex run --prod githubOwnerBinding:bindOperatorOwner '{"owner":"vantageos-agency","apply":true}'
# 3. read back the binding and how each mapping of that owner routes
npx convex run --prod githubOwnerBinding:describeOwnerBinding '{"owner":"vantageos-agency"}'
# 4. unbind (dry run, then apply)
npx convex run --prod githubOwnerBinding:unbindOperatorOwner '{"owner":"vantageos-agency"}'
npx convex run --prod githubOwnerBinding:unbindOperatorOwner '{"owner":"vantageos-agency","apply":true}'
```

The same commands take `elpiarthera`. `otherOrgMappings` lists the mapping rows
of other organisations under that owner. Once the owner is bound, their
repositories' events reach those organisations.

A binding proven this way has no `installationId`; it carries
`proof: "github-token-admin"`. Binding a client's own owner (GitHub App) is not
built.

## Which mappings route

- A fleet row (no organisation) always routes.
- A row naming an organisation routes when the repository's owner is bound to
  that same organisation, or to the operator organisation. The second case
  covers a client repository hosted on our account. Organisations are compared
  by their permanent ID.
- The row's organisation must still be active.

Anything else is dropped with `OK - unproven repo mapping`, counted, and listed
by `get_github_owner_bindings` (operator only) with a reason:
`owner-not-bound`, `owner-bound-to-another-org` or `mapping-org-not-active`.

## What a client may map

`add_repo_mapping` from an organisation member needs the `manage-repo-mappings`
scope, the repository's owner bound to the caller's own organisation, and agents
from its own roster. An owner bound to us does not let a client add a mapping.

## What each event creates

Every task and every notice carries the mapping's organisation, so a client's
task is visible to that client only.

| Event | Creates |
|---|---|
| Issue opened | One task for the repository's owner, and one message to them. No mission, no GitHub comment. Nothing when an open task of that organisation already covers the issue, or for an `[Auto]` issue while `AUTO_IRP_PAUSED` is set. |
| Issue assigned to `elpiarthera` | One task and one message, unless an open task already covers the issue. |
| Comment on an issue by someone else | One message. One task: a mention task if it says `@elpiarthera`, else a bridge task while the issue is open. |
| Pull request opened or pushed to | Nothing, unless the organisation switched review tasks on (below). |
| Pull request closed or merged | Closes the open review task of that pull request in that organisation. A completion note already on it is kept and the pull request's end is added. |
| Review submitted, issue labelled urgent | One message. |

A task covers an issue when it is open and names the issue's URL, or `#N`
together with the repository's full name (`owner/name`).

## Review tasks, per organisation

Off by default. The deployment admin switches it for one organisation:

```
npx convex run --prod clientOrgMapping:setGithubReviewTasks '{"clerkOrgSlug":"<slug>","enabled":true}'
```

The setting is stored by the organisation's permanent ID and read at each event.
When it is on, a pull request opened or pushed to creates or updates one review
task in that organisation, messages the reviewer, and reports
`REVIEWER_UNRESOLVED` when no reviewer can be named. For a client's repository
that report goes to the repository's owner in the client's organisation, not to
our coordinators.

## Revocation stops routing

An organisation row routes only while its owner binding is active. An unbound
owner, or a deleted or suspended installation, stops issues, tasks, comments and
deploy state from reaching the row. `unsuspend` does not reactivate.

## Reading bindings

`get_github_owner_bindings` returns the bindings of your organisation (the
operator: all) and, for the operator, the mappings without proof. Both lists are
cursor-paginated (`limit` default 100, max 500). An MCP server older than this
change is not served the bindings that have no `installationId`.

## Related

- [Route your repositories to an owner and a reviewer](./repo-routing.md)
