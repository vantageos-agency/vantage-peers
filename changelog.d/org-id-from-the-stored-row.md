---
section: Fixed
---
- **A client retarget takes the organisation ID the target profile stores, never one found from its name.** `oauth:patchClientScopeAndRefreshTokens` and its scheduled continuation stamp that ID, with the label currently read by it. A profile naming an organisation with no stored ID is refused (`ORG_MAPPING_NOT_FOUND`), and an empty stored ID counts as none.
- **A fleet memory or episode write into `team/<slug>` of an organisation with no permanent ID is refused** (`ORG_MAPPING_NOT_FOUND`) instead of being filed under the operator organisation (task k1768vhaqbsf7kvtb4z8xhx6818hg19t).
