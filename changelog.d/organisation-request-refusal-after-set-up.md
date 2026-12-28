---
section: Fixed
---
- **A request whose organisation is set up can no longer be refused.** `oauth:provisionOrganization` takes an optional `organizationRequestId` (operator organisation's admin only) and records the organisation's ID on that pending request in the same transaction; a request that is missing, decided or carries another ID refuses the whole set-up. `organizationRequests:decideOrganizationRequest` then refuses `refused` while a mapping, active or not, holds the recorded ID, and refuses approval with another ID. The requester sees the ID only once approved. A call without the argument is unchanged (task k17d1r9zmx0tjs376m4j149rfs8mwxmp).
