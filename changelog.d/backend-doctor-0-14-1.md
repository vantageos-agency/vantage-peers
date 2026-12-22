---
section: Changed
---
- **The backend-doctor gate moves from 0.14.0 to 0.14.1.** `.backend-doctor/ratchet.json` and `.claude/config/backend-doctor-baseline.json` name `@vantageos/backend-doctor@0.14.1`. Every mechanical count measured at `96903ee4` is identical to 0.14.0. Merge this right after 0.14.1 becomes npm `latest`: `scripts/doctor-ratchet.mjs` refuses a baseline that names another version. Task k17cegjq7xkg6pzqckkt2fysjx8mjxps.
