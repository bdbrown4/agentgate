"""Exercise offline migration with disposable journals, including refusal before any write."""
import argparse
import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import secrets
import tempfile
from urllib.parse import urlsplit

from agentgate_connect import PostgresStore, RedisStore, SQLiteStore
from cli_peer import LANGUAGES, Peer


@asynccontextmanager
async def database(peer, backend):
    if backend == "sqlite":
        path = str(peer.folder / "test journal.sqlite")
        store = SQLiteStore(path)
        try:
            yield store, ["--file", path]
        finally:
            await store.close()
        return

    url = os.environ["AGENTGATE_TEST_" + backend.upper() + "_URL"]
    if urlsplit(url).hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("Migration tests only use disposable loopback stores")
    peer.env["MIGRATION_STORE"] = url
    args = ["--url-env", "MIGRATION_STORE"]
    if backend == "redis":
        import redis.asyncio
        async with redis.asyncio.from_url(url) as client:
            yield RedisStore(client), args
    else:
        import asyncpg
        async with asyncpg.create_pool(url, min_size=1, max_size=2) as pool:
            yield PostgresStore(pool), args


async def check(peer, backend):
    prefix = "test_" + secrets.token_hex(8) + "_:"
    async with database(peer, backend) as (db, options):
        def run(to, *flags, status=0, counts=b"1 settled, 1 unresolved, 1 in flight, 1 failed"):
            p = peer.command_line("operations-migrate", "--store", backend, *options,
                                  "--prefix", prefix, "--to", to, *flags)
            assert p.returncode == status, (peer.language, backend, to, p.returncode, p.stderr[-500:])
            if status == 3:
                assert not p.stdout and b"REFUSED" in p.stderr and b"Nothing was written" in p.stderr
                assert counts in p.stderr, (peer.language, backend, p.stderr[-500:])
            return p.stdout

        def record(key, status="succeeded", **other):
            return dict(id=key, status=status, secret="do-not-log-this", updatedAt="2026-12-01", **other)

        initial = record("pickup")
        await db.set(prefix + "pickup", initial)
        await db.set(prefix + "bad", {"deleted": True})
        await db.set(prefix + "lock:a", record("lock:a"))
        await db.set(prefix + "op:other", record("other"))
        await db.set(prefix + "other", {"tool": "agentgate:downgrade-fence"})
        assert b"dry run: 1 record(s) would be copied" in run("op")
        assert await db.get(prefix + "op:pickup") is None
        assert b"migrated 1 record(s) copied" in run("op", "--apply")
        assert await db.get(prefix + "op:pickup") == initial and await db.get(prefix + "pickup") == initial
        assert await db.get(prefix + "op:lock:a") is None
        assert b"migrated 0 record(s) copied" in run("op", "--apply")

        await db.set(prefix + "op:pay:previous", record("pay:previous", "reconciled", reconciledAs="failed"))
        assert b"migrated 1 record(s) copied" in run("legacy", "--apply")
        assert (await db.get(prefix + "pay:previous"))["status"] == "failed"
        assert await db.get(prefix + "other") == {"tool": "agentgate:downgrade-fence"}

        await db.set(prefix + "op:a-pending", record("a-pending", "pending"))
        # A damaged row still identifies a scoped payment by its key. It may
        # already have reached the provider. Refuse before copying a-pending.
        damaged = prefix + "op:pay2:owner:damaged"
        await db.set(damaged, {"id": 3, "secret": "do-not-log-this"})
        snapshot = {key: await db.get(key) for key in await db.list(prefix)}
        for flags in ([], ["--apply"]):
            run("legacy", *flags, status=3, counts=b"0 settled, 1 unresolved, 0 in flight, 0 failed")
            assert snapshot == {key: await db.get(key) for key in await db.list(prefix)}
        await db.delete(damaged)

        for status in ["pending", "unknown", "succeeded", "failed"]:
            key = "pay2:owner:" + status
            await db.set(prefix + "op:" + key, record(key, status))
        keys = await db.list(prefix)
        snapshot = {key: await db.get(key) for key in keys}
        run("legacy", status=3)
        run("legacy", "--apply", status=3)
        assert snapshot == {key: await db.get(key) for key in await db.list(prefix)}


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    args = parser.parse_args()
    for language in args.languages or LANGUAGES:
        assert language in LANGUAGES
        with tempfile.TemporaryDirectory() as root:
            peer = Peer(language, Path(root))
            if language == "typescript":
                if os.environ.get("AGENTGATE_TEST_INSTALL"):
                    peer.command[1] = str(Path(os.environ["AGENTGATE_TEST_INSTALL"]) /
                                          "node_modules/@bdbrown4/agentgate/bin/agentgate.js")
                peer.env["NODE_PATH"] = str(Path(__file__).resolve().parents[1] / "node_modules")
            for flags in ([], ["--store", "sqlite", "--to", "op"],
                          ["--store", "redis", "--url-env", "UNSET", "--to", "op"],
                          ["--store", "postgres", "--to", "wrong", "--url", "do-not-log-this"],
                          ["--store", "sqlite", "--to", "legacy", "--apply=false"]):
                out = peer.command_line("operations-migrate", *flags)
                assert out.returncode == 1, (language, "invalid options", out.returncode)
            backends = ["sqlite", "postgres", "redis"] if args.external else ["sqlite"]
            for backend in backends:
                await check(peer, backend)
            print(f"PASS {language} operations-migrate {peer.runs} commands ({', '.join(backends)})", flush=True)


if __name__ == "__main__":
    asyncio.run(main())
