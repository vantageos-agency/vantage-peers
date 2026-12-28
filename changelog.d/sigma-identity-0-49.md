---
section: Changed
---
- **VantagePeers Cloud: `@vantageos/cloud-identity` 0.49.0.** A session that carries Clerk's compact organisation claim `o` can request an organisation when no mapping holds `o.id`; it is refused when a mapping holds it (`standing-not-allowed`, or `organisation-not-active`), and when the claim is malformed or disagrees with `org_id`. No other door changes. `docs/cloud/security-multi-tenant.md` §4.25 states the claims the session token must carry before Clerk's Convex integration is switched on.
