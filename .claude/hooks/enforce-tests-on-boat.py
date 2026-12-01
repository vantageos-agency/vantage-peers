#!/usr/bin/env python3
"""
PreToolUse hook: on a fleet host, a verification command runs on Boat, never on the host.

Class of failure closed: a suite, typecheck or build run directly on a shared host competes
with every station on it. Measured instance (resources/runbooks/boat-test-runs.md): one suite
on the shared host took 175 s and raised the host load from 2.45 to 14.55; the same suite at
the same commit on Boat took 37 s.

The sanctioned way is the host command `boat-test-run <repo-checkout> <sha-or-ref> [--snapshot N]
[--type T] -- <command>`, or the canonical runner at its absolute path
`/opt/vantage-secrets/boat_test_run.sh`. A WORKSPACE copy of the runner (any other path ending in
`boat_test_run.sh`) is refused: each copy mints a fresh Boat sandbox per run and exhausts the
fleet's daily sandbox-creation quota, where the host command reuses one sandbox per station and project.

Jurisdiction (a-guard-declares-its-jurisdiction): the Bash tool, on a host carrying
BOAT_HOST_COMMAND. Anywhere else this guard ABSTAINS and says so on stderr; abstaining is not
passing.

What is refused, decided on the PARSED command and never on prose: vitest, jest, playwright test,
tsc, next build, pytest, mcp-doctor, backend-doctor, deno test, a make test/build/check target, a
package-manager test/build/typecheck script, a script whose body runs one of those, a turbo or nx
test/build target, a test or suite shell script (`run-foreign-probes.sh` included), and any of
them handed to verify_at_head.sh, which runs on the host. In any position: after `;`, `&&`, `||`,
`|`, `&`, a newline, inside `( )`, `$( )` or backticks, in a control structure, behind wrappers,
package runners and interpreters, loaded by path through node, tsx, ts-node, bun or deno, and
inside `bash -c`, `sh -c`, `eval`, a heredoc fed to a shell.

A command hidden behind another program is the same command. The set of programs that run their
arguments is open (watch, script, strace, flock, su, tmux, systemd-run, ...), so it is not listed:
any program outside the closed list of READERS, which never execute their arguments, is searched
for a verification command in its arguments and in its quoted command strings.

Declared boundary: an inline program (`python3 -c`, `node -e`) is source code, not a command, and
is not read.

What passes: the command after `--` of `boat-test-run` or the canonical
`/opt/vantage-secrets/boat_test_run.sh`; read-only forms
(`--version`, `--help`, `npm view`); installs; prose in a commit message, an echo, a grep, a
heredoc body or a comment.

Could-not-judge: a command the parser cannot read, or a script with no readable body, is reported
on stderr as COULD-NOT-JUDGE and allowed. It is never reported as clean, and never silent.

Override (rare, clean escape path):
  `# allow-host-run: <reason>` (reason of 10 characters or more) as a shell comment on the
  same command.

Exit 0 = allow, abstain or could-not-judge
Exit 2 = block
"""
import importlib.util
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

BOAT_HOST_COMMAND = "/usr/local/bin/boat-test-run"
GUARD = "enforce-tests-on-boat"
TOKENIZER_SOURCE = Path(__file__).resolve().parent / "enforce-verification-copy-via-tool.py"

OVERRIDE_RE = re.compile(r"#[ \t]*allow-host-run[ \t]*:[ \t]*(\S.*)$", re.MULTILINE)
OVERRIDE_MIN = 10
MAX_DEPTH = 6

SANCTIONED = {"boat-test-run"}
HOST_VERIFIER = "verify_at_head.sh"

# D2 (mission boat-fleet-use-v1): the runner script boat_test_run.sh is sanctioned ONLY at its
# canonical absolute path. The host command /usr/local/bin/boat-test-run forwards to it, and it
# execs the reuse-capable sandbox (one per station and project). A WORKSPACE copy of the script
# (any other path ending in boat_test_run.sh) mints a fresh sandbox per run and is refused, so
# every run is forced through the host command.
RUNNER_BASENAME = "boat_test_run.sh"
CANONICAL_RUNNER = "/opt/vantage-secrets/boat_test_run.sh"
WORKSPACE_RUNNER_ACT = "a workspace copy of boat_test_run.sh"


