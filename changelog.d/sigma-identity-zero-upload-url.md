---
section: Changed
---
- **`generate_upload_url` without `sha256` sends the fleet's verified agent proof.** `kbMutations:generateUploadUrl` takes an optional `verifiedActor` and admits the fleet service account on an operator-organisation agent; the MCP server sends it for a fleet bearer only. Backend contract version 46 on both sides: the Convex rollout goes first. A fleet bearer with no agent credential is refused at this call. Task k17bqmh6a4b6nw0rzab50tf98x8fyepa.
