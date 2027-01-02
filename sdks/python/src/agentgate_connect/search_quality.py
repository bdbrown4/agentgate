"""Score recorded searches or reviewed local MCP results. Reports contain no input values."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import TypeGuard

_FIELD = re.compile(r"[A-Za-z_][A-Za-z0-9_-]{0,63}")
_ISSUES = ("empty", "missing", "unexpected", "negativeHit", "duplicate", "rank")


def _label(value, limit=256):
    return (
        isinstance(value, str)
        and 0 < len(value) <= limit
        and value == value.strip(" ")
        and not re.search(r"[\x00-\x1f\x7f\ud800-\udfff\ufffd]", value)
        and len(value.encode("utf-8")) <= limit
    )


def _field(value):
    return (
        isinstance(value, str)
        and _FIELD.fullmatch(value)
        and value not in ("constructor", "prototype", "__proto__")
    )


def _ids(values: object) -> TypeGuard[list[str]]:
    return isinstance(values, list) and len(values) <= 1000 and all(map(_label, values))


def valid_rule(value, *, local=True):
    allowed = {"itemsPath", "idField"} if local else {"query", "resultIds"}
    if not isinstance(value, dict) or set(value) - allowed - {
        "expectedIds",
        "allowExtra",
        "maxFirstRank",
    }:
        return False
    expected = value.get("expectedIds")
    extra = value.get("allowExtra", False)
    if (
        not _ids(expected)
        or len(expected) != len(set(expected))
        or type(extra) is not bool
        or (not expected and (extra or "maxFirstRank" in value))
    ):
        return False
    rank = value.get("maxFirstRank", 1)
    if type(rank) not in (int, float) or not 1 <= rank <= 1000 or rank != int(rank):
        return False
    if local:
        path = value.get("itemsPath")
        return (
            isinstance(path, list)
            and len(path) <= 8
            and all(map(_field, path))
            and _field(value.get("idField"))
        )
    return _label(value.get("query"), 512) and _ids(value.get("resultIds"))


def new_quality(planned: int) -> dict:
    return {
        "planned": planned,
        "scored": 0,
        "passed": 0,
        "failed": 0,
        "positiveCases": 0,
        "negativeCases": 0,
        "counts": dict.fromkeys(_ISSUES, 0),
        "cases": [],
    }


def _score(report, rule, results):
    expected = set(rule["expectedIds"])
    seen = set(results)
    matched, unexpected = len(expected & seen), len(seen - expected)
    duplicates = len(results) - len(seen)
    first = next((i for i, key in enumerate(results, 1) if key in expected), 0)
    issues = []
    if expected:
        report["positiveCases"] += 1
        if not results:
            issues.append("empty")
        elif matched < len(expected):
            issues.append("missing")
        if unexpected and not rule.get("allowExtra"):
            issues.append("unexpected")
    else:
        report["negativeCases"] += 1
        if results:
            issues.append("negativeHit")
    if duplicates:
        issues.append("duplicate")
    if first > rule.get("maxFirstRank", 1000):
        issues.append("rank")
    for issue in issues:
        report["counts"][issue] += 1
    report["failed" if issues else "passed"] += 1
    report["scored"] += 1
    report["cases"].append(
        {
            "index": report["scored"],
            "expected": len(expected),
            "returned": len(results),
            "matched": matched,
            "unexpected": unexpected,
            "duplicates": duplicates,
            "firstRank": first,
            "issues": issues,
        }
    )
    return issues


def assess_search_quality(plan: dict) -> dict:
    """Compare expectedIds and resultIds for 1–500 queries without contacting a service."""
    if (
        not isinstance(plan, dict)
        or set(plan) != {"cases"}
        or not isinstance(plan["cases"], list)
        or not 1 <= len(plan["cases"]) <= 500
    ):
        raise ValueError("Invalid search quality plan")
    result = new_quality(len(plan["cases"]))
    for case in plan["cases"]:
        if not valid_rule(case, local=False):
            raise ValueError("Invalid search quality plan")
        _score(result, case, case["resultIds"])
    return result


def score_local(report, rule, items):
    for field in rule["itemsPath"]:
        if not isinstance(items, dict):
            return None
        items = items.get(field)
    if not isinstance(items, list) or len(items) > 1000:
        return None
    values = [row.get(rule["idField"]) if isinstance(row, dict) else None for row in items]
    return _score(report, rule, values) if _ids(values) else None


def format_quality(q):
    return "\n".join(
        [
            f"Search quality  {q['passed']} passed, {q['failed']} failed, {q['scored']}/{q['planned']} scored",
            f"Positive cases  {q['positiveCases']}  Negative controls  {q['negativeCases']}",
            *(f"Case {c['index']}  {', '.join(c['issues'])}" for c in q["cases"] if c["issues"]),
        ]
    )


def run(args: list[str]) -> int:
    from ._protocol import strict_json

    limit = 1024 * 1024
    try:
        if (
            not args
            or args[1:] not in ([], ["--json"])
            or not args[0]
            or args[0].startswith(("-", "//", "\\\\"))
            or "://" in args[0]
            or re.search(r"[\x00-\x1f]", args[0])
        ):
            raise ValueError()
        path = Path(args[0])
        if path.is_symlink() or not path.is_file() or path.stat().st_size > limit:
            raise ValueError()
        with path.open("rb") as stream:
            raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise ValueError()
        quality = assess_search_quality(strict_json(raw))
    except (OSError, ValueError, RecursionError, OverflowError):
        print(
            "Invalid search quality plan. Use --search-quality FILE [--json] with a local JSON file up to 1 MiB.",
            file=sys.stderr,
        )
        return 2
    ok = not quality["failed"]
    print(
        json.dumps(
            {
                "schemaVersion": 1,
                "tool": "agentgate-doctor",
                "transport": "offline",
                "toolCalls": 0,
                "ok": ok,
                "assessments": {"searchQuality": quality},
            }
        )
        if len(args) == 2
        else format_quality(quality)
    )
    return 0 if ok else 1
