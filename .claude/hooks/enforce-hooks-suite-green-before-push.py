#!/usr/bin/env python3
"""
PreToolUse hook: refuse `git push` while the fleet's own hook test suite
(`python3 -m pytest .claude/hooks`) reports ANY failure.

VantagePeers Cloud — closes the gap found the day after the cwd-resolution
repair to enforce-mcp-tool-coverage-schema-mirror.py and
enforce-rag-namespace-deny-test.py: both hooks' own unit-test suites went
red at the same merge (11 failures) and nothing ran them as a gate. A probe
the author wrote was green while the tests that already existed were red,
and the author ran the probe and not the tests. This hook is the fix: the
fleet's own test suite becomes a gate, not something a human has to
remember to run by hand.

Root cause class: "pre-existing" is not a category this hook accepts. The
code is us and our agents — there is no calendar excuse for a red test.
There is NO baseline file, NO tolerated count, NO exemption list. The gate
is binary: the suite is green (0 failed) or the push is refused, full stop.
A baseline-file design (permitting a stored "known failure count" to pass)
was considered and REJECTED: "a baseline that passes at 3 is exactly the
banned shape" — an exemption list that legitimizes a nonzero red state is
the same defect this hook exists to close, just moved one file over.

Enforced on:
  - Bash tool calls where the command invokes `git push` (anywhere in the
    command line — see GIT_PUSH_RE below, same non-anchored shape as the
    sibling commit gates, for the same reason: `cd <repo> && git push` and
    `git -C <repo> push` are the ORDINARY way a subagent pushes from a
    worktree, and an anchored `^git push` regex would silently miss both).

Pass conditions:
  - The command does not invoke `git push`
  - `python3 -m pytest .claude/hooks -q` (run from the payload's own
    resolved repo) reports 0 failed

Where the suite runs:
  - On a fleet host (one carrying /usr/local/bin/boat-test-run, the same
    derivation as enforce-tests-on-boat), the suite of the pushed HEAD runs
    on Boat through boat-test-run, never on the host (tests-run-on-boat
    rule 1). A Boat refusal (exit 3), a timeout, or an output with no pytest
    summary is a could-not-judge and refuses the push; there is no fallback
    to a host run.
  - Elsewhere the suite runs locally, as before.

Which repository is judged: the payload `cwd`'s. `-C`, `--git-dir=`,
`--work-tree=`, a leading `cd`, and the environment spellings (`GIT_DIR=`,
`GIT_WORK_TREE=`, `GIT_INDEX_FILE=`, `GIT_COMMON_DIR=`, `env ...`, an
`export` earlier in the chain) are REFUSED, naming the spelling (task
k172yn8sxbphcj91g073a9y03s8f5s39). There is no legal env path for push.

Exit codes:
  0 = allow
  2 = block (suite is red, or the repository being pushed could not be
      resolved — an unreadable subject is a refusal, never conformance)

Override: NONE. This gate has no bypass marker by design — the property it
protects (the fleet's gates are individually green) has no legitimate
reason to ship red. Fix the suite, then push.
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

# Matches a `git push` invocation ANYWHERE in the command line — never
# anchored to the start (see sibling GIT_COMMIT_RE docstrings in
# enforce-mcp-tool-coverage-schema-mirror.py / enforce-rag-namespace-deny-test.py
# for why: `cd <repo> && git push origin main` and `git -C <repo> push` are
# the ordinary shape a subagent pushes from inside a git worktree).
GIT_PUSH_RE = re.compile(r"\bgit\b[^;&|\n]*?\bpush\b")

# Shell metacharacters that separate one command from the next in a chain.
CHAIN_SPLIT_RE = re.compile(r"&&|\|\||[;\n|]")

# Flags that tell git to operate on a repository OTHER than its cwd.
REPO_FLAG_RE = re.compile(r"(^|\s)(-C(\s|=)|--git-dir(=|\s)|--work-tree(=|\s))")

CD_RE = re.compile(r"^\s*cd\b")


def _strip_quoted_strings(command: str) -> str:
    """Blank out quoted substrings so a commit MESSAGE that merely mentions
    "git push" is never mistaken for an actual shell invocation. Only the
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


