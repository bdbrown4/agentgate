"""Short, renewable ACP request leases. Successful responses have their own TTL."""

from __future__ import annotations

import asyncio
import logging
from uuid import uuid4

from ..state import StateStore


_SECONDS = 30
_log = logging.getLogger(__name__)


class LeaseLost(Exception):
    pass


class CheckoutLease:
    def __init__(self, store: StateStore, key: str, marker: dict):
        self.store, self.key, self.marker = store, key, marker
        self._stop = asyncio.Event()
        self._lost = self._done = False
        self._task = asyncio.create_task(self._renew())
        self.expected = None

    @classmethod
    async def acquire(cls, store: StateStore, key: str, **fields):
        marker = dict(fields, owner=str(uuid4()))
        prior = await store.get(key)
        try:
            if prior is None:
                won = await store.add(key, marker, _SECONDS)
            elif prior.get("status") == "released" or prior.get("active") is False:
                won = await store.compare_and_set(key, prior, marker, _SECONDS)
            else:
                return None
        except Exception:
            if await store.get(key) != marker:
                raise
            won = True
        return cls(store, key, marker) if won else None

    async def _renew(self):
        while not self._stop.is_set():
            try:
                await asyncio.wait_for(self._stop.wait(), _SECONDS / 3)
                return
            except asyncio.TimeoutError:
                pass
            try:
                if await self.store.compare_and_set(self.key, self.marker, self.marker, _SECONDS):
                    continue
            except Exception:
                pass
            self._lost = True
            return

    async def check(self):
        if self._lost or self._done or await self.store.get(self.key) != self.marker:
            raise LeaseLost()

    async def finish(self, reply: dict, ttl):
        self._stop.set()
        await self._task
        if (
            self._lost
            or self._done
            or not await self.store.compare_and_set(self.key, self.marker, reply, ttl)
        ):
            raise LeaseLost()
        self._done = True

    async def release(self):
        if self._done:
            return
        self._done = True
        self._stop.set()
        await self._task
        for attempt in range(3):
            try:
                await self.store.compare_and_set(self.key, self.marker, {"status": "released"}, 1)
                return
            except Exception:
                if attempt == 2:
                    _log.warning("Checkout lease release failed. Waiting for short expiry.")
