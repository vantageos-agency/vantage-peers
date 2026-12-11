# Contributing to VantagePeers

Thanks for your interest in contributing to VantagePeers (Cloud and Self-host share this repository).

There are two paths. Which one applies is decided by the files your pull request touches, not by you.

## Which path is yours

Run this on your branch:

```bash
git diff --name-only origin/main...HEAD | awk 'BEGIN{n=0;c=0} {n++} /^(\.claude|convex|plugin|\.agents)\//{c=1;next} /(^|\/)(CLAUDE|AGENTS|SKILL)\.md$/{c=1;next} /(^|\/)(rules|hooks)\/.*\.md$/{c=1;next} /^docs\//{next} /(^|\/)README[^\/]*$/{next} /\.md$/{next} {c=1} END{print (n==0 ? "NO FILES" : (c ? "CODE" : "DOC"))}'
```

It prints `DOC` only when every changed file is one of:

- a `README*` file, at any depth;
- anything under `docs/`;
- a `*.md` file, including `CHANGELOG.md` and `changelog.d/*.md` wording,

and none of it is a file that instructs agents. Those change behaviour, so they always take the code path: `CLAUDE.md`, `AGENTS.md`, anything under `plugin/`, `.agents/`, `.claude/` or `convex/`, any `SKILL.md`, and any `*.md` under a `rules/` or `hooks/` directory.

Anything else prints `CODE`: source, configuration, JSON, workflows, tests, the agent-instruction files above, and a mix of doc and code files. A change that only edits code comments is a code change: a comment cannot be told from code by its path, so it takes the code path.

## Doc path

You fill one short section and nothing else.

1. Fork, branch from `main`, make the change.
2. Use a `docs:` commit prefix (see Commit Style).
3. Open the pull request in GitHub. In the description, fill **What and why**: what changed and why, a sentence or two. Leave the rest of the template as it is.
4. A maintainer reviews it. One reviewer reads the change; no test run is asked of you.

What the maintainer adds on your behalf, so you do not have to: the self-gate block, the signature line, the changelog fragment when the wording matters to a release reader, and any docs bookkeeping. You never owe the gate paperwork.

The maintainer's own checks still run on a doc change that touches a file they read: tool counts in `mcp-server/README.md`, the backend-contract numbers in the README, the brand check on `docs/why-vantagepeers.md`. If one fails, the maintainer tells you what is wrong or fixes it.

## Code path

The discipline is the same for everyone; for an outside author the maintainer carries the gate blocks.

1. Create a feature branch from `main`.
2. Make your change.
3. Run `npx convex dev --once` to verify Convex functions compile.
4. Run `npx vitest run` to verify all unit tests pass.
5. Run `bun scripts/test-mcp.ts` to verify all 82 smoke tests pass.
6. Open a PR against `main`. Fill **What and why**, then the **Changes**, **Testing** and **Residual, declared** sections that apply to your change.
7. Add one changelog fragment, `changelog.d/<your-branch-slug>.md` (format in [`docs/changelog-fragments.md`](docs/changelog-fragments.md)); never edit `CHANGELOG.md`. Check it with `node scripts/changelog-assemble.mjs --check`.
8. A change to who may read or write what (scope profiles, namespaces, `mcp-server/src/auth.ts`) names the live connections it touches; see the rights-change section of the template.

The template's "Code changes" part (SELF-GATE with replayable evidence, bite-proof for a guard or matcher, rights-change note, signature line) is completed by the maintainer for an outside author, from your description and the diff. If you can fill any of it, it helps; leaving it blank is not a reason to refuse your pull request.

## Development Setup

```bash
# Clone the repo
git clone https://github.com/vantageos-agency/vantage-peers.git
cd vantage-peers

# Install dependencies
bun install

# Set up Convex (creates a new dev deployment)
npx convex dev

# Set your embedding API key
npx convex env set AI_GATEWAY_API_KEY=your-openai-api-key
```

## Running Tests

```bash
# Convex unit tests (no deployment needed)
npx vitest run

# MCP smoke tests (82 tests, requires running Convex deployment)
bun scripts/test-mcp.ts
```

Only the code path needs these.

## Project Structure

```
convex/           # Convex backend functions and schema
mcp-server/       # MCP server that bridges Claude Code to Convex
scripts/          # Test scripts and utilities
docs/             # Documentation (docs/cloud/ for Cloud, docs/self-host/ for Self-host)
```

## Commit Style

We use conventional commits:

- `feat:` — new feature
- `fix:` — bug fix
- `docs:` — documentation only
- `refactor:` — code change that neither fixes a bug nor adds a feature
- `test:` — adding or updating tests

## Code Style

- TypeScript throughout
- Tabs for indentation
- Follow existing patterns in `convex/` and `mcp-server/`

## Adding a New MCP Tool

1. Add the Convex function in `convex/` (query, mutation, or action)
2. Add the MCP tool definition in `mcp-server/server.ts`
3. Add a test in `scripts/test-mcp.ts`
4. Update the tool count in README.md

## Reporting Issues

Open an issue on GitHub with:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Convex function logs if applicable

## Where the requirements come from

Every requirement a contribution meets, with its source and whether it applies to a doc-only change, is listed in [`docs/contributing/contribution-requirements-audit.md`](docs/contributing/contribution-requirements-audit.md).

## License

By contributing, you agree that your contributions will be licensed under the [FSL-1.1-Apache-2.0](LICENSE) license.
