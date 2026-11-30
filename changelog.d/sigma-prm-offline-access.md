---
section: Fixed
---
- **VantagePeers Cloud: `offline_access` leaves the protected-resource metadata and stays on the authorization server (SEP-2207, task k173snc84vhw8de06gpq9w4wdn8k54h7).** Both RFC 9728 documents (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`) now advertise `scopes_supported: ["mcp:full"]`. The RFC 8414 authorization-server document and the OIDC document keep `offline_access`, which ChatGPT needs (task k17dnswww9brd2ag050vj75y358habxm). Pinned by `mcp-server/src/__tests__/oauth-metadata-offline-access.test.ts`.
