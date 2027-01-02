"""Local, exclusive file handling for baseline capture and comparison."""

import asyncio
import json
import os
import re
import stat
from pathlib import Path
from typing import Any

from ._protocol import strict_json
from .baseline import BaselineError, capture_baseline, compare_baseline

_LIMIT = 4 << 20


def _read(path):
    if not path.is_file():
        raise ValueError()
    with path.open("rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > _LIMIT:
            raise ValueError()
        data = f.read(_LIMIT + 1)
        if len(data) != info.st_size:
            raise ValueError()
    return strict_json(data.decode("utf-8"))


def _write_candidate(path: Path, raw: bytes) -> None:
    # Exclusive creation keeps an already approved baseline intact.
    with open(path, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as target:
        target.write(raw)


def _parse(args):
    if len(args) < 2 or args[0] not in ("capture", "compare"):
        raise ValueError()
    capture = args[0] == "capture"
    opts = {"--profile", "--header-env", "--timeout", "--json"}
    opts.update(["--out", "--endpoint"] if capture else ["--against"])
    values = {}
    items = iter(args[2:])
    for key in items:
        value = "yes" if key == "--json" else next(items, "")
        if key not in opts or key in values or not value or value.startswith("-"):
            raise ValueError()
        values[key] = value
    path = values["--out" if capture else "--against"]
    if re.search(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*://|[\\/]{2})|[\x00-\x1f]", path):
        raise ValueError()
    timeout = values.get("--timeout", "5000")
    if not re.fullmatch(r"[1-9][0-9]*", timeout):
        raise ValueError()
    headers = None
    if "--header-env" in values:
        name = values["--header-env"]
        if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", name):
            raise ValueError()
        match = re.fullmatch(
            r"(authorization|x-api-key): *([ -~]+)",
            os.environ.get(name, ""),
            re.IGNORECASE | re.ASCII,
        )
        if not match:
            raise ValueError()
        headers = {match[1]: match[2]}
    return (
        args[1],
        Path(path),
        {
            "profile": values["--profile"],
            "headers": headers,
            "timeout_ms": int(timeout),
            "endpoint": values.get("--endpoint"),
        },
    )


async def run(args):
    if args in (["-h"], ["--help"]):
        print(
            "baseline capture URL --profile NAME --out FILE [--endpoint URL]\n"
            "baseline compare URL --profile NAME --against FILE\n"
            "Both accept --header-env NAME, --timeout MS and --json."
        )
        return 0
    result: dict[str, Any]
    capture = args[:1] == ["capture"]
    kind = "agentgate-baseline-" + ("capture" if capture else "comparison")
    try:
        site, path, opts = _parse(args)
        if capture:
            contract = await capture_baseline(site, **opts)
            raw = (json.dumps(contract, indent=2) + "\n").encode()
            if len(raw) > _LIMIT:
                raise ValueError()
            try:
                await asyncio.to_thread(_write_candidate, path, raw)
            except OSError:
                raise BaselineError(
                    "cannot create candidate. Use a new file in a private directory."
                ) from None
            result = {
                "kind": kind,
                "schemaVersion": 1,
                "status": "captured",
                "toolCalls": 0,
                "toolCount": len(contract["tools"]),
            }
        else:
            approved = await asyncio.to_thread(_read, path)
            result = await compare_baseline(site, approved, **opts)
    except Exception as exc:
        result = {
            "kind": kind,
            "schemaVersion": 1,
            "status": "inconclusive",
            "reason": "invalid options or unreadable baseline",
            "toolCalls": 0,
        }
        if isinstance(exc, BaselineError):
            result.update(status=exc.status, reason=str(exc))
        if not capture:
            result["changes"] = []
    if "--json" in args:
        print(json.dumps(result, indent=2))
    elif result["status"] == "captured":
        print(
            f"Captured {result['toolCount']} tools. Review the private candidate before approval. No tools called."
        )
    else:
        print(result["status"], "-", result["reason"])
        for change in result.get("changes", []):
            print(" ", change.get("tool", ""), change["field"])
    return {"captured": 0, "pass": 0, "inconclusive": 2}.get(result["status"], 1)
