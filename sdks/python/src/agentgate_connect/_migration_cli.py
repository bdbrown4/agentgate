"""Offline journal migration. No shell execution or application imports."""

import asyncio
import os
import sys
from collections import Counter
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from .operations import migrate_operations
from .state import PostgresStore, RedisStore, SQLiteStore

_USAGE = (
    "operations-migrate --store sqlite|redis|postgres --to op|legacy "
    "[--file PATH | --url-env NAME | --url URL] [--prefix operations:] [--apply]"
)


def _parse(args):
    options: dict[str, str] = {}
    apply = False
    it = iter(args)
    for flag in it:
        name, eq, value = flag.partition("=")
        if name in options or (name == "--apply" and apply):
            raise ValueError()
        if name == "--apply" and not eq:
            apply = True
            continue
        if name not in {"--store", "--file", "--url", "--url-env", "--prefix", "--to"}:
            raise ValueError()
        if not eq:
            value = next(it, "")
            if value.startswith("-"):
                raise ValueError()
        if not value:
            raise ValueError()
        options[name] = value
    if options.get("--to") not in ("legacy", "op"):
        raise ValueError()
    kind = options.get("--store")
    if kind == "sqlite":
        if "--file" not in options or "--url" in options or "--url-env" in options:
            raise ValueError()
        return options, options["--file"], apply
    if (
        kind not in {"postgres", "redis"}
        or "--file" in options
        or ("--url" in options) == ("--url-env" in options)
    ):
        raise ValueError()
    url = options.get("--url") or os.environ.get(options["--url-env"])
    if not url:
        raise ValueError()
    parsed = urlsplit(url)
    schemes = ("postgres", "postgresql") if kind == "postgres" else ("redis", "rediss")
    if parsed.scheme not in schemes or not parsed.hostname or parsed.fragment:
        raise ValueError()
    return options, url, apply


@asynccontextmanager
async def _open(kind, location):
    if kind == "sqlite":
        if not await asyncio.to_thread(Path(location).is_file):
            raise ValueError("Expected an existing SQLite database")
        store = SQLiteStore(location)
        try:
            yield store
        finally:
            await store.close()
    elif kind == "redis":
        import redis.asyncio as redis

        async with redis.from_url(location) as client:
            yield RedisStore(client)
    else:
        import asyncpg

        async with asyncpg.create_pool(location, min_size=1, max_size=2) as pool:
            yield PostgresStore(pool)


async def run(args):
    if args in (["--help"], ["-h"]):
        print(_USAGE)
        return 0
    try:
        options, location, apply = _parse(args)
    except ValueError:
        print(_USAGE, file=sys.stderr)
        return 1
    try:
        async with _open(options["--store"], location) as store:

            def report_bad_row(key):
                print(
                    f"operations-migrate: skipped invalid journal record {key!a}",
                    file=sys.stderr,
                )

            result = await migrate_operations(
                store,
                options["--to"],
                apply=apply,
                prefix=options.get("--prefix", "operations:"),
                on_skip=report_bad_row,
            )
    except ImportError:
        print(
            "operations-migrate: install agentgate-connect[storage] for Redis or PostgreSQL.",
            file=sys.stderr,
        )
        return 1
    except Exception as exc:
        # Driver messages may contain credentials. Report the failure class only.
        print(
            f"operations-migrate: could not finish reading or writing the selected "
            f"{options['--store']} journal ({type(exc).__name__}).",
            file=sys.stderr,
        )
        return 1
    if blocked := result["blocked"]:
        counts = Counter(r["state"] for r in blocked)
        print(
            "REFUSED: this journal cannot be rolled back to 2.0.1. Nothing was written.",
            file=sys.stderr,
        )
        print(
            f"{len(blocked)} payment operation(s) were created by this version "
            f"({counts['settled']} settled, {counts['unresolved']} unresolved, "
            f"{counts['in-flight']} in flight, {counts['failed']} failed).",
            file=sys.stderr,
        )
        print(
            "A legacy payment could be captured again. Keep the current version and fix forward.",
            file=sys.stderr,
        )
        return 3
    direction = "2.0.1 -> op:" if result["to"] == "op" else "op: -> 2.0.1"
    print(
        f"{'migrated' if apply else 'dry run:'} {result['copied']} record(s) "
        f"{'' if apply else 'would be '}copied, {result['skipped']} skipped, direction {direction}"
    )
    if not apply:
        print("nothing written; re-run with --apply once every instance is stopped")
    return 0