def runner_verdict(token: str):
    """For a token whose basename is the runner script: 'allow', 'refuse', or None (not it)."""
    if os.path.basename(token) != RUNNER_BASENAME:
        return None
    return "allow" if os.path.normpath(os.path.expanduser(token)) == CANONICAL_RUNNER else "refuse"

VERSION_HELP = {"--version", "-v", "--help", "-h"}
VERSION_HELP_UPPER = {"--version", "-V", "--help", "-h"}  # `-v` means verbose on these
READ_ONLY_FLAGS = {
    "vitest": VERSION_HELP,
    "jest": VERSION_HELP,
    "tsc": VERSION_HELP | {"--all", "--showConfig", "--init"},
    "playwright": VERSION_HELP_UPPER,
    "next": VERSION_HELP,
    "pytest": VERSION_HELP_UPPER,
    "py.test": VERSION_HELP_UPPER,
    "mcp-doctor": VERSION_HELP | {"-V"},
    "backend-doctor": VERSION_HELP | {"-V"},
}
# These two are verifications only under one subcommand.
VERIFYING_SUBCOMMAND = {"playwright": "test", "next": "build"}

# Programs that name a tool without running it, beside the fleet's closed reader list. `ssh` runs
# on another machine, outside this guard's jurisdiction; `boat` runs in the sandbox.
EXTRA_READERS = {
    "for", "select", "case", "function", "[", "[[", ".", "source", "set", "unset", "shopt", "read",
    "wait", "exit", "return", "pushd", "popd", "hash", "mktemp", "readlink",
    "ssh", "scp", "rsync", "boat",
    "pkill", "pgrep", "kill", "killall", "ps", "lsof",
    "chmod", "chown", "chgrp", "ln", "tar", "zip", "unzip", "gzip", "gunzip", "nl", "xxd", "od",
    "strings", "pip", "pip3", "conda", "mamba", "apt", "apt-get", "dpkg", "brew", "yum", "dnf", "apk",
    "vim", "nano",
}
NODE_LIKE = {"node", "nodejs", "tsx", "ts-node", "ts-node-esm", "ts-node-transpile-only", "esno"}
NODE_EVAL_OPTIONS = {"-e", "--eval", "-p", "--print"}
SCRIPT_RUNNERS = {"npm-run-all", "run-s", "run-p"}
ORCHESTRATORS = {"turbo", "nx"}
PACKAGE_RUNNERS = {"npx", "bunx", "pnpx", "uvx"}
MAKE_VALUE_OPTIONS = {
    "-C", "-f", "-I", "-o", "-W", "-j", "-l", "--directory", "--file", "--makefile",
    "--include-dir", "--jobs", "--load-average",
}
MAKE_READ_ONLY = {"-n", "--dry-run", "--just-print", "-p", "--help", "-h", "--version", "-v"}
MAKE_TARGET_RE = re.compile(r"^check(?:$|[:_-])")
SCRIPT_FILE_RE = re.compile(r"/|\.(?:js|mjs|cjs|ts|mts|cts|tsx)$")
GLUED_COMMAND_RE = re.compile(r"^(?:--[\w-]+=|-[a-zA-Z]*c(?=\S))")

