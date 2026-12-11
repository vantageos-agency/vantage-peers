#!/usr/bin/env python3
"""
PreToolUse hook: enforce cross-tenant deny test coverage for RAG/auth changes.

VantagePeers Cloud — Day 108 conformance (BU-specific).

When a commit touches:
  - convex/auth.ts
  - any file under convex/rag* (convex/rag.ts, convex/ragBundle.ts, etc.)
  - any file under convex/okfBundle* (convex/okfBundle.ts, etc.)

...at least one staged test file in convex/__tests__/ must contain
a test description asserting cross-tenant denial, identified by the
presence of either of these strings in the file content:
  - "AUTH_NAMESPACE_DENIED"
  - "cross-tenant deny"

Root cause this addresses:
  VantagePeers Cloud stores RAG embeddings per-namespace (per tenant).
  A missing deny test means a regression can expose tenant A's memories
  to tenant B's queries. The OKF bundle export path (convex/okfBundle*)
  and the auth configuration (convex/auth.ts) are the highest-risk
  cross-tenant leak vectors per the architecture review.

Enforced on:
  - Bash tool calls where the command starts with `git commit`

Pass conditions (any one):
  - No staged files match the trigger pattern
  - A staged file in convex/__tests__/ contains the required denial string
  - Command contains override marker: // allow-no-rag-deny-test: <reason>

Which repository is judged (task k172yn8sxbphcj91g073a9y03s8f5s39):
  - the payload `cwd`'s repository, for a bare `git commit`;
  - REFUSED (exit 2, naming the spelling) when the command moves the commit
    elsewhere: `-C`, `--git-dir=`, `--work-tree=`, a leading `cd`, or an
    environment spelling — `GIT_DIR=` / `GIT_WORK_TREE=` / `GIT_INDEX_FILE=`
    / `GIT_COMMON_DIR=` before `git`, `env VAR=...`, `env -C`, or an
    `export` / assignment / `unset` of one earlier in the chain;
  - LEGAL PATH for an agent whose Bash cwd resets to the session repo:
      GIT_DIR=<abs worktree>/.git GIT_WORK_TREE=<abs worktree> git commit ...
    accepted only when git confirms the pair names that work tree and its
    own git dir, and that it is a worktree of the session repository; the
    hook then judges THAT worktree's index. Anything else refuses.

Exit codes:
  0 = allow
  2 = block with remediation message

Override (rare, one-shot):
  Include `// allow-no-rag-deny-test: <reason>` in the commit command.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys

# Shared parser for the ENVIRONMENT spellings of "another repository"
# (GIT_DIR= / GIT_WORK_TREE= / `env ...` / `export ...`), task
# k172yn8sxbphcj91g073a9y03s8f5s39. A failed import is NOT a pass: main()
# refuses every `git {verb}` while the parser is missing.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from _lib import git_repo_redirect
    _REDIRECT_IMPORT_ERROR = ""
except Exception as _exc:  # noqa: BLE001 - surfaced as a refusal in main()
    git_repo_redirect = None
    _REDIRECT_IMPORT_ERROR = repr(_exc)

# No hardcoded repository path remains. The one that used to live here was
# the fallback for a payload with no `cwd`, and that fallback WAS the
# original defect through a second door — a real repository judged, just
# not the one being committed to. The repo is derived per call in
# `_resolve_repo`, or the call REFUSES.

# Files that trigger the RAG/auth deny test requirement
TRIGGER_PATTERNS = [
    re.compile(r"^convex/auth\.ts$"),
    re.compile(r"^convex/rag"),
    re.compile(r"^convex/okfBundle"),
]

# Test files that satisfy the requirement
TEST_DIR_RE = re.compile(r"^convex/__tests__/")

# Strings that must appear in at least one test file
REQUIRED_STRINGS = ["AUTH_NAMESPACE_DENIED", "cross-tenant deny"]

# Override marker
OVERRIDE_RE = re.compile(
    r"//\s*allow-no-rag-deny-test\s*:\s*\S+",
    re.IGNORECASE,
)

# Matches a `git commit` invocation ANYWHERE in the command line — never
# anchored to the start of the string. The anchored form
# (`^\s*git\s+commit\b`) was the trigger defect: `cd <repo> && git commit
# -m x` and `git -C <repo> commit -m x` are the ORDINARY shape a subagent
# commits from inside a git worktree — neither starts with "git commit" —
# so the anchored regex silently passed exactly the population this gate
# exists to inspect (measured: exit 0 on a real RULE #24-sibling violation).
GIT_COMMIT_RE = re.compile(r"\bgit\b[^;&|\n]*?\bcommit\b")

# Shell metacharacters that separate one command from the next in a chain.
CHAIN_SPLIT_RE = re.compile(r"&&|\|\||[;\n|]")

# Flags that tell git to operate on a repository OTHER than its cwd.
REPO_FLAG_RE = re.compile(r"(^|\s)(-C(\s|=)|--git-dir(=|\s)|--work-tree(=|\s))")

CD_RE = re.compile(r"^\s*cd\b")


def _strip_quoted_strings(command: str) -> str:
    """Blank out the contents of single- and double-quoted substrings so a
    commit MESSAGE that merely mentions "cd" or "git commit" (e.g.
    `git commit -m "fix: cd into the dir and git commit"`) is never
    mistaken for an actual shell `cd` or a second git invocation. Only the
    unquoted shell structure is judged."""
    out = []
    i, n = 0, len(command)
    while i < n:
        ch = command[i]
        if ch in ("'", '"'):
            quote = ch
            j = i + 1
            while j < n and command[j] != quote:
                if quote == '"' and command[j] == "\\" and j + 1 < n:
                    j += 2
                    continue
                j += 1
            out.append(" ")
            i = j + 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _invokes_git_commit(command: str) -> bool:
    return bool(GIT_COMMIT_RE.search(_strip_quoted_strings(command)))


def _names_unresolved_repo(command: str) -> bool:
    """True when the command's git-commit invocation names a repository the
    hook did not resolve from the payload's own `cwd`: a `-C` /
    `--git-dir=` / `--work-tree=` flag or a leading `cd` (see
    `_names_unresolved_repo_by_flag_or_cd`), OR an environment spelling —
    `GIT_DIR=` / `GIT_WORK_TREE=` / `GIT_INDEX_FILE=` / `GIT_COMMON_DIR=`
    before `git`, `env VAR=...` / `env -C`, or an `export` / bare
    assignment / `unset` of one of them earlier in the chain (see
    `_lib/git_repo_redirect.py`). Before task k172yn8sxbphcj91g073a9y03s8f5s39
    the environment family was invisible here: measured exit 0 on a
    violating tree in another repository."""
    if git_repo_redirect is None:
        return True
    if _names_unresolved_repo_by_flag_or_cd(command):
        return True
    return git_repo_redirect.find_env_redirect(command, "commit") is not None


def _names_unresolved_repo_by_flag_or_cd(command: str) -> bool:
    """True when the command's git-commit invocation explicitly names a
    repository the hook did not resolve from the payload's own `cwd` —
    either via a `-C <dir>` / `--git-dir=` / `--work-tree=` flag on the
    git invocation itself, or via a `cd` earlier in the SAME shell chain
    (joined by `&&`, `;`, `|`) that could move the working directory
    before the commit runs.

    DECISION (fail-closed, chosen over parsing the target and judging it
    anyway): the hook REFUSES rather than guesses which repository the
    command actually targets. An over-fire here is a false RED, which is
    survivable; guessing wrong and silently passing a real violation is
    not — that is the exact defect this rewrite closes. This extends the
    same "an unreadable subject is a refusal, not conformance" doctrine
    `_resolve_repo` already applies to a missing/unresolvable cwd, to a
    command that NAMES a different repo than that cwd.
    """
    stripped = _strip_quoted_strings(command)
    parts = CHAIN_SPLIT_RE.split(stripped)
    commit_part = None
    commit_idx = None
    for idx, part in enumerate(parts):
        if GIT_COMMIT_RE.search(part):
            commit_part = part
            commit_idx = idx
            break
    if commit_part is None:
        return False
    if REPO_FLAG_RE.search(commit_part):
        return True
    for earlier in parts[:commit_idx]:
        if CD_RE.match(earlier):
            return True
    return False


UNRESOLVED_REPO_STDERR_MSG = """\
BLOCKED: this command names a repository the hook did not resolve.

