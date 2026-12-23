---
section: Fixed
---
- **GitHub events create tasks again.** Every webhook event of a repository mapped to an organisation was dropped because nothing could bind a GitHub owner. A fleet-only internal door now binds our owners on GitHub's answer to the backend token (dry run by default), and a client repository under our account routes to the client's organisation. An issue creates one task in the mapping's organisation, with no mission and no GitHub comment. Pull request review tasks are now a per-organisation setting, off by default (`clientOrgMapping:setGithubReviewTasks`). The shadow review router is removed. Backend contract version 45: roll out Convex first, then the MCP server.
