"""Run a hook with `urllib.request.urlopen` answered from a fixture: no network.

Usage: python3 fake_http.py <hook.py>, with FAKE_HTTP = JSON {url: answer}. An answer is
  {"json": <body>}    served with status 200
  {"status": <code>}  raised as HTTPError
  {"down": <reason>}  raised as URLError (the service cannot be reached)
A URL the fixture does not name ends the run with exit 97, naming it: a hook that reads
something the test did not foresee is never answered, and never reaches the network.
"""

import io
import json
import os
import runpy
import sys
import urllib.error
import urllib.request

ANSWERS = json.loads(os.environ["FAKE_HTTP"])


def fake_urlopen(req, *_args, **_kwargs):
    url = req if isinstance(req, str) else req.full_url
    if url not in ANSWERS:
        sys.stderr.write(f"fake_http: no answer for {url}\n")
        sys.stderr.flush()
        os._exit(97)
    answer = ANSWERS[url]
    if "down" in answer:
        raise urllib.error.URLError(answer["down"])
    if "status" in answer:
        raise urllib.error.HTTPError(url, answer["status"], "refused", {}, None)
    return io.BytesIO(json.dumps(answer["json"]).encode())


urllib.request.urlopen = fake_urlopen
runpy.run_path(sys.argv[1], run_name="__main__")
