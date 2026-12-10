#!/usr/bin/env python3
"""
Tests for enforce-hooks-suite-green-before-push.py

Two poles, proven independently of the real repo's current state (a
throwaway git repo with a synthetic `.claude/hooks/` is built per test, so
this suite never depends on — or drifts with — the actual failure count of
the real fleet suite):

  1. RED  — a deliberately failing test under a temp repo's `.claude/hooks/`
     blocks `git push` and names the failing file in the refusal.
  2. GREEN — a temp repo whose `.claude/hooks/` suite is fully passing
     allows `git push`.

Also covers the repo-resolution refusal (no `cwd` in the payload) and the
non-push / non-Bash pass-through paths.
"""
import itertools
import json
import os
import subprocess
import sys
import tempfile
import unittest

HOOK = os.path.join(
    os.path.dirname(__file__), "..", "enforce-hooks-suite-green-before-push.py"
)
HOOK = os.path.abspath(HOOK)


# One TemporaryDirectory per module run, removed at interpreter exit even if a
# test's own cleanup is skipped; each repo is a numbered child of it.
_TMP_ROOT = tempfile.TemporaryDirectory(prefix="hooks-test-")
_repo_counter = itertools.count()


def _fresh_dir() -> str:
    path = os.path.join(_TMP_ROOT.name, str(next(_repo_counter)))
    os.mkdir(path)
    return path


def _init_temp_repo(hooks_test_body: str) -> str:
    """Build a throwaway git repo with a `.claude/hooks/` directory
    containing exactly one test file with the given body. Returns the repo
    root (caller is responsible for cleanup)."""
    tmpdir = _fresh_dir()
    subprocess.run(["git", "init", "-q"], cwd=tmpdir, check=True)
    subprocess.run(["git", "config", "user.email", "t@t.t"], cwd=tmpdir, check=True)
    subprocess.run(["git", "config", "user.name", "t"], cwd=tmpdir, check=True)
    hooks_dir = os.path.join(tmpdir, ".claude", "hooks")
    os.makedirs(hooks_dir, exist_ok=True)
    with open(os.path.join(hooks_dir, "test_synthetic.py"), "w") as f:
        f.write(hooks_test_body)
    with open(os.path.join(tmpdir, "README.md"), "w") as f:
        f.write("synthetic repo for enforce-hooks-suite-green-before-push tests\n")
    subprocess.run(["git", "add", "-A"], cwd=tmpdir, check=True)
    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=tmpdir, check=True)
    return tmpdir


def _run_hook(command: str, cwd: str | None) -> tuple[int, str]:
    payload = {"tool_name": "Bash", "tool_input": {"command": command}}
    if cwd is not None:
        payload["cwd"] = cwd
    result = subprocess.run(
        [sys.executable, HOOK],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
    )
    return result.returncode, result.stdout + result.stderr


