---
section: Security
---
- **A task may reference only a mission of its own organisation.** `tasks:create`, `tasks:update` (when the call names a `missionId`) and `tasks:createForWebhook` now refuse another organisation's mission with `RBAC_DENIED`, code `MISSION_FOREIGN_TENANT`, and write nothing. A mission with no organisation ID stays usable by the operator organisation only. A link stored earlier stays, and its task stays editable. The check that auto-completes a mission now ignores tasks of other organisations. The fleet master acting for no organisation can still link any mission. No argument or return shape changes. Task k175x770r9f6h01xt0wg0hdd798hf8m4.
