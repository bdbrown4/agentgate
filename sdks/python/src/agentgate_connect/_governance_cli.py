"""Only read local UTF-8 reports. Never echo file names, data or decoder diagnostics."""

import json
import re
import sys
from pathlib import Path

from .governance import compare_governance_reports, summarize_governance_report

_LIMIT = 4 << 20


def _read(name):
    if (
        not name
        or name.startswith("-")
        or (
            re.match(r"[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:", name)
            and not re.match(r"[a-zA-Z]:[\\/]", name)
        )
    ):
        raise ValueError
    path = Path(name)
    if not path.is_file() or path.stat().st_size > _LIMIT:
        raise ValueError
    with path.open("rb") as f:
        raw = f.read(_LIMIT + 1)
    if len(raw) > _LIMIT:
        raise ValueError
    return json.loads(raw.decode("utf-8-sig"))


def run(args):
    if args in (["-h"], ["--help"]):
        print(
            "governance summary REPORT | governance diff APPROVED CANDIDATE [--json] (local files up to 4 MiB)"
        )
        return 0
    if args[-1:] == ["--json"]:
        args = args[:-1]
    try:
        if args[:1] == ["summary"] and len(args) == 2:
            result = summarize_governance_report(_read(args[1]))
        elif args[:1] == ["diff"] and len(args) == 3:
            result = compare_governance_reports(_read(args[1]), _read(args[2]))
        else:
            raise ValueError
    except (OSError, TypeError, ValueError, RecursionError):
        print(
            "Invalid governance evidence. Check local JSON files, schema and deployment labels.",
            file=sys.stderr,
        )
        return 2
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1
