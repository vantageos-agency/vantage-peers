---
section: Added
---
- **`whoami` returns `session_day` and `session_date`.** The day number (Day 1 = 2026-03-06 UTC) and its UTC date come from the server clock through `deriveSessionDay()`, so opening and closing routines read the day instead of typing it (task k17bzefdjb8tqzh401yyvkxg358cf56g; a handover typed day 134 when the derived day was 162).
