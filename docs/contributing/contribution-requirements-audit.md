# Contribution requirements audit

Applies to the open repository `vantageos-agency/vantage-peers` (VantagePeers Cloud backend and MCP server; Self-host shares the tree). Measured at `origin/main` `acf46d5c`, task `k17ey4q93gcyar24h0s8559xv98evcyf`.

## Why this exists

Pull request #1306 (author `bertux`, five-line README move, merged 2026-09-23) was first answered `NO GATE - SELF-GATE block not filled`. That gate is written for code. The ruling already applied: for an outside contribution the maintainer carries the gate paperwork, never the contributor. This audit lists every requirement a contributor can meet between fork and merge, says where it is defined, and says whether it has a reason to exist for a documentation-only change. `CONTRIBUTING.md` and `.github/PULL_REQUEST_TEMPLATE.md` were rewritten from it.

## Where each requirement runs (read this first)

An outside contributor forks, pushes a branch and opens the pull request in the GitHub web UI. Only two things of this repository reach that contributor: the rendered PR template and `CONTRIBUTING.md`. Everything else is on the maintainer side:

- **The repo's own hooks under `.claude/hooks/` run on maintainer stations** (PreToolUse on a maintainer's `gh pr` commands). They never run on the contributor's machine and never see a pull request opened in the web UI. They refuse a maintainer's command, not a contributor's PR.
- **GitHub Actions are disabled** (ruling 2026-11-24). All 8 files in `.github/workflows/` carry a `# DISABLED:` first line and a `[DISABLED]` name: `biome-mcp-server.yml`, `check-convex-node-builtins.yml`, `check-tool-counts.yml`, `grep-gate.yml`, `mcp-server-lockfile-isolated.yml`, `pytest-hooks.yml`, `typecheck.yml`, `vitest-convex.yml`. None runs a job; none reads a PR body (`grep -n "pull_request.body\|\.body" .github/workflows/*.yml` returns nothing). Each names the vitest file that replaced it; those run in the reviewer's `npx vitest run`.
- **No script or vitest file reads the PR template or a PR body.** `grep -rn PULL_REQUEST_TEMPLATE` finds only the file itself, `CHANGELOG.md:371` (history) and `.claude/rules/rights-change-migrates-live-connections.md:26` (names template item 6).

The one place the template is read by a person-run procedure is its own header comment (`.github/PULL_REQUEST_TEMPLATE.md:1-6`): the reviewer's STEP 0 runs `gh pr view <n> --json body | grep -ciE 'self.?gate'` and refuses to review at 0. That is the mechanism that bounced #1306. The reviewer procedure itself is not in this repository (`.claude/skills/review-pr/SKILL.md:63` only mentions the template for bite-proofs).

## The requirements

Line numbers for `.github/PULL_REQUEST_TEMPLATE.md` and `CONTRIBUTING.md` are those of `acf46d5c`, before this delivery.

