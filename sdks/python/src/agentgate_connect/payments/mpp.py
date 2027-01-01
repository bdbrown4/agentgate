"""HTTP Payment challenge codecs and one-time delivery leases.

Verification handles evidence. The application reports fulfillment separately.
All tokens handed through these functions are sensitive.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import math
import os
import re
import time
from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime
from typing import Protocol
from uuid import uuid4

from .._protocol import strict_json
from ..gateway import invoke
from ..operations import stable_stringify as jcs
from ..state import StateStore
from .money import now_ms, stamp

MPP_DRAFT = "draft-httpauth-payment-01"
MPP_MCP_BINDING = "draft-payment-transport-mcp-00"
HEADER = "Payment-Authorization"
_ORDER = (
    "realm",
    "id",
    "method",
    "intent",
    "request",
    "expires",
    "digest",
    "description",
    "opaque",
    "header",
)
_PARAM = re.compile(r'([a-zA-Z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*(?=\S)|$)')
_CTRL = re.compile(r"[\x00-\x1f\x7f]")


class MppError(ValueError):
    """Expose a stable failure code. Never echo provider exceptions."""

    def __init__(self, code, receipt=None):
        super().__init__(code)
        self.code = code
        self.receipt = receipt


def _check(valid, code="malformed"):
    if not valid:
        raise MppError(code)


def _b64(b):
    return urlsafe_b64encode(b).rstrip(b"=").decode()


def _encode(value):
    return _b64(
        json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode()
    )


def _equal(a, b):
    return isinstance(a, str) and isinstance(b, str) and hmac.compare_digest(a.encode(), b.encode())


def mac(message, key):
    return hmac.digest(key.encode(), message.encode(), "sha256")


def sha(value):
    return _b64(hashlib.sha256(value if isinstance(value, bytes) else value.encode()).digest())


def serialize_challenge(challenge: dict) -> str:
    _check(
        isinstance(challenge, dict)
        and all(isinstance(v, str) and not _CTRL.search(v) for v in challenge.values())
    )
    _check("header" not in challenge or challenge["header"] == HEADER)
    _check(all(challenge.get(k) for k in _ORDER[:5]))
    return "Payment " + ", ".join(
        k + "=" + json.dumps(challenge[k], ensure_ascii=False) for k in _ORDER if challenge.get(k)
    )


def parse_challenge(value: str) -> dict:
    _check(
        isinstance(value, str) and len(value) <= 65536 and not _CTRL.search(value.replace("\t", ""))
    )
    m = re.fullmatch(r"(?ai:payment)\s+(.+)", value.strip())
    if m is None:
        raise MppError("malformed")
    text = m[1]
    pos = 0
    fields = {}
    while pos < len(text):
        item = _PARAM.match(text, pos)
        if item is None:
            raise MppError("malformed")
        key = item[1].lower()
        _check(key not in fields and not _CTRL.search(item[2]))
        fields[key] = re.sub(r"\\(.)", r"\1", item[2])
        pos = item.end()
    _check(all(fields.get(k) for k in _ORDER[:5]))
    _check("header" not in fields or fields["header"] == HEADER)
    return {k: fields[k] for k in _ORDER if fields.get(k)}


def encode_credential(credential: dict) -> str:
    return _encode(credential)


def decode_credential(value: str) -> dict:
    _check(isinstance(value, str) and len(value) <= 1048576)
    raw = re.sub(r"(?ai)^payment\s+", "", value).strip()
    try:
        buf = urlsafe_b64decode(raw + "=" * (-len(raw) % 4))
        _check(_b64(buf) == raw)
        item = strict_json(buf)
        _check(isinstance(item, dict) and isinstance(item.get("payload"), dict))
        if isinstance(item.get("challenge"), dict):
            item["challenge"] = serialize_challenge(item["challenge"])
        _check(isinstance(item.get("challenge"), str))
        return item
    except (ValueError, RecursionError, UnicodeError):
        raise MppError("malformed") from None


def encode_receipt(receipt: dict) -> str:
    return _encode(receipt)


class MppMethod(Protocol):
    """Raise MppError('verification_failed') only for a definite refusal.

    Other failures are ambiguous. Advertise idempotent=True only if re-sending
    the same proof with the same challenge ID can never incur a second charge.
    """

    def capabilities(self) -> dict: ...
    def verify(self, challenge: dict, payload: dict): ...


class SandboxMppMethod:
    """Simulated bearer proofs. Never use this method for settlement."""

    idempotent = True

    def __init__(self, secret=None):
        if os.getenv("AGENTGATE_ALLOW_SANDBOX") != "1" or (
            not secret and os.getenv("NODE_ENV") == "production"
        ):
            raise ValueError(
                "Simulated payments require AGENTGATE_ALLOW_SANDBOX=1 and a private secret in production"
            )
        self._secret = secret or os.urandom(32).hex()

    def capabilities(self):
        return {"name": "sandbox", "versions": ["1"], "simulated": True}

    def issue(self, challenge_id):
        return {"proof": _b64(mac(challenge_id, self._secret))}

    def verify(self, challenge, payload):
        _check(
            _equal(self.issue(challenge["id"])["proof"], payload.get("proof")),
            "verification_failed",
        )
        return {"reference": "mpp_sbx_" + challenge["id"][:16]}


class Mpp:
    """Challenge issuer and shared-store coordinator for one payment realm."""

    def __init__(
        self,
        store: StateStore,
        *,
        realm: str,
        challenge_key: str,
        methods: list[MppMethod],
        default_method: str,
        intent="charge",
        ttl_seconds=300,
        lease_seconds=30,
        now=now_ms,
    ):
        if "|" in realm:
            raise ValueError("An MPP realm cannot contain |")
        if (
            not realm
            or _CTRL.search(realm)
            or not challenge_key
            or any(not math.isfinite(n) or n <= 0 for n in (ttl_seconds, lease_seconds))
            or not all(callable(getattr(store, k, None)) for k in ("add", "compare_and_set"))
        ):
            raise ValueError("MPP requires a realm, key, positive lifetime and atomic store")
        self.store = store
        self.realm, self._key = realm, challenge_key
        self.default_method, self.intent = default_method, intent
        self.now, self.ttl_seconds, self.lease_ms = now, ttl_seconds, lease_seconds * 1000
        self._retention = max(ttl_seconds + 60, lease_seconds * 2 + 60)
        self._methods: dict[str, MppMethod] = {}
        for method in methods:
            self._methods.setdefault(method.capabilities()["name"], method)
        self.method(default_method)

    def method(self, name):
        if name not in self._methods:
            raise MppError("unsupported_method")
        return self._methods[name]

    def _id(self, c):
        slots = ["mpp1"] + [
            c.get(k, "")
            for k in ("realm", "method", "intent", "request", "expires", "digest", "opaque")
        ]
        if "header" in c:
            slots.append(c["header"])
        _check(not any("|" in s or _CTRL.search(s) for s in slots))
        return mac("|".join(slots), self._key).hex()[:32]

    def issue(
        self, request: dict, *, method=None, description=None, opaque=None, header=None
    ) -> dict:
        method = self.default_method if method is None else method
        self.method(method)
        text = jcs(request)
        c = {
            "realm": self.realm,
            "method": method,
            "intent": self.intent,
            "request": _b64(text.encode()),
            "expires": stamp(self.now() + self.ttl_seconds * 1000),
            "digest": "sha-256=" + sha(text),
        }
        if opaque is None:
            opaque = _encode({"nonce": str(uuid4())})
        if opaque:
            c["opaque"] = opaque
        if description:
            c["description"] = description
        if header:
            c["header"] = header
        c["id"] = self._id(c)
        serialize_challenge(c)
        return c

    def _bind(self, request, amount, principal):
        result = dict(request, amount=amount)
        result.pop("agAccount", None)
        if principal and not principal.anonymous:
            result["agAccount"] = _b64(
                mac(jcs(["subject", principal.tenant or "", principal.id]), self._key)
            )
        return result

    async def verify(self, value: str, request: dict, *, method=None, transport=None):
        """Consume a credential once. A retry can own a new delivery claim only."""
        cred = decode_credential(value)
        try:
            c = parse_challenge(cred["challenge"])
        except MppError:
            raise MppError("invalid_challenge") from None
        _check(
            transport is None or (c.get("header") or "Authorization") == transport,
            "invalid_challenge",
        )
        _check(method is None or method == c["method"], "method_mismatch")
        key = c["id"]
        _check(
            _equal(key, self._id(c)) and c["realm"] == self.realm and c["intent"] == self.intent,
            "invalid_challenge",
        )
        _check(c["request"] == _b64(jcs(request).encode()), "request_mismatch")
        expired = datetime.fromisoformat(c["expires"]).timestamp() * 1000 < self.now()
        verifier = self.method(c["method"])
        proof = sha(jcs(cred["payload"]))
        used = "mpp:used:" + key
        idempotent = (
            getattr(verifier, "idempotent", False) is True
            or verifier.capabilities().get("idempotent") is True
        )
        try:
            if await self.outcome(key) or await self.store.get("mpp:accepted:" + key):
                return await self._recover(c, proof)
            prior = await self.store.get(used)
            if isinstance(prior, str):
                _check(_equal(prior, proof), "verification_failed")
                if expired or not idempotent:
                    return await self._recover(c, proof)
                retry = "mpp:retry:" + key
                if not await self.store.compare_and_set(retry, proof, False, self._retention):
                    return await self._recover(c, proof)
                # An ambiguous retry must never replace the original evidence.
                _check(_equal(await self.store.get("mpp:payload:" + key), proof), "in_progress")
                if await self.outcome(key) or await self.store.get("mpp:accepted:" + key):
                    return await self._recover(c, proof)
            else:
                _check(not expired, "expired")
                if not await self._prepare(key, prior, proof):
                    return await self._recover(c, proof)
        except MppError:
            raise
        except Exception:
            raise MppError("in_progress") from None

        try:
            approved = await invoke(verifier.verify, dict(c), cred["payload"])
            ref = approved["reference"]
            _check(isinstance(ref, str) and ref.strip(), "in_progress")
        except Exception as exc:
            if isinstance(exc, MppError) and exc.code == "verification_failed" and not exc.receipt:
                try:
                    released = {"status": "released", "owner": str(uuid4())}
                    if await self.store.compare_and_set(
                        "mpp:payload:" + key, proof, released, self._retention
                    ):
                        await self.store.compare_and_set(
                            used, proof, {"status": "released"}, self._retention
                        )
                except Exception:
                    pass
                raise
            try:
                if idempotent:
                    await self.store.set("mpp:retry:" + key, proof, self._retention)
            except Exception:
                pass
            raise MppError(
                "in_progress", getattr(exc, "receipt", None) if isinstance(exc, MppError) else None
            ) from None
        receipt = {
            "status": "success",
            "method": c["method"],
            "timestamp": stamp(self.now()),
            "reference": ref,
        }
        # The provider has accepted. Never unwind the evidence or issue another
        # challenge, even when the store has lost the reply to a committed write.
        for delay in (0, 0.01, 0.04, 0.1):
            if delay:
                await asyncio.sleep(delay)
            try:
                await self.store.set("mpp:accepted:" + key, receipt, self._retention)
                return await self._begin(c, receipt) or await self._recover(c, proof)
            except MppError:
                raise
            except Exception:
                continue
        raise MppError("in_progress", receipt)

    async def _prepare(self, key, prior, proof):
        """Reserve a short pre-provider lease. Only its owner may start verification."""
        if prior is not None and prior != {"status": "released"}:
            return False
        used = "mpp:used:" + key
        lease = {"proof": proof, "owner": str(uuid4()), "status": "preparing"}
        try:
            won = (
                await self.store.add(used, lease, 10)
                if prior is None
                else await self.store.compare_and_set(used, prior, lease, 10)
            )
            if not won:
                return False
            if await self.outcome(key) or await self.store.get("mpp:accepted:" + key):
                await self.store.compare_and_set(used, lease, {"status": "released"}, 1)
                return False
            payload = "mpp:payload:" + key
            old = await self.store.get(payload)
            if (
                old is not None
                and old != proof
                and not (isinstance(old, dict) and old.get("status") == "released")
            ):
                raise MppError("verification_failed")
            if await self.store.get(used) != lease or not await self._mark(payload, old, proof):
                raise MppError("in_progress")
            try:
                return await self.store.compare_and_set(used, lease, proof, self._retention)
            except Exception:
                # Re-read evidence alone cannot prove which worker committed it.
                raise MppError("in_progress") from None
        except BaseException:
            try:
                await self.store.compare_and_set(used, lease, {"status": "released"}, 1)
            except Exception:
                pass
            raise

    async def _begin(self, c, receipt):
        key = c["id"]
        claim = {"token": str(uuid4()), "at": self.now()}
        row = {"receipt": receipt, "delivered": {}, "status": "pending", "claim": claim}
        if not await self.store.add("mpp:outcome:" + key, row, self._retention):
            return None
        # The outcome carries a fallback lease if the worker stops here.
        try:
            await self.store.add("mpp:claim:" + key, claim, self._retention)
        except Exception:
            pass
        return {"challenge": c, "receipt": receipt, "claim": claim["token"]}

    async def _recover(self, c, proof):
        key = c["id"]
        presented = await self.store.get("mpp:payload:" + key)
        _check(presented is not None, "in_progress")
        _check(_equal(presented, proof), "verification_failed")
        prior = await self.outcome(key)
        if not prior and (receipt := await self.store.get("mpp:accepted:" + key)):
            if result := await self._begin(c, receipt):
                return dict(result, recovered=True)
            prior = await self.outcome(key)
        _check(prior, "in_progress")
        status = prior.get("status")
        receipt = prior["receipt"]
        if status == "refund-review":
            raise MppError("verification_failed", receipt)
        v = {"challenge": c, "receipt": receipt, "recovered": True}
        if status is None or status == "delivered":
            return v
        try:
            token = await self._claim(key, prior)
        except Exception:
            raise MppError("in_progress", receipt) from None
        if not token:
            raise MppError("in_progress", receipt)
        return dict(v, claim=token)

    async def _claim(self, key, prior):
        # Win the heartbeat marker first. A renewed or replaced marker invalidates
        # this observed snapshot even when the durable outcome hasn't changed.
        index = "mpp:claim:" + key
        held = await self.store.get(index)
        original = prior.get("claim") or {}
        at = max((held or {}).get("at", 0), original.get("at", prior.get("at", 0)))
        if self.now() - at < self.lease_ms and (
            prior["status"] == "pending" or (held and held["token"] != original.get("token"))
        ):
            return None
        mine = {"token": str(uuid4()), "at": self.now()}
        if not await self._mark(index, held, mine):
            return None
        row = {"receipt": prior["receipt"], "delivered": {}, "status": "pending", "claim": mine}
        try:
            if await self.store.compare_and_set("mpp:outcome:" + key, prior, row, self._retention):
                return mine["token"]
        except Exception:
            if await self.outcome(key) == row:
                return mine["token"]
        await self.store.compare_and_set(
            index, mine, held or original or {"token": "", "at": 0}, self._retention
        )
        return None

    async def _mark(self, key, expected, value):
        if expected is None:
            return await self.store.add(key, value, self._retention)
        return await self.store.compare_and_set(key, expected, value, self._retention)

    async def outcome(self, ident):
        return await self.store.get("mpp:outcome:" + ident)

    @staticmethod
    def _owns(v, row):
        return bool(
            v.get("claim")
            and row
            and row.get("status") == "pending"
            and (row.get("claim") or {}).get("token") == v["claim"]
        )

    async def renew(self, verification):
        ident = verification["challenge"]["id"]
        row = await self.outcome(ident)
        if not self._owns(verification, row):
            return False
        key = "mpp:claim:" + ident
        held = await self.store.get(key)
        if held and held["token"] != verification["claim"]:
            return False
        if not await self._mark(key, held, {"token": verification["claim"], "at": self.now()}):
            return False
        # Refresh only unchanged evidence. A late heartbeat must never put
        # a completed outcome back into the pending state.
        if not await self.store.compare_and_set("mpp:outcome:" + ident, row, row, self._retention):
            return False
        for name in ("used", "payload", "accepted"):
            key = "mpp:" + name + ":" + ident
            value = await self.store.get(key)
            if value is not None:
                await self.store.compare_and_set(key, value, value, self._retention)
        return True

    async def _finish(self, v, status, data):
        ident = v["challenge"]["id"]
        deadline = time.monotonic() + max(1, self.lease_ms / 1000)
        while True:
            try:
                row = await self.outcome(ident)
                if not self._owns(v, row):
                    return False
                next_row = {"receipt": row["receipt"], "status": status, "delivered": data}
                if status != "delivered":
                    next_row.update(error="delivery_failed", claim=row["claim"])
                if await self.store.compare_and_set(
                    "mpp:outcome:" + ident, row, next_row, self._retention
                ):
                    return True
            except Exception:
                if time.monotonic() >= deadline:
                    raise
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(0.01)

    async def record(self, verification, delivered):
        return await self._finish(verification, "delivered", delivered)

    async def fail(self, verification, error=None, state="failed"):
        _check(state in ("failed", "refund-review"))
        return await self._finish(verification, state, {})