KEYWORDS = {"if", "then", "elif", "else", "while", "until", "do", "!", "{"}
PACKAGE_MANAGERS = {"npm", "pnpm", "yarn", "bun"}
PM_DIR_OPTIONS = {"-C", "--dir", "--prefix", "--cwd"}
PM_VALUE_OPTIONS = {
    "npm": {"--prefix", "--workspace", "-w", "-C"},
    "pnpm": {"-C", "--dir", "--filter", "-F", "--filter-prod", "--reporter", "--workspace-concurrency"},
    "yarn": {"--cwd"},
    "bun": {"--cwd", "--filter", "-F", "--config", "-c"},
}
PM_TEST_VERBS = {"test", "t", "tst"}
PM_RUN_VERBS = {"run", "run-script", "rum", "urn"}
PM_EXEC_VERBS = {"exec", "x", "dlx"}
# Built-ins of pnpm, yarn and bun: never an implicit script or binary.
PM_BUILTINS = {
    "add", "audit", "bin", "cache", "config", "create", "dedupe", "deploy", "dlx", "env", "fetch",
    "help", "i", "import", "info", "init", "install", "licenses", "link", "list", "ln", "login",
    "logout", "ls", "outdated", "pack", "patch", "patch-commit", "prune", "publish", "rb",
    "rebuild", "remove", "rm", "root", "setup", "store", "un", "uninstall", "unlink", "up",
    "update", "upgrade", "view", "why",
}
SCRIPT_NAME_RE = re.compile(r"^(?:tests?|e2e|build|typecheck|type-check|coverage)(?:$|[:_-])")
TEST_SCRIPT_RE = re.compile(
    r"^(?:run[-_])?(?:tests?|e2e)(?:[-_.].*)?\.sh$|[-_](?:tests?|e2e)\.sh$"
    r"|^run[-_](?:.*[-_])?(?:tests?|e2e|probes?|suite)\.sh$"
)
PYTHON_RE = re.compile(r"^python(?:\d+(?:\.\d+)*)?$")
ENV_RUNNERS = {"uv", "poetry", "pipenv", "pdm", "hatch", "rye"}
EXEC_VALUE_OPTIONS = {
    "-p", "--package", "--cache", "--node-options", "--shell", "--workspace", "-w",
    "--with", "--python", "--project", "--directory", "--group", "--extra", "--env-file", "--from",
    "-C", "--dir", "--filter", "-F",
}
NODE_VALUE_OPTIONS = {
    "-r", "--require", "--import", "--loader", "--experimental-loader", "--tsconfig", "-P", "--project",
    "-O", "--compiler-options", "-C", "--compiler", "--cwd", "--scope-dir",
}
NODE_PACKAGE_RE = re.compile(r"node_modules/((?:@[^/]+/)?[^/.][^/]*)/")
SHELL_STDIN_RE = re.compile(r"\|\s*(?:bash|sh|zsh|dash|ksh)\b[^|;&]*$")
MIDWORD_HASH_RE = re.compile(r"(?<=[^\s;&|()<>])#")


def _load_tokenizer():
    spec = importlib.util.spec_from_file_location("enforce_verification_copy_via_tool", TOKENIZER_SOURCE)
    module = importlib.util.module_from_spec(spec)
    module.__dict__["_TESTING"] = True
    spec.loader.exec_module(module)
    return module


try:
    from _lib.command_predicate import SAFE_HEADS

    _parse = _load_tokenizer()
    READERS = SAFE_HEADS | EXTRA_READERS
    _LOAD_ERROR = None
except Exception as exc:  # reported at run time as COULD-NOT-JUDGE, never swallowed
    _parse = None
    READERS = EXTRA_READERS
    _LOAD_ERROR = str(exc)


def tool_name(token: str) -> str:
    """Basename without a package version: `@vantageos/mcp-doctor@1.2` -> `mcp-doctor`."""
    if token.startswith("@playwright/test"):
        return "playwright"
    for scheme in ("npm:", "jsr:"):
        if token.startswith(scheme):
            token = token[len(scheme) :]
    return os.path.basename(token).split("@", 1)[0]


def before_separator(args: list) -> list:
    return args[: args.index("--")] if "--" in args else args


def first_operand(args: list, value_options=frozenset()):
    """Index of the first argument that is neither a flag nor a flag's value, else None."""
    i = 0
    while i < len(args):
        token = args[i]
        if token == "--":
            return i + 1 if i + 1 < len(args) else None
        if not token.startswith("-"):
            return i
        i += 2 if token in value_options else 1
    return None


def tool_act(name: str, args: list):
    head = before_separator(args)
    if set(head) & READ_ONLY_FLAGS[name]:
        return None
    subcommand = VERIFYING_SUBCOMMAND.get(name)
    if subcommand is None:
        return name
    index = first_operand(head)
    if index is not None and head[index] == subcommand:
        return f"{name} {subcommand}"
    return None


def read_scripts(cwd: str):
    try:
        with open(os.path.join(cwd, "package.json"), encoding="utf-8") as handle:
            scripts = json.load(handle).get("scripts")
    except (OSError, ValueError, AttributeError):
        return None
    return scripts if isinstance(scripts, dict) else None


