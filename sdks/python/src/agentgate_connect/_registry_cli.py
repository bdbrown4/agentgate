import json
import re
import sys
from pathlib import Path

from .registry import build_registry_manifest, validate_registry_manifest


def run(args):
    if args in (["--help"], ["-h"]):
        print(
            "registry export <card.json> | registry validate <server.json> (offline, UTF-8, up to 1 MiB)"
        )
        return 0
    try:
        action, name = args
        if (
            action not in ("export", "validate")
            or not name
            or name.startswith("-")
            or (
                re.match(r"[\\/]{2}|[a-zA-Z][a-zA-Z0-9+.-]*:", name)
                and not re.match(r"[a-zA-Z]:[\\/]", name)
            )
        ):
            raise ValueError()
        path = Path(name)
        if not path.is_file() or path.stat().st_size > 1048576:
            raise ValueError()
        with path.open("rb") as f:
            raw = f.read(1048577)
        if len(raw) > 1048576:
            raise ValueError()

        def reject_constant(_):
            raise ValueError()

        doc = json.loads(raw.decode("utf-8-sig"), parse_constant=reject_constant)
    except Exception:
        print(
            "agentgate registry: expected export or validate and a local UTF-8 JSON file up to 1 MiB.",
            file=sys.stderr,
        )
        return 2
    try:
        if action == "export":
            print(json.dumps(build_registry_manifest(doc), indent=2))
        else:
            reason = validate_registry_manifest(doc)
            if reason:
                raise ValueError(reason)
            print("server.json passed local validation for the remote-only profile.")
        return 0
    except ValueError as issue:
        print("agentgate registry:", issue, file=sys.stderr)
        return 1
