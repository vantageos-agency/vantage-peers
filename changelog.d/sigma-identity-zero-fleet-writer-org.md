---
section: Security
---
- **A fleet write without a verified organisation is made by an operator agent only.** `diary:write`, `briefingNotes:create`, `briefingNotes:update`, `memories:storeMemory` and `episodes:storeEpisode` refuse another organisation's agent `ORG_MISMATCH`; an agent writing a row of its own organisation is served. A fleet station can no longer write a diary in another organisation. The writer-role and admin-role refusals carry their `reason`, `door`, `role` and `orgSlug` again. Task k17bqmh6a4b6nw0rzab50tf98x8fyepa.
---
section: Changed
---
- **The `verifiedActor` refusals of the diary and briefing-note doors use the stable codes** `VERIFIED_ACTOR_UNKNOWN`, `VERIFIED_ACTOR_INACTIVE` and `ORG_MISMATCH`. Task k17bqmh6a4b6nw0rzab50tf98x8fyepa.