def script_act(runner: str, name: str, ctx: dict):
    """A script is a verification by its name, else by what its body runs."""
    if SCRIPT_NAME_RE.match(name) or name in READ_ONLY_FLAGS:
        return f"{runner} run {name}"
    scripts = read_scripts(ctx["cwd"])
    body = scripts.get(name) if scripts is not None else None
    if not isinstance(body, str):
        ctx["notes"].append(f"{runner} run {name}: no readable body in {ctx['cwd']}/package.json")
        return None
    try:
        act = find_in_command(body, ctx)
    except ValueError as exc:
        ctx["notes"].append(f"{runner} run {name}: its body cannot be parsed ({exc})")
        return None
    return f"{runner} run {name} ({act})" if act else None


def judge_exec(args: list, ctx: dict):
    """npx, `pnpm exec`, `uv run` and the like: skip the runner's flags, judge what it runs."""
    i = 0
    while i < len(args) and args[i].startswith("-"):
        token = args[i]
        if token == "--":
            i += 1
            break
        if token in ("-c", "--call") and i + 1 < len(args):
            return find_in_command(args[i + 1], ctx)
        if token.startswith("--call="):
            return find_in_command(token.split("=", 1)[1], ctx)
        i += 2 if token in EXEC_VALUE_OPTIONS else 1
    return judge_tokens(args[i:], ctx) if args[i:] else None


def judge_package_manager(pm: str, args: list, ctx: dict):
    values = PM_VALUE_OPTIONS[pm]
    index = first_operand(args, values)
    if index is None:
        return None
    ctx = dict(ctx)
    for position, token in enumerate(args[:index]):
        if token in PM_DIR_OPTIONS and position + 1 < index:
            ctx["cwd"] = os.path.join(ctx["cwd"], args[position + 1])
    verb, rest = args[index], args[index + 1 :]
    if {"--help", "-h"} & set(before_separator(rest)):
        return None
    if pm == "yarn" and verb == "workspace":
        return judge_package_manager(pm, rest[1:], ctx) if len(rest) > 1 else None
    if pm == "yarn" and verb == "workspaces":
        for token in rest:
            if SCRIPT_NAME_RE.match(token):
                return f"yarn workspaces {token}"
        return None
    if verb in PM_TEST_VERBS:
        return f"{pm} {verb}"
    if verb in PM_RUN_VERBS:
        operand = first_operand(rest, values)
        if operand is None:
            return None
        name = rest[operand]
        if tool_name(name) in NODE_LIKE:
            return judge_tokens(rest[operand:], ctx)
        if pm == "bun" and SCRIPT_FILE_RE.search(name):
            return judge_node(rest[operand:], "bun")
        return script_act(pm, name, ctx)
    if verb in PM_EXEC_VERBS:
        return judge_exec(rest, ctx)
    if pm == "npm" or verb in PM_BUILTINS or (pm == "bun" and verb == "build"):
        return None
    if pm == "bun" and SCRIPT_FILE_RE.search(verb):
        return judge_node([verb, *rest], "bun")
    if tool_name(verb) in READ_ONLY_FLAGS or tool_name(verb) in NODE_LIKE or tool_name(verb) in ORCHESTRATORS:
        return judge_tokens([verb, *rest], ctx)
    return script_act(pm, verb, ctx)


def judge_orchestrator(name: str, args: list):
    if {"--help", "-h", "--version"} & set(args):
        return None
    targets, operands, i = [], [], 0
    while i < len(args):
        token = args[i]
        if token in ("--filter", "-F", "--scope", "--projects", "-p"):
            i += 2
            continue
        if token in ("-t", "--target", "--targets") and i + 1 < len(args):
            targets.extend(args[i + 1].split(","))
            i += 2
            continue
        if token.startswith(("--target=", "--targets=")):
            targets.extend(token.split("=", 1)[1].split(","))
        elif not token.startswith("-"):
            operands.append(token)
        i += 1
    if name == "turbo":
        targets.extend(operands[1:] if operands[:1] == ["run"] else operands)
    elif operands[:1] == ["run"]:
        targets.extend(operand.split(":")[1] for operand in operands[1:2] if ":" in operand)
    elif operands[:1] != ["run-many"] and operands[:1] != ["affected"]:
        targets.extend(operands[:1])
    for target in targets:
        if SCRIPT_NAME_RE.match(target):
            return f"{name} {target}"
    return None


