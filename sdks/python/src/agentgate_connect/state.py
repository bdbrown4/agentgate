"""Shared JSON state for approvals, tokens, rate limits, tasks and journals.

All implementations have atomic take, add and compare_and_set. TTL arguments
are seconds. Values cross a JSON boundary even in memory so that mutating
a result cannot change a pending record behind the caller's back.
"""

from __future__ import annotations

import asyncio
import json
import math
import re
import sqlite3
import threading
import time
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from heapq import heappop, heappush
from pathlib import Path
from typing import Any, Protocol


class StateStore(Protocol):
    take_is_atomic: bool

    async def get(self, key: str) -> Any: ...
    async def set(self, key: str, value: Any, ttl_seconds: float | None = None) -> None: ...
    async def delete(self, key: str) -> None: ...
    async def take(self, key: str) -> Any: ...
    async def add(self, key: str, value: Any, ttl_seconds: float | None = None) -> bool: ...
    async def compare_and_set(
        self, key: str, expected: Any, value: Any, ttl_seconds: float | None = None
    ) -> bool: ...
    async def incr(self, key: str, ttl_seconds: float | None = None) -> int: ...
    async def list(self, prefix: str = "") -> list[str]: ...
    async def clear(self) -> None: ...


def _encode(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), allow_nan=False, ensure_ascii=False)


