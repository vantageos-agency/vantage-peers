---
section: Added
---
- **Every tenant-scoped table now has a write test that derives its organisation and refuses.** `convex/__tests__/writeScopeCoverage.test.ts` derives the tables from `convex/schema.ts` (`deriveTenantTables`) and fails, naming the table, when `tests/lib/writeScopeCoverage.manifest.ts` has no entry for it, names a stale one, or points at a test that does not exist or does not run. Each table is pinned by four poles (W1 derives, W2 foreign, W3 refuse, W4 master), by three when only the service account may write, or is exempt with a written reason (task k178wah61pt890dwj10xsesxj98dh9fb).