| id | requirement | source | runs where | doc-only reason? |
|---|---|---|---|---|
| R1 | SELF-GATE (STEP 0) heading and Claim / replayable evidence items 1-4 | `.github/PULL_REQUEST_TEMPLATE.md:8-17` | contributor sees it; reviewer's STEP 0 greps for it | no: it verifies code at a SHA (suite counts, tsc); a doc change has no suite or type to replay |
| R2 | BITE-PROOF (guards and matchers) | `.github/PULL_REQUEST_TEMPLATE.md:19-24` | same | no: the template itself says `n/a` for a PR with no guard |
| R3 | RIGHTS-CHANGE note | `.github/PULL_REQUEST_TEMPLATE.md:26-30`, `scripts/check-rights-change-note.mjs` | same; script run by the author or reviewer | no: it concerns grants in `convex/lib/seatNamespace.ts`, scope profiles, `mcp-server/src/auth.ts`; a doc PR touches none of them |
| R4 | Summary | `.github/PULL_REQUEST_TEMPLATE.md:32` | contributor | yes: what and why is the one thing a reviewer cannot derive from the diff |
| R5 | Changes list | `.github/PULL_REQUEST_TEMPLATE.md:36` | contributor | no: the diff already lists the files; the Summary carries the intent |
| R6 | Testing checkboxes (Convex compile, vitest ratio, MCP tool tests) | `.github/PULL_REQUEST_TEMPLATE.md:40-44` | contributor | no: no Convex function, tool or test changes |
| R7 | Residual, declared | `.github/PULL_REQUEST_TEMPLATE.md:46-50` | contributor | no for the contributor: a doc change leaves nothing to declare beyond the Summary; the reviewer raises doubts in review |
| R8 | Related Issues link | `.github/PULL_REQUEST_TEMPLATE.md:52-58` | contributor | yes, optional: one line, helps the reviewer |
| R9 | Signature line `Orchestrator: <Name> - <Team> \| YYYY-MM-DD` | `.github/PULL_REQUEST_TEMPLATE.md:64`; enforced by `.claude/hooks/enforce-signature.py:93-103,216` on `gh pr` create/edit/comment/review and `gh issue` create/comment | maintainer station only | no for a contributor: the signature identifies a fleet orchestrator and a contributor is not one; the maintainer who acts adds it |
| R10 | `SELF-GATE:` header with four non-empty sub-fields `refs`, `counts`, `standard`, `scope` | `.claude/hooks/enforce-self-gate-before-review.py:55-56,135-170` | maintainer station, on PR creation | no: the hook has no file-type exemption (see "Guards that would refuse") |
| R11 | `# via-open-pr` marker on PR creation | `.claude/hooks/enforce-pr-opened-via-skill.py:63-64,84,100` | maintainer station | no for the contributor; the maintainer keeps it because it makes a review task and a notification exist, which a doc PR also needs |
| R12 | `DOCS-PR:` line before merge | `.claude/hooks/enforce-docs-pr-before-merge.py:13-20` (NOT in `origin/main`: untracked on the Sigma station; its data file `.claude/config/docs-bound-repos.json` does not exist, so no repository is bound) | maintainer station, merge | no: it demands a docs PR for a code change; a doc-only PR is the docs |
| R13 | `BIBLE-CONFORMITY` quote block | `.claude/hooks/_lib/bible_conformity.py:11-30`, `.claude/config/bible-repos.json` (both NOT in `origin/main`) | maintainer station, PR creation via R10 | no: the jurisdiction map lists only the immo repositories; this repository is outside it and the module abstains |
| R14 | Coordinator-signed merge authorization (`PI_AUTHORIZED_MERGE_TASK_ID`, `--pi-authorized-merge=`, `# pi-authorized-merge:`) | `.claude/hooks/enforce-pi-authorization-before-pr-merge.py:82-89` (repository is in the list), `:562-567`, `:909`; wired at `.claude/settings.json:220` | maintainer station, merge | partly: a merge decision by the coordinator is a reason; the token ceremony for a text change is not. The file claims a docs-only exemption (`:81`, `:1017`) that no code implements (`grep -n -i docs` hits only those two lines) |
| R15 | Reviewer APPROVED annotations: Eta plus one other reviewer | `.claude/hooks/enforce-merge-gate.py:43-55,174,235`; this repository is NOT in `INTERNAL_INFRA_REPOS`, so it is gated | maintainer station, merge; NOT registered in committed `.claude/settings.json` | yes for one reviewer reading the change; no for a second approval on a text change |
| R16 | PR must be OPEN, MERGEABLE and CLEAN / UNSTABLE / HAS_HOOKS before merge | `.claude/hooks/enforce-pr-mergeable-state.py:35-38`; NOT registered in committed `.claude/settings.json` | maintainer station, merge | yes: a conflicting doc PR cannot merge either |
| R17 | Tests green before PR creation (`npm test`, or the `tests:` subset in the body) | `.claude/hooks/enforce-pre-pr-create-tests-green.py:235-300`; NOT registered in committed `.claude/settings.json` | maintainer station | no: it runs the whole suite for a PR with no code; skipped only when the repository has no node test surface |
| R18 | RULE #25: a PR with code must touch docs or carry `# docs-skip:` | `.claude/hooks/enforce-pr-docs-sync.py:3-22,315-325`; NOT registered in committed `.claude/settings.json` | maintainer station | not applicable: a diff without code is allowed by construction (`reason: no-code-changes`, `:322`) |
| R19 | Shared config travels alone | `.claude/hooks/enforce-parallel-pr-config-separation.py:62`, rule `.claude/rules/parallel-pr-config-separation.md` | maintainer station | not applicable: `.md` and `docs/` are not "feature code" (`:62`), so a doc PR never triggers it |
| R20 | No Claude/Anthropic attribution in commit messages | `.claude/hooks/enforce-no-claude-trailer.py`, wired at `.claude/settings.json:120` | maintainer station, on a maintainer's commits | yes for maintainer-authored commits (repository policy); it never sees a contributor's commit |
| R21 | `changelog.d/<slug>.md` fragment with `section:` frontmatter | `docs/changelog-fragments.md` rule 1; well-formedness checked by `scripts/__tests__/changelog-assemble.test.mjs:134` (`--check` on the repository's own `changelog.d/`) | contributor adds it; test runs in the full suite | no for a move or a typo (absence is not checked anywhere: the test validates fragments that exist); yes for wording a release reader should see. The maintainer adds it when needed |
| R22 | Conventional commit prefix (`feat:`, `fix:`, `docs:` ...) | `CONTRIBUTING.md:52-60` | contributor; convention only, no hook reads it | yes: `docs:` costs nothing and keeps history readable |
| R23 | "Making Changes" steps: `npx convex dev --once`, `npx vitest run`, `bun scripts/test-mcp.ts` (82 smoke tests) | `CONTRIBUTING.md:44-50` | contributor's machine | no: a deployment and a smoke suite prove nothing about prose |
| R24 | Brand grep gate: no `claude-peers` in `docs/why-vantagepeers.md` (and `mcp-server/src/`, `convex/`, `mcp-server/server.ts`) | `scripts/grep-gate.sh:27-30`, run by `scripts/__tests__/grep-gate-gate.test.mjs:20-21` | full suite, reviewer | yes, for the one doc file it scans |
| R25 | MCP tool tallies in `mcp-server/README.md` equal the registered tool surface | `scripts/check-tool-counts.mjs`, run by `scripts/__tests__/check-tool-counts-gate.test.mjs:20-21` | full suite, reviewer | yes: a README that states a wrong count is wrong |
| R26 | README backend-contract numbers equal the code (each sentence found exactly once) | `mcp-server/test/readme-backend-contract.test.ts:24-37` | full suite, reviewer | yes |
| R27 | Release notes name README sections, each with its product | `mcp-server/test/release-notes-name-readme-sections.test.ts:4-22` | full suite, reviewer | yes, for `mcp-server/README.md` and `mcp-server/CHANGELOG.md` |
| R28 | No client or personal identifiers in the published package | `scripts/leak_guard.py:1-27`; its pytest needs a secret vocabulary and reports COULD-NOT-JUDGE in the full suite (`scripts/__tests__/pytest-gates.test.mjs:24-27`) | maintainer, with the secret | yes: `plugin/**.md` is published |
| R29 | Maintainer's full `npx vitest run` before review | headers of `.github/workflows/mcp-server-lockfile-isolated.yml:1` and `.github/workflows/vitest-convex.yml:1` | reviewer | no for the contributor (never asked of them); the maintainer runs it and R24-R27 ride on it |
| R30 | An outside PR must be answered by a verdict; a gate bounce is not a verdict | `scripts/check-outward-contribution-verdict.py:80-88,124-126` | maintainer-side detector | yes: it keeps a contribution from sitting unanswered, and already treats `NO GATE` as a non-verdict |
| R31 | Post-merge cleanup of the worktree and branch | `.claude/hooks/enforce-post-merge-tmp-cleanup.py`, `.claude/rules/post-merge-cleanup.md` | maintainer station | yes: hygiene is independent of the file type |
| R32 | Reviewer STEP 0: `grep -ciE 'self.?gate'` on the body, refuse at 0 | `.github/PULL_REQUEST_TEMPLATE.md:1-6` (procedure not in this repository) | reviewer | no for an outside doc PR: this is the check that produced `NO GATE` on #1306 |

## Count

32 requirements (`grep -c '^| R' docs/contributing/contribution-requirements-audit.md`). By the first word of the last column:

- `no`: 16 (R1, R2, R3, R5, R6, R7, R9, R10, R11, R12, R13, R17, R21, R23, R29, R32).
- `yes`: 13 (R4, R8, R15, R16, R20, R22, R24, R25, R26, R27, R28, R30, R31).
- `partly`: 1 (R14). `not applicable`: 2 (R18, R19, they never fire on a doc-only diff).

Replay (prints `no 16`, `yes 13`, `partly 1`, `not 2`; `not` is "not applicable"): `awk -F'|' '/^\| R[0-9]+ /{c=$(NF-1); sub(/^ +/,"",c); split(c,w," "); k=tolower(w[1]); gsub(/[^a-z]/,"",k); n[k]++} END{for(k in n) print k, n[k]}' docs/contributing/contribution-requirements-audit.md`

## Guards that would refuse a doc-only PR from an outside author

None of these is changed here. All four hooks are fleet-placed under `.claude/hooks/` and owned by the fleet catalogue (coordinator Pi); a change to any of them ships in its own gated delivery through the catalogue, red then green. None runs for a contributor; each refuses a maintainer's `gh` command.

1. `.claude/hooks/enforce-self-gate-before-review.py:135-170` (`run_hook`): every PR creation needs a `SELF-GATE:` header with `refs`, `counts`, `standard`, `scope` filled. There is no exemption by file type, so a maintainer who carries an outside doc change through PR creation is refused without the block. Owner: the fleet catalogue (coordinator Pi); the hooks are fleet-placed under `.claude/hooks/` (see `.claude/rules/rights-change-migrates-live-connections.md:26`). A second finding: the template's block is headed `## SELF-GATE (STEP 0)` with `Claim` and `Replayable evidence`, while this hook reads `SELF-GATE:` with four sub-fields. The two contracts do not match; a PR filled strictly from the template does not satisfy the hook.
2. `.claude/hooks/enforce-pi-authorization-before-pr-merge.py:82-89,562-567,909`: merging into `vantageos-agency/vantage-peers` needs the coordinator's token whatever the files. The comment at `:81` and the message at `:1017` say docs-only PRs are out of scope; no code implements that. Owner: the fleet catalogue (coordinator Pi), who also owns merge authority. Either the claim is deleted or the exemption is implemented, in its own delivery.
3. `.claude/hooks/enforce-pre-pr-create-tests-green.py:235-300`: runs the full `npm test` before any PR creation; for a doc-only diff it refuses only when the suite is red, but pays the full run. Not registered in committed `.claude/settings.json`. Owner: the fleet catalogue (coordinator Pi).
4. `.claude/hooks/enforce-merge-gate.py:43-55,174,235`: needs Eta APPROVED plus a second reviewer because this repository is not in `INTERNAL_INFRA_REPOS`. Not registered in committed `.claude/settings.json`. Owner: the fleet catalogue (coordinator Pi).
5. The reviewer STEP 0 grep (R32) is a procedure outside this repository, and it is the one that refused #1306. Owner: the reviewing station (Eta). This delivery changes the template text it reads so that a doc-only outside PR is not expected to carry the block, but the reviewer procedure has to agree; it cannot be enforced from here.

`enforce-docs-pr-before-merge.py`, `_lib/bible_conformity.py` and `.claude/config/bible-repos.json` are in the Sigma station working tree and not in `origin/main`. They are listed at R12 and R13 because the brief names them; neither has jurisdiction over this repository as measured above.

## Template decision

Options:

- A. Keep the single default template and restructure it. The first section, "What and why", is all a doc-only contributor fills; the gate sections move under a marked heading, "Code changes - the maintainer completes this for outside contributors".
- B. Several templates under `.github/PULL_REQUEST_TEMPLATE/`. GitHub offers them only through a `?template=<name>` query string. A contributor who opens the PR from the "Compare & pull request" banner or the web UI gets the default; the query is something the contributor would have to know. Rejected: the path would be chosen by the contributor, and the contributor who most needs the short form is the one who does not know the query.
- C. A workflow or bot that swaps the body by file type. Rejected: Actions are disabled, and a bot adds a surface to maintain for a five-line problem.

Decision: A. Reasons: (1) the default template is the only one every web-UI contributor sees; (2) the path is derived from the files, stated in `CONTRIBUTING.md`, never chosen; (3) it breaks no reader. The only text readers are the reviewer's `self.?gate` grep (it still matches the heading, kept as `## SELF-GATE (STEP 0)`), the signature hook (the line is kept, now in the maintainer section) and the self-gate hook (reads the PR body text, not a template position). Cost: the grep also matches an untouched template, as it did before; the maintainer fills the block for an outside code PR, which is the ruling.

Headings kept unchanged because a reader or person-run procedure matches them: `SELF-GATE (STEP 0)` (R10, R32) and the `Orchestrator:` signature line (R9). `Summary` became `What and why`: no script or hook reads `Summary`.

## Open points for the maintainer (not decided here)

- Decided by the coordinator: files that instruct agents change behaviour and take the CODE path. The doc path therefore excludes `CLAUDE.md`, `AGENTS.md`, `plugin/**` (11 `.md` files, published skills and agent instructions), `.agents/**` (19), `.claude/**`, `convex/**`, any `SKILL.md`, and any `*.md` under a `rules/` or `hooks/` directory. The derivation in `CONTRIBUTING.md` carries these patterns.
- R21: whether a fragment is required for every doc-only change is a decision; nothing enforces presence.
- The files not in `origin/main` were audited from the Sigma station working tree and may change before they are committed.
