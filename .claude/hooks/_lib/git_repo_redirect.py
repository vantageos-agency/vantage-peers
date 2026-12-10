"""Environment spellings of "another repository" for the git commit/push gates.

Shared by enforce-mcp-tool-coverage-schema-mirror.py,
enforce-rag-namespace-deny-test.py and enforce-hooks-suite-green-before-push.py
(task k172yn8sxbphcj91g073a9y03s8f5s39).

WHY THIS EXISTS
---------------
Each gate resolves the repository it judges from the PreToolUse payload's own
`cwd`, and refuses a command that names a different one with `-C`,
`--git-dir=`, `--work-tree=` or a leading `cd`. git honours a fourth family
that names no flag at all and that those regexes never saw:

    GIT_DIR=<other>/.git git commit ...
    GIT_WORK_TREE=<other> GIT_DIR=<other>/.git git commit ...
    env GIT_DIR=<other>/.git git commit ...
    export GIT_DIR=<other>/.git; git commit ...

Measured on aa905020 (probe-hooks-read-the-commit-being-made.sh, poles 15-21b):
every one of them exit 0 on a genuinely violating tree in another repository,
because the gate judged the clean session repository instead.

WHAT THIS MODULE DECIDES
------------------------
`find_env_redirect(command, verb)` returns a `Redirect` naming the spelling
when the command moves `git <verb>` to another repository through the
environment, or None when it does not. It never decides allow/deny on its own:
the hook refuses on a Redirect unless `verify_worktree_redirect` proves the
one legal shape below.

THE ONE LEGAL SHAPE (commit gates only)
---------------------------------------
An agent whose Bash working directory resets between calls has a session
`cwd` that is NOT the worktree it is working in, and every other spelling is
refused. The legal path is:

    GIT_DIR=<abs worktree>/.git GIT_WORK_TREE=<abs worktree> git commit ...

(either order, `env` prefix allowed, no `env` option), accepted only when:
  1. both values are literal absolute paths (no `$`, backtick, `~`, glob);
  2. no other subject-moving variable (GIT_INDEX_FILE, GIT_COMMON_DIR) is set,
     no `-C`/`--git-dir`/`--work-tree`/`cd` appears, and no earlier segment of
     the chain assigns/exports/unsets one of these variables;
  3. git, run with exactly that GIT_DIR/GIT_WORK_TREE, reports
     `--show-toplevel` == the GIT_WORK_TREE path, and its `--absolute-git-dir`
     equals the one the work tree reports on its own (so the index judged is
     the work tree's own, never tree A paired with index B: `GIT_DIR` alone
     makes git pair the named index with the CWD's tree, measured);
  4. that work tree's `--git-common-dir` equals the session cwd's: it is a
     worktree of the session repository, not an arbitrary repository.
Then the gate judges THAT work tree. Any failure is a refusal naming the step.
"""
from __future__ import annotations

import os
import re
import shlex
import subprocess
from dataclasses import dataclass, field

# Variables that move the subject of `git commit`/`git push` away from cwd.
SUBJECT_VARS = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR")
LEGAL_VARS = ("GIT_DIR", "GIT_WORK_TREE")

_ASSIGN_RE = re.compile(r"^(?P<name>[A-Za-z_][A-Za-z0-9_]*)=(?P<value>.*)$", re.S)
_DECLARERS = {"export", "declare", "typeset", "readonly", "local", "unset"}
_SEPARATORS = {";", "&&", "||", "|", "&", "|&", ";;", "(", ")"}
_UNSAFE_VALUE_RE = re.compile(r"[$`~*?\[\]{}]")
_REPO_FLAG_RE = re.compile(r"^(-C|--git-dir|--work-tree)(=|$)")
_CD_HEADS = {"cd", "pushd", "popd"}


@dataclass
class Redirect:
    spelling: str
    assignments: dict = field(default_factory=dict)
    candidate: bool = False  # the one legal shape, pending verification


