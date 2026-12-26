---
section: Security
---
- **28 public doors refuse the fleet service account that carries no claim.** A call with neither a verified agent nor a verified organisation was served as the fleet master; it is now refused `RBAC_DENIED` (`claimless-service-account`), naming the door. Fleet-only doors admit an operator-organisation agent by `verifiedActor`; organisation reads also accept `verifiedOrg` and serve that organisation's member scope; `messages:listMyInbox` keeps `verifiedPerson`; `oauth:canCreateOrganization` takes no claim. Sessions, anonymous and internal callers are unchanged. The new arguments are optional and the MCP server sends none of them, so the backend contract version is unchanged. Task k17bqmh6a4b6nw0rzab50tf98x8fyepa.
