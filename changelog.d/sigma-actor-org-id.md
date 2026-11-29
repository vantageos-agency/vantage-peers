---
section: Added
---
- **`agentCredentials:resolveAgentCredential` also returns the actor's permanent Clerk org ID (VantagePeers Cloud and Self-host backend).** The additive optional field `orgId` is the `clerkOrgId` of the active `client_org_mapping` row the credential's own org slug names, read live at each call and only when it is active and equals the ID stamped on the agent. A missing, inactive or mismatched mapping was and stays refused (`RBAC_DENIED`, `credential-not-recognised`); `orgSlug`, `agentName` and `agentId` are unchanged. This lets the MCP forward a verified actor org ID, not only a slug, at the doors that refuse a claimless master. No contract bump: the manifest lists function names only.
