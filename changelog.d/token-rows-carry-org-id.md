---
section: Changed
---
- **A newly written OAuth token row carries its organisation's permanent ID, with its label.** Access and refresh rows written by `oauth:createAccessToken`, `oauth:createRefreshToken`, `oauth:rotateRefreshToken`, `oauth:provisionOrganization`, `oauth:retrofitSeatRefreshToken` and `oauth:patchClientScopeAndRefreshTokens` take the ID from a source that carries it, never from a label. A profile that names an organisation by label only is refused (`MINT_ORG_ID_REQUIRED`); a profile of no organisation stays without either. Existing rows are not edited. Because the refresh rows now carry the ID, `oauth:revokePersonRefreshTokens` called with `clerkOrgId` also revokes that organisation's seat families (task k1768vhaqbsf7kvtb4z8xhx6818hg19t).