class TestHooksSuiteGreenBeforePush(unittest.TestCase):

    # ── Pole 1: RED suite blocks push and names the failing file ─────────
    def test_red_suite_blocks_push_and_names_failure(self):
        repo = _init_temp_repo(
            "def test_deliberately_failing():\n    assert False, 'synthetic'\n"
        )
        try:
            code, out = _run_hook("git push origin main", cwd=repo)
            self.assertEqual(
                code, 2, f"Expected block on red suite. got {code}. out={out}"
            )
            self.assertIn("BLOCKED", out)
            self.assertIn("1 failed", out)
            self.assertIn("test_synthetic.py", out)
        finally:
            subprocess.run(["rm", "-rf", repo])

    # ── Pole 2: GREEN suite allows push ───────────────────────────────────
    def test_green_suite_allows_push(self):
        repo = _init_temp_repo(
            "def test_trivially_passing():\n    assert True\n"
        )
        try:
            code, out = _run_hook("git push origin main", cwd=repo)
            self.assertEqual(
                code, 0, f"Expected pass on green suite. got {code}. out={out}"
            )
        finally:
            subprocess.run(["rm", "-rf", repo])

    # ── Repo resolution: no cwd -> refuse, never a silent pass ────────────
    def test_no_cwd_refuses(self):
        code, out = _run_hook("git push origin main", cwd=None)
        self.assertEqual(code, 2)
        self.assertIn("carried no 'cwd'", out)

    # ── -C / cd chaining -> refuse rather than guess the target repo ─────
    def test_names_unresolved_repo_via_dash_c(self):
        code, out = _run_hook(
            "git -C /some/other/repo push origin main", cwd="/tmp"
        )
        self.assertEqual(code, 2)
        self.assertIn("BLOCKED", out)

    def test_names_unresolved_repo_via_cd_chain(self):
        code, out = _run_hook(
            "cd /some/other/repo && git push origin main", cwd="/tmp"
        )
        self.assertEqual(code, 2)
        self.assertIn("BLOCKED", out)

    # ── Non-push / non-Bash pass-through ───────────────────────────────────
    def test_non_push_command_passes(self):
        code, out = _run_hook("git commit -m 'x'", cwd="/tmp")
        self.assertEqual(code, 0)

    def test_non_bash_tool_passes(self):
        payload = json.dumps(
            {"tool_name": "Read", "tool_input": {"file_path": "/tmp/x"}}
        )
        result = subprocess.run(
            [sys.executable, HOOK], input=payload, capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 0)

    def test_malformed_json_fails_open(self):
        result = subprocess.run(
            [sys.executable, HOOK], input="not json", capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 0)


    # -- A hooks directory with NO test file: the suite has nothing to judge --
    def test_hooks_dir_without_any_test_file_abstains_and_says_so(self):
        """A repository whose `.claude/hooks` holds guards but no test file has no
        suite. pytest answers exit 5 (no tests collected), which the guard used to
        read as one failure and so refused every push from that repository. The
        rule's subject is the suite; with no suite there is nothing to judge, and
        the guard abstains: it allows the push AND says why, so "did not apply"
        never reads like "suite green"."""
        repo = _init_temp_repo("")
        os.remove(os.path.join(repo, ".claude", "hooks", "test_synthetic.py"))
        with open(os.path.join(repo, ".claude", "hooks", "some_guard.py"), "w") as f:
            f.write("print('a guard, not a test')\n")
        subprocess.run(["git", "add", "-A"], cwd=repo, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "guard only"], cwd=repo, check=True)
        rc, out = _run_hook("git push origin main", repo)
        self.assertEqual(rc, 0, out)
        self.assertIn("ABSTAIN", out)

    def test_hooks_dir_with_a_failing_test_still_blocks_after_the_abstain_rule(self):
        """Control for the abstain rule: a test file present and failing is still
        refused. The abstain path keys on the ABSENCE of a test file, never on
        pytest's exit code alone."""
        repo = _init_temp_repo("def test_bad():\n    assert False\n")
        rc, out = _run_hook("git push origin main", repo)
        self.assertEqual(rc, 2, out)



# -- Fleet host: the suite runs on Boat, never on the shared host ---------------
#
# The guard used to call `python3 -m pytest .claude/hooks` on the host at every push.
# On a fleet host that is a verification run on the shared machine (tests-run-on-boat
# rule 1), invisible to enforce-tests-on-boat because a hook spawned it. These tests
# load the hook as a module, point its Boat command at a fake script, mark the host as
# a fleet host, and read what the fake recorded.

import importlib.util
import io
import stat
from unittest import mock


