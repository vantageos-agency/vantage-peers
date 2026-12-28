---
section: Security
---
- **VantagePeers Cloud: the OKF doors read the caller through `@vantageos/cloud-identity` and refuse a credential with no subject.** `okfBundleNode:validateOkfBundle` admitted a credential carrying only an organisation claim or a token identifier; it now refuses it (`RBAC_DENIED`, `no-verified-subject`, naming the door). `okfBundleNode:exportOkfBundle`, `okfBundleNode:importOkfBundle` and `okfBundleDurable:cancelOkfBundleExportDurable` raise the same package refusal for an absent principal (the cancel door's former `AUTH_NO_IDENTITY` code is gone).
