"""Drive the public examples using upstream clients, with no AgentGate client-side helpers."""
import json
import runpy
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
gateway = runpy.run_path(str(HERE / "gateway-conformance.py"))
languages = sys.argv[1:] or gateway["PROGRAMS"]
node = shutil.which("node")
if not node:
    raise RuntimeError("Node is needed to run the independent JavaScript client tests")
for language in languages:
    with gateway["serve"](language) as app:
        result = subprocess.run([node, str(HERE / "client-interop.mjs")], timeout=75, encoding="utf-8",
                                input=json.dumps({"port": app.port, "key": app.secret}), capture_output=True)
        print(language, result.stdout.replace(app.secret, "[redacted]"), flush=True)
        if result.returncode:
            print(result.stderr.replace(app.secret, "[redacted]"), file=sys.stderr)
            raise SystemExit(result.returncode)
