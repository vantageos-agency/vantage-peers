---
section: Fixed
---
- **Fleet ops: the fresh-state message hook no longer ends in a traceback when GitHub or the npm registry answers with an HTTP error.** A 403, 429 or 5xx is now handled like an unreachable service: exit 0 with the "cannot verify, allowing" warning naming the status. A 404 and a contradicted claim behave as before. The change is in `artifacts/enforce-fresh-state-in-messages.py`; the installed copy under `.claude/hooks/` is unchanged.
