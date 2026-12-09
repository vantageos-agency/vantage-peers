"""TDD: warn-vantage-peers-stdio-transport (SessionStart, warn-only).

Class of failure: the session's `vantage-peers` MCP server is wired as a local
stdio process instead of the HTTP client to the Railway prod URL (rule
dogfood-customer-mcp-transport). The session must still start; the hook only
alerts, and it never passes silently on a config it could not read.

Each case runs the hook as a subprocess with a temporary HOME and a temporary
cwd, so the real ~/.claude.json is never read.

Run: python3 -m pytest .claude/hooks/tests/test_warn_vantage_peers_stdio_transport.py -q
"""
import importlib.util
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

HOOK = pathlib.Path(__file__).resolve().parents[1] / "warn-vantage-peers-stdio-transport.py"

# origin: vantage-peers entry of .mcp.json (tracked at this repository's root),
# the fleet's real HTTP client config; read from the file, never retyped.
REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
HTTP_ENTRY = json.loads((REPO_ROOT / ".mcp.json").read_text())["mcpServers"]["vantage-peers"]
# origin: fix-pattern m9709pkb11mrh68912ntgfkngd8b8tdd (Day-142 stdio drift) and
# the rule dogfood-customer-mcp-transport's "bun mcp-server/server.ts" entry.
STDIO_ENTRY = {"type": "stdio", "command": "bun", "args": ["mcp-server/server.ts"]}
# origin: Eta mutation on PR #1891 (issue comment 7549522520): a copy of gamma's
# real .mcp.json rewritten to the implicit stdio form (no type, command bun).
IMPLICIT_STDIO_ENTRY = {"command": "bun", "args": ["mcp-server/server.ts"]}


