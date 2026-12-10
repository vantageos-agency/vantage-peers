---
section: Added
---
- **`migrations/oauthOrphanTokens:inventory` lists the clientIds that hold OAuth tokens but have no `oauth_clients` row (task k17b8c3xzzhbfd15etjc5tkvzh8e49sd).** Read-only internal query over `oauth_access_tokens` and `oauth_refresh_tokens`, bounded by `cap` (default 2000, max 4000 per table), each row resolved through the `oauth_clients.by_clientId` index. Returns per table `scanned`, `resolved`, `orphans` (`clientId`, `count`, `expired`, `revoked`) and `truncated`, plus `state`: `clean`, `orphans-found`, or `could-not-measure` (a table cut at the cap with no orphan seen is never `clean`). No token hash or secret is returned. Run: `npx convex run migrations/oauthOrphanTokens:inventory '{}'`.
