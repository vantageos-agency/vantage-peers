---
section: Security
---
- **VantagePeers Cloud and Self-host: the error monitor publishes an error code only from a closed set (task k178as21464cxqz6gx3yack0hs8k38e9, residual on #1834).** The public issue used to publish any UPPER_SNAKE token found right after the error class, so `ConvexError: ACME_CLIENT_42 is not on the roster` put `ACME_CLIENT_42` in the title and body. The code now has to be one the backend itself throws (`convex/lib/knownErrorCodes.ts`, derived from the `ConvexError(` / `Error(` literals under `convex/`); anything else is dropped and the class is still published. The same rule applies when an already-filed issue is redacted. `convex/__tests__/errorMonitorIssueShape.test.ts` re-derives the set from the source tree and fails on drift.
