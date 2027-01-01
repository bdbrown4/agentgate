"""Process-local or atomic shared quotas, with a bounded verifier queue."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import re
import time
from dataclasses import dataclass
from ipaddress import IPv6Address, ip_address
from threading import Lock

from starlette.responses import JSONResponse

from .state import StateStore


def _now():
    return time.time_ns() // 1_000_000


def _canonical_ip(value: str | None) -> str | None:
    if not value:
        return None
    raw = value.strip()
    if "%" in raw:
        return None
    bracketed = re.fullmatch(r"\[([0-9a-fA-F:.]+)\](?::[0-9]{1,5})?", raw)
    ipv4 = re.fullmatch(r"([0-9.]+):[0-9]{1,5}", raw)
    match = bracketed or ipv4
    if match:
        raw = match[1]
    try:
        addr = ip_address(raw)
    except ValueError:
        return None
    return str(addr.ipv4_mapped or addr) if isinstance(addr, IPv6Address) else str(addr)


def credential(request) -> str:
    bearer = re.fullmatch(
        r"Bearer\s+(.+)", request.headers.get("authorization", "").strip(), re.IGNORECASE
    )
    return bearer[1] if bearer else request.headers.get("x-api-key", "").strip()


@dataclass(frozen=True)
class RateDecision:
    ok: bool
    limit: int
    remaining: int
    reset_at: int

    def headers(self):
        return {
            "x-ratelimit-limit": str(self.limit),
            "x-ratelimit-remaining": str(self.remaining),
            "x-ratelimit-reset": str((self.reset_at + 999) // 1000),
        }

    def refused(self):
        delay = max(0, self.reset_at - _now())
        return JSONResponse(
            {"error": "rate_limited", "message": "Too many requests", "retryAfterMs": delay},
            429,
            headers={**self.headers(), "retry-after": str(max(1, (delay + 999) // 1000))},
        )


class RateLimiter:
    """Sliding start per local bucket, aligned boundaries with a shared store.

    The last address in X-Forwarded-For is trusted only with trust_proxy. A
    failed credential never spends the verified caller's allowance. The
    in-flight work cap cannot limit the total number of sequential lookups.
    """

    def __init__(
        self,
        max_requests: int = 120,
        window_ms: int = 60_000,
        store: StateStore | None = None,
        trust_proxy: bool = False,
    ):
        if any(type(n) is not int or n < 1 for n in (max_requests, window_ms)):
            raise ValueError("Expected a positive integer quota and window")
        if type(trust_proxy) is not bool:
            raise ValueError("trust_proxy must be a boolean")
        self.max_requests, self.window_ms = max_requests, window_ms
        self.store, self.trust_proxy = store, trust_proxy
        self._lock = Lock()
        self._buckets: dict[str, tuple[int, int]] = {}
        self._verifying: dict[str, int] = {}

    def _decision(self, count, reset):
        return RateDecision(
            count <= self.max_requests, self.max_requests, max(0, self.max_requests - count), reset
        )

    def check(self, key: str, units: int = 1) -> RateDecision:
        if type(units) is not int or units < 1:
            raise ValueError("Expected a positive quota cost")
        now = _now()
        with self._lock:
            count, reset = self._buckets.get(key, (0, 0))
            if reset <= now:
                count, reset = 0, now + self.window_ms
                self._buckets.pop(key, None)
            count += units
            self._buckets[key] = count, reset
            if len(self._buckets) > 10_000:
                self._buckets = {k: v for k, v in self._buckets.items() if v[1] > now}
                while len(self._buckets) > 10_000:
                    del self._buckets[next(iter(self._buckets))]
        return self._decision(count, reset)

    async def _reserve(self, store: StateStore, key: str, ttl: int, units: int) -> int:
        if units == 1:
            return await store.incr(key, ttl)
        # Atomic with concurrent single increments and other batches.
        for _ in range(64):
            previous = await store.get(key)
            if previous is not None and type(previous) is not int:
                break
            count = (previous or 0) + units
            if previous is None:
                reserved = await store.add(key, count, ttl)
            else:
                reserved = await store.compare_and_set(key, previous, count, ttl)
            if reserved:
                return count
        return self.max_requests + 1

    async def check_shared(self, key: str, units: int = 1) -> RateDecision:
        if type(units) is not int or units < 1:
            raise ValueError("Expected a positive quota cost")
        store = self.store
        if store is None:
            return self.check(key, units)

        now = _now()
        start = now - now % self.window_ms
        reset = start + self.window_ms
        ttl = (reset - now + 999) // 1000 + 1
        try:
            async with asyncio.timeout(0.5):
                count = await self._reserve(store, f"rate:{key}:{start}", ttl, units)
            return self._decision(count, reset)
        except Exception:
            # Keep enforcing a local limit during a shared-store outage.
            return self.check(key, units)

    def client_address(self, req):
        address = None
        if self.trust_proxy:
            forwarded = ",".join(req.headers.getlist("x-forwarded-for"))
            address = (
                next((v.strip() for v in reversed(forwarded.split(",")) if v.strip()), "")
                or req.headers.get("x-real-ip", "").strip()
            )
        return _canonical_ip(address) or _canonical_ip(req.client.host if req.client else None)

    async def _admit(self, gateway, req, gated, units=1):
        token = credential(req)
        digest = hashlib.sha256(token.encode()).digest()
        static = token and any(
            hmac.compare_digest(expected, digest) for expected, _ in gateway.keys
        )
        ip = self.client_address(req)
        address = "ip:" + ip if ip else "unattributed"
        if static or not (gated and token):
            quota = await self.check_shared(
                "key:" + digest.hex()[:16] if static else address, units
            )
            return (await gateway.identify(req) if quota.ok and gated else None), quota
        capacity = 64 if address == "unattributed" else min(64, self.max_requests)
        with self._lock:
            pending = self._verifying.get(address, 0)
            if pending >= capacity:
                return None, RateDecision(False, self.max_requests, 0, _now() + 1000)
            self._verifying[address] = pending + 1
        try:
            try:
                principal = await gateway.identify(req)
            except Exception:
                denied = await self.check_shared("failed:" + address)
                if denied.ok:
                    raise
                return None, denied
            if principal and not principal.anonymous and principal.id:
                key = "principal:" + hashlib.sha256(principal.id.encode()).hexdigest()
                return principal, await self.check_shared(key, units)
            return principal, await self.check_shared("failed:" + address)
        finally:
            with self._lock:
                self._verifying[address] -= 1
                if not self._verifying[address]:
                    del self._verifying[address]
