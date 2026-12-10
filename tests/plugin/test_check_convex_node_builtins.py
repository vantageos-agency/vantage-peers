"""check-convex-node-builtins.mjs — a Convex entry point importing a Node
builtin without "use node" refuses the whole Convex deploy at bundle time.

The guard mirrors the Convex CLI bundler's `entryPoints()` rule for which
files under convex/ are entry points. These tests drive the real script
against scratch trees laid out the way it expects (scripts/ + convex/), never
against this repo's own convex/ directory.

MUST_BLOCK (1) / MUST_PASS (0) / MUST_REFUSE (2).

Each case carries an `origin:` comment naming the incident or measurement it comes
from. The cases marked task k178zzn2gef2xza19qmsapcs7h8efmk1 are the defects
reviewer Eta measured by an offline esbuild replay of the CLI isolate bundle
(convex 1.42.1, esbuild 0.27.0): C8 (non-entry helper), C4 (async_hooks), C9
(builtin named inside a string literal), plus the argument-parsing refusal.
"""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
GUARD = REPO_ROOT / "scripts" / "check-convex-node-builtins.mjs"

# A plain Convex module with no Node import, so a tree is never judged on an
# empty scan unless a test means it to be.
CLEAN_MODULE = 'import { query } from "./_generated/server";\nexport const ping = query({});\n'


def _make_workdir(tmp_path: Path) -> Path:
    root = tmp_path / "work"
    (root / "scripts").mkdir(parents=True)
    (root / "convex").mkdir()
    shutil.copy(GUARD, root / "scripts" / "check-convex-node-builtins.mjs")
    (root / "convex" / "ping.ts").write_text(CLEAN_MODULE, encoding="utf-8")
    return root


def _write(root: Path, rel: str, content: str) -> Path:
    path = root / "convex" / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def run(root: Path):
    return subprocess.run(
        ["node", str(root / "scripts" / "check-convex-node-builtins.mjs")],
        cwd=root,
        capture_output=True,
        text=True,
    )


def _detail(p) -> str:
    return f"stdout={p.stdout}\nstderr={p.stderr}"


# ─── MUST_BLOCK ──────────────────────────────────────────────────────────────


