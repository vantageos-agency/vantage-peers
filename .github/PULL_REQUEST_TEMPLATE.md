<!--
  Contributing from outside the team? Fill ONLY "What and why" below, and leave
  the rest of this description as it is. The maintainer completes everything under
  "Code changes" for you; you never owe the gate blocks. See CONTRIBUTING.md.

  Maintainers and fleet orchestrators: SELF-GATE (STEP 0) is MANDATORY on every
  vantage-peers PR body that changes code. Eta's review STEP 0 runs
  `gh pr view <n> --json body | grep -ciE 'self.?gate'` and REFUSES to spend review
  effort if it returns 0. Fill the block in the PR BODY (not a comment — Eta greps
  the body only). For an outside contributor's PR the maintainer fills it, never the
  contributor. Delete this HTML comment.
-->

## What and why

What does this change, and why? A sentence or two is enough.

Related issue (optional): #

---

## Code changes — the maintainer completes this for outside contributors

<!-- Documentation-only PRs (README*, docs/**, *.md outside .claude/ and convex/) skip this whole part. -->

## SELF-GATE (STEP 0)

**Claim:** <one sentence — what this PR asserts is true, verifiable at the head SHA>

**Replayable evidence (command → output, firsthand at this SHA):**

1. <root-cause / structural fact — `grep`/`cat` command → output>
2. <the change itself — file:line or diff pointer>
3. Suite green — `npx vitest run <path>` → **Tests N passed (N)** ; `npx tsc --noEmit` → 0 errors  <!-- derive N by RUNNING; re-derive after any test-count change -->
4. Coverage — bipolar POS/NEG cases named

5. **BITE-PROOF (REQUIRED when this PR adds/changes a GUARD, matcher, or anything that decides surfacing/blocking/authorization):**
   a mutation on FOREIGN material proving BOTH poles, each restored `git diff --quiet` empty:
   - **(a) does the guard bite?** `<mutate the guard>` → `<test runner>` → **<expected test> × FAIL** (file:line). `git checkout` → git diff empty → RESTORED.
   - **(b) no over-match on FOREIGN input?** `<inject a foreign/out-of-vocabulary value>` → **<must-stay-allowed test> × FAIL** → proves the allow-path is load-bearing. `git checkout` → git diff empty → RESTORED.
   - Post-restore baseline: **Tests N passed (N)**, `git status --short` → clean.
   <!-- Non-guard PRs (pure docs/config/data): write "n/a — no guard/matcher in this PR" here. -->

6. **RIGHTS-CHANGE (REQUIRED when this PR touches who may read or write what: `convex/lib/seatNamespace.ts`, a scope-profile shape or seed, the organisation mapping's grant, or `mcp-server/src/auth.ts` `checkNamespace*`):**
   `node scripts/check-rights-change-note.mjs --base origin/main` → **PASS**, with the live connections it affects (count by command), and a `rights-derivation:` (grant derived at request time) or `rights-migration:` (dry-run migration shipped here) note. Rule: `.claude/rules/rights-change-migrates-live-connections.md`.
   <!-- Other PRs: write "n/a — no rights file touched". -->

---

## Changes

- ...

## Testing

- [ ] `npx convex dev --once` (or the dev-key deploy) compiles without errors
- [ ] Relevant vitest suite passes (cite ratio)
- [ ] New MCP tools have corresponding tests (RULE #24 schema mirror)

## Residual, declared

<!-- What this delivery knowingly leaves open, and why it is safe today. If that safety is a snapshot (true now, could drift) rather than a property (true by construction), say so. Name what you did NOT close rather than let it be discovered. -->

- ...

## Related Issues

Related: #

<!--
  Link the issue; do NOT auto-close it here. An issue closes on a MEASURED activation
  (prod read-back, online proof), never on a merge — code merged is not code live.
  Write `Closes #<n>` ONLY when the merge itself IS the activation (e.g. a docs/template PR).
-->

<!-- Every code PR updates docs + CHANGELOG (RULE #25). Signature below is required by enforce-signature on a maintainer's gh commands; an outside contributor does not write it. -->

Orchestrator: <Name> — <Team> | YYYY-MM-DD
