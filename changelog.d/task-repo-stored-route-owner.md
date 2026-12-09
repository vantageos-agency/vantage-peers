---
section: Changed
---

- **VantagePeers Cloud and Self-host: a station is never given work on a repository it does not own.** `create_task` now STORES `repo` (returned by `get_task`). For an organisation that adopted explicit routing, a code-work task (description with a PR reference, a branch, or a TESTS block with `RED:`/`GREEN:` lines, or a `[REVIEW]` task) with no `repo` is refused (`repo-required-for-code-work`); an undeclared repo is refused with "declare the repo first (add_repo_mapping)"; `update_task` reassignment obeys the stored repo's route. `routeOverrideReason` (10+ characters) assigns against the route on purpose and is recorded on the task. MCP `create_task` / `update_task` gain `routeOverrideReason`; `start_task` exposes `outOfOrderReason`. Backend contract version 42.
