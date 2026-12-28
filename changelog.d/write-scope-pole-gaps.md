---
section: Fixed
---
- **Three gaps in the write-scope tests.** The `issues` entry of `tests/lib/writeScopeCoverage.manifest.ts` now says that an organisation admin can erase its own issue rows, and its poles exercise that door; the `missions` and `briefingNotes` poles also check the stored `clerkOrgId` and refuse a signed-in caller with no organisation (task k176jq94yfq9fs9f41vc6ygpa58mydpr).
