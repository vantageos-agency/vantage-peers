#!/usr/bin/env python3
"""
Environment spellings of "another repository" at the git commit/push gates
(task k172yn8sxbphcj91g073a9y03s8f5s39).

Subjects:
  enforce-mcp-tool-coverage-schema-mirror.py
  enforce-rag-namespace-deny-test.py
  enforce-hooks-suite-green-before-push.py
  _lib/git_repo_redirect.py

Every fixture is a THROWAWAY repository (real `git init`, real
`git worktree add`); no payload `cwd` ever points at the real checkout.

Poles:
  REFUSED  - GIT_DIR=, GIT_WORK_TREE+GIT_DIR on a foreign repo, env GIT_DIR=,
             export GIT_DIR=; each on a genuinely violating foreign tree while
             the cwd repo is clean (a judged cwd would be exit 0), and the
             refusal names the spelling.
  JUDGED   - the one legal pair GIT_DIR=<wt>/.git GIT_WORK_TREE=<wt>, where
             <wt> is a worktree of the session repo: the worktree is judged
             (RED on a violation, naming it; GREEN on a conforming index).
  NOT A REDIRECT - a commit message that mentions GIT_DIR= is judged normally.
"""
import itertools
import json
import os
import subprocess
import sys
import tempfile
import unittest

HOOKS = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SCHEMA_HOOK = os.path.join(HOOKS, "enforce-mcp-tool-coverage-schema-mirror.py")
RAG_HOOK = os.path.join(HOOKS, "enforce-rag-namespace-deny-test.py")
PUSH_HOOK = os.path.join(HOOKS, "enforce-hooks-suite-green-before-push.py")

sys.path.insert(0, HOOKS)
from _lib.git_repo_redirect import find_env_redirect  # noqa: E402

_TMP_ROOT = tempfile.TemporaryDirectory(prefix="hooks-test-envredirect-")
_counter = itertools.count()


def _git(*args, cwd):
    env = {k: v for k, v in os.environ.items()
           if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR")}
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=env)


def _repo() -> str:
    path = os.path.join(_TMP_ROOT.name, str(next(_counter)))
    os.makedirs(os.path.join(path, "convex"))
    os.makedirs(os.path.join(path, "mcp-server", "src", "tools"))
    _git("init", "-q", "-b", "main", cwd=path)
    _git("config", "user.email", "t@t.t", cwd=path)
    _git("config", "user.name", "t", cwd=path)
    for rel in ("convex/schema.ts", "convex/auth.ts", "mcp-server/src/tools/index.ts"):
        with open(os.path.join(path, rel), "w") as f:
            f.write("// seed\n")
    _git("add", "-A", cwd=path)
    _git("commit", "-q", "-m", "seed", cwd=path)
    return path


def _stage(repo: str, rel: str, body: str = "// change\n") -> None:
    full = os.path.join(repo, rel)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "a") as f:
        f.write(body)
    _git("add", rel, cwd=repo)


