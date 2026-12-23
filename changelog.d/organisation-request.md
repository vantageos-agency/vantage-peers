---
section: Added
---
- **VantagePeers Cloud: a person with no organisation can request one.** New table `organization_requests` and four functions: `organizationRequests:requestOrganization` and `getMyOrganizationRequest` (the signed-in person, own request only), `listOrganizationRequests` and `decideOrganizationRequest` (the operator organisation's admin only). A request grants nothing; approval is recorded only when an active organisation mapping carries the given Clerk org ID. On `/authorize`, a browser navigation by a person with no organisation now gets an HTML page (status 403) with the next steps instead of raw JSON; other callers receive the same JSON as before (task k17brdmy8j5rf03mjnyr625cxd8mk3qe).