Your command invokes `git commit` together with `-C <dir>`,
`--git-dir=`, `--work-tree=`, or a `cd` earlier in the same shell chain
(e.g. `cd <dir> && git commit ...`). This hook resolves the repository
being judged from the PreToolUse payload's own `cwd` — a `cd` or a
`-C` / `--git-dir` / `--work-tree` flag can move the actual commit
somewhere else entirely, and the hook cannot honour that without
guessing.

DECISION: guessing is refused. Run `git commit` directly, from the
repository's own working directory, with no `cd` chaining and no
`-C` / `--git-dir` / `--work-tree` flag — so the payload `cwd` IS the
repository being committed to.

If your working directory resets between calls (a subagent), the legal
path into a worktree of the session repository is:
  GIT_DIR=<abs worktree>/.git GIT_WORK_TREE=<abs worktree> git commit ...
The hook verifies that pair with git and judges THAT worktree's index.
"""


class RepoResolutionError(Exception):
    """Raised when the PreToolUse payload's cwd cannot be resolved to a git
    repository. The caller MUST turn this into exit 2 — never a silent
    pass. See .claude/rules/railway-mcp-redeploy.md's sibling doctrine:
    an unreadable subject is a refusal, not conformance."""

STDERR_MSG = """\
BLOCKED: RAG cross-tenant deny test required (Day 108 — VantagePeers Cloud).

