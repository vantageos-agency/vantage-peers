---
section: Fixed
---
- **An uploaded file belongs to an organisation by its permanent ID, not its name.** `kbUploads` and `uploadTickets` gain `clerkOrgId`; every new row carries it, and claim, ingest, export, validate and import decide ownership by it. A write with no known ID is refused (`ORG_MAPPING_NOT_FOUND`), so the fleet master can no longer mint a ticket for an organisation without one. A row written before the column is served only while its name resolves to the caller's ID through an active mapping not newer than the row (task k1768vhaqbsf7kvtb4z8xhx6818hg19t). `migrations/backfill_org_clerk_id:run` stamps old `kbUploads` rows (dry run by default), and `restamp_clerk_ids` walks the table.