def _migration_value(raw):
    # Legacy journals can contain duplicate fields. Never guess which state won.
    def distinct(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate journal field")
        return result

    return json.loads(raw, object_pairs_hook=distinct) if raw is not None else None


def _matches(raw: str, expected: Any) -> bool:
    # Other clients may use a different key order or Unicode escaping.
    def canonical(v):
        return json.dumps(v, sort_keys=True, ensure_ascii=False, allow_nan=False)

    return canonical(json.loads(raw)) == canonical(expected)


def _millis(ttl):
    if ttl is None:
        return None
    if type(ttl) not in (int, float) or not math.isfinite(ttl) or ttl < 0 or ttl > 2**52 / 1000:
        raise ValueError("Expected a non-negative finite TTL in seconds")
    return max(1, math.floor(ttl * 1000 + 0.5))


def _now() -> int:
    return time.time_ns() // 1_000_000


@dataclass(frozen=True)
class _Entry:
    data: str
    until: int | None


class MemoryStore:
    """Single process store with a deadline queue and optional idle sweep."""

    take_is_atomic = True

    def __init__(self, *, now: Callable[[], int] = _now, prune_interval_ms: int = 60_000):
        self._data: dict[str, _Entry] = {}
        self._heap: list[tuple[int, str]] = []
        self._lock = threading.RLock()
        self._now = now
        self._interval = prune_interval_ms / 1000
        self._timer: asyncio.TimerHandle | None = None

    @property
    def retained_entries(self) -> int:
        return len(self._data)

    def prune(self) -> int:
        with self._lock:
            before, now = len(self._data), self._now()
            while self._heap and self._heap[0][0] <= now:
                expires, name = heappop(self._heap)
                old = self._data.get(name)
                if old and old.until == expires:
                    del self._data[name]
            return before - len(self._data)

    def dispose(self):
        """Stop idle pruning. Reads and writes still enforce expiry."""
        with self._lock:
            self._interval = 0
            if self._timer:
                self._timer.cancel()
                self._timer = None

    def _arm(self):
        if self._interval > 0 and self._timer is None and self._heap:
            self._timer = asyncio.get_running_loop().call_later(self._interval, self._tick)

    def _tick(self):
        with self._lock:
            self._timer = None
            self.prune()
            self._arm()

    def _read(self, key: str) -> _Entry | None:
        value = self._data.get(key)
        if value and value.until is not None and self._now() >= value.until:
            del self._data[key]
            return None
        return value

    def _put(self, key: str, value: Any, ttl, prev: _Entry | None = None):
        ms = _millis(ttl)
        end = self._now() + ms if ms is not None else prev.until if prev else None
        self._data[key] = _Entry(_encode(value), end)
        if end is not None and (not prev or prev.until != end):
            heappush(self._heap, (end, key))
        self.prune()
        self._arm()

    async def get_many(self, keys):
        with self._lock:
            return [json.loads(item.data) if (item := self._read(key)) else None for key in keys]

    async def get(self, key):
        with self._lock:
            value = self._read(key)
            return json.loads(value.data) if value else None

    async def set(self, key, value, ttl_seconds=None):
        with self._lock:
            self._put(key, value, ttl_seconds)

    async def delete(self, key):
        with self._lock:
            self._data.pop(key, None)

    async def take(self, key):
        with self._lock:
            old = self._read(key)
            self._data.pop(key, None)
            return json.loads(old.data) if old else None

    async def add(self, key, value, ttl_seconds=None):
        with self._lock:
            if self._read(key):
                return False
            self._put(key, value, ttl_seconds)
            return True

    async def compare_and_set(self, key, expected, value, ttl_seconds=None):
        with self._lock:
            old = self._read(key)
            if not old or not _matches(old.data, expected):
                return False
            self._put(key, value, ttl_seconds, old)
            return True

    async def incr(self, key, ttl_seconds=None):
        with self._lock:
            old = self._read(key)
            count = (int(old.data) if old else 0) + 1
            self._put(key, count, None if old else ttl_seconds, old)
            return count

    async def list(self, prefix=""):
        with self._lock:
            self.prune()
            return sorted(k for k in self._data if k.startswith(prefix))

    async def clear(self):
        with self._lock:
            self._data.clear()
            self._heap.clear()


def _table(value):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", value):
        raise ValueError("Invalid state table name")
    return value


class _SqlStore:
    take_is_atomic = True
    _sqlite = False

    def __init__(self, table):
        self.table = _table(table)
        self._ready = False
        self._gate = asyncio.Lock()
        self._writes = 0

    async def _query(self, query, *args):
        raise NotImplementedError()

    async def _run(self, sql, *values):
        if not self._ready:
            async with self._gate:
                if not self._ready:

                    async def existing():
                        return (
                            not self._sqlite
                            and (await self._query("SELECT to_regclass($1)", self.table))[0][0]
                        )

                    if not await existing():
                        try:
                            await self._query(
                                f"CREATE TABLE IF NOT EXISTS {self.table} "
                                "(key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)"
                            )
                        except Exception as exc:
                            if (
                                getattr(exc, "sqlstate", None) not in {"23505", "42P07", "42710"}
                                or not await existing()
                            ):
                                raise
                    self._ready = True
        if sql.startswith("INSERT"):
            self._writes += 1
            if self._writes % 64 == 0:
                lock = "" if self._sqlite else " FOR UPDATE SKIP LOCKED"
                await self._query(
                    f"DELETE FROM {self.table} WHERE expires_at <= $1 AND key IN "
                    f"(SELECT key FROM {self.table} WHERE expires_at <= $1 LIMIT 128{lock})",
                    _now(),
                )
        return await self._query(sql, *values)

    async def get_many(self, keys):
        found: dict[str, Any] = {}
        now = _now()
        for offset in range(0, len(keys), 256):
            part = keys[offset : offset + 256]
            marks = ",".join(f"${i + 2}" for i in range(len(part)))
            rows = await self._run(
                f"SELECT key,value FROM {self.table} WHERE (expires_at IS NULL "
                f"OR expires_at > $1) AND key IN ({marks})",
                now,
                *part,
            )
            found.update((k, json.loads(v)) for k, v in rows)
        return [found.get(key) for key in keys]

    async def _raw(self, key):
        rows = await self._run(f"SELECT value,expires_at FROM {self.table} WHERE key=$1", key)
        if not rows:
            return None
        data, expires = rows[0]
        if expires is not None and expires <= _now():
            # A renewal that raced the SELECT must survive this lazy sweep.
            await self._run(
                f"DELETE FROM {self.table} WHERE key=$1 AND expires_at=$2", key, expires
            )
            return None
        return data

    async def _migration_read(self, key):
        return _migration_value(await self._raw(key))

    async def get(self, key):
        raw = await self._raw(key)
        return json.loads(raw) if raw is not None else None

    async def set(self, key, value, ttl_seconds=None):
        until = _now() + _millis(ttl_seconds) if ttl_seconds is not None else None
        await self._run(
            f"INSERT INTO {self.table} (key,value,expires_at) VALUES ($1,$2,$3) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at",
            key,
            _encode(value),
            until,
        )

    async def delete(self, key):
        await self._run(f"DELETE FROM {self.table} WHERE key=$1", key)

    async def take(self, key):
        rows = await self._run(
            f"DELETE FROM {self.table} WHERE key=$1 "
            "AND (expires_at IS NULL OR expires_at>$2) RETURNING value",
            key,
            _now(),
        )
        return json.loads(rows[0][0]) if rows else None

    async def add(self, key, value, ttl_seconds=None):
        now = _now()
        until = now + _millis(ttl_seconds) if ttl_seconds is not None else None
        t = self.table
        return bool(
            await self._run(
                f"INSERT INTO {t} (key,value,expires_at) VALUES ($1,$2,$3) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at "
                f"WHERE {t}.expires_at IS NOT NULL AND {t}.expires_at<=$4 RETURNING key",
                key,
                _encode(value),
                until,
                now,
            )
        )

    async def compare_and_set(self, key, expected, value, ttl_seconds=None):
        # Compare the exact stored bytes in the UPDATE. The initial read is
        # only to handle equivalent values encoded by a different runtime.
        current = await self._raw(key)
        if current is None or not _matches(current, expected):
            return False
        now = _now()
        until = now + _millis(ttl_seconds) if ttl_seconds is not None else None
        return bool(
            await self._run(
                f"UPDATE {self.table} SET value=$3,expires_at=COALESCE($5,expires_at) "
                "WHERE key=$1 AND value=$2 AND (expires_at IS NULL OR expires_at>$4) RETURNING key",
                key,
                current,
                _encode(value),
                now,
                until,
            )
        )

    async def incr(self, key, ttl_seconds=None):
        now = _now()
        until = now + _millis(ttl_seconds) if ttl_seconds is not None else None
        t = self.table
        expired = f"{t}.expires_at IS NOT NULL AND {t}.expires_at<=$2"
        rows = await self._run(
            f"INSERT INTO {t} (key,value,expires_at) VALUES ($1,'1',$3) "
            "ON CONFLICT(key) DO UPDATE SET "
            f"value=CASE WHEN {expired} THEN '1' ELSE CAST(CAST({t}.value AS BIGINT)+1 AS TEXT) END,"
            f"expires_at=CASE WHEN {expired} THEN excluded.expires_at ELSE {t}.expires_at END "
            "RETURNING value",
            key,
            now,
            until,
        )
        return int(rows[0][0])

    async def list(self, prefix=""):
        match = "substr(key,1,length($1))=$1" if self._sqlite else "starts_with(key,$1)"
        rows = await self._run(
            f"SELECT key FROM {self.table} WHERE {match} AND (expires_at IS NULL OR expires_at>$2)",
            prefix,
            _now(),
        )
        return sorted(row[0] for row in rows)

    async def clear(self):
        await self._run(f"DELETE FROM {self.table}")


class PostgresStore(_SqlStore):
    """Use an application-owned asyncpg pool with a dedicated table."""

    def __init__(self, pool, *, table="agentgate_state"):
        super().__init__(table)
        self.pool = pool

    async def _query(self, query, *args):
        return await self.pool.fetch(query, *args)


class SQLiteStore(_SqlStore):
    """One SQLite connection with autocommit, optionally pointed at a shared file."""

    _sqlite = True

    def __init__(self, path: str | Path = ":memory:", *, table="agentgate_state"):
        super().__init__(table)
        if sqlite3.sqlite_version_info < (3, 35):
            raise RuntimeError("SQLite 3.35 or newer is required for atomic RETURNING")
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="agentgate-sqlite")
        self._db = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=10)
        self._submission = threading.Lock()
        self._closing: Future[None] | None = None

    def _execute(self, sql, args):
        return self._db.execute(sql, args).fetchall()

    async def _query(self, query, *args):
        # SQLite numbers positional markers with ?N. $N means a named
        # parameter and can bind out of order in UPDATE and UPSERT.
        with self._submission:
            if self._closing is not None:
                raise RuntimeError("SQLite store is closed")
            work = self._worker.submit(self._execute, query.replace("$", "?"), args)
        return await asyncio.wrap_future(work)

    async def close(self) -> None:
        # The single worker drains accepted queries before closing. Serialize
        # submissions only, never block the event loop waiting for SQLite.
        with self._submission:
            if self._closing is None:
                self._closing = self._worker.submit(self._db.close)
                self._worker.shutdown(wait=False)
            closing = self._closing
        # Cancelling one waiter must not cancel the shared close operation.
        await asyncio.shield(asyncio.wrap_future(closing))

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.close()


