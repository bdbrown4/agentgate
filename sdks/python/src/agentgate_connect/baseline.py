"""Pin and compare redacted MCP contracts. No business tools are called."""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
from collections.abc import Mapping
from decimal import Decimal

import httpx

from ._protocol import DoctorReport
from ._site import inspect_site
from ._transport import Http, absolute, origin
from ._version import __version__
from .doctor import Doctor

_HINTS = ("readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint")
_PROFILE = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
_NAME = re.compile(r"[a-zA-Z0-9._-]{1,128}")
_SERVER = re.compile(r"[a-zA-Z0-9_.@/ -]{1,200}")
_VERSION = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}")
_HASH = re.compile(r"sha256:[a-f0-9]{64}")
_KEYS = set(
    "kind schemaVersion normalizationVersion agentgate siteUrl endpoint profile auth serverName "
    "serverVersion registryVersion protocolVersion instructions tools".split()
)
_FIELDS = set("name inputSchema outputSchema title description annotations".split())


class BaselineError(ValueError):
    def __init__(self, reason, status="inconclusive"):
        super().__init__(reason)
        self.status = status


def _require(condition, reason="invalid or unsupported baseline"):
    if not condition:
        raise BaselineError(reason)


def _fixed(value):
    message = "expected a fixed HTTPS or loopback HTTP URL without credentials, query or fragment"
    try:
        url = absolute("", value)
        u = httpx.URL(url)
    except (ValueError, httpx.InvalidURL):
        raise BaselineError(message) from None
    _require(
        value in (origin(url)[:-1], url)
        and u.port != 0
        and (u.scheme == "https" or u.host in ("localhost", "127.0.0.1", "::1"))
        and re.fullmatch(rb"[a-zA-Z0-9._~/-]+", u.raw_path)
        and b"//" not in u.raw_path,
        message,
    )
    return origin(url) if u.path == "/" else url


def _number(value):
    f = float(value)
    _require(math.isfinite(f))
    if f == 0:
        return "0"
    # Python and JS both emit shortest round-trippable digits, but use
    # different cutoffs for exponent notation.
    raw = repr(f)
    if 1e-6 <= abs(f) < 1e21:
        return format(Decimal(raw), "f").removesuffix(".0")
    m, _, exp = raw.partition("e")
    return m + "e" + format(int(exp), "+d")


def _order(value):
    return value.encode("utf-16-be")


def _canonical(value, mode="data", depth=0):
    _require(depth <= 128)
    if isinstance(value, dict):

        def nested(k):
            if mode == "map":
                return "schema"
            if mode == "dependentRequired":
                return "values"
            if mode == "schema":
                if k in (
                    "properties",
                    "patternProperties",
                    "$defs",
                    "definitions",
                    "dependentSchemas",
                ):
                    return "map"
                if k == "dependentRequired":
                    return k
                if k in ("allOf", "oneOf", "anyOf"):
                    return "schemas"
                if k in ("enum", "required", "type"):
                    return "values"
                if k in (
                    "additionalProperties",
                    "unevaluatedProperties",
                    "propertyNames",
                    "items",
                    "prefixItems",
                    "additionalItems",
                    "unevaluatedItems",
                    "contains",
                    "not",
                    "if",
                    "then",
                    "else",
                    "contentSchema",
                ):
                    return "schema"
            return "data"

        return (
            "{"
            + ",".join(
                json.dumps(k, ensure_ascii=False) + ":" + _canonical(value[k], nested(k), depth + 1)
                for k in sorted(value, key=_order)
            )
            + "}"
        )
    if isinstance(value, list):
        child = "schema" if mode in ("schema", "schemas") else "data"
        parts = [_canonical(v, child, depth + 1) for v in value]
        if mode in ("schemas", "values"):
            parts.sort(key=_order)
        return "[" + ",".join(parts) + "]"
    if type(value) in (int, float):
        return _number(value)
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _hash(value, mode="data"):
    return "sha256:" + hashlib.sha256(_canonical(value, mode).encode("utf-8")).hexdigest()


def _text_hash(source, key):
    if key not in source:
        return None
    _require(isinstance(source[key], str), "invalid text in the advertised contract")
    return _hash(source[key])


def _tool(t):
    hints = t.get("annotations")
    annotations = None
    if isinstance(hints, dict):
        annotations = {k: hints.get(k) for k in _HINTS}
        annotations["other"] = _hash({k: v for k, v in hints.items() if k not in _HINTS})
    return {
        "name": t["name"],
        "annotations": annotations,
        "title": _text_hash(t, "title"),
        "description": _text_hash(t, "description"),
        "inputSchema": _hash(t["inputSchema"], "schema"),
        "outputSchema": _hash(t["outputSchema"], "schema") if "outputSchema" in t else None,
    }


