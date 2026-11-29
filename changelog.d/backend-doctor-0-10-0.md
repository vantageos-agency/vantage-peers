---
section: Changed
---
- **The backend-doctor deploy gate moves from 0.9.0 to 0.10.0 (task k1752185ggcefe1wh81ycafgpd8fcfch).** `.backend-doctor/ratchet.json` and `.claude/config/backend-doctor-baseline.json` are re-baselined on `@vantageos/backend-doctor@0.10.0` (gitHead 4898c848), measured on the Boat at `bc7d12867478878f67e9ff621f9b175207f3559c`: the nine mechanical rule counts are identical to 0.9.0 (CR-2 235, CR-3 13, R-4 33, R-5 62, R-53 311, R-54 107, R-55 22, R-60 11, R-61 13). 0.10.0 keeps the nine evidence keys and adds `violation_rule_counts`, `exempt_rule_counts` and `could_not_judge_rule_counts`. Reproduce with `npx -y @vantageos/backend-doctor@0.10.0 ./convex --json-evidence <dir>` at that commit and read `mechanical_rule_counts` in the file it writes.
