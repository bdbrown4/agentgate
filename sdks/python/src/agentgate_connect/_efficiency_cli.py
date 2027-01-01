"""Read a bounded fixture without contacting a service or echoing its contents."""

import json
import re
import sys
from pathlib import Path

from .efficiency import LIMIT, analyze_tool_result

_USAGE = "efficiency <fixture.json|-> [--json] [--max-bytes N]"


def _report(data):
    print("AgentGate efficiency report")
    print("  JSON bytes            ", data["bytes"], sep="")
    print("  Estimated tokens      ~", data["estimatedTokens"], sep="")
    print("  Repeated objects      ", data["repeatedObjects"], sep="")
    print("  Repeated image URLs   ", data["repeatedImageUrls"], sep="")
    print("  JSON text mirror      ", "yes" if data["textMirror"] else "no", sep="")
    if "maxBytes" in data:
        print(
            "  Byte budget           ",
            data["maxBytes"],
            " (exceeded)" if data["overBudget"] else " (within budget)",
            sep="",
        )
    if data["recommendations"]:
        print("\nSuggestions")
        for advice in data["recommendations"]:
            print("  - " + advice)


def run(args):
    if args in (["--help"], ["-h"]):
        print(_USAGE)
        return 0
    try:
        path, budget, as_json = None, None, False
        it = iter(args)
        for arg in it:
            if arg == "--json" and not as_json:
                as_json = True
            elif arg == "--max-bytes" and budget is None:
                raw = next(it, "")
                if not re.fullmatch("[0-9]+", raw):
                    raise ValueError()
                budget = int(raw)
            elif (
                arg
                and path is None
                and (arg == "-" or not arg.startswith("-"))
                and not re.match(r"^(?:[a-z][a-z0-9+.-]*://|[\\/]{2})", arg, re.IGNORECASE)
            ):
                path = arg
            else:
                raise ValueError()
        if path == "-":
            data = sys.stdin.buffer.read(LIMIT + 1)
        else:
            if not path or not Path(path).is_file() or Path(path).stat().st_size > LIMIT:
                raise ValueError()
            with open(path, "rb") as handle:
                data = handle.read(LIMIT + 1)
        if len(data) > LIMIT:
            raise ValueError()
        report = analyze_tool_result(json.loads(data.decode("utf-8-sig")), max_bytes=budget)
    except Exception:
        print(
            "Expected a readable local UTF-8 JSON fixture within the analysis limits (4 MiB, 100,000 values, depth 64).",
            file=sys.stderr,
        )
        return 2
    if as_json:
        print(json.dumps(report, indent=2))
    else:
        _report(report)
    return int(report["overBudget"])