def _invokes_git_push(command: str) -> bool:
    return bool(GIT_PUSH_RE.search(_strip_quoted_strings(command)))


def _names_unresolved_repo(command: str) -> bool:
    """True when the command's git-push invocation names a repository the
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
    return git_repo_redirect.find_env_redirect(command, "push") is not None


def _names_unresolved_repo_by_flag_or_cd(command: str) -> bool:
    """True when the command's git-push invocation explicitly names a
    repository the hook did not resolve from the payload's own `cwd` —
    either via a `-C <dir>` / `--git-dir=` / `--work-tree=` flag on the git
    invocation itself, or via a `cd` earlier in the same shell chain."""
    stripped = _strip_quoted_strings(command)
    parts = CHAIN_SPLIT_RE.split(stripped)
    push_part = None
    push_idx = None
    for idx, part in enumerate(parts):
        if GIT_PUSH_RE.search(part):
            push_part = part
            push_idx = idx
            break
    if push_part is None:
        return False
    if REPO_FLAG_RE.search(push_part):
        return True
    for earlier in parts[:push_idx]:
        if CD_RE.match(earlier):
            return True
    return False


UNRESOLVED_REPO_STDERR_MSG = """\
BLOCKED: this command names a repository the hook did not resolve.

Your command invokes `git push` together with `-C <dir>`, `--git-dir=`,
`--work-tree=`, or a `cd` earlier in the same shell chain. This hook
resolves the repository being pushed from the PreToolUse payload's own
`cwd` — guessing which repository a `cd` or a `-C` flag actually targets
is refused.