def judge_python(args: list):
    i = 0
    while i < len(args):
        token = args[i]
        if token == "-m":
            module = args[i + 1] if i + 1 < len(args) else ""
            return tool_act("pytest", args[i + 2 :]) if module in ("pytest", "py.test") else None
        if token == "-c":
            return None
        if token in ("-X", "-W"):
            i += 2
            continue
        if not token.startswith("-"):
            return tool_act("pytest", args[i + 1 :]) if tool_name(token) in ("pytest", "py.test") else None
        i += 1
    return None


def judge_make(args: list):
    if MAKE_READ_ONLY & set(args):
        return None
    i = 0
    while i < len(args):
        token = args[i]
        if token.startswith("-"):
            i += 2 if token in MAKE_VALUE_OPTIONS else 1
            continue
        if "=" not in token and (SCRIPT_NAME_RE.match(token) or MAKE_TARGET_RE.match(token)):
            return f"make {token}"
        i += 1
    return None


def judge_deno(args: list):
    index = first_operand(args, {"-c", "--config"})
    if index is None or {"--help", "-h"} & set(args):
        return None
    verb, rest = args[index], args[index + 1 :]
    if verb == "test":
        return "deno test"
    if verb == "task":
        operand = first_operand(rest, {"-c", "--config", "--cwd"})
        if operand is not None and SCRIPT_NAME_RE.match(rest[operand]):
            return f"deno task {rest[operand]}"
        return None
    return judge_node(rest, "deno") if verb == "run" else None


def is_hidden_head(token: str) -> bool:
    """A word that can start a command. `org/tool` is a repository slug, never a program path."""
    runnable = (
        "/" not in token
        or token.startswith(("/", "./", "../"))
        or "node_modules/" in token
        or token.endswith(".sh")
    )
    if not runnable:
        return False
    name = tool_name(token)
    return (
        name in READ_ONLY_FLAGS
        or name in NODE_LIKE
        or name in PACKAGE_MANAGERS
        or name in PACKAGE_RUNNERS
        or name in ORCHESTRATORS
        or name in SCRIPT_RUNNERS
        or name in ("make", "deno", HOST_VERIFIER)
        or bool(PYTHON_RE.match(name))
        or bool(TEST_SCRIPT_RE.search(name))
    )


def judge_hidden(name: str, args: list, ctx: dict):
    """A program that is not a reader may run what it is handed: read what it is handed."""
    for index, token in enumerate(args):
        verdict = runner_verdict(token)
        if verdict == "allow" or tool_name(token) in SANCTIONED:
            return None
        if verdict == "refuse":
            return WORKSPACE_RUNNER_ACT
        if re.search(r"\s", token):
            try:
                act = find_in_command(GLUED_COMMAND_RE.sub("", token), ctx)
            except ValueError as exc:
                ctx["notes"].append(f"a quoted argument of {name} cannot be parsed ({exc})")
                continue
        elif is_hidden_head(token):
            act = judge_tokens(args[index:], ctx)
        else:
            continue
        if act:
            return f"{act} behind {name}"
    return None


def judge_node(args: list, head: str = "node"):
    i = 0
    while i < len(args) and args[i].startswith("-"):
        if args[i] in NODE_EVAL_OPTIONS:
            return None
        i += 2 if args[i] in NODE_VALUE_OPTIONS else 1
    if i >= len(args):
        return None
    if head == "tsx" and args[i] == "watch":
        return judge_node(args[i + 1 :], head)
    script, rest = args[i], args[i + 1 :]
    stem = os.path.splitext(tool_name(script))[0]
    if stem in READ_ONLY_FLAGS:
        return tool_act(stem, rest)
    match = NODE_PACKAGE_RE.search(script)
    package = tool_name(match.group(1)) if match else ""
    return tool_act(package, rest) if package in READ_ONLY_FLAGS else None


