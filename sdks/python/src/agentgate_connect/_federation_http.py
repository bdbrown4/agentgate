"""Service-side federation exchanges. No caller request, browser state or automatic redirects."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import re
from collections.abc import Callable
from contextlib import asynccontextmanager
from contextvars import ContextVar
from copy import deepcopy
from time import monotonic
from urllib.parse import urlsplit
from uuid import uuid4

import httpx

from ._http_pool import USER_AGENT, chunks, tls_context
from ._protocol import strict_json
from ._public import public_address, public_client
from .federation_inventory import FederationInventory, _now, _require
from .gateway import ConfigurationError, invoke

_LIMIT = 4 << 20
_RESERVED = {
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "cookie",
    "proxy-authorization",
    "mcp-session-id",
    "mcp-protocol-version",
    "mcp-method",
    "mcp-name",
    "a2a-version",
}
_background: set[asyncio.Task[None]] = set()
# Let the owner of the outer deadline decide whether it fired. In particular,
# event loops may deliver a scheduled callback up to one clock tick early.
exchange_expired: ContextVar[Callable[[], bool]] = ContextVar(
    "federation_expired", default=lambda: False
)


def background(coro):
    async def monitor() -> None:
        try:
            await coro
        except Exception:
            pass

    task = asyncio.create_task(monitor())
    _background.add(task)
    task.add_done_callback(_background.discard)


def endpoint(value, local=False):
    _require(isinstance(value, str) and not re.search(r"[\\\s#\x00-\x1f\x7f]", value))
    try:
        raw = urlsplit(value)
        url = httpx.URL(value)
        _require(
            raw.hostname
            and not raw.username
            and "@" not in raw.netloc
            and not url.userinfo
            and "%" not in raw.netloc
            and "*" not in raw.netloc
            and url.host
            and (
                url.scheme == "https"
                or (
                    local and url.scheme == "http" and url.host in ("localhost", "127.0.0.1", "::1")
                )
            )
        )
        authority = url.scheme + "://" + url.netloc.decode("ascii")
        return (str(url.copy_with(path="/")) if not raw.path else str(url)), authority
    except (TypeError, ValueError, httpx.InvalidURL):
        raise ConfigurationError("Invalid federation URL") from None


def origins(values):
    if values is None:
        return None
    _require(isinstance(values, (list, tuple)))
    result = set()
    for value in values:
        _require(
            isinstance(value, str)
            and re.fullmatch(r"https://[^/?#@\\*\s]+/?", value, re.IGNORECASE)
        )
        _, origin = endpoint(value)
        host = urlsplit(origin).hostname
        try:
            ipaddress.ip_address(host)
        except ValueError:
            _require(not re.fullmatch(r"[0-9.]+", host))
        else:
            _require(public_address(host))
        result.add(origin)
    return frozenset(result)


async def permitted(enabled):
    try:
        return enabled is None or (await invoke(enabled) if callable(enabled) else enabled) is True
    except Exception:
        return False


def _envelope(data, ident):
    if (
        not isinstance(data, dict)
        or data.get("jsonrpc") != "2.0"
        or data.get("id") != ident
        or "error" in data
        or "result" not in data
    ):
        raise ValueError()
    return data["result"]


def _parse(data, *, repair_text=True):
    return strict_json(data.decode("utf-8-sig"), repair_text=repair_text)


async def _read(res, ident, *, repair_text=True):
    mime = res.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    sse = mime == "text/event-stream" and ident is not None
    if (not sse and mime != "application/json" and not mime.endswith("+json")) or int(
        res.headers.get("content-length", "0")
    ) > _LIMIT:
        raise ValueError()
    size = 0
    buffer = bytearray()
    fields = []
    pending_cr = False
    async for chunk in chunks(res, _LIMIT):
        size += len(chunk)
        if size > _LIMIT:
            raise ValueError()
        if not sse:
            buffer.extend(chunk)
            continue
        if pending_cr and chunk.startswith(b"\n"):
            chunk = chunk[1:]
        pending_cr = chunk.endswith(b"\r")
        lines = chunk.replace(b"\r\n", b"\n").replace(b"\r", b"\n").split(b"\n")
        for piece in lines[:-1]:
            buffer.extend(piece)
            line = bytes(buffer)
            buffer.clear()
            if line == b"data" or line.startswith(b"data:"):
                fields.append(line[5:].removeprefix(b" "))
            elif not line and fields:
                payload = b"\n".join(fields)
                fields.clear()
                if not payload:
                    continue
                msg = _parse(payload, repair_text=repair_text)
                if isinstance(msg, dict) and msg.get("id") == ident:
                    return _envelope(msg, ident)
        buffer.extend(lines[-1])
    if sse:
        if buffer.startswith(b"data:"):
            fields.append(bytes(buffer[5:]).removeprefix(b" "))
        return _envelope(_parse(b"\n".join(fields), repair_text=repair_text), ident)
    doc = _parse(bytes(buffer), repair_text=repair_text)
    return doc if ident is None else _envelope(doc, ident)


@asynccontextmanager
async def _response(s, req, limit):
    if s.transport:
        res = await invoke(s.transport, req)
        try:
            yield res
        finally:
            await res.aclose()
        return
    cm = (
        public_client(req, limit)
        if s.origins is not None or s.pin_public
        else httpx.AsyncClient(timeout=limit, trust_env=False, verify=await tls_context())
    )
    async with cm as client:
        res = await client.send(req, stream=True, follow_redirects=False)
        try:
            yield res
        finally:
            await res.aclose()


class Source:
    def __init__(self, protocol, config, allowed, enabled, sink):
        self.protocol = protocol
        self.namespace = config.get("namespace")
        self.version = (
            config.get("protocolVersion", "2025-11-25")
            if protocol == "mcp"
            else config.get("version", "0.3")
        )
        self.loopback = config.get("allowLoopback", False)
        self.pin_public = config.get("_pinPublic") is True
        self.timeout_ms = config.get("timeoutMs")
        self.headers = config.get("headers")
        self.transport = config.get("fetch")
        self.enabled, self.sink, self.origins = enabled, sink, allowed
        self.observation: dict | None = None
        self.inventory: FederationInventory | None = None
        _require(
            isinstance(self.namespace, str)
            and re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}", self.namespace)
            and "__" not in self.namespace
            and type(self.loopback) is bool
            and (
                "timeoutMs" not in config
                or (type(self.timeout_ms) is int and 0 < self.timeout_ms <= 2147483647)
            )
            and all(v is None or callable(v) for v in (self.headers, self.transport))
        )
        self.url, self.origin = endpoint(config.get("url"), self.loopback)
        _require(
            allowed is None
            or (self.origin in allowed and self.transport is None and not self.loopback)
        )
        self.card = None
        if protocol == "a2a":
            path = config.get("cardUrl", "/.well-known/agent-card.json")
            _require(isinstance(path, str) and not re.search(r"[\\\s#\x00-\x1f]", path))
            self.card, origin = endpoint(str(httpx.URL(self.url).join(path)), self.loopback)
            _require(origin == self.origin)
        self.selection = deepcopy(config.get("tools" if protocol == "mcp" else "skills"))
        self.access = deepcopy({k: config[k] for k in ("public", "scopes") if k in config})

    def update(self, **fields):
        if self.inventory is None or self.observation is None:
            return
        with self.inventory._lock:
            self.observation.update(fields)

    def switched(self, outcome):
        self.update(lastSwitch={"outcome": outcome, "at": _now()})

    def observe(self, operation, outcome, start):
        data = {
            "operation": operation,
            "outcome": outcome,
            "durationMs": max(0, int(1000 * (monotonic() - start))),
        }
        if operation != "startup":
            self.update(lastExchange=dict(data, at=_now()))
        if self.sink:
            background(
                invoke(self.sink, dict(data, protocol=self.protocol, namespace=self.namespace))
            )

    async def authorize(self):
        if self.enabled is not None:
            ok = await permitted(self.enabled)
            self.switched("allowed" if ok else "blocked")
            if not ok:
                raise PermissionError()

    async def exchange(self, method, params=None, headers=None, *, notification=False):
        start = monotonic()
        outcome = "ok"
        limit = (self.timeout_ms or 10000) / 1000
        if method == "close":
            limit = min(1.5, limit)
        try:
            async with asyncio.timeout(limit):
                h = {}
                if self.headers:
                    await self.authorize()
                    service = httpx.Headers(await invoke(self.headers))
                    h = {
                        k: v
                        for k, v in service.items()
                        if k.lower() not in _RESERVED and not k.lower().startswith("mcp-param-")
                    }
                verb = {"card": "GET", "close": "DELETE"}.get(method, "POST")
                ident = body = None
                if verb == "POST":
                    data = {"jsonrpc": "2.0", "method": method, "params": params}
                    if not notification:
                        ident = data["id"] = str(uuid4())
                    h.update(
                        {
                            "accept": "application/json, text/event-stream",
                            "content-type": "application/json",
                        }
                    )
                    body = json.dumps(data, allow_nan=False, separators=(",", ":")).encode()
                elif verb == "GET":
                    h["accept"] = "application/json"
                h.update(headers or {})
                destination = self.card if method == "card" else self.url
                if destination is None:
                    raise ConfigurationError("No federation destination for this method")
                req = httpx.Request(verb, destination, headers=h, content=body)
                req.headers.setdefault("user-agent", USER_AGENT)
                req.headers["accept-encoding"] = "identity"
                await self.authorize()
                async with _response(self, req, limit) as res:
                    if not res.is_success and not (
                        verb == "DELETE" and res.status_code in (404, 405)
                    ):
                        raise ValueError()
                    result = (
                        None
                        if notification or verb == "DELETE"
                        else await _read(res, ident, repair_text=method != "tools/list")
                    )
                    return result, res.headers
        except asyncio.CancelledError:
            expired = exchange_expired.get()
            outcome = "timeout" if expired() else "cancelled"
            raise
        except Exception as err:
            outcome = (
                "blocked"
                if isinstance(err, PermissionError)
                else "timeout"
                if isinstance(err, (TimeoutError, httpx.TimeoutException))
                else "failed"
            )
            raise RuntimeError("Federation request failed for " + self.namespace) from None
        finally:
            self.observe(method, outcome, start)


async def can_start(sources):
    if not sources or sources[0].enabled is None:
        return True
    start = monotonic()
    try:
        limit = min([10000] + [s.timeout_ms or 10000 for s in sources]) / 1000
        async with asyncio.timeout(limit):
            decision = "allowed" if await permitted(sources[0].enabled) else "blocked"
    except TimeoutError:
        decision = "timeout"
    for s in sources:
        s.switched(decision)
        if decision != "allowed":
            s.observe("startup", decision, start)
    return decision == "allowed"