def _newlines_to_separators(command: str) -> str:
    """Unquoted newlines separate commands; shlex would read them as blanks."""
    out, quote, i, n = [], None, 0, len(command)
    while i < n:
        ch = command[i]
        if quote:
            if quote == '"' and ch == "\\" and i + 1 < n:
                out.append(command[i:i + 2])
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in ("'", '"'):
            quote = ch
        elif ch == "\\" and i + 1 < n and command[i + 1] == "\n":
            i += 2  # line continuation
            continue
        elif ch == "\n":
            ch = ";"
        out.append(ch)
        i += 1
    return "".join(out)


def _segments(command: str):
    lexer = shlex.shlex(_newlines_to_separators(command), posix=True,
                        punctuation_chars=";&|()")
    lexer.whitespace_split = True
    lexer.commenters = "#"
    segs, cur = [], []
    for tok in lexer:
        if tok in _SEPARATORS or set(tok) <= set(";&|()"):
            if cur:
                segs.append(cur)
            cur = []
        else:
            cur.append(tok)
    if cur:
        segs.append(cur)
    return segs


def _git_index(words):
    for i, w in enumerate(words):
        if w == "git" or w.endswith("/git"):
            return i
    return None


def _names_subject_var(word: str) -> str | None:
    m = _ASSIGN_RE.match(word)
    name = m.group("name") if m else word
    return name if name in SUBJECT_VARS else None


def find_env_redirect(command: str, verb: str) -> Redirect | None:
    """See module docstring. `verb` is "commit" or "push"."""
    if not any(v in command for v in SUBJECT_VARS) and "env" not in command:
        return None
    try:
        segs = _segments(command)
    except ValueError as exc:
        if any(v in command for v in SUBJECT_VARS):
            return Redirect(f"an unparseable command naming a GIT_* subject variable ({exc})")
        return None

    # Every segment whose git call carries the verb is a subject, not only the
    # first: `git commit -m a && GIT_DIR=<o>/.git git commit` redirects the SECOND
    # (Eta REVISE #1902). Each is analysed; any redirect among them is reported.
    targets = [idx for idx, words in enumerate(segs)
               if (gi := _git_index(words)) is not None and verb in words[gi + 1:]]
    if not targets:
        if any(v in command for v in SUBJECT_VARS):
            # The gate's own trigger fired but this parse cannot place the
            # git call: an unreadable subject is a refusal, never a pass.
            return Redirect("a GIT_* subject variable next to a `git "
                            f"{verb}` this hook cannot locate")
        return None

    found = [r for r in (_analyse(segs, t, verb) for t in targets) if r is not None]
    if not found:
        return None
    if len(targets) == 1:
        return found[0]
    # Several `git <verb>` calls in one chain: the hook judges ONE repository, so
    # no single redirect is the whole subject. Refused, never the legal path.
    return Redirect("; ".join(r.spelling for r in found)
                    + f" (one of {len(targets)} `git {verb}` calls in the chain)",
                    found[0].assignments, False)


def _analyse(segs, target: int, verb: str) -> Redirect | None:
    """The redirect, if any, that applies to the `git <verb>` in segs[target]."""
    reasons, assigns, legal = [], {}, True
    for words in segs[:target]:
        head = words[0]
        if head in _CD_HEADS:
            legal = False
        if all(_ASSIGN_RE.match(w) for w in words) and any(map(_names_subject_var, words)):
            # A bare assignment persists in the shell; `VAR=x other-cmd` does not.
            named = next(n for n in map(_names_subject_var, words) if n)
            reasons.append(f"`{named}=...` in an earlier command of the chain")
        elif head in _DECLARERS:
            named = [n for n in map(_names_subject_var, words[1:]) if n]
            if named:
                reasons.append(f"`{head} {named[0]}` earlier in the chain")

    words = segs[target]
    gi = _git_index(words)
    for i, w in enumerate(words[:gi]):
        name = _names_subject_var(w)
        if name and "=" in w:
            assigns[name] = w.split("=", 1)[1]
        elif w == "env" or w.endswith("/env"):
            opts = [o for o in words[i + 1:gi] if o.startswith("-")]
            if opts:
                reasons.append(f"`env {opts[0]}` before `git {verb}`")
    if any(_REPO_FLAG_RE.match(w) for w in words[gi + 1:]):
        legal = False

    if assigns:
        uses_env = any(w == "env" or w.endswith("/env") for w in words[:gi])
        spelled = " ".join(f"{k}={v}" for k, v in assigns.items())
        reasons.insert(0, f"`{'env ' if uses_env else ''}{spelled} git {verb}`")
    if not reasons:
        return None

    candidate = (
        legal
        and len(reasons) == 1
        and set(assigns) == set(LEGAL_VARS)
        and all(os.path.isabs(v) and not _UNSAFE_VALUE_RE.search(v) for v in assigns.values())
    )
    return Redirect("; ".join(reasons), assigns, candidate)


