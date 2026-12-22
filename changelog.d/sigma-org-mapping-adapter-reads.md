---
section: Changed
---
- **The two org ID fill instruments read the mapping table through the one adapter (task k1768vhaqbsf7kvtb4z8xhx6818hg19t).** `clientOrgMapping:listMappingsForClerkIdFill` and `clientOrgMapping:setClerkOrgId` no longer query `client_org_mapping` themselves; they read through `convex/lib/authOrgMapping.ts` (`orgMappingRows`, the one read function, which also replaces `orgMappingRowsForLabel` at its callers). Behaviour is unchanged, including the refusal over the read cap and the refusal when another row holds the ID. Pinned by `convex/__tests__/clientOrgMappingAdapterReads.test.ts`.