def _load_module():
    spec = importlib.util.spec_from_file_location("warn_vp_stdio_transport", HOOK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class StdioTransportHookTest(unittest.TestCase):
    def setUp(self):
        self._home = tempfile.TemporaryDirectory()
        self._cwd = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self._home.name)
        self.cwd = pathlib.Path(self._cwd.name)

    def tearDown(self):
        self._home.cleanup()
        self._cwd.cleanup()

    # -- helpers --------------------------------------------------------
    def _write_user_json(self, data):
        (self.home / ".claude.json").write_text(json.dumps(data))

    def _write_project_mcp(self, data):
        (self.cwd / ".mcp.json").write_text(json.dumps(data))

    def _run(self, payload=None):
        env = dict(os.environ)
        env["HOME"] = str(self.home)
        env.pop("CLAUDE_PROJECT_DIR", None)
        if payload is None:
            payload = {"hook_event_name": "SessionStart", "cwd": str(self.cwd)}
        proc = subprocess.run(
            [sys.executable, str(HOOK)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        return proc

    def _context(self, proc):
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(proc.stdout.strip(), "expected JSON output, got nothing")
        out = json.loads(proc.stdout)
        hso = out["hookSpecificOutput"]
        self.assertEqual(hso["hookEventName"], "SessionStart")
        return hso["additionalContext"]

    # -- module loads ---------------------------------------------------
    def test_module_loads_by_path(self):
        """origin: .claude/hooks/warn-vantage-peers-stdio-transport.py loads by path (task k17brgnnk1shwfcxkhd523jt358b8t1r D1)."""
        mod = _load_module()
        self.assertTrue(hasattr(mod, "main"))

    # -- ALERT poles ----------------------------------------------------
    def test_project_mcp_json_stdio_alerts_naming_mcp_json(self):
        """origin: fix-pattern m9709pkb11mrh68912ntgfkngd8b8tdd, stdio entry in a project .mcp.json (task k17brgnnk1shwfcxkhd523jt358b8t1r)."""
        self._write_project_mcp({"mcpServers": {"vantage-peers": STDIO_ENTRY}})
        ctx = self._context(self._run())
        self.assertTrue(
            ctx.startswith("ALERT: vantage-peers is configured as a local stdio process (project:"),
            ctx,
        )
        self.assertIn(str(self.cwd / ".mcp.json"), ctx)
        self.assertIn("dogfood-customer-mcp-transport", ctx)
        self.assertIn("headersHelper", ctx)
        self.assertIn("break-glass", ctx)
        self.assertIn(".bak", ctx)

    def test_implicit_stdio_command_without_type_alerts(self):
        """origin: Eta MUST_BLOCK mutation 1 on PR #1891 (comment 7549522520), implicit stdio in gamma's .mcp.json copy."""
        self._write_project_mcp({"mcpServers": {"vantage-peers": IMPLICIT_STDIO_ENTRY}})
        ctx = self._context(self._run())
        self.assertTrue(ctx.startswith("ALERT: vantage-peers is configured as a local stdio process"), ctx)
        self.assertIn(".mcp.json", ctx)

    def test_user_scope_stdio_alerts(self):
        """origin: fix-pattern m9709pkb11mrh68912ntgfkngd8b8tdd, the stdio entry moved to user scope (~/.claude.json mcpServers)."""
        self._write_user_json({"mcpServers": {"vantage-peers": STDIO_ENTRY}})
        ctx = self._context(self._run())
        self.assertTrue(
            ctx.startswith("ALERT: vantage-peers is configured as a local stdio process (user:"),
            ctx,
        )
        self.assertIn(str(self.home / ".claude.json"), ctx)

    def test_local_scope_stdio_alerts(self):
        """origin: Eta MUST_BLOCK mutation 2 on PR #1891 (comment 7549522520), local-scope projects[cwd] stdio in ~/.claude.json."""
        self._write_user_json(
            {"projects": {str(self.cwd): {"mcpServers": {"vantage-peers": STDIO_ENTRY}}}}
        )
        ctx = self._context(self._run())
        self.assertTrue(
            ctx.startswith("ALERT: vantage-peers is configured as a local stdio process (local:"),
            ctx,
        )
        self.assertIn(str(self.home / ".claude.json"), ctx)

    def test_stdio_shadowed_by_http_winner_still_reported(self):
        """origin: fix-pattern m9709pkb11mrh68912ntgfkngd8b8tdd leftover beside the .mcp.json http entry of this repo."""
        # local scope wins with http, but a user-scope stdio leftover is still reported.
        self._write_user_json(
            {
                "mcpServers": {"vantage-peers": STDIO_ENTRY},
                "projects": {str(self.cwd): {"mcpServers": {"vantage-peers": HTTP_ENTRY}}},
            }
        )
        ctx = self._context(self._run())
        self.assertIn("user:", ctx)
        self.assertIn("ALERT", ctx)

    def test_cwd_falls_back_to_claude_project_dir(self):
        """origin: task k17brgnnk1shwfcxkhd523jt358b8t1r D1, SessionStart payload without cwd; the project dir comes from CLAUDE_PROJECT_DIR."""
        self._write_project_mcp({"mcpServers": {"vantage-peers": STDIO_ENTRY}})
        env = dict(os.environ)
        env["HOME"] = str(self.home)
        env["CLAUDE_PROJECT_DIR"] = str(self.cwd)
        proc = subprocess.run(
            [sys.executable, str(HOOK)],
            input=json.dumps({"hook_event_name": "SessionStart"}),
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        ctx = self._context(proc)
        self.assertIn(".mcp.json", ctx)

    # -- silent poles ---------------------------------------------------
    def test_http_in_project_mcp_json_prints_nothing(self):
        """origin: .mcp.json of this repository (vantage-peers type http), Eta MUST_PASS on PR #1891."""
        self._write_project_mcp({"mcpServers": {"vantage-peers": HTTP_ENTRY}})
        proc = self._run()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "")

    def test_http_in_every_scope_prints_nothing(self):
        """origin: .mcp.json of this repository, its http entry placed in all three scopes."""
        self._write_project_mcp({"mcpServers": {"vantage-peers": HTTP_ENTRY}})
        self._write_user_json(
            {
                "mcpServers": {"vantage-peers": HTTP_ENTRY},
                "projects": {str(self.cwd): {"mcpServers": {"vantage-peers": HTTP_ENTRY}}},
            }
        )
        proc = self._run()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "")

    def test_no_vantage_peers_anywhere_prints_nothing(self):
        """origin: task k17brgnnk1shwfcxkhd523jt358b8t1r VERIFIED, /home/marie and /home/cgt-alsachimie carry no vantage-peers entry."""
        self._write_project_mcp({"mcpServers": {"other": STDIO_ENTRY}})
        self._write_user_json({"mcpServers": {"another": IMPLICIT_STDIO_ENTRY}})
        proc = self._run()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "")

    def test_no_config_files_at_all_prints_nothing(self):
        """origin: task k17brgnnk1shwfcxkhd523jt358b8t1r VERIFIED, a home with no config file at all."""
        proc = self._run()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "")

    # -- could-not-judge poles -----------------------------------------
    def test_invalid_json_warns_and_exits_zero(self):
        """origin: Eta REFUSE pole on PR #1891 (comment 7549522520), unreadable .mcp.json warns, exit 0."""
        (self.cwd / ".mcp.json").write_text("{not json")
        ctx = self._context(self._run())
        self.assertIn("WARNING: could not judge the vantage-peers transport:", ctx)
        self.assertIn(str(self.cwd / ".mcp.json"), ctx)

    def test_invalid_user_json_warns_and_exits_zero(self):
        """origin: Eta REFUSE pole on PR #1891 (comment 7549522520), applied to ~/.claude.json."""
        (self.home / ".claude.json").write_text("[[[")
        ctx = self._context(self._run())
        self.assertIn("WARNING: could not judge the vantage-peers transport:", ctx)
        self.assertIn(str(self.home / ".claude.json"), ctx)

    def test_invalid_stdin_still_exits_zero(self):
        """origin: task k17brgnnk1shwfcxkhd523jt358b8t1r D1, never blocks the session on a malformed SessionStart payload."""
        env = dict(os.environ)
        env["HOME"] = str(self.home)
        env.pop("CLAUDE_PROJECT_DIR", None)
        proc = subprocess.run(
            [sys.executable, str(HOOK)],
            input="not json",
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
