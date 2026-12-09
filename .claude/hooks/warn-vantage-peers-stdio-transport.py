#!/usr/bin/env python3
"""
SessionStart hook: warn-vantage-peers-stdio-transport v1.0.0

Rule: catalogue rule `dogfood-customer-mcp-transport` -- the `vantage-peers`
MCP server must be `type: http` to the Railway prod URL, exactly as a customer
connects. Any stdio entry is a leftover. This hook judges the transport TYPE
only: a `type: http` entry pointed at a non-prod URL (e.g. localhost) is not
judged here.

CLASS OF FAILURE
----------------
A session starts with `vantage-peers` wired as a local stdio process (a
`node dist/server.js` against some Convex URL) instead of the HTTP client
transport. The station then dogfoods a path no customer uses, against a
backend and a build nobody chose for it, and nothing says so: the tools work,
the transport is simply the wrong one.

WHAT IS MEASURED
----------------
The `vantage-peers` entry is resolved the way Claude Code scopes MCP servers,
most specific first:
  1. local   : ~/.claude.json  -> projects[<cwd>].mcpServers["vantage-peers"]
  2. project : <cwd>/.mcp.json -> mcpServers["vantage-peers"]
  3. user    : ~/.claude.json  -> mcpServers["vantage-peers"]
`cwd` comes from the SessionStart payload, falling back to the env
CLAUDE_PROJECT_DIR. The home directory is env HOME. EVERY scope that defines
the server is judged, not only the winner: a stdio leftover shadowed today by
an http entry is still a leftover.

An entry is stdio when `type == "stdio"`, or when it has no `type` and has a
`command` (Claude Code's default). `type` http/sse with a `url` is conformant.

BEHAVIOUR (warn only, never blocks)
-----------------------------------
- Any defining scope stdio: an ALERT is emitted as
  `hookSpecificOutput.additionalContext` (JSON on stdout), naming the scope
  and file. Stdio stays a legitimate break-glass while prod is down, so the
  session still starts.
- http everywhere, or no `vantage-peers` anywhere (client workspaces): no
  output at all.
- A config file that exists but cannot be read or parsed, or an entry whose
  shape cannot be judged: a `WARNING: could not judge ...` line is emitted.
  A failure to read is never reported as a clean pass.

Exit codes: always 0. This hook never blocks a session.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

SERVER = "vantage-peers"
RULE = "dogfood-customer-mcp-transport"


def _load_json(path: Path, warnings: list[str]) -> dict | None:
    """Return the parsed object, None when the file is absent or unjudgeable."""
    try:
        if not path.exists():
            return None
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        warnings.append(f"WARNING: could not judge the {SERVER} transport: {path}: {exc}")
        return None
    try:
        data = json.loads(text)
    except ValueError as exc:
        warnings.append(f"WARNING: could not judge the {SERVER} transport: {path}: {exc}")
        return None
    if not isinstance(data, dict):
        warnings.append(
            f"WARNING: could not judge the {SERVER} transport: {path}: "
            f"top-level JSON is {type(data).__name__}, expected an object"
        )
        return None
    return data


def _server_entry(container: object) -> object | None:
    if not isinstance(container, dict):
        return None
    servers = container.get("mcpServers")
    if not isinstance(servers, dict):
        return None
    return servers.get(SERVER)


def _local_entry(user_cfg: dict, cwd: str) -> object | None:
    projects = user_cfg.get("projects")
    if not isinstance(projects, dict) or not cwd:
        return None
    keys = [cwd]
    try:
        real = os.path.realpath(cwd)
        if real != cwd:
            keys.append(real)
    except OSError:
        pass
    for key in keys:
        entry = _server_entry(projects.get(key))
        if entry is not None:
            return entry
    return None


def classify(entry: object) -> str:
    """Return 'stdio', 'http', or 'unknown: <reason>'."""
    if not isinstance(entry, dict):
        return f"unknown: entry is {type(entry).__name__}, expected an object"
    kind = entry.get("type")
    if kind == "stdio" or (kind is None and "command" in entry):
        return "stdio"
    if kind in ("http", "sse"):
        if isinstance(entry.get("url"), str) and entry["url"]:
            return "http"
        return f"unknown: type {kind} without a url"
    return f"unknown: type {kind!r} not recognised"


def judge(cwd: str, home: str) -> list[str]:
    """Return the lines to emit (empty list means silence)."""
    warnings: list[str] = []
    alerts: list[tuple[str, Path]] = []

    user_path = Path(home) / ".claude.json" if home else None
    project_path = Path(cwd) / ".mcp.json" if cwd else None

    if not home:
        warnings.append(f"WARNING: could not judge the {SERVER} transport: HOME is not set")
    user_cfg = _load_json(user_path, warnings) if user_path else None
    project_cfg = _load_json(project_path, warnings) if project_path else None

    scopes: list[tuple[str, Path | None, object | None]] = [
        ("local", user_path, _local_entry(user_cfg, cwd) if user_cfg else None),
        ("project", project_path, _server_entry(project_cfg) if project_cfg else None),
        ("user", user_path, _server_entry(user_cfg) if user_cfg else None),
    ]
    for scope, path, entry in scopes:
        if entry is None:
            continue
        verdict = classify(entry)
        if verdict == "stdio":
            alerts.append((scope, path))
        elif verdict.startswith("unknown"):
            warnings.append(
                f"WARNING: could not judge the {SERVER} transport: {path}: "
                f"{scope} scope {verdict[len('unknown: '):]}"
            )

    lines: list[str] = []
    if alerts:
        first_scope, first_path = alerts[0]
        others = ", ".join(f"{s}: {p}" for s, p in alerts[1:])
        lines.append(
            f"ALERT: {SERVER} is configured as a local stdio process "
            f"({first_scope}: {first_path})"
            + (f"; also stdio in ({others})" if others else "")
            + f". The transport is non-conformant (rule {RULE}). Switch to the "
            "HTTP client: type http, the Railway prod URL, headersHelper. Stdio is "
            "break-glass only while prod is down. Back up the file (.bak) before "
            "editing it."
        )
    lines.extend(warnings)
    return lines


def main() -> int:
    try:
        raw = sys.stdin.read()
    except OSError:
        raw = ""
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except ValueError:
        payload = {}
    if not isinstance(payload, dict):
        payload = {}

    cwd = payload.get("cwd") or os.environ.get("CLAUDE_PROJECT_DIR") or ""
    if not isinstance(cwd, str):
        cwd = ""
    home = os.environ.get("HOME", "")

    try:
        lines = judge(cwd, home)
    except Exception as exc:  # never block a session start
        lines = [f"WARNING: could not judge the {SERVER} transport: hook error: {exc!r}"]

    if lines:
        out = {
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": "\n".join(lines),
            }
        }
        sys.stdout.write(json.dumps(out) + "\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException:
        sys.exit(0)