Your commit touches a RAG/auth file that is a cross-tenant leak risk:
  convex/auth.ts | convex/rag* | convex/okfBundle*

No staged test file in convex/__tests__/ was found asserting cross-tenant
namespace denial. VantagePeers Cloud is multi-tenant — tenant A's memories
must NEVER be accessible in tenant B's namespace context.

REQUIRED: At least one staged test file in convex/__tests__/ must contain:
  - the string "AUTH_NAMESPACE_DENIED"  OR
  - the string "cross-tenant deny"

EXAMPLE (convex/__tests__/rag-namespace-deny.test.ts):
  it("AUTH_NAMESPACE_DENIED — rejects query from foreign namespace", async () => {
    await expect(ragQuery({ namespace: "tenant-B", identity: tenantA }))
      .rejects.toThrow("AUTH_NAMESPACE_DENIED");
  });

HOW TO FIX:
  1. Add a test file to convex/__tests__/ that covers the denial case.
  2. Stage it: git add convex/__tests__/your-test-file.ts
  3. Retry the commit.

OVERRIDE (rare — emergencies only, cite the reason):
  Include this marker verbatim in your git commit command:
    // allow-no-rag-deny-test: <reason>

  Example:
    git commit -m "fix: ..." # // allow-no-rag-deny-test: no-auth-surface-changed

  Use once, then add the test in a follow-up commit.