def _load_hook_module():
    spec = importlib.util.spec_from_file_location("hooks_suite_gate_under_test", HOOK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _fake_boat(exit_code: int, output: str) -> tuple[str, str]:
    """A stand-in for /usr/local/bin/boat-test-run that records its argv and env."""
    d = _fresh_dir()
    record = os.path.join(d, "argv.json")
    script = os.path.join(d, "boat-test-run")
    with open(script, "w") as f:
        f.write(
            "#!/usr/bin/env python3\n"
            "import json, os, sys\n"
            f"json.dump({{'argv': sys.argv, 'station_root': os.environ.get('BOAT_STATION_ROOT', '')}}, open({record!r}, 'w'))\n"
            f"sys.stdout.write({output!r})\n"
            f"sys.exit({exit_code})\n"
        )
    os.chmod(script, os.stat(script).st_mode | stat.S_IEXEC)
    return script, record


def _main_on_fleet_host(module, boat_script: str, repo: str, env: dict | None = None) -> tuple[int, str]:
    payload = json.dumps(
        {"tool_name": "Bash", "tool_input": {"command": "git push origin main"}, "cwd": repo}
    )
    err = io.StringIO()
    with mock.patch.object(module, "BOAT_HOST_COMMAND", boat_script, create=True), \
         mock.patch.object(module.sys, "stdin", io.StringIO(payload)), \
         mock.patch.object(module.sys, "stderr", err), \
         mock.patch.dict(os.environ, env or {}, clear=False):
        rc = module.main()
    return rc, err.getvalue()


class TestFleetHostRunsTheSuiteOnBoat(unittest.TestCase):

    def test_fleet_host_runs_the_suite_through_boat_and_never_on_the_host(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo,
                              capture_output=True, text=True, check=True).stdout.strip()
        boat, record = _fake_boat(0, "1 passed in 0.01s\nBOAT x exit=0\n")
        real_run = subprocess.run
        host_pytest = []

        def spy(argv, *a, **kw):
            if isinstance(argv, (list, tuple)) and "pytest" in argv and argv[0] != boat:
                host_pytest.append(argv)
            return real_run(argv, *a, **kw)

        with mock.patch.object(module.subprocess, "run", side_effect=spy):
            rc, err = _main_on_fleet_host(module, boat, repo,
                                          {"CLAUDE_PROJECT_DIR": "/srv/station-root"})
        self.assertEqual(rc, 0, err)
        self.assertEqual(host_pytest, [], "the suite ran on the host")
        self.assertTrue(os.path.exists(record), "boat-test-run was never called")
        called = json.load(open(record))
        self.assertEqual(called["argv"][1:3], [repo, head])
        tail = called["argv"][called["argv"].index("--") + 1:]
        self.assertEqual(tail[:4], ["python3", "-m", "pytest", ".claude/hooks"])
        self.assertEqual(called["station_root"], "/srv/station-root")

    def test_a_red_suite_on_boat_blocks_the_push_and_names_the_failure(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        boat, _ = _fake_boat(
            1, "FAILED .claude/hooks/test_synthetic.py::test_x - boom\n1 failed, 2 passed in 0.1s\n"
        )
        rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 2, err)
        self.assertIn("1 failed", err)
        self.assertIn("test_synthetic.py", err)

    def test_boat_could_not_judge_blocks_and_never_falls_back_to_the_host(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        boat, _ = _fake_boat(3, "could-not-judge: sandbox refused\n")
        real_run = subprocess.run
        host_pytest = []

        def spy(argv, *a, **kw):
            if isinstance(argv, (list, tuple)) and "pytest" in argv and argv[0] != boat:
                host_pytest.append(argv)
            return real_run(argv, *a, **kw)

        with mock.patch.object(module.subprocess, "run", side_effect=spy):
            rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 2, err)
        self.assertIn("could-not-judge", err)
        self.assertEqual(host_pytest, [], "a Boat refusal fell back to a host run")

    def test_boat_exit_without_a_readable_summary_is_a_refusal_not_a_pass(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        boat, _ = _fake_boat(1, "something went wrong before pytest started\n")
        rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 2, err)
        self.assertIn("could-not-judge", err)


class TestBoatRunThatCannotFinishOrStart(unittest.TestCase):
    """The two refusals the PR names: a Boat run that outlives the cap, and a Boat
    command that cannot be executed. Each must block as could-not-judge and must never
    turn into a pass or into a pytest run on this host."""

    def _host_pytest_spy(self, module, boat):
        real_run = subprocess.run
        host_pytest = []

        def spy(argv, *a, **kw):
            if isinstance(argv, (list, tuple)) and "pytest" in argv and argv[0] != boat:
                host_pytest.append(list(argv))
            return real_run(argv, *a, **kw)

        return spy, host_pytest

    def test_a_boat_run_past_the_cap_blocks_as_could_not_judge(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        d = _fresh_dir()
        boat = os.path.join(d, "boat-test-run")
        with open(boat, "w") as f:
            f.write("#!/usr/bin/env python3\nimport time\ntime.sleep(10)\nprint('1 passed in 9.9s')\n")
        os.chmod(boat, os.stat(boat).st_mode | stat.S_IEXEC)
        spy, host_pytest = self._host_pytest_spy(module, boat)
        with mock.patch.object(module, "BOAT_TIMEOUT_SECONDS", 1), \
             mock.patch.object(module.subprocess, "run", side_effect=spy):
            rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 2, "a Boat run past the cap was read as a pass: " + err)
        self.assertIn("could-not-judge", err)
        self.assertIn("did not finish", err)
        self.assertEqual(host_pytest, [], "a timed-out Boat run fell back to a host run")

    def test_an_unrunnable_boat_command_blocks_and_never_runs_pytest_on_the_host(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        d = _fresh_dir()
        boat = os.path.join(d, "boat-test-run")
        with open(boat, "w") as f:
            f.write("#!/usr/bin/env python3\nprint('1 passed in 0.01s')\n")
        os.chmod(boat, 0o644)  # present (so this is a fleet host) but not executable
        spy, host_pytest = self._host_pytest_spy(module, boat)
        with mock.patch.object(module.subprocess, "run", side_effect=spy):
            rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 2, "an unrunnable Boat command was read as a pass: " + err)
        self.assertIn("could-not-judge", err)
        self.assertIn("could not be run", err)
        self.assertEqual(host_pytest, [], "an unrunnable Boat command fell back to a host pytest run")


REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(HOOK), "..", ".."))
# A Boat run of the full hooks suite measured 144 s of suite time, about 165 s end to end.
SUITE_END_TO_END_SECONDS = 165
WINDOW_MARGIN_SECONDS = 30


