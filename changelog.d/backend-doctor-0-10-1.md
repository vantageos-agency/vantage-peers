---
section: Changed
---
- **The backend-doctor deploy gate moves from 0.10.0 to 0.10.1 (task k17bh6sk98p2ehbx1qpafzf8ch8k6e1b).** `.backend-doctor/ratchet.json` and `.claude/config/backend-doctor-baseline.json` are re-baselined on `@vantageos/backend-doctor@0.10.1` (gitHead 60c63097), measured on the Boat at `0a124cc284bcd53811ceb3178126b203f03c3bb6`: the nine mechanical rule counts are identical to 0.10.0 (CR-2 235, CR-3 13, R-4 33, R-5 62, R-53 311, R-54 107, R-55 22, R-60 11, R-61 13), 0 FALLBACK. Reproduce with `npx -y @vantageos/backend-doctor@0.10.1 . --json-evidence <dir>` at that commit and read `mechanical_rule_counts` in the file it writes.
