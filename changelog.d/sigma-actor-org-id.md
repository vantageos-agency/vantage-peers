---
section: Added
---
- **`agentCredentials:resolveAgentCredential` also returns the actor's permanent Clerk org ID (VantagePeers Cloud and Self-host backend).** The additive optional field `orgId` is the `clerkOrgId` of the active `client_org_mapping` row the credential's own org slug names, read live at each call and only when it equals the ID stamped on the agent; absent for a missing, inactive or mismatched mapping, with `orgSlug`, `agentName` and `agentId` unchanged. This lets the MCP forward a verified actor org ID, not only a slug, at the doors that refuse a claimless master. No contract bump: the manifest lists function names only.
