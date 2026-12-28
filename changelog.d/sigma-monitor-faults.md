---
section: Fixed
---
- **The error monitor silences deliberate refusals only (task k179m528pj49ndnbk2bkrj2v318dcqxp).** Every `ConvexError` was log-only, so a scan cap or unreadable data never opened a task. Each thrown code is now classed `refusal` or `fault` (`convex/lib/errorCodeClasses.ts`); a fault, an unknown code or no code escalates, and two occurrences of one fault share one group whatever ids they embed. Stored filter rows need no change: a wildcard rule now applies to refusals only, a per-function rule still wins. The host poll template runs every minute.