def _matches(value, pattern):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _validate(value):
    _require(
        isinstance(value, dict) and value.keys() == _KEYS and value["kind"] == "agentgate-baseline"
    )
    _require(
        all(
            type(value[k]) is int and value[k] == 1
            for k in ("schemaVersion", "normalizationVersion")
        )
    )
    for k, regex in (("agentgate", _VERSION), ("profile", _PROFILE), ("protocolVersion", _VERSION)):
        _require(_matches(value[k], regex))
    _require(
        value["auth"] in ("authorization", "x-api-key", "anonymous")
        and value["registryVersion"] is None
    )
    for k, regex in (("serverName", _SERVER), ("serverVersion", _VERSION), ("instructions", _HASH)):
        _require(value[k] is None or _matches(value[k], regex))
    for k in ("siteUrl", "endpoint"):
        _require(_fixed(value[k]) == value[k])
    _require(origin(value["endpoint"]) == origin(value["siteUrl"]))
    _require(isinstance(value["tools"], list) and len(value["tools"]) <= 4096)
    seen = set()
    for t in value["tools"]:
        _require(isinstance(t, dict) and t.keys() == _FIELDS and _matches(t["name"], _NAME))
        _require(t["name"] not in seen and _matches(t["inputSchema"], _HASH))
        seen.add(t["name"])
        _require(
            all(
                t[k] is None or _matches(t[k], _HASH)
                for k in ("outputSchema", "description", "title")
            )
        )
        a = t["annotations"]
        if a is not None:
            _require(
                isinstance(a, dict)
                and a.keys() == {*_HINTS, "other"}
                and _matches(a["other"], _HASH)
            )
            _require(all(a[k] is None or isinstance(a[k], bool) for k in _HINTS))


class _ContractHttp(Http):
    """Keep raw evidence local to capture. Enforce pin before transport."""

    def __init__(self, client, site, timeout, headers, pin):
        super().__init__(client, site, timeout, headers)
        self.pin = pin
        self.card = site.rstrip("/") + "/.well-known/mcp-server-card.json"
        self.blocked = None
        self.info = {}
        self.tools = None

    async def fetch(self, url, method="GET", headers=None, body=None, *, anonymous=False, **kw):
        rpc = method == "POST"
        if rpc and self.pin and url != self.pin:
            self.blocked = "MCP endpoint changed"
            raise ValueError()
        allowed = url == (self.pin if rpc else self.card)
        page = await super().fetch(
            url, method, headers, body, anonymous=anonymous or not allowed, **kw
        )
        if rpc and 300 <= page.status < 400:
            self.blocked = "MCP endpoint redirected"
            raise ValueError()
        return page

    async def request(self, method, params):
        result = await super().request(method, params)
        if method in ("initialize", "server/discover"):
            self.info = result
        if method == "tools/list":
            if self.tools is None:
                self.tools = []
            self.tools.extend(result["tools"])
        return result


def _check_ids(labels, *secrets):
    for secret in secrets:
        if secret:
            _require(
                not any(v and (v == secret or (len(secret) >= 4 and secret in v)) for v in labels),
                "credential material in an identifier",
            )