Run `git push` directly, from the repository's own working directory, with
no `cd` chaining and no `-C` / `--git-dir` / `--work-tree` flag.
"""


class RepoResolutionError(Exception):
    """Raised when the PreToolUse payload's cwd cannot be resolved to a git
    repository. The caller MUST turn this into exit 2 — never a silent
    pass. An unreadable subject is a refusal, not conformance."""


def _resolve_repo(payload: dict) -> str:
    """Resolve the repository this push is actually being made from, FROM
    THE PAYLOAD'S OWN cwd — same discipline as the sibling commit gates.
    No fallback: an absent cwd key is an unreadable subject, and REFUSES."""
    payload_cwd = (payload.get("cwd") or "").strip()
    if not payload_cwd:
        raise RepoResolutionError(
            "the tool payload carried no 'cwd' — the repository being "
            "pushed cannot be identified, and a hardcoded default would "
            "judge a different repository's test suite"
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


_SUMMARY_RE = re.compile(r"^(\d+) failed(?:, (\d+) passed)?", re.MULTILINE)
_FAILED_LINE_RE = re.compile(r"^FAILED (\S+)", re.MULTILINE)


def _run_pytest(repo: str) -> tuple[int, list[str], str]:
    """Run the fleet hook test suite from `repo`. Returns
    (failed_count, failing_node_ids, raw_output). Raises on any failure to
    even RUN the suite (timeout, missing interpreter, missing dir) — a
    suite that could not be run is treated as a refusal, never a pass."""
    try:
        result = subprocess.run(
            [sys.executable, "-m", "pytest", ".claude/hooks", "-q"],
            capture_output=True,
            text=True,
            cwd=repo,
            timeout=300,
        )
    except Exception as exc:
        raise RepoResolutionError(
            f"repo={repo!r} — could not run the hook test suite: {exc}"
        ) from exc
    combined = result.stdout + "\n" + result.stderr
    m = _SUMMARY_RE.search(combined)
    failed = int(m.group(1)) if m else (0 if result.returncode == 0 else 1)
    failing = _FAILED_LINE_RE.findall(combined)
    return failed, failing, combined



# --- where the suite runs: on Boat when this is a fleet host -------------------------
#
# On a fleet host the hooks suite is a verification run, and tests-run-on-boat rule 1
# allows it on Boat only. Running it here put dozens of pytest trees in the shared /tmp
# at every push, and enforce-tests-on-boat never saw it because a hook, not a typed Bash
# command, spawned it. The fleet host is derived exactly as enforce-tests-on-boat
# derives it: the host carries the Boat host command. Off a fleet host nothing changes.

BOAT_HOST_COMMAND = "/usr/local/bin/boat-test-run"
BOAT_COULD_NOT_JUDGE = 3
# The window sits at least 30 s below the 600 s wiring timeout in .claude/settings.json,
# so a slow run is reported as could-not-judge, never killed by the wiring.
BOAT_TIMEOUT_SECONDS = 540


def _on_fleet_host() -> bool:
    return os.path.exists(BOAT_HOST_COMMAND)


def _head_sha(repo: str) -> str:
    try:
        run = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True,
                             text=True, cwd=repo, timeout=10)
    except Exception as exc:
        raise RepoResolutionError(f"could-not-judge: git rev-parse HEAD raised in {repo!r}: {exc}") from exc
    sha = run.stdout.strip()
    if run.returncode != 0 or not sha:
        raise RepoResolutionError(
            f"could-not-judge: no commit to test in {repo!r} (git rev-parse HEAD exit={run.returncode})")
    return sha


def _run_pytest_on_boat(repo: str) -> tuple[int, list[str], str]:
    """Run the hooks suite of the pushed HEAD on Boat. A Boat refusal, a timeout or an
    output with no readable pytest summary is a could-not-judge, raised as a refusal.
    It never falls back to a run on this host."""
    sha = _head_sha(repo)
    env = dict(os.environ)
    if not env.get("BOAT_STATION_ROOT") and env.get("CLAUDE_PROJECT_DIR"):
        # boat-test-run names the station from its session root; a hook is called with
        # the session's project directory, which is that root.
        env["BOAT_STATION_ROOT"] = env["CLAUDE_PROJECT_DIR"]
    argv = [BOAT_HOST_COMMAND, repo, sha, "--",
            "python3", "-m", "pytest", ".claude/hooks", "-q", "-p", "no:cacheprovider"]
    try:
        result = subprocess.run(argv, capture_output=True, text=True, cwd=repo,
                                env=env, timeout=BOAT_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired as exc:
        raise RepoResolutionError(
            f"could-not-judge: the Boat run of {sha} did not finish within "
            f"{BOAT_TIMEOUT_SECONDS}s") from exc
    except Exception as exc:
        raise RepoResolutionError(f"could-not-judge: {BOAT_HOST_COMMAND} could not be run: {exc}") from exc
    combined = result.stdout + "\n" + result.stderr
    if result.returncode == BOAT_COULD_NOT_JUDGE:
        raise RepoResolutionError(
            f"could-not-judge: boat-test-run exit {BOAT_COULD_NOT_JUDGE} for {sha}; "
            f"the suite was not run anywhere.\n{combined[-2000:]}")
    m = _SUMMARY_RE.search(combined)
    if result.returncode == 0:
        return 0, [], combined
    if not m:
        raise RepoResolutionError(
            f"could-not-judge: boat-test-run exit {result.returncode} with no pytest "
            f"summary for {sha}.\n{combined[-2000:]}")
    return int(m.group(1)), _FAILED_LINE_RE.findall(combined), combined


def _run_suite(repo: str) -> tuple[int, list[str], str]:
    if _on_fleet_host():
        return _run_pytest_on_boat(repo)
    return _run_pytest(repo)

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
        if GIT_PUSH_RE.search(part):
            for earlier in parts[:idx]:
                if CD_RE.match(earlier):
                    return None  # an unreadable effect precedes the push
            match = LITERAL_REPO_FLAG_RE.search(part)
            return match.group("path") if match else None
    return None


def _repo_is_in_jurisdiction(repo: str) -> bool:
    """True when this rule has anything to say about `repo`.

    The rule's whole subject is `python3 -m pytest .claude/hooks`. A repository with
    no `.claude/hooks` directory has no such suite, so the rule carries no clause
    about it and firing there is a block with no rule behind it. Derived from the
    tree, never from a list of repository names.

    A repository that cannot be read returns False, and the caller keeps its own
    refusal path: this function never converts an unreadable subject into an allow.
    """
    try:
        return os.path.isdir(os.path.join(repo, ".claude", "hooks"))
    except OSError:
        return False


def _hooks_suite_has_a_test_file(repo: str) -> bool | None:
    """True when `.claude/hooks` holds at least one file pytest would collect.

    A repository can carry guards without carrying a single test for them. Its
    suite is then EMPTY: `pytest .claude/hooks` answers exit 5, "no tests
    collected", and reading that exit as a failure refuses every push from the
    repository for a defect that is not there. The rule's subject is the suite,
    so with no suite there is nothing to judge and the guard ABSTAINS -- a third
    outcome, reported as such, never folded into "green".

    Keyed on the presence of a test FILE, derived from the tree with pytest's
    default naming, never on pytest's exit code: a test file that exists and
    collects nothing is a broken suite, and stays a refusal.
    Returns None when the directory cannot be read: the caller keeps its refusal.
    """
    root = os.path.join(repo, ".claude", "hooks")
    try:
        for _dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in ("__pycache__", "node_modules")]
            for name in filenames:
                if name.endswith(".py") and (name.startswith("test_") or name.endswith("_test.py")):
                    return True
        return False
    except OSError:
        return None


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

        if not _invokes_git_push(command):
            return 0

        # Jurisdiction, before any refusal about which repository is meant.
        # This rule's entire subject is the `.claude/hooks` suite; a repository that
        # has none is outside it. An explicit `-C <path>` states its target, so it is
        # read; a chained directory change stays unreadable and keeps the refusal.
        stated = _explicit_repo_path(command)
        if stated:
            top = _toplevel_or_none(stated)
            if top and not _repo_is_in_jurisdiction(top):
                return 0

        if git_repo_redirect is None:
            sys.stderr.write(
                "BLOCKED: enforce-hooks-suite-green-before-push could not load _lib/git_repo_redirect.py "
                f"({_REDIRECT_IMPORT_ERROR}); without it an environment "
                "spelling of another repository cannot be read, and an "
                "unreadable subject is a refusal, never a pass.\n"
            )
            return 2
        redirect = git_repo_redirect.find_env_redirect(command, "push")
        if redirect is not None:
            sys.stderr.write(git_repo_redirect.refusal_message(
                "push", redirect, "", legal_path=False))
            return 2
        if _names_unresolved_repo(command):
            sys.stderr.write(UNRESOLVED_REPO_STDERR_MSG)
            return 2

        try:
            repo = _resolve_repo(payload)
            if _hooks_suite_has_a_test_file(repo) is False:
                sys.stderr.write(
                    "ABSTAIN: enforce-hooks-suite-green-before-push -- "
                    f"{repo}/.claude/hooks holds no test file, so there is no suite to "
                    "judge. This push is NOT certified green; the rule did not apply.\n"
                )
                return 0
            failed, failing, output = _run_suite(repo)
        except RepoResolutionError as exc:
            sys.stderr.write(
                "BLOCKED: enforce-hooks-suite-green-before-push could not "
                f"verify the hook test suite: {exc}\n"
                "This is a REFUSAL, not a pass — an unreadable/unrunnable "
                "suite must never be treated as conformance.\n"
            )
            return 2

        if failed == 0:
            return 0

        names = "\n".join(f"  - {n}" for n in failing) or "  (names not parsed — see raw output below)"
        sys.stderr.write(
            "BLOCKED: enforce-hooks-suite-green-before-push — "
            f"`python3 -m pytest .claude/hooks` reports {failed} failed.\n"
            "\n"
            "Failing tests:\n"
            f"{names}\n"
            "\n"
            "There is no baseline, no tolerated count, no override marker for "
            "this gate. Fix the suite (the hook or the test, whichever is "
            "wrong), get 0 failed, then push.\n"
            "\n"
            f"Raw pytest output:\n{output}\n"
        )
        return 2
    except Exception:
        return 0


if __name__ == "__main__":
    sys.exit(main())