def _run(hook: str, command: str, cwd: str) -> tuple[int, str]:
    payload = {"tool_name": "Bash", "tool_input": {"command": command}, "cwd": cwd}
    r = subprocess.run([sys.executable, hook], input=json.dumps(payload),
                       capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


class TestRefusedSpellings(unittest.TestCase):
    """Clean session repo as cwd; a violating foreign repo named via env."""

    def setUp(self):
        self.session = _repo()
        self.other_schema = _repo()
        _stage(self.other_schema, "convex/schema.ts")
        self.other_rag = _repo()
        _stage(self.other_rag, "convex/auth.ts")

    def _spellings(self, other):
        return {
            "GIT_DIR": f"GIT_DIR={other}/.git git commit -m x",
            "pair-on-foreign-repo": f"GIT_WORK_TREE={other} GIT_DIR={other}/.git git commit -m x",
            "env": f"env GIT_DIR={other}/.git git commit -m x",
            "export": f"export GIT_DIR={other}/.git; git commit -m x",
        }

    def test_cwd_alone_is_clean_so_a_silent_pass_would_be_visible(self):
        self.assertEqual(_run(SCHEMA_HOOK, "git commit -m x", self.session)[0], 0)
        self.assertEqual(_run(RAG_HOOK, "git commit -m x", self.session)[0], 0)
        self.assertEqual(_run(SCHEMA_HOOK, "git commit -m x", self.other_schema)[0], 2)
        self.assertEqual(_run(RAG_HOOK, "git commit -m x", self.other_rag)[0], 2)

    def test_schema_mirror_refuses_every_env_spelling_and_names_it(self):
        for name, cmd in self._spellings(self.other_schema).items():
            with self.subTest(name):
                code, out = _run(SCHEMA_HOOK, cmd, self.session)
                self.assertEqual(code, 2, out)
                self.assertIn("Spelling caught:", out)
                self.assertIn("GIT_DIR", out)

    def test_rag_refuses_every_env_spelling_and_names_it(self):
        for name, cmd in self._spellings(self.other_rag).items():
            with self.subTest(name):
                code, out = _run(RAG_HOOK, cmd, self.session)
                self.assertEqual(code, 2, out)
                self.assertIn("Spelling caught:", out)

    def test_foreign_pair_refusal_says_it_is_not_a_worktree_of_the_session(self):
        cmd = self._spellings(self.other_schema)["pair-on-foreign-repo"]
        code, out = _run(SCHEMA_HOOK, cmd, self.session)
        self.assertEqual(code, 2)
        self.assertIn("is not a worktree of the session repository", out)

    def test_push_refuses_env_spellings_and_names_them(self):
        for cmd in (f"GIT_DIR={self.other_schema}/.git git push origin main",
                    f"env GIT_DIR={self.other_schema}/.git git push origin main",
                    f"export GIT_DIR={self.other_schema}/.git; git push origin main"):
            with self.subTest(cmd):
                code, out = _run(PUSH_HOOK, cmd, self.session)
                self.assertEqual(code, 2, out)
                self.assertIn("Spelling caught:", out)

    def test_redirect_after_an_earlier_git_verb_in_the_chain_is_refused(self):
        # Eta REVISE #1902: find_env_redirect read only the FIRST git call carrying
        # the verb, so a redirected commit later in the chain passed unjudged.
        for hook, other in ((SCHEMA_HOOK, self.other_schema), (RAG_HOOK, self.other_rag)):
            for cmd in (f"git commit --allow-empty -m a && GIT_DIR={other}/.git git commit -m x",
                        f"git log --grep commit; GIT_DIR={other}/.git git commit -m x"):
                with self.subTest(hook=os.path.basename(hook), cmd=cmd):
                    code, out = _run(hook, cmd, self.session)
                    self.assertEqual(code, 2, out)
                    self.assertIn("Spelling caught:", out)

    def test_message_mentioning_git_dir_is_judged_normally(self):
        cmd = 'git commit -m "docs: explain GIT_DIR=/x and env GIT_WORK_TREE=/y"'
        self.assertEqual(_run(SCHEMA_HOOK, cmd, self.session)[0], 0)
        self.assertEqual(_run(RAG_HOOK, cmd, self.session)[0], 0)


class TestLegalWorktreePath(unittest.TestCase):
    """cwd = session repo; GIT_DIR/GIT_WORK_TREE = a real worktree of it."""

    def setUp(self):
        self.session = _repo()
        self.wt = os.path.join(_TMP_ROOT.name, f"wt-{next(_counter)}")
        _git("worktree", "add", "-q", "-b", f"b{next(_counter)}", self.wt, cwd=self.session)
        self.legal = f"GIT_DIR={self.wt}/.git GIT_WORK_TREE={self.wt}"

    def test_schema_mirror_judges_the_worktree_red_then_green(self):
        _stage(self.wt, "convex/schema.ts")
        code, out = _run(SCHEMA_HOOK, f"{self.legal} git commit -m x", self.session)
        self.assertEqual(code, 2, out)
        self.assertIn("RULE #24", out)
        self.assertIn(f"Repo judged: {os.path.realpath(self.wt)}", out)
        _stage(self.wt, "mcp-server/src/tools/new.ts")
        code, out = _run(SCHEMA_HOOK, f"env {self.legal} git commit -m x", self.session)
        self.assertEqual(code, 0, out)

    def test_rag_judges_the_worktree_red_then_green(self):
        _stage(self.wt, "convex/auth.ts")
        code, out = _run(RAG_HOOK, f"{self.legal} git commit -m x", self.session)
        self.assertEqual(code, 2, out)
        self.assertIn(f"Repo judged: {os.path.realpath(self.wt)}", out)
        _stage(self.wt, "convex/__tests__/deny.test.ts", 'it("AUTH_NAMESPACE_DENIED", () => {});\n')
        code, out = _run(RAG_HOOK, f"{self.legal} git commit -m x", self.session)
        self.assertEqual(code, 0, out)

    def test_mismatched_pair_is_refused(self):
        _stage(self.wt, "convex/schema.ts")
        _stage(self.wt, "mcp-server/src/tools/new.ts")  # conforming: refusal is about the pair
        cmd = f"GIT_DIR={self.wt}/.git GIT_WORK_TREE={self.session} git commit -m x"
        code, out = _run(SCHEMA_HOOK, cmd, self.session)
        self.assertEqual(code, 2, out)
        self.assertIn("the index judged would not be that tree's", out)

    def test_pair_plus_cd_is_refused(self):
        _stage(self.wt, "mcp-server/src/tools/new.ts")
        code, out = _run(SCHEMA_HOOK, f"cd {self.wt} && {self.legal} git commit -m x", self.session)
        self.assertEqual(code, 2, out)

    def test_pair_with_index_override_is_refused(self):
        _stage(self.wt, "mcp-server/src/tools/new.ts")
        cmd = f"{self.legal} GIT_INDEX_FILE=/tmp/other-index git commit -m x"
        code, out = _run(SCHEMA_HOOK, cmd, self.session)
        self.assertEqual(code, 2, out)
        self.assertIn("GIT_INDEX_FILE", out)


class TestClassifier(unittest.TestCase):
    def test_spellings(self):
        cases = {
            "git commit -m x": None,
            "GIT_AUTHOR_NAME=x git commit -m x": None,
            "GIT_DIR=/x git status; git commit -m x": None,
            "GIT_DIR=/o/.git git commit": False,
            "env -C /o git commit": False,
            "unset GIT_DIR; git commit": False,
            "export GIT_DIR=/o/.git\ngit commit": False,
            "GIT_WORK_TREE=$HOME GIT_DIR=/o/.git git commit": False,
            "GIT_WORK_TREE=/o GIT_DIR=/o/.git git commit": True,
            "env GIT_DIR=/o/.git GIT_WORK_TREE=/o git commit": True,
            "git commit -m a && GIT_DIR=/o/.git git commit -m x": False,
            "git log --grep commit; GIT_DIR=/o/.git git commit -m x": False,
            # two commits in one chain: the hook judges one repository, so the
            # legal pair is no longer the whole subject and is refused
            "git commit -m a && GIT_WORK_TREE=/o GIT_DIR=/o/.git git commit": False,
        }
        for cmd, expected in cases.items():
            with self.subTest(cmd):
                r = find_env_redirect(cmd, "commit")
                if expected is None:
                    self.assertIsNone(r)
                else:
                    self.assertIsNotNone(r)
                    self.assertEqual(r.candidate, expected)


if __name__ == "__main__":
    unittest.main()
