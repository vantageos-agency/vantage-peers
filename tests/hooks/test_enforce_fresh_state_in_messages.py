"""Bipolar probe for the Layer-2 fresh-state hook (artifacts/, not installed).

The hook re-reads a state TYPED in a message and refuses the send when the prose
contradicts reality. The danger is not that it misses something — Layer 1 (server-side
state tokens) is what actually closes the class. The danger is that it blocks something
LEGITIMATE, because a guard you must route around in order to tell the truth is a guard
that gets ripped out, and then it guards nothing.

So this probe has TWO poles, and the MUST_PASS pole is the one that matters here.

The first version of the hook scanned the WHOLE message body and blocked this:

    finding: at the time I gated it, PR #870 -> OPEN — that is what I cited, and it
             was true.

Exact. Lawful. Honest. Refused, because the PR had merged since. The sentence says
"at the time"; the guard heard only the current tree.

Worse, the hook's own docstring PROMISED that carve-out, on the theory that past-tense
prose says "was" and never "->". The theory was false: the arrow IS our proof syntax,
quoted in past-tense narration constantly, precisely because it is the form the proof
was produced in. A guard documenting an exemption it does not grant is a lying contract
inside the guard itself.

The fix is SCOPE, not grammar: only `evidence:` — where a live state is ASSERTED — is
scanned. `finding:` / `action:` / `next:` are where one NARRATES, and are never touched.

Caught by Eta on PR #1094. He proved the false positive before asking for the fix.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
HOOK = REPO_ROOT / "artifacts" / "enforce-fresh-state-in-messages.py"

REPO = "vantageos-agency/vantage-peers"


PR_1092 = f"https://api.github.com/repos/{REPO}/pulls/1092"
FAKE_HTTP = Path(__file__).resolve().parent / "fake_http.py"


def run_hook(content: str, answers: dict | None = None) -> subprocess.CompletedProcess:
    """Run the hook with GitHub answered from `answers` (url -> answer, see fake_http.py).

    No test here reaches the network: the anonymous GitHub limit (60 calls an hour per
    address) and two live reads that disagreed under load both turned this file red with
    nothing wrong in the code. A URL absent from `answers` ends the run with exit 97.
    """
    return subprocess.run(
        [sys.executable, str(FAKE_HTTP), str(HOOK)],
        input=json.dumps({"tool_input": {"content": content}}),
        capture_output=True,
        text=True,
        env={**os.environ, "FAKE_HTTP": json.dumps(answers or {})},
    )


def test_hook_artifact_exists():
    assert HOOK.is_file(), (
        f"{HOOK} is missing. A probe that cannot find its subject passes vacuously — "
        "which is the failure this whole suite exists to prevent."
    )


# ─── MUST_PASS ────────────────────────────────────────────────────────────────
# The pole that decides whether this guard survives contact with real reviewers.

MUST_PASS = [
    pytest.param(
        f"evidence:  ratio 788/788\n"
        f"finding:   at the time I gated it, PR #870 ({REPO}) -> OPEN — that is what I "
        f"cited, and it was true.\n",
        id="historical-citation-in-arrow-form (the exact case that used to break)",
    ),
    pytest.param(
        f"evidence:  npx vitest run -> 788/788 ; git rev-parse HEAD -> f972cd9\n"
        f"finding:   the mutation compiles, so the red is behavioural.\n",
        id="content-proofs-only (ratios, SHAs — these do not expire)",
    ),
    pytest.param(
        f"action:    ETA -> re-gate PR #1091 ({REPO}) when the branch settles.\n",
        id="arrow-in-action-field (routing, not a state assertion)",
    ),
    pytest.param(
        "finding:   we are making progress.\n",
        id="no-claim-at-all",
    ),
]


@pytest.mark.parametrize("content", MUST_PASS)
def test_must_pass_legitimate_messages_are_never_blocked(content):
    proc = run_hook(content)
    assert proc.returncode == 0, (
        "FALSE POSITIVE — the hook blocked a legitimate message:\n"
        f"{content}\nstderr: {proc.stderr}\n\n"
        "A reviewer who cannot quote his own evidence will route around this hook, "
        "and then it guards nothing at all."
    )


# ─── MUST_BLOCK ───────────────────────────────────────────────────────────────
# Without this pole, the fix above would be indistinguishable from deleting the guard.


LIVE_STATES = {
    "OPEN": {"state": "open", "merged": False},
    "MERGED": {"state": "closed", "merged": True},
    "CLOSED": {"state": "closed", "merged": False},
}


@pytest.mark.parametrize("live", LIVE_STATES)
@pytest.mark.parametrize("typed", LIVE_STATES)
def test_must_block_stale_live_state_asserted_in_evidence(typed, live):
    """A state ASSERTED as current, in the field reserved for assertions, is refused when it
    contradicts what GitHub answers, citing BOTH values, and allowed when it agrees.

    GitHub's answer is a fixture, so the claim is false (or true) by construction on every
    run, whatever the pull request has become since.
    """
    proc = run_hook(
        f"evidence:  PR #1092 ({REPO}) -> {typed}\n", {PR_1092: {"json": LIVE_STATES[live]}}
    )
    if typed == live:
        assert proc.returncode == 0, proc.stderr
        assert proc.stderr == ""
        return
    assert proc.returncode == 2, (
        f"MISSED: `-> {typed}` contradicts the live state ({live}) and was not refused.\n"
        f"stderr: {proc.stderr}"
    )
    assert f"typed:   {typed}\n" in proc.stderr and f"live:    {live}\n" in proc.stderr, (
        "The block must name BOTH values, the one typed and the one that is real.\n"
        f"stderr: {proc.stderr}"
    )


@pytest.mark.parametrize(
    "answer",
    [{"status": 403}, {"status": 429}, {"status": 500}, {"status": 404}, {"down": "no route"}],
    ids=["rate-limit", "too-many", "server-error", "not-found", "unreachable"],
)
def test_an_unreadable_state_is_said_never_taken_for_a_pass(answer):
    """GitHub refused, failed or did not answer: the hook lets the message go, as declared,
    and says that it could not verify. A silent exit 0 would read as a verified claim."""
    proc = run_hook(f"evidence:  PR #1092 ({REPO}) -> OPEN\n", {PR_1092: answer})
    assert proc.returncode == 0, proc.stderr
    assert "cannot verify" in proc.stderr