def judge_shell(args: list, ctx: dict):
    has_c = False
    i = 0
    while i < len(args) and args[i].startswith(("-", "+")) and args[i] != "--":
        token = args[i]
        if token.startswith("--"):
            if token in ("--rcfile", "--init-file"):
                i += 1
        else:
            has_c = has_c or "c" in token[1:]
            if token[-1] in "oO":
                i += 1  # the option name: `-euo pipefail`
        i += 1
    if i < len(args) and args[i] == "--":
        i += 1
    if i >= len(args):
        return None
    return find_in_command(args[i], ctx) if has_c else judge_tokens(args[i:], ctx)


def expand_sudo_clusters(tokens: list) -> list:
    """`sudo -iu elpi` -> `sudo -i -u elpi`, so the user is not mistaken for the command."""
    out = list(tokens)
    for index, token in enumerate(out):
        base = os.path.basename(token)
        if base not in ("sudo", "doas"):
            continue
        values = _parse.WRAPPERS[base][0]
        j = index + 1
        while j < len(out) and out[j].startswith("-") and out[j] != "--":
            flag = out[j]
            if len(flag) > 2 and flag[1] != "-" and "-" + flag[1] not in values and "-" + flag[-1] in values:
                out[j : j + 1] = ["-" + ch for ch in flag[1:]]
                continue
            j += 2 if flag in values else 1
        break
    return out


def split_string_value(tokens: list):
    """The command string of `env -S '...'`, which the wrapper table consumes as a value."""
    if not tokens or os.path.basename(tokens[0]) != "env":
        return None
    for index, token in enumerate(tokens[1:-1], start=1):
        if token in ("-S", "--split-string"):
            return tokens[index + 1]
    return None


def judge_tokens(tokens: list, ctx: dict):
    """Return the refused act in one simple command, or None."""
    tokens = list(tokens)
    while tokens and tokens[0] in KEYWORDS:
        tokens.pop(0)
    split_string = split_string_value(tokens)
    if split_string is not None:
        return find_in_command(split_string, ctx)
    if len(tokens) > 1 and os.path.basename(tokens[0]) == "command" and tokens[1] in ("-v", "-V"):
        return None
    tokens = _parse.strip_wrappers(expand_sudo_clusters(tokens))
    if not tokens:
        return None
    name, args = tool_name(tokens[0]), tokens[1:]

    verdict = runner_verdict(tokens[0])
    if verdict == "allow":
        return None
    if verdict == "refuse":
        return WORKSPACE_RUNNER_ACT
    if name in SANCTIONED:
        return None
    if name == HOST_VERIFIER:
        tail = args[args.index("--") + 1 :] if "--" in args else []
        if len(tail) == 1:
            act = find_in_command(tail[0], ctx)
        else:
            act = judge_tokens(tail, ctx) if tail else None
        return f"{act} through {HOST_VERIFIER}, which runs on this host" if act else None
    if name in _parse.SHELLS:
        return judge_shell(args, ctx)
    if name == "eval":
        return find_in_command(" ".join(args), ctx)
    if name == "find":
        for index, token in enumerate(args):
            if token in ("-exec", "-execdir", "-ok", "-okdir"):
                return judge_tokens([t for t in args[index + 1 :] if t != "+"], ctx)
        return None
    if name == "cross-env":
        return judge_tokens(args, ctx)
    if name in ("dotenv", "dotenvx"):
        return judge_tokens(args[args.index("--") + 1 :], ctx) if "--" in args else None
    if name in ENV_RUNNERS:
        return judge_exec(args[1:], ctx) if args[:1] == ["run"] else None
    if name in PACKAGE_RUNNERS:
        return judge_exec(args, ctx)
    if name == "pipx":
        return judge_exec(args[1:], ctx) if args[:1] == ["run"] else None
    if PYTHON_RE.match(name):
        return judge_python(args)
    if name in NODE_LIKE:
        return judge_node(args, name)
    if name == "make":
        return judge_make(args)
    if name == "deno":
        return judge_deno(args)
    if name in SCRIPT_RUNNERS:
        for token in args:
            act = script_act(name, token, ctx) if not token.startswith("-") else None
            if act:
                return act
        return None
    if name in PACKAGE_MANAGERS:
        return judge_package_manager(name, args, ctx)
    if name in ORCHESTRATORS:
        return judge_orchestrator(name, args)
    if name in READ_ONLY_FLAGS:
        return tool_act(name, args)
    if TEST_SCRIPT_RE.search(name):
        return f"test script {name}"
    return None if name in READERS else judge_hidden(name, args, ctx)