# origin: main 969fcfc — an AST scanner under convex/__tests__/lib/ imported node:fs, was bundled as an entry point and refused a prod deploy.
def test_must_block_single_dot_file_importing_node_fs(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "__tests__/lib/scanner.ts",
        '// helper\nimport { readFileSync } from "node:fs";\nexport const f = readFileSync;\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/__tests__/lib/scanner.ts:2 imports Node builtin "node:fs"' in p.stdout


# origin: bundler refuses the bare specifier exactly as the node: form; guard header, BUILTINS set from node:module.
def test_must_block_bare_fs(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "reader.ts", 'import * as fs from "fs";\nexport const r = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/reader.ts:1 imports Node builtin "fs"' in p.stdout


# origin: .js entry using require(); the guard flags require() as well as import (header: no line-leading import/export filter).
def test_must_block_require_path(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "joiner.js", 'const path = require("path");\nmodule.exports = path;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/joiner.js:1 imports Node builtin "path"' in p.stdout


# origin: the five IMPORT_PATTERNS of the guard — export-from and import() forms.
def test_must_block_dynamic_import_and_export_from(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "mixed.ts",
        'export { join } from "node:path";\n'
        'export const load = () => import("node:crypto");\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/mixed.ts:1 imports Node builtin "node:path"' in p.stdout
    assert 'convex/mixed.ts:2 imports Node builtin "node:crypto"' in p.stdout


# origin: hasUseNodeDirective() in the CLI bundler — the string must be in the program prologue, not merely present.
def test_must_block_use_node_that_is_not_a_directive(tmp_path):
    """The string present but not in the prologue is not the directive."""
    root = _make_workdir(tmp_path)
    _write(
        root,
        "late.ts",
        'import { createHash } from "node:crypto";\n"use node";\nexport const h = createHash;\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert "convex/late.ts:1" in p.stdout


# ─── MUST_PASS ───────────────────────────────────────────────────────────────


# origin: 969fcfc fix — the same file with a top-level "use node" bundles for the Node runtime and deploys.
def test_must_pass_same_file_with_use_node(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "__tests__/lib/scanner.ts",
        '"use node";\n// helper\nimport { readFileSync } from "node:fs";\nexport const f = readFileSync;\n',
    )
    p = run(root)
    assert p.returncode == 0, _detail(p)
    assert "Scanned 2 Convex entry-point file(s)" in p.stdout


# origin: hasUseNodeDirective() accepts a directive after comments and with single quotes / no semicolon.
def test_must_pass_use_node_after_leading_comment(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "action.ts",
        "/** header */\n// more\n'use node'\nimport { randomUUID } from \"node:crypto\";\nexport const u = randomUUID;\n",
    )
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: entryPoints() skips basenames with more than one dot, so *.test.ts is never bundled.
def test_must_pass_test_file_importing_node_fs(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "__tests__/thing.test.ts", 'import { readFileSync } from "node:fs";\nreadFileSync;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)
    assert "Scanned 1 Convex entry-point file(s)" in p.stdout


# origin: entryPoints() skips the top-level _generated/ directory. The fixture's ping.ts no
# longer imports ./_generated/server: since the guard follows imports (task
# k178zzn2gef2xza19qmsapcs7h8efmk1) an entry importing a generated file that names a
# builtin IS a bundle the CLI refuses, pinned by the next case.
def test_must_pass_generated_content(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "ping.ts", "export const ping = 1;\n")
    _write(root, "_generated/server.js", 'import fs from "node:fs";\nexport default fs;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)
    assert "Scanned 1 Convex entry-point file(s)" in p.stdout


# origin: Eta C8 generalised — _generated/ is not an ENTRY, but an entry that imports a file
# there pulls it into the isolate bundle, so the helper walk must reach it.
def test_c8_must_block_generated_file_reached_by_import(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "_generated/server.js", 'import fs from "node:fs";\nexport default fs;\n')
    p = run(root)  # ping.ts imports ./_generated/server
    assert p.returncode == 1, _detail(p)
    assert 'convex/_generated/server.js:1 imports Node builtin "node:fs"' in p.stdout


# origin: real tree measurement — convex/_generated/dataModel.d.ts is imported as
# "./_generated/dataModel" by tasks.ts and others; it is a declaration file (erased), so it
# must resolve without a NOTE and without being scanned.
def test_c8_declaration_file_import_resolves_silently(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "ping.ts", "export const ping = 1;\n")  # the fixture's own import has no target here
    _write(root, "_generated/dataModel.d.ts", 'import fs from "node:fs";\nexport type D = typeof fs;\n')
    _write(root, "user.ts", 'import { D } from "./_generated/dataModel";\nexport type U = D;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)
    assert "NOTE" not in p.stdout


# origin: comments and type-only imports are erased before bundling.
def test_must_pass_builtin_named_only_in_comment_or_type_import(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "typed.ts",
        '// import { readFileSync } from "node:fs";\n'
        'import type { Stats } from "node:fs";\n'
        "export type S = Stats;\n",
    )
    p = run(root)
    assert p.returncode == 0, _detail(p)


# ─── MUST_REFUSE ─────────────────────────────────────────────────────────────


# origin: three-outcome contract shared with check-tool-counts.mjs — a failure to read is never a pass.
def test_must_refuse_missing_convex_dir(tmp_path):
    root = _make_workdir(tmp_path)
    shutil.rmtree(root / "convex")
    p = run(root)
    assert p.returncode == 2, _detail(p)
    assert "REFUSING TO JUDGE" in p.stderr
    assert "convex directory not readable" in p.stderr


# origin: an empty scan never passes (same contract).
def test_must_refuse_empty_convex_dir(tmp_path):
    root = _make_workdir(tmp_path)
    (root / "convex" / "ping.ts").unlink()
    p = run(root)
    assert p.returncode == 2, _detail(p)
    assert "Scanned 0 Convex entry-point file(s)" in p.stdout
    assert "zero Convex entry points found" in p.stderr


# origin: schema.ts and multi-dot files are not entry points, so the scan is empty.
def test_must_refuse_convex_dir_with_only_non_entry_files(tmp_path):
    root = _make_workdir(tmp_path)
    (root / "convex" / "ping.ts").unlink()
    _write(root, "schema.ts", 'import { defineSchema } from "convex/server";\n')
    _write(root, "a.test.ts", 'import fs from "node:fs";\n')
    p = run(root)
    assert p.returncode == 2, _detail(p)
    assert "zero Convex entry points found" in p.stderr


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads files regardless of mode bits")
# origin: an unreadable entry point is a refusal to judge, not a skip.
def test_must_refuse_unreadable_entry_point(tmp_path):
    root = _make_workdir(tmp_path)
    locked = _write(root, "locked.ts", 'import fs from "node:fs";\n')
    locked.chmod(0)
    try:
        p = run(root)
    finally:
        locked.chmod(0o644)
    assert p.returncode == 2, _detail(p)
    assert "cannot read entry point" in p.stderr
    assert "locked.ts" in p.stderr


# ─── Eta measurement, task k178zzn2gef2xza19qmsapcs7h8efmk1 ───────────────────
# (a) C8 — a non-entry helper importing a builtin, imported by an entry point.


# origin: Eta C8 — convex/zzEtaHelper.helper.ts imports node:fs and is imported by an
# entry file; the real isolate bundle was RED while the guard returned rc 0.
def test_c8_must_block_non_entry_helper_imported_by_entry(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "zzEtaHelper.helper.ts", 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n')
    _write(root, "usesHelper.ts", 'import { r } from "./zzEtaHelper.helper";\nexport const x = r;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/zzEtaHelper.helper.ts:1 imports Node builtin "node:fs"' in p.stdout
    assert "convex/usesHelper.ts" in p.stdout  # the importer is named


# origin: main 969fcfc shape — the test-support file under convex/__tests__/lib/ reached
# by import from an entry rather than being an entry itself (multi-dot name).
def test_969fcfc_shape_must_block_multi_dot_lib_file_reached_by_import(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "__tests__/lib/scan.util.ts", "// scanner\nimport { join } from 'node:path';\nexport const j = join;\n")
    _write(root, "feature.ts", 'import { j } from "./__tests__/lib/scan.util";\nexport const x = j;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/__tests__/lib/scan.util.ts:2 imports Node builtin "node:path"' in p.stdout


# origin: Eta C8 generalised — the bundler follows imports transitively, so must the guard.
def test_c8_must_block_transitive_chain_through_parent_dir(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "a/entry.ts", 'import { m } from "./mid.helper";\nexport const e = m;\n')
    _write(root, "a/mid.helper.ts", 'export { b } from "../lib/deep.helper";\nexport const m = 1;\n')
    _write(root, "lib/deep.helper.ts", 'export const b = require("crypto");\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/lib/deep.helper.ts:1 imports Node builtin "crypto"' in p.stdout


# origin: esbuild resolution order the follower must mirror — directory index file. The
# directory name holds a space so index.ts is NOT itself an entry point (entryPoints() skips
# relative paths containing a space); only the import can reach it.
def test_c8_must_block_helper_resolved_through_directory_index(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "my lib/index.ts", 'import fs from "node:fs";\nexport default fs;\n')
    _write(root, "user.ts", 'import fs from "./my lib";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/my lib/index.ts:1 imports Node builtin "node:fs"' in p.stdout


# origin: esbuild resolution order — a ./x.js specifier is satisfied by ./x.ts (TS ESM style).
def test_c8_must_block_helper_imported_with_js_extension_for_ts_file(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "h.helper.ts", 'import fs from "fs";\nexport default fs;\n')
    _write(root, "user.ts", 'import fs from "./h.helper.js";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/h.helper.ts:1 imports Node builtin "fs"' in p.stdout


# origin: Eta C8 — dynamic import() and require() of a relative helper are bundled too.
def test_c8_must_block_helper_reached_by_dynamic_import(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "dyn.helper.ts", 'import fs from "node:fs";\nexport default fs;\n')
    _write(root, "user.ts", 'export const load = () => import("./dyn.helper");\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert "convex/dyn.helper.ts:1" in p.stdout


# origin: guard design — a helper shared by two entries is reported once, and an import
# cycle terminates (a visited set), both pinned so the follower cannot loop or spam.
def test_c8_cycle_terminates_and_shared_helper_reported_once(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "a.helper.ts", 'import "./b.helper";\nimport fs from "node:fs";\nexport default fs;\n')
    _write(root, "b.helper.ts", 'import "./a.helper";\nexport const b = 1;\n')
    _write(root, "e1.ts", 'import "./a.helper";\n')
    _write(root, "e2.ts", 'import "./a.helper";\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert p.stdout.count("convex/a.helper.ts:2 imports Node builtin") == 1, _detail(p)


# origin: Eta C8 brief — a "use node" entry is not isolate-bundled, so its imports are not followed.
def test_c8_must_pass_use_node_entry_importing_node_helper(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "node.helper.ts", 'import fs from "node:fs";\nexport default fs;\n')
    _write(root, "action.ts", '"use node";\nimport fs from "./node.helper";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta REVISE #1899 F5 (review task k17cfkzmr3xgm3wj5bs3sswxqh8kvz6h) — replaces the
# earlier "walk stops at a use-node helper" case, which pinned the wrong behaviour. The
# directive routes ENTRY points to the node bundle only; a file reached by import from an
# isolate entry is bundled into the isolate whatever its directive. Offline replay of the
# convex 1.42.1 bundle: RED, `zzF5.helper.ts:2 Could not resolve "node:fs"`; guard was rc 0.
def test_f5_must_block_use_node_helper_imported_by_isolate_entry(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "zzF5.helper.ts", '"use node";\nimport fs from "node:fs";\nexport default fs;\n')
    _write(root, "zzF5entry.ts", 'import fs from "./zzF5.helper";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/zzF5.helper.ts:2 imports Node builtin "node:fs"' in p.stdout
    assert "imported by convex/zzF5entry.ts" in p.stdout


# origin: Eta REVISE #1899 F5 — the walk continues THROUGH a use-node helper: a builtin one
# hop further is just as bundled into the isolate.
def test_f5_must_block_builtin_behind_use_node_helper(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "mid.helper.ts", '"use node";\nexport { f } from "./leaf.helper";\n')
    _write(root, "leaf.helper.ts", 'import { join } from "node:path";\nexport const f = join;\n')
    _write(root, "user.ts", 'import { f } from "./mid.helper";\nexport const x = f;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/leaf.helper.ts:1 imports Node builtin "node:path"' in p.stdout


# origin: Eta REVISE #1899 F5b — a helper carrying only the "use node" directive and no
# builtin import is harmless in the isolate bundle: no false positive from the fix.
def test_f5b_must_pass_use_node_helper_without_builtin_import(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "plain.helper.ts", '"use node";\nexport const v = 1;\n')
    _write(root, "user.ts", 'import { v } from "./plain.helper";\nexport const x = v;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta C8 brief — the walk stops at node_modules (a bare specifier is never followed).
def test_c8_must_pass_bare_package_specifier_not_followed(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "node_modules/pkg/index.js", 'import fs from "node:fs";\nexport default fs;\n')
    _write(root, "user.ts", 'import pkg from "pkg";\nexport const x = pkg;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta C8 — a relative import that resolves to nothing is the bundler's own error,
# not this guard's class; the guard must not crash or refuse on it.
def test_c8_unresolvable_relative_import_does_not_crash(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "user.ts", 'import { x } from "./does-not-exist";\nexport const y = x;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# (b) C4 and C9

# origin: Eta C4 — `import { AsyncLocalStorage } from "node:async_hooks"`: the CLI bundler
# shims async_hooks (debugBundle.js, filter /^(node:)?async_hooks$/); bundle GREEN, guard rc 1.
@pytest.mark.parametrize("spec", ["node:async_hooks", "async_hooks"])
def test_c4_must_pass_async_hooks_is_shimmed_by_the_bundler(tmp_path, spec):
    root = _make_workdir(tmp_path)
    _write(root, "als.ts", f'import {{ AsyncLocalStorage }} from "{spec}";\nexport const a = new AsyncLocalStorage();\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta C4 boundary — the shim covers async_hooks only; another builtin in the same
# file is still flagged (the exemption is not a blanket for the file).
def test_c4_must_block_other_builtin_next_to_async_hooks(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "als.ts",
        'import { AsyncLocalStorage } from "node:async_hooks";\nimport fs from "node:fs";\nexport const a = [AsyncLocalStorage, fs];\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/als.ts:2 imports Node builtin "node:fs"' in p.stdout
    assert "async_hooks\" without" not in p.stdout


# origin: Eta C9 — `export const s = "import x from 'node:fs'"`: bundler GREEN, guard rc 1.
@pytest.mark.parametrize(
    "body",
    [
        "export const s = \"import x from 'node:fs'\";\n",
        "export const s = 'import x from \"node:fs\"';\n",
        "export const s = `import x from 'node:fs'`;\n",
        "export const s = `a ${1 + 1} import x from 'node:fs'`;\n",
        "export const s = \"say \\\" then import x from 'node:fs'\";\n",
        "export const s = \"const m = require('fs')\";\n",
        "/* import x from 'node:fs' */ export const s = 1;\n",
    ],
)
def test_c9_must_pass_builtin_named_inside_string_template_or_comment(tmp_path, body):
    root = _make_workdir(tmp_path)
    _write(root, "strs.ts", body)
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta C9 boundary — masking strings must not hide a real import: a code import after
# a multi-line template literal is still flagged, on the right line.
def test_c9_must_block_real_import_after_multiline_template_keeps_line(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "after.ts",
        'export const doc = `line one\nimport fake from "node:path"\nline three`;\nimport fs from "node:fs";\nexport const f = fs;\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/after.ts:4 imports Node builtin "node:fs"' in p.stdout
    assert "after.ts:2" not in p.stdout


# origin: Eta C9 boundary — a real import() inside a template substitution is code, not string.
def test_c9_must_block_import_inside_template_substitution(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "sub.ts", 'export const s = `x ${await import("node:fs")} y`;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/sub.ts:1 imports Node builtin "node:fs"' in p.stdout


# origin: Eta C9 boundary — a regex literal holding a quote must not open a string that
# swallows the real import after it (a false green is the worse failure).
def test_c9_must_block_real_import_after_regex_literal_with_quote(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "rx.ts",
        'export const re = /["\']/;\nimport fs from "node:fs";\nexport const f = fs;\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/rx.ts:2 imports Node builtin "node:fs"' in p.stdout


# origin: Eta C9 boundary — an unterminated quote (JSX text such as don't) ends at the line
# break, so it cannot swallow the rest of the file.
def test_c9_must_block_real_import_after_apostrophe_in_jsx_text(tmp_path):
    root = _make_workdir(tmp_path)
    _write(
        root,
        "jsx.tsx",
        'export const A = () => <p>don\'t</p>;\nimport fs from "node:fs";\nexport const f = fs;\n',
    )
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/jsx.tsx:2 imports Node builtin "node:fs"' in p.stdout


# (c) argument parsing


def run_args(root: Path, *args: str):
    return subprocess.run(
        ["node", str(root / "scripts" / "check-convex-node-builtins.mjs"), *args],
        cwd=root,
        capture_output=True,
        text=True,
    )


# origin: Eta (c) — `--convex-dir <path>` (space form) silently scanned the repo's own
# convex/ and exited 0, a green check on a tree nobody asked about.
def test_args_must_refuse_space_form_of_convex_dir(tmp_path):
    root = _make_workdir(tmp_path)
    other = tmp_path / "other"
    (other).mkdir()
    (other / "x.ts").write_text('import fs from "node:fs";\n', encoding="utf-8")
    p = run_args(root, "--convex-dir", str(other))
    assert p.returncode == 2, _detail(p)
    assert "--convex-dir" in p.stderr
    assert "Scanned" not in p.stdout


# origin: Eta (c) — any unknown argument is refused by name rather than ignored.
def test_args_must_refuse_unknown_argument(tmp_path):
    root = _make_workdir(tmp_path)
    p = run_args(root, "--bogus-flag")
    assert p.returncode == 2, _detail(p)
    assert "--bogus-flag" in p.stderr


# origin: Eta (c) — an empty `--convex-dir=` fell back to the repo's own convex/; refused.
def test_args_must_refuse_empty_convex_dir_value(tmp_path):
    root = _make_workdir(tmp_path)
    p = run_args(root, "--convex-dir=")
    assert p.returncode == 2, _detail(p)
    assert "--convex-dir" in p.stderr


# origin: Eta (c) — the `=` form keeps working and scans the tree it names.
def test_args_equals_form_scans_the_named_tree(tmp_path):
    root = _make_workdir(tmp_path)
    other = tmp_path / "other"
    other.mkdir()
    (other / "x.ts").write_text('import fs from "node:fs";\nexport default fs;\n', encoding="utf-8")
    p = run_args(root, f"--convex-dir={other}")
    assert p.returncode == 1, _detail(p)
    assert ":1 imports Node builtin \"node:fs\"" in p.stdout


# ─── Eta REVISE #1899 F11/F11b (review task k17cfkzmr3xgm3wj5bs3sswxqh8kvz6h) ──


# origin: Eta REVISE #1899 F11 — isolate entry zzF11.ts imports ./zzF11node, a single-dot
# "use node" ENTRY that imports node:fs: bundler RED at zzF11node.ts:2, guard rc 0. The
# directive exempts a file only as an entry, never when an isolate file reaches it (same
# class as F5); the entry set must not shadow the walk.
def test_f11_must_block_use_node_entry_imported_by_isolate_entry(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "zzF11node.ts", '"use node";\nimport fs from "node:fs";\nexport default fs;\n')
    _write(root, "zzF11.ts", 'import fs from "./zzF11node";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/zzF11node.ts:2 imports Node builtin "node:fs"' in p.stdout
    assert "imported by convex/zzF11.ts" in p.stdout


# origin: Eta REVISE #1899 F11 — order independence: the same tree with the entries named so
# the "use node" entry sorts BEFORE its isolate importer.
def test_f11_must_block_regardless_of_entry_order(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "aaNode.ts", '"use node";\nimport fs from "node:fs";\nexport default fs;\n')
    _write(root, "zzIso.ts", 'import fs from "./aaNode";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert 'convex/aaNode.ts:2 imports Node builtin "node:fs"' in p.stdout


# origin: Eta REVISE #1899 F11 — a "use node" entry nobody in the isolate imports is still
# exempt (it is routed to the node bundle): the fix must not flag it on its own.
def test_f11_must_pass_use_node_entry_not_imported_by_isolate(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "node.ts", '"use node";\nimport fs from "node:fs";\nexport default fs;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta REVISE #1899 F11b — a directive-only "use node" entry (no builtin) imported by
# an isolate entry is harmless: no false positive from the fix.
def test_f11b_must_pass_directive_only_use_node_entry_imported_by_isolate(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "plainNode.ts", '"use node";\nexport const v = 1;\n')
    _write(root, "iso.ts", 'import { v } from "./plainNode";\nexport const x = v;\n')
    p = run(root)
    assert p.returncode == 0, _detail(p)


# origin: Eta REVISE #1899 F11 — an isolate entry imported by another isolate entry is
# reported once, not twice (it is scanned as an entry, never re-queued).
def test_f11_isolate_entry_imported_by_isolate_entry_reported_once(tmp_path):
    root = _make_workdir(tmp_path)
    _write(root, "bad.ts", 'import fs from "node:fs";\nexport default fs;\n')
    _write(root, "user.ts", 'import fs from "./bad";\nexport const x = fs;\n')
    p = run(root)
    assert p.returncode == 1, _detail(p)
    assert p.stdout.count("convex/bad.ts:1 imports Node builtin") == 1, _detail(p)