async def _collect(site, *, profile, timeout_ms=5000, endpoint=None, headers=None, approved=None):
    site = _fixed(site)
    _require(_matches(profile, _PROFILE), "expected a short profile name")
    opts = Doctor(timeout_ms=timeout_ms)
    auth, secret = "anonymous", ""
    if headers is not None:
        _require(
            isinstance(headers, Mapping) and len(headers) == 1, "expected one credential header"
        )
        key, raw = next(iter(headers.items()))
        auth = key.lower()
        _require(
            auth in ("authorization", "x-api-key")
            and _matches(raw, re.compile(r"[ -~]+"))
            and raw.strip()
        )
        headers = {auth: raw.strip()}
        secret = re.sub(r"^[^ ]+ +", "", raw.strip()) if auth == "authorization" else raw.strip()
    pin = _fixed(endpoint) if endpoint is not None else None
    if approved is not None:
        _validate(approved)
        _require(
            approved["profile"] == profile and approved["auth"] == auth,
            "caller profile or credential type differs",
        )
        _require(approved["siteUrl"] == site, "site or base path differs")
        _require(pin is None or pin == approved["endpoint"], "endpoint pin conflicts with baseline")
        pin = approved["endpoint"]
    _require(not pin or origin(pin) == origin(site), "endpoint must be on the site origin")
    _require(not headers or pin, "credentialed capture requires an explicit endpoint")
    _check_ids(
        [profile, site, pin, *(v["name"] for v in (approved or {}).get("tools", []))], secret
    )
    report = DoctorReport("http")
    async with asyncio.timeout(max(30, timeout_ms / 500)):
        async with httpx.AsyncClient(timeout=timeout_ms / 1000, trust_env=False) as client:
            h = _ContractHttp(client, site, timeout_ms / 1000, headers or {}, pin)
            await inspect_site(report, h, opts)
    if h.blocked or (pin and pin != h.url):
        raise BaselineError(h.blocked or "MCP endpoint changed", "blocked")
    tools = h.tools
    listed = any(c.id == "mcp.tools-list" and c.status in ("pass", "warn") for c in report.checks)
    if tools is None or not report.handshake or report.incomplete or not listed:
        raise BaselineError("incomplete MCP evidence")
    if not report.ok:
        raise BaselineError("Doctor checks failed. Run Doctor to review the findings.", "blocked")
    server = h.info.get(
        "serverInfo", h.info.get("_meta", {}).get("io.modelcontextprotocol/serverInfo", {})
    )
    value = {
        "kind": "agentgate-baseline",
        "schemaVersion": 1,
        "normalizationVersion": 1,
        "agentgate": __version__,
        "siteUrl": site,
        "endpoint": h.url,
        "profile": profile,
        "auth": auth,
        "serverName": server.get("name"),
        "serverVersion": server.get("version"),
        "registryVersion": None,
        "protocolVersion": h.version,
        "instructions": _text_hash(h.info, "instructions"),
        "tools": [_tool(t) for t in sorted(tools, key=lambda t: t["name"])],
    }
    _validate(value)
    _check_ids(
        [value["serverName"], value["serverVersion"], h.version, *(t["name"] for t in tools)],
        secret,
        h.session,
    )
    return value


async def capture_baseline(
    site_url: str,
    *,
    profile: str,
    timeout_ms: int = 5000,
    endpoint: str | None = None,
    headers: Mapping[str, str] | None = None,
) -> dict:
    """Capture a private candidate. A credential requires a fixed same-origin endpoint."""
    try:
        return await _collect(
            site_url, profile=profile, timeout_ms=timeout_ms, endpoint=endpoint, headers=headers
        )
    except BaselineError:
        raise
    except Exception:
        raise BaselineError("could not collect a valid MCP contract") from None


def _changes(old, new):
    for key in ("serverVersion", "instructions"):
        if old[key] != new[key]:
            yield {"field": key}
    before, after = ({t["name"]: t for t in v["tools"]} for v in (old, new))
    for name in sorted(before.keys() | after.keys()):
        if name not in before or name not in after:
            yield {"tool": name, "field": "added" if name not in before else "removed"}
            continue
        a, b = before[name], after[name]
        for key in ("title", "description", "inputSchema", "outputSchema"):
            if a[key] != b[key]:
                yield {"tool": name, "field": key}
        left, right = a["annotations"] or {}, b["annotations"] or {}
        if left.get("other") != right.get("other"):
            yield {"tool": name, "field": "annotations"}
        for key in _HINTS:
            if left.get(key) != right.get(key):
                yield {
                    "tool": name,
                    "field": "annotations." + key,
                    "before": left.get(key),
                    "after": right.get(key),
                }


async def compare_baseline(
    site_url: str,
    approved: dict,
    *,
    profile: str,
    timeout_ms: int = 5000,
    endpoint: str | None = None,
    headers: Mapping[str, str] | None = None,
) -> dict:
    """Compare against immutable, previously reviewed evidence. Returns a redacted result."""

    def result(state, reason, changes=()):
        return {
            "kind": "agentgate-baseline-comparison",
            "schemaVersion": 1,
            "status": state,
            "reason": reason,
            "changes": list(changes),
            "toolCalls": 0,
        }

    try:
        snapshot = json.loads(json.dumps(approved, allow_nan=False))
        _require(snapshot is not None)
        live = await _collect(
            site_url,
            profile=profile,
            timeout_ms=timeout_ms,
            endpoint=endpoint,
            headers=headers,
            approved=snapshot,
        )
        if live["serverName"] != snapshot["serverName"]:
            return result("blocked", "server identity changed", [{"field": "serverName"}])
        if live["protocolVersion"] != snapshot["protocolVersion"]:
            return result(
                "review",
                "negotiated protocol changed. Review before comparing contracts.",
                [{"field": "protocolVersion"}],
            )
        changes = list(_changes(snapshot, live))
        return (
            result("review", "MCP contract changed", changes)
            if changes
            else result("pass", "MCP contract matches")
        )
    except BaselineError as exc:
        return result(exc.status, str(exc))
    except Exception:
        return result("inconclusive", "could not collect a valid MCP contract")
