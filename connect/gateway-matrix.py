"""All five independently packaged readers against an actual loopback application."""
from pathlib import Path
import json
import runpy
from collections import Counter
import sys
import tempfile

HERE = Path(__file__).parent
apps = runpy.run_path(str(HERE / "gateway-conformance.py"))
Runner = runpy.run_path(str(HERE / "doctor-advanced.py"))["Runner"]


def projection(report):
    """Ignore request timing, operator strings, ordering and redacted target names."""
    handshake = report.get("handshake") or {}
    return {
        "checks": Counter((c["id"], c["status"], c.get("discoverySource")) for c in report["checks"]),
        "summary": report["summary"], "assessments": report["assessments"],
        "handshake": {k: handshake[k] for k in ("method", "protocolVersion", "session") if k in handshake},
    }


def compare(reference, actual, label):
    for key, expected in reference.items():
        received = actual[key]
        if key == "checks":
            assert expected == received, (label, "missing", expected - received, "unexpected", received - expected)
        else:
            assert expected == received, (label, key, expected, received)


def check(server):
    with apps["serve"](server) as app, tempfile.TemporaryDirectory() as folder:
        clients = {lang: Runner(lang, Path(folder)) for lang in apps["PROGRAMS"]}
        for name, flags in (
            ("front door", ["--front-door", "--domain-root"]),
            ("scoped", ["--expect-tools", "quote_cart,stock", "--header", "Authorization: Bearer " + app.secret]),
            ("disabled", ["--disable", "mcp"]),
        ):
            reference = None
            for language, client in clients.items():
                report = client.run(app.base, *flags)
                assert app.secret not in json.dumps(report)
                result = projection(report)
                if language == "typescript":
                    reference = result
                else:
                    compare(reference, result, (server, language, name))
                assert not report["summary"]["fail"]
                if name == "front door":
                    assert not report["summary"]["warn"], (server,language,report["summary"])
            print("PASS", server, name, "all five Doctors", reference["summary"])


if __name__ == "__main__":
    for name in sys.argv[1:] or apps["PROGRAMS"]:
        check(name)