def is_redirect(token: str) -> bool:
    return bool(token) and set(token) <= set("<>&") and bool(set(token) & set("<>"))


def command_segments(tokens: list) -> list:
    """Simple commands. A redirection's target is a file name, never a command."""
    segments, current, skip = [], [], False
    for token in tokens:
        was_skipping, skip = skip, False
        if is_redirect(token):
            skip = True
        elif _parse.is_separator(token):
            if current:
                segments.append(current)
            current = []
        elif not was_skipping:
            current.append(token)
    if current:
        segments.append(current)
    return segments


def substitutions(command: str) -> list:
    """Bodies of `$( )` and backticks that the shell expands: never single-quoted, never comments."""
    found, i, n = [], 0, len(command)
    single = double = False
    while i < n:
        ch = command[i]
        if single:
            single = ch != "'"
        elif ch == "\\":
            i += 1
        elif ch == "'" and not double:
            single = True
        elif ch == '"':
            double = not double
        elif ch == "#" and not double and (i == 0 or command[i - 1] in " \t\n;&|("):
            newline = command.find("\n", i)
            i = n if newline == -1 else newline
        elif ch == "`":
            end = command.find("`", i + 1)
            if end == -1:
                raise ValueError("unbalanced backtick")
            found.append(command[i + 1 : end])
            i = end
        elif command.startswith("$(", i):
            end = closing_paren(command, i + 2)
            found.append(command[i + 2 : end])
            i = end
        i += 1
    return found


def closing_paren(command: str, start: int) -> int:
    depth, i, quote = 1, start, None
    while i < len(command):
        ch = command[i]
        if quote:
            if ch == "\\" and quote == '"':
                i += 1
            elif ch == quote:
                quote = None
        elif ch == "\\":
            i += 1
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise ValueError("unbalanced command substitution")


def shell_reads_stdin(prefix: str) -> bool:
    """True when the command in front of a heredoc is a shell taking its program from stdin."""
    try:
        segments = command_segments(_parse.tokenize(prefix))
    except ValueError:
        return False
    if not segments:
        return False
    tokens = _parse.strip_wrappers(expand_sudo_clusters(segments[-1]))
    if not tokens or tool_name(tokens[0]) not in _parse.SHELLS:
        return False
    args = tokens[1:]
    return "-s" in args or all(arg.startswith("-") for arg in args)


def executed_heredoc_bodies(command: str) -> list:
    """A heredoc fed to a shell is a program; every other heredoc body is data."""
    bodies = []
    for match in _parse.HEREDOC_RE.finditer(command):
        opener, _, remainder = match.group(0).partition("\n")
        prefix = command[: match.start()].rsplit("\n", 1)[-1]
        if shell_reads_stdin(prefix) or SHELL_STDIN_RE.search(opener):
            bodies.append(remainder.rsplit("\n", 1)[0])
    return bodies


def find_in_command(command: str, ctx: dict):
    """Return the refused act found anywhere in `command`, or None. Raises ValueError."""
    if ctx["depth"] >= MAX_DEPTH:
        ctx["notes"].append(f"nesting deeper than {MAX_DEPTH} levels was not followed")
        return None
    ctx = dict(ctx, depth=ctx["depth"] + 1)
    for body in executed_heredoc_bodies(command):
        act = find_in_command(body, ctx)
        if act:
            return act
    text = re.sub(r"\\\r?\n", " ", _parse.strip_heredoc_bodies(command))
    text = MIDWORD_HASH_RE.sub("_", text)
    for inner in substitutions(text):
        act = find_in_command(inner, ctx)
        if act:
            return act
    for segment in command_segments(_parse.tokenize(text)):
        bare = _parse.strip_wrappers(expand_sudo_clusters(segment))
        if bare and os.path.basename(bare[0]) == "cd":
            target = next((t for t in bare[1:] if not t.startswith("-")), None)
            if target and target != "-":
                ctx["cwd"] = os.path.join(ctx["cwd"], os.path.expanduser(target))
            continue
        act = judge_tokens(segment, ctx)
        if act:
            return act
    return None


