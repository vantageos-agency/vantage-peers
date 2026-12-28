"""An HTTP error from GitHub or the npm registry is "cannot verify", never a traceback.

The hook is loaded in process and `urlopen` is replaced: no network is reached.
"""

import importlib.util
import io
import json
import sys
import urllib.error
from pathlib import Path

import pytest

HOOK = Path(__file__).resolve().parents[2] / "artifacts" / "enforce-fresh-state-in-messages.py"

PR_CLAIM = "evidence: PR #12 (acme/widgets) -> OPEN\n"
NPM_CLAIM = "evidence: @acme/widgets@latest -> 1.0.0\n"


def load_hook():
    spec = importlib.util.spec_from_file_location("fresh_state_hook", HOOK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(monkeypatch, content, answer):
    """`answer(url)` returns the JSON body, or an int for that HTTP status."""
    hook = load_hook()

    def urlopen(req, timeout=None):
        got = answer(req.full_url)
        if isinstance(got, int):
            raise urllib.error.HTTPError(req.full_url, got, "stubbed", {}, None)
        return io.BytesIO(json.dumps(got).encode())

    monkeypatch.setattr(hook.urllib.request, "urlopen", urlopen)
    payload = json.dumps({"tool_input": {"content": content}})
    monkeypatch.setattr(sys, "stdin", io.StringIO(payload))
    try:
        return hook.main()
    except SystemExit as exc:
        return exc.code


@pytest.mark.parametrize("status", [403, 429, 500, 503])
@pytest.mark.parametrize(
    "content,source",
    [(PR_CLAIM, "GitHub"), (NPM_CLAIM, "npm registry")],
    ids=["github", "npm"],
)
def test_http_error_cannot_verify_and_allows(monkeypatch, capsys, content, source, status):
    assert run(monkeypatch, content, lambda url: status) == 0
    err = capsys.readouterr().err
    assert source in err
    assert "cannot verify, allowing" in err
    assert f"HTTP {status}" in err


@pytest.mark.parametrize("content", [PR_CLAIM, NPM_CLAIM], ids=["github", "npm"])
def test_404_is_still_not_found(monkeypatch, capsys, content):
    assert run(monkeypatch, content, lambda url: 404) == 0
    assert "not found" in capsys.readouterr().err


@pytest.mark.parametrize(
    "content,body,typed,live",
    [
        (PR_CLAIM, {"state": "closed", "merged": True}, "OPEN", "MERGED"),
        (NPM_CLAIM, {"dist-tags": {"latest": "2.0.0"}}, "1.0.0", "2.0.0"),
    ],
    ids=["github", "npm"],
)
def test_contradicted_claim_still_blocks(monkeypatch, capsys, content, body, typed, live):
    assert run(monkeypatch, content, lambda url: body) == 2
    err = capsys.readouterr().err
    assert typed in err and live in err


def test_a_refused_lookup_does_not_hide_a_later_contradiction(monkeypatch, capsys):
    def answer(url):
        return 403 if "github" in url else {"dist-tags": {"latest": "2.0.0"}}

    content = PR_CLAIM + "  @acme/widgets@latest -> 1.0.0\n"
    assert run(monkeypatch, content, answer) == 2
    assert "2.0.0" in capsys.readouterr().err