def _wired_timeouts() -> list[tuple[str, int]]:
    """Every (settings file, timeout) that wires this hook, read from the live settings
    files of the repo: .claude/settings*.json and plugin/templates/settings*.json.
    The qa/ tree holds a frozen snapshot with its own copy of the hook and is not live
    wiring. A wiring entry carrying no integer timeout is an error, never skipped."""
    found = []
    candidates = []
    for sub in (".claude", os.path.join("plugin", "templates")):
        d = os.path.join(REPO_ROOT, sub)
        if os.path.isdir(d):
            candidates += [os.path.join(d, n) for n in sorted(os.listdir(d))
                           if n.startswith("settings") and n.endswith(".json")]
    for path in candidates:
        data = json.load(open(path))
        stack = [data]
        while stack:
            node = stack.pop()
            if isinstance(node, dict):
                cmd = node.get("command")
                if isinstance(cmd, str) and "enforce-hooks-suite-green-before-push.py" in cmd:
                    t = node.get("timeout")
                    if not isinstance(t, int):
                        raise AssertionError(f"{path}: wiring entry has no integer timeout: {node}")
                    found.append((os.path.relpath(path, REPO_ROOT), t))
                stack.extend(node.values())
            elif isinstance(node, list):
                stack.extend(node)
    return found


class TestBoatWindowOutlastsTheSuite(unittest.TestCase):

    def test_the_boat_window_exceeds_the_measured_suite_run_with_margin(self):
        module = _load_hook_module()
        self.assertGreaterEqual(module.BOAT_TIMEOUT_SECONDS, 480,
                                "the Boat window must outlast the suite end to end with a wide margin")
        self.assertGreater(module.BOAT_TIMEOUT_SECONDS, SUITE_END_TO_END_SECONDS)

    def test_the_wiring_timeout_stays_above_the_boat_window_by_the_margin(self):
        module = _load_hook_module()
        wired = _wired_timeouts()
        self.assertTrue(wired, "no settings file wires enforce-hooks-suite-green-before-push.py")
        for path, timeout in wired:
            self.assertGreaterEqual(
                timeout - module.BOAT_TIMEOUT_SECONDS, WINDOW_MARGIN_SECONDS,
                f"{path}: wiring timeout {timeout}s is not at least {WINDOW_MARGIN_SECONDS}s "
                f"above the Boat window {module.BOAT_TIMEOUT_SECONDS}s")

    def test_the_boat_call_is_given_the_window_constant_as_its_timeout(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        boat, _ = _fake_boat(0, "1 passed in 0.01s\nBOAT x exit=0\n")
        real_run = subprocess.run
        seen = []

        def spy(argv, *a, **kw):
            if isinstance(argv, (list, tuple)) and argv and argv[0] == boat:
                seen.append(kw.get("timeout"))
            return real_run(argv, *a, **kw)

        with mock.patch.object(module.subprocess, "run", side_effect=spy):
            rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 0, err)
        self.assertEqual(seen, [module.BOAT_TIMEOUT_SECONDS])

    def test_a_boat_run_of_200_seconds_is_judged_not_reported_as_a_timeout(self):
        module = _load_hook_module()
        repo = _init_temp_repo("def test_ok():\n    assert True\n")
        boat, _ = _fake_boat(0, "1 passed in 200.00s\nBOAT x exit=0\n")
        real_run = subprocess.run

        def slow(argv, *a, **kw):
            if isinstance(argv, (list, tuple)) and argv and argv[0] == boat:
                # Simulated wall time: a run lasting 200 s expires any window below 200 s.
                if kw.get("timeout") is not None and kw["timeout"] < 200:
                    raise subprocess.TimeoutExpired(argv, kw["timeout"])
            return real_run(argv, *a, **kw)

        with mock.patch.object(module.subprocess, "run", side_effect=slow):
            rc, err = _main_on_fleet_host(module, boat, repo)
        self.assertEqual(rc, 0, "a 200 s Boat run was reported as a timeout: " + err)


if __name__ == "__main__":
    unittest.main()
