"""Load the packaged browser assets from each real gateway in a fresh browser profile."""
from contextlib import ExitStack
from pathlib import Path
import runpy
import subprocess
import sys

gateway = runpy.run_path(str(Path(__file__).with_name("gateway-conformance.py")))
root = gateway["ROOT"]
languages = sys.argv[1:] or list(gateway["PROGRAMS"])
with ExitStack() as stack:
    sites = []
    for language in languages:
        app = stack.enter_context(gateway["serve"](language))
        _, loader = app.request("/webmcp.mjs", media="text/javascript")
        assert loader.splitlines() == (root / "sdks/typescript/dist/webmcp.js").read_text(encoding="utf-8").splitlines(), language
        sites.append(language + "=" + app.base)
    subprocess.run(["node", "connect/browser-conformance.mjs", *sites], timeout=150, check=True, cwd=root)
