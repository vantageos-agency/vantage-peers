---
section: Changed
---
- **Pin the fail-closed catch of the agent-directory claim.** A new test (`register-tool-directory-claim-catch.test.ts`) fails when the catch in `bindActingNames` (registerTool.ts) yields anything but `undefined` (e.g. `{}`): a claim that cannot be built must reach `readDirectory` as no claim, so the directory is never read and a typed acting name is refused as unreadable. No production code changes.
