---
section: Changed
---
- **VantagePeers Cloud: four repository-mapping doors take their caller from the identity package (task k17bqmh6a4b6nw0rzab50tf98x8fyepa, lot B).** `githubRepoMapping:getByRepo`, `list`, `add` and `remove` resolve through `@vantageos/cloud-identity` (`resolveDoorCaller`) and return its refusal unchanged, so refusal reasons are the package's (`claim-not-trusted`, `organisation-not-active`, `no-organisation`, `no-verified-subject`). A `verifiedOrg` claim without the organisation's permanent ID is now refused at these four doors. The fleet service account with no claim is still served as the fleet there. Review routing: a reviewer whose agent ID is the repository owner's is the author, whatever the two labels say.
