---
section: Fixed
---
- **Client rows with no organisation can be given the one an ID proves.** `migrations/clientRowOrgStamp` (`run`, dry by default, and `revert`) stamps memories, messages, receipts and diary entries that carry neither an organisation name nor a permanent ID, from an agent ID, an organisation ID in the namespace or, for a receipt, its message, never from a name. Rows naming only a person, two organisations or an inactive one are counted and left. `migrations/tenantOrgIdInvariant` now reads `toOrgId` as the ID column of `agentLinks`. Task k1768vhaqbsf7kvtb4z8xhx6818hg19t.