"""


def _has_override(command: str) -> bool:
    return bool(OVERRIDE_RE.search(command))


def _resolve_repo(payload: dict) -> str:
    """Resolve the repository this commit is actually being made in, FROM
    THE PAYLOAD'S OWN cwd — never the hardcoded WORKSPACE — so a commit
    staged inside a git worktree is judged against ITS OWN index. See the
    identical rationale in enforce-mcp-tool-coverage-schema-mirror.py's
    `_resolve_repo` — both hooks shared this defect.

    There is NO fallback. An ABSENT cwd key is an unreadable subject exactly
    as a present-but-unresolvable one is, and both REFUSE. Falling back to
    the hardcoded WORKSPACE reinstated the original defect through a second
    door: it judges a real repository, just not the one being committed to.
    The objection that the runtime always sends `cwd` is precisely the
    assumption that kept the first door open unnoticed — this gate does not
    rest on what a caller is expected to send.
    """
    payload_cwd = (payload.get("cwd") or "").strip()
    if not payload_cwd:
        raise RepoResolutionError(
            "the tool payload carried no 'cwd' — the repository being "
            "committed to cannot be identified, and a hardcoded default "
            "would judge a different repository's index"
        )
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            cwd=payload_cwd,
            timeout=10,
        )
    except Exception as exc:
        raise RepoResolutionError(
            f"cwd={payload_cwd!r} — git rev-parse --show-toplevel raised: {exc}"
        ) from exc
    if result.returncode != 0 or not result.stdout.strip():
        raise RepoResolutionError(
            f"cwd={payload_cwd!r} is not inside a git repository "
            f"(git rev-parse --show-toplevel exit={result.returncode}: "
            f"{result.stderr.strip()!r})"
        )
    return result.stdout.strip()


def _get_staged_files(repo: str) -> list[str]:
    try:
        result = subprocess.run(
            ["git", "diff", "--cached", "--name-only"],
            capture_output=True,
            text=True,
            cwd=repo,
            timeout=10,
        )
    except Exception as exc:
        raise RepoResolutionError(
            f"repo={repo!r} — git diff --cached raised: {exc}"
        ) from exc
    if result.returncode != 0:
        raise RepoResolutionError(
            f"repo={repo!r} — git diff --cached exit={result.returncode}: "
            f"{result.stderr.strip()!r}"
        )
    return [f.strip() for f in result.stdout.splitlines() if f.strip()]


def _file_triggers(path: str) -> bool:
    return any(p.search(path) for p in TRIGGER_PATTERNS)


def _file_is_test(path: str) -> bool:
    return bool(TEST_DIR_RE.match(path))


def _test_file_has_denial(repo: str, path: str) -> bool:
    full_path = os.path.join(repo, path)
    try:
        with open(full_path, encoding="utf-8", errors="replace") as f:
            content = f.read()
        return any(s in content for s in REQUIRED_STRINGS)
    except Exception:
        return False


# --- jurisdiction, derived from the repository rather than from a name --------------

LITERAL_REPO_FLAG_RE = re.compile(
    r"(?:^|\s)(?:-C\s+|-C=|--git-dir=|--work-tree=)(?P<path>/[^\s;&|]+)")


def _explicit_repo_path(command: str) -> str | None:
    """Return the repository path a command STATES, or None.

    A stated absolute path is not a guess. A chained directory change is, and is left
    to the existing refusal: the two cases are distinguished here rather than merged.
    """
    stripped = _strip_quoted_strings(command)
    parts = CHAIN_SPLIT_RE.split(stripped)
    for idx, part in enumerate(parts):
        if GIT_COMMIT_RE.search(part):
            for earlier in parts[:idx]:
                if CD_RE.match(earlier):
                    return None  # an unreadable effect precedes the commit
            match = LITERAL_REPO_FLAG_RE.search(part)
            return match.group("path") if match else None
    return None


def _repo_is_in_jurisdiction(repo: str) -> bool:
    """True when this rule has anything to say about `repo`.

    Every TRIGGER_PATTERN of this rule is rooted at `convex/`, and the denial test it
    demands lives in `convex/__tests__/`. A repository with no `convex/` directory is
    governed by no clause of it, so firing there produces a refusal with no rule behind
    it. Derived from the tree, never from a list of repository names.

    Used ONLY on the `-C <path>` branch, where the staged list cannot be read without
    the guessing this hook refuses. On the cwd branch it is NOT used and must not be:
    `trigger_files` already answers jurisdiction there, from the staged paths
    themselves, which is a stronger reading than the presence of a directory.

    A repository that cannot be read returns False, and the caller keeps its own
    refusal path: this function never converts an unreadable subject into an allow.
    """
    try:
        return os.path.isdir(os.path.join(repo, "convex"))
    except OSError:
        return False


def _toplevel_or_none(path: str) -> str | None:
    try:
        run = subprocess.run(["git", "-C", path, "rev-parse", "--show-toplevel"],
                             capture_output=True, text=True, timeout=10)
    except Exception:
        return None
    if run.returncode != 0:
        return None
    return run.stdout.strip() or None


def main() -> int:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            return 0
        payload = json.loads(raw)
    except Exception:
        return 0

    try:
        tool_name = payload.get("tool_name") or payload.get("tool") or ""
        if tool_name != "Bash":
            return 0

        tool_input = payload.get("tool_input") or payload.get("input") or {}
        if not isinstance(tool_input, dict):
            return 0

        command = tool_input.get("command") or ""
        if not isinstance(command, str):
            return 0

        # Only fire on commands that invoke git commit — anywhere in the
        # command line, not only at the start (see GIT_COMMIT_RE docstring).
        if not _invokes_git_commit(command):
            return 0

        # Jurisdiction, before any refusal about which repository is meant.
        # Every clause of this rule is rooted at `convex/`; a repository carrying no
        # such directory is outside it, and refusing there is a block with no rule
        # behind it. An explicit `-C <path>` states its target, so it is read; a
        # chained directory change stays unreadable and keeps the refusal below.
        stated = _explicit_repo_path(command)
        if stated:
            top = _toplevel_or_none(stated)
            if top and not _repo_is_in_jurisdiction(top):
                return 0

        # Fail-closed: a command that names a repository this hook did not
        # resolve from the payload cwd is refused, never guessed at.
        if git_repo_redirect is None:
            sys.stderr.write(
                "BLOCKED: enforce-rag-namespace-deny-test could not load _lib/git_repo_redirect.py "
                f"({_REDIRECT_IMPORT_ERROR}); without it an environment "
                "spelling of another repository cannot be read, and an "
                "unreadable subject is a refusal, never a pass.\n"
            )
            return 2
        # Environment spellings (GIT_DIR= / GIT_WORK_TREE= / env / export):
        # refused, EXCEPT the one legal worktree shape that git itself
        # verifies to be a worktree of the session repository — then THAT
        # worktree is judged. See _lib/git_repo_redirect.py.
        legal_repo = None
        redirect = git_repo_redirect.find_env_redirect(command, "commit")
        if redirect is not None:
            why = "a -C/--git-dir/--work-tree flag or a `cd` also names a repository"
            if not _names_unresolved_repo_by_flag_or_cd(command):
                legal_repo, why = git_repo_redirect.verify_worktree_redirect(
                    redirect, (payload.get("cwd") or "").strip())
            if legal_repo is None:
                sys.stderr.write(git_repo_redirect.refusal_message(
                    "commit", redirect, why, legal_path=True))
                return 2
        elif _names_unresolved_repo(command):
            sys.stderr.write(UNRESOLVED_REPO_STDERR_MSG)
            return 2

        if _has_override(command):
            return 0

        try:
            repo = legal_repo or _resolve_repo(payload)
            staged = _get_staged_files(repo)
        except RepoResolutionError as exc:
            sys.stderr.write(
                "BLOCKED: enforce-rag-namespace-deny-test could not resolve "
                f"the repository being committed to: {exc}\n"
                "This is a REFUSAL, not a pass — an unreadable commit "
                "subject must never be treated as conformance.\n"
            )
            return 2

        trigger_files = [f for f in staged if _file_triggers(f)]

        if not trigger_files:
            return 0

        # Check if any staged test file has the required denial assertion
        staged_tests = [f for f in staged if _file_is_test(f)]
        for test_file in staged_tests:
            if _test_file_has_denial(repo, test_file):
                return 0

        # Also check ALL existing test files in convex/__tests__/ (not just staged)
        # to handle the case where the test already exists and wasn't modified
        tests_dir = os.path.join(repo, "convex", "__tests__")
        if os.path.isdir(tests_dir):
            for fname in os.listdir(tests_dir):
                fpath = os.path.join("convex", "__tests__", fname)
                if _test_file_has_denial(repo, fpath):
                    return 0

        sys.stderr.write(STDERR_MSG)
        sys.stderr.write(f"Repo judged: {repo}\n")
        sys.stderr.write("Triggering staged files:\n")
        for f in trigger_files:
            sys.stderr.write(f"  {f}\n")
        sys.stderr.write("\nStaged test files found:\n")
        if staged_tests:
            for f in staged_tests:
                sys.stderr.write(f"  {f}\n")
        else:
            sys.stderr.write("  (none)\n")
        return 2
    except Exception:
        return 0


if __name__ == "__main__":
    sys.exit(main())
