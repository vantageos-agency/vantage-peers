---
section: Added
---
- **Write-path isolation coverage is now a standing, self-checking class.** `convex/__tests__/writeScopeCoverage.test.ts` derives every tenant-scoped table from `convex/schema.ts` (`deriveTenantTables`) and fails when `writeScopeCoverage.manifest.ts` lacks a table, names a stale one, or points at a W1 derives / W2 foreign / W3 refuse / W4 master test title that does not exist. Tables are covered, exempt (reason of 15+ characters) or counted as pending (`console.warn`); briefingNotes and missions are covered, 4 tables exempt, the rest pending (task k178wah61pt890dwj10xsesxj98dh9fb).