def override_reason(command: str):
    visible = _parse.strip_quoted_strings(_parse.strip_heredoc_bodies(command))
    match = OVERRIDE_RE.search(visible)
    if match and len(match.group(1).strip()) >= OVERRIDE_MIN:
        return match.group(1).strip()
    return None


def block_message(act: str) -> str:
    if act == WORKSPACE_RUNNER_ACT:
        return (
            f"BLOCKED: {act} mints a fresh Boat sandbox per run and exhausts the fleet's\n"
            "daily sandbox-creation quota. Every run goes through the host command, which reuses\n"
            "one sandbox per station and project.\n"
            "\n"
            "Use: /usr/local/bin/boat-test-run <repo-checkout> <sha-or-ref> [--snapshot NAME]"
            " [--type small|default|large] -- <command>\n"
            "It forwards to the single reuse-capable /opt/vantage-secrets/boat_test_run.sh.\n"
            "Commit first: the run is of a commit, not of the working tree.\n"
            "\n"
            "A Boat refusal or exit 3 is a BLOCKER to the coordinator, never a host run and never a\n"
            "CI workflow.\n"
            "\n"
            "Override (rare): append `# allow-host-run: <reason>` (reason of 10 characters or more)\n"
            "as a shell comment on the same command.\n"
        )
    return (
        f"BLOCKED: {act} -- a verification command runs on Boat, never on a fleet host.\n"
        "\n"
        "Use: boat-test-run <repo-checkout> <sha-or-ref> [--snapshot NAME] [--type small|default|large] -- <command>\n"
        "Commit first: the run is of a commit, not of the working tree.\n"
        "\n"
        "A Boat refusal or exit 3 is a BLOCKER to the coordinator, never a host run and never a\n"
        "CI workflow.\n"
        "\n"
        "Override (rare): append `# allow-host-run: <reason>` (reason of 10 characters or more)\n"
        "as a shell comment on the same command.\n"
    )


def say(outcome: str, detail: str) -> None:
    sys.stderr.write(f"[{GUARD}] {outcome}: {detail}\n")


def run_hook(data: dict, fleet_host=None) -> int:
    """Return exit code (0=allow, abstain or could-not-judge, 2=block)."""
    tool = data.get("tool_name")
    if tool != "Bash":
        say("ABSTAIN", f"jurisdiction is the Bash tool, got {tool!r}.")
        return 0
    on_fleet_host = fleet_host() if fleet_host is not None else os.path.exists(BOAT_HOST_COMMAND)
    if not on_fleet_host:
        say("ABSTAIN", f"not a fleet host, {BOAT_HOST_COMMAND} is absent; the command was not judged.")
        return 0

    tool_input = data.get("tool_input")
    command = tool_input.get("command") if isinstance(tool_input, dict) else None
    if command is None or command == "":
        return 0
    if not isinstance(command, str):
        say("COULD-NOT-JUDGE", f"the command is not a string ({type(command).__name__}); it is allowed.")
        return 0
    if _parse is None:
        say("COULD-NOT-JUDGE", f"{TOKENIZER_SOURCE.name} cannot be loaded ({_LOAD_ERROR}); the command is allowed.")
        return 0

    notes = []
    ctx = {"cwd": data.get("cwd") or os.getcwd(), "depth": 0, "notes": notes}
    try:
        act = find_in_command(command, ctx)
    except ValueError as exc:
        say("COULD-NOT-JUDGE", f"the command cannot be parsed ({exc}); it is allowed.")
        return 0

    if act is None:
        for note in notes:
            say("COULD-NOT-JUDGE", f"{note}; allowed.")
        return 0

    reason = override_reason(command)
    if reason:
        say("override", f"# allow-host-run ({reason}) -- allowed.")
        return 0

    sys.stderr.write(block_message(act))
    return 2


def main() -> int:
    try:
        data = json.load(sys.stdin)
    except Exception as exc:
        say("COULD-NOT-JUDGE", f"unreadable input ({exc}); allowing.")
        return 0
    if not isinstance(data, dict):
        say("COULD-NOT-JUDGE", f"input is not an object ({type(data).__name__}); allowing.")
        return 0
    return run_hook(data)


if __name__ == "__main__" and not globals().get("_TESTING"):
    sys.exit(main())
