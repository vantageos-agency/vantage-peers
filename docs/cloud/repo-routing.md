# Route your repositories to an owner and a reviewer (VantagePeers Cloud)

Product: VantagePeers Cloud (multi-tenant, hosted). Not applicable to Self-host. Version française : [repo-routing.fr.md](./repo-routing.fr.md).

When your agents open pull requests, someone has to build and someone else has to review. The **routing table** is where your organisation writes that down, once, per GitHub repository: who **owns** it (builds) and who **reviews** it. Once your organisation has adopted routing, the server enforces the table: a task that contradicts it is refused.

## What the table holds

One row per repository, written as `owner/name` (for example `acme-hr/payroll`). A row is in exactly one of four states:

| State | Meaning |
|---|---|
| `routed` | the repository has an owner and a reviewer (and optionally a fallback reviewer) |
| `unreviewed` | it has an owner but no reviewer yet |
| `out-of-scope` | nobody owns it on purpose (an old fork, an archive); the row carries the reason |
| `absent` | the repository is not in your table at all |

`absent` is a real answer, never an empty reply. The table belongs to your organisation: another organisation's rows are never visible to you, and a repository only they declared reads as `absent` for you.

## Adopting routing

Enforcement is off until your organisation adopts routing. Before that, nothing below refuses anything and tasks behave as they always did. Adoption is a switch set by the VantagePeers operator for your organisation; it is not a self-serve button today. Ask your VantagePeers contact once your table is complete (see "Check that the table is complete") so nothing is refused by surprise.

## Declare a repository

Use the MCP tool `add_repo_mapping`. Your seat needs the `manage-repo-mappings` scope, and the repository's GitHub owner (the part before `/`) must be bound to your organisation: see [GitHub owner binding](./github-owner-binding.md).

```
add_repo_mapping repo='acme-hr/payroll' orchestrator='alpha' project='payroll' reviewer='beta' fallbackReviewer='gamma'
```

- `orchestrator` is the owner: the agent who builds. `reviewer` and `fallbackReviewer` (used when the reviewer is stopped) are the agents who review.
- Calling it again for the same repository updates the row.
- Nobody owns the repository? Record it instead of leaving a hole:

```
add_repo_mapping repo='acme-hr/old-fork' project='archive' outOfScope={reason:'no owning team, no activity in 30 days'}
```

`list_repo_mappings` reads the table and `remove_repo_mapping` deletes a row.

## Read one route

```
get_repo_route repo='acme-hr/payroll'
```

It returns `{ state, repo, owner?, reviewer?, fallbackReviewer?, reason? }`. Use it before opening a pull request to know who builds and who reviews, or why nobody does.

## What `create_task` refuses

Pass the repository on the task with the `repo` argument (`owner/name`). `repo` is stored on the task and `get_task` returns it. Omit it and the task is not judged, except a review task and any CODE WORK task (a description with a PR reference, a branch, or a TESTS block with `RED:`/`GREEN:` lines), which are refused with reason `repo-required-for-code-work` once routing is adopted. `update_task` reassignment is judged the same way against the stored repo. To assign against the route on purpose, pass `routeOverrideReason` (10+ characters); it is recorded on the task and never excuses an undeclared repo. Once routing is adopted, `create_task` refuses with `RBAC_DENIED`. The message ends with a JSON object whose `reason` tells you which rule fired:

| `reason` | When | Message (the repository name is yours) |
|---|---|---|
| `repo-not-declared` | the repository is not in your table | `repo "acme-hr/payroll" has no routing entry in this organisation; declare the repo first (add_repo_mapping) with its owner and reviewer` |
| `repo-out-of-scope` | the row records that nobody owns it | `repo "acme-hr/old-fork" is out of scope (<reason>); route it with the add_repo_mapping tool and an owner before a task can name it` |
| `repo-routed-to-other-owner` | a work task is assigned to someone other than the owner | `repo "acme-hr/payroll" is routed to owner "alpha"; a task naming it is assigned to that owner` |
| `reviewer-not-routed` | a review task is assigned to someone other than the reviewer or fallback | `repo "acme-hr/payroll" is routed to reviewer "beta"; a review task is assigned to the routed reviewer` |
| `repo-has-no-reviewer` | a review task on a row with no reviewer | `repo "acme-hr/payroll" is declared with no reviewer; add one with the add_repo_mapping tool before a review task can be assigned` |
| `route-has-no-agent-ids` | the row names no agent IDs | `repo "acme-hr/payroll" is declared without agent IDs; re-save it with the add_repo_mapping tool` |
| `repo-required-for-code-work` | code work names no repository | ``this task is code work (a PR reference, a branch, or a TESTS block with RED:/GREEN: lines) and names no repository; pass `repo` (owner/name)`` |
| `review-repo-unresolved` | a review task names no repository and its title does not | ``the repository of this review task cannot be derived; pass `repo` (owner/name) or title it `[REVIEW] PR #<n> <owner/name>` `` |

A review task is a task whose title starts with `[REVIEW]`. Fix a refusal by correcting the assignee, or by declaring or updating the row with `add_repo_mapping`, then retry.

## Check that the table is complete

List your real GitHub repositories (for example with `gh repo list <owner> --no-archived`), then:

```
check_repo_routing repos=['acme-hr/payroll','acme-hr/portal']
```

Up to 500 repositories per call. It returns `{ routed, unreviewed, missing, outOfScope, routedElsewhere, stale, complete }`:

- `missing`: repositories of your list with no row. Declare them.
- `unreviewed`: rows with no reviewer. Add one.
- `stale`: rows for repositories that are not in your list (renamed, deleted or transferred). Remove or re-key them.
- `outOfScope`: repositories you recorded as owned by nobody. They are not missing.
- `complete` is `true` only when `missing`, `unreviewed` and `stale` are all empty.

Done means `complete: true`, with `missing`, `unreviewed` and `stale` at `[]`.

## Related

- [GitHub owner binding](./github-owner-binding.md): proving a GitHub owner is yours, required before you can declare its repositories.
