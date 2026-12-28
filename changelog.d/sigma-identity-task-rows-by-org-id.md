---
section: Fixed
---
- **Task rows are selected and compared by organisation ID, never by its slug (task k175459xq4mc4byvew1a559feh8myahq).** A renamed organisation keeps its task and recurring rows, and the organisation that takes its old slug gets none of them. A row with no organisation ID is the operator's and the fleet's, never a client's. Indexes on `tasks`: added `by_orgId_clerk_id`; `by_orgId_status_updatedAt` and `by_orgId_createdBy_status` replaced by their `_clerk_id` forms on `clerkOrgId`; `by_org_review_pr` replaced by `by_org_review_pr_clerk_id`; the now-unread `by_orgId_mission_status` removed; `search_title` filters on `clerkOrgId` instead of `orgId`. The deployment builds these indexes, so it takes longer, and a member's open `listPaginated` cursor restarts once.
