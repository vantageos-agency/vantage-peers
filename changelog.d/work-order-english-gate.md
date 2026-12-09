---
section: Changed
---
- **The server refuses a fleet work order whose prose is not English.** `tasks:create` (title, description) and `missions:create` (name, description, brief) throw `WORK_ORDER_NOT_ENGLISH` when the caller is the fleet master and a sentence is judged not English by a deterministic stop-word and diacritic scorer (`convex/lib/workOrderLanguage.ts`, no dependency). Quoted text, code, URLs, paths and ids are not judged; `// allow-non-english: <reason of 10+ chars>` excuses an order that must carry client material verbatim. Client organisations, `tasks:update` and every other door are untouched. Pinned by `convex/__tests__/workOrderEnglishGate.test.ts` (task k176hj04wwnpv5shn5x61dw93s8cepdh).
