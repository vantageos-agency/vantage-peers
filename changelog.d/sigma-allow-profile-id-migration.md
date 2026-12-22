---
section: Changed
---
- **VantagePeers Cloud ops: the prod guard admits the profile-ID migration.** `.claude/scripts/convex-prod.allow` gains the four internal functions of `migrations/profileIdNormalisation` (#1944): `inventory` (read-only), `backfill` (dry run unless `{"dryRun": false}`), `markComplete` (refuses while a row is still un-normalised) and `revert`. Task k177m7v57yf6khc6jvagyf3ny58mjazp.