_TAKE = """
local v=redis.call('GET',KEYS[1])
if v then redis.call('DEL',KEYS[1]) end
return v"""
_INCREMENT = """
local next=redis.call('INCR',KEYS[1])
if next==1 and ARGV[1]~='' then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end
return next"""
_REPLACE = """
if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end
if ARGV[3]=='' then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL')
else redis.call('SET',KEYS[1],ARGV[2],'PX',ARGV[3]) end
return 1"""


class RedisStore:
    """An application-owned redis.asyncio client. Every command stays inside prefix."""

    take_is_atomic = True

    def __init__(self, client, *, prefix: str = "agentgate:"):
        if not prefix:
            raise ValueError("Provide a nonempty Redis namespace")
        self.client, self.prefix = client, prefix

    async def get_many(self, keys):
        if not keys:
            return []
        values = await self.client.mget([self.prefix + key for key in keys])
        return [None if raw is None else json.loads(raw) for raw in values]

    async def _migration_read(self, key):
        return _migration_value(await self.client.get(self.prefix + key))

    async def get(self, key):
        raw = await self.client.get(self.prefix + key)
        return json.loads(raw) if raw is not None else None

    async def set(self, key, value, ttl_seconds=None):
        await self.client.set(self.prefix + key, _encode(value), px=_millis(ttl_seconds))

    async def delete(self, key):
        await self.client.delete(self.prefix + key)

    async def take(self, key):
        raw = await self.client.eval(_TAKE, 1, self.prefix + key)
        return json.loads(raw) if raw is not None else None

    async def add(self, key, value, ttl_seconds=None):
        return bool(
            await self.client.set(
                self.prefix + key, _encode(value), nx=True, px=_millis(ttl_seconds)
            )
        )

    async def compare_and_set(self, key, expected, value, ttl_seconds=None):
        name = self.prefix + key
        raw = await self.client.get(name)
        if raw is None or not _matches(raw, expected):
            return False
        return bool(
            await self.client.eval(
                _REPLACE, 1, name, raw, _encode(value), _millis(ttl_seconds) or ""
            )
        )

    async def incr(self, key, ttl_seconds=None):
        return await self.client.eval(_INCREMENT, 1, self.prefix + key, _millis(ttl_seconds) or "")

    async def _scan(self, prefix):
        start = self.prefix + prefix
        match = re.sub(r"([*?\[\]\\])", r"\\\1", start) + "*"
        cursor = 0
        while True:
            cursor, batch = await self.client.scan(cursor=cursor, match=match, count=128)
            keys = [raw.decode("utf-8") if isinstance(raw, bytes) else raw for raw in batch]
            yield [name for name in keys if name.startswith(start)]
            if not int(cursor):
                break

    async def list(self, prefix=""):
        keys = {key[len(self.prefix) :] async for batch in self._scan(prefix) for key in batch}
        return sorted(keys)

    async def clear(self):
        async for batch in self._scan(""):
            if batch:
                await self.client.delete(*batch)