def _git(args, cwd, extra_env=None):
    env = {k: v for k, v in os.environ.items() if k not in SUBJECT_VARS}
    if extra_env:
        env.update(extra_env)
    run = subprocess.run(["git", *args], cwd=cwd, env=env,
                         capture_output=True, text=True, timeout=10)
    if run.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} exit={run.returncode}: {run.stderr.strip()!r}")
    return run.stdout.strip()


def verify_worktree_redirect(redirect: Redirect, session_cwd: str) -> tuple[str | None, str]:
    """Return (work_tree_to_judge, "") when the legal shape holds, else
    (None, reason). Never raises."""
    if not redirect.candidate:
        return None, "not the legal shape (GIT_DIR and GIT_WORK_TREE, both literal absolute paths, nothing else)"
    if not session_cwd:
        return None, "the payload carried no 'cwd', so the session repository is unknown"
    git_dir = redirect.assignments["GIT_DIR"]
    work_tree = redirect.assignments["GIT_WORK_TREE"]
    try:
        real_tree = os.path.realpath(work_tree)
        if not os.path.isdir(real_tree):
            return None, f"GIT_WORK_TREE={work_tree!r} is not a directory"
        with_env = {"GIT_DIR": git_dir, "GIT_WORK_TREE": work_tree}
        top = _git(["rev-parse", "--show-toplevel"], real_tree, with_env)
        if os.path.realpath(top) != real_tree:
            return None, f"git resolves that pair to the tree {top!r}, not GIT_WORK_TREE={work_tree!r}"
        env_gitdir = _git(["rev-parse", "--absolute-git-dir"], real_tree, with_env)
        own_gitdir = _git(["rev-parse", "--absolute-git-dir"], real_tree)
        if os.path.realpath(env_gitdir) != os.path.realpath(own_gitdir):
            return None, (f"GIT_DIR resolves to {env_gitdir!r} but the work tree's own git dir is "
                          f"{own_gitdir!r}: the index judged would not be that tree's")
        tree_common = _git(["rev-parse", "--path-format=absolute", "--git-common-dir"], real_tree)
        sess_common = _git(["rev-parse", "--path-format=absolute", "--git-common-dir"], session_cwd)
        if os.path.realpath(tree_common) != os.path.realpath(sess_common):
            return None, (f"{work_tree!r} is not a worktree of the session repository "
                          f"(common dir {tree_common!r} vs {sess_common!r})")
    except Exception as exc:  # noqa: BLE001 - every failure is a refusal reason
        return None, f"verification could not run: {exc}"
    return real_tree, ""


def refusal_message(verb: str, redirect: Redirect, why_not_legal: str, legal_path: bool) -> str:
    lines = [
        "BLOCKED: this command moves the repository through the environment.",
        "",
        f"Spelling caught: {redirect.spelling}",
        f"`git {verb}` would then run against a repository other than the one this",
        "hook resolves from the PreToolUse payload's `cwd`, and judging the cwd",
        "instead would pass a commit nobody read.",
    ]
    if legal_path:
        lines += [
            "",
            f"Not accepted as the legal worktree path because: {why_not_legal}",
            "",
            "LEGAL PATH for an agent whose working directory resets between calls:",
            "  GIT_DIR=<abs worktree>/.git GIT_WORK_TREE=<abs worktree> git commit ...",
            "  where <abs worktree> is a worktree of the session repository. The hook",
            "  verifies the pair with git and judges THAT worktree's index.",
        ]
    else:
        lines += ["", f"Run `git {verb}` from the repository's own working directory."]
    return "\n".join(lines) + "\n"
