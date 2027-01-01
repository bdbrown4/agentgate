"""Private federation configuration and observations. Reports never grant access."""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from threading import RLock

from .baseline import _canonical, _order
from ._version import __version__
from .gateway import ConfigurationError


def _require(value):
    if not value:
        raise ConfigurationError("Invalid federation declaration or inventory")


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _hash(value):
    return "sha256:" + sha256(value.encode()).hexdigest()


def _json(item):
    return json.dumps(item, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _identifier(value):
    return value if re.fullmatch("[a-zA-Z0-9_.:-]{1,160}", value) else "#" + _hash(value)


def _scopes(items):
    return sorted(set(_identifier(k) for k in items))


def _label(value):
    _require(isinstance(value, str) and re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9 _.:#-]{0,95}", value))
    return value


def _timestamp(value):
    _require(
        isinstance(value, str)
        and re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z", value
        )
    )
    return datetime.fromisoformat(value).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _review(data):
    _require(isinstance(data, dict))
    out = {
        "credentialStatus": data.get("credentialStatus", "unknown"),
        "reviewStatus": data.get("reviewStatus", "unknown"),
    }
    _require(out["credentialStatus"] in ("active", "revoked", "not-applicable", "unknown"))
    _require(out["reviewStatus"] in ("approved", "pending", "retired", "unknown"))
    for key in ("owner", "reviewRef", "dataClass", "reviewedAt", "expiresAt"):
        if key in data:
            out[key] = (_timestamp if key.endswith("At") else _label)(data[key])
    return out


_KEY = r"(mcp|a2a):[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}"


def _operation(source, key, approvals):
    local = source.namespace + "__" + key
    mcp = source.protocol == "mcp"
    cfg = source.selection[key] if mcp else source.access
    required = getattr(approvals, "require", ()) or ()
    row = dict(
        remoteName=_identifier(key),
        localName=_identifier(local),
        access="public" if cfg.get("public") else "scoped",
        scopes=_scopes(cfg.get("scopes", [])),
        approval="not-applicable",
    )
    if mcp:
        row["approval"] = (
            "required"
            if cfg.get("requiresApproval")
            or not callable(required)
            and ("*" in required or local in required)
            else "conditional"
            if callable(required)
            else "not-required"
        )
        if "annotations" in cfg:
            hints = cfg["annotations"].copy()
            if "title" in hints:
                row["titleFingerprint"] = _hash(hints.pop("title"))
            row["annotations"] = hints
    return row


class FederationInventory:
    """Use one recorder per startup. plan and snapshot return independent private copies."""

    def __init__(self, deployment: str, metadata: dict | None = None):
        self._deployment = _label(deployment)
        self._metadata = {}
        for key, value in (metadata or {}).items():
            _require(re.fullmatch(_KEY, key))
            self._metadata[key] = _review(value)
        self._lock = RLock()
        self._report = self._plan = None

    def _begin(self, g, sources):
        with self._lock:
            _require(self._report is None)
            rows = []
            for s in sources:
                mode = s.enabled
                info = dict(
                    protocol=s.protocol,
                    namespace=s.namespace,
                    metadata=self._metadata.get(s.protocol + ":" + s.namespace, _review({})),
                    status="configured",
                    configuredProtocol=s.version,
                    observedProtocol=None,
                    protocolEvidence="unknown",
                    reportedVersion=None,
                    destinationFingerprint=_hash(_json([s.url, s.card])),
                    contractFingerprint=None,
                    transport="restricted-https"
                    if s.origins is not None or s.pin_public
                    else "custom"
                    if s.transport
                    else "default",
                    switchMode="dynamic"
                    if callable(mode)
                    else "enabled"
                    if mode
                    else "disabled"
                    if mode is False
                    else "unconfigured",
                    serviceHeaders=s.headers is not None,
                    authenticationRequired=bool(g.required),
                    gatewayScopes=_scopes(g.a2a.options.get("scopes", []))
                    if s.protocol == "a2a"
                    else [],
                    operations=[
                        _operation(s, k, g.approvals) for k in sorted(s.selection, key=_order)
                    ],
                    lastSwitch=None,
                    lastExchange=None,
                )
                rows.append(info)
                s.observation = info
                s.inventory = self
            self._report = dict(
                kind="agentgate-federation-inventory",
                schemaVersion=1,
                agentgate=__version__,
                deployment=self._deployment,
                capturedAt=_now(),
                status="initializing",
                sources=rows,
            )
            self._plan = deepcopy({**self._report, "status": "planned"})

    def _finish(self, status):
        with self._lock:
            self._report["status"] = status
            for source in self._report["sources"]:
                if source["status"] == "configured":
                    source["status"] = {"ready": "imported", "disabled": "disabled"}.get(
                        status, "not-imported"
                    )

    def plan(self) -> dict:
        with self._lock:
            _require(self._plan)
            return deepcopy(self._plan)

    def snapshot(self) -> dict:
        with self._lock:
            _require(self._report)
            return deepcopy(self._report)

    def summary(self) -> dict:
        report = self.snapshot()
        states = [s["status"] for s in report["sources"]]
        return dict(
            status=report["status"],
            configured=len(states),
            **{k: states.count(k) for k in ("imported", "failed", "disabled")},
        )


def _version(protocol, version, negotiated=False):
    info = {}
    if isinstance(protocol, str) and re.fullmatch("[0-9][0-9.-]{0,23}", protocol):
        info.update(
            observedProtocol=protocol, protocolEvidence="negotiated" if negotiated else "advertised"
        )
    if (
        isinstance(version, str)
        and len(version) <= 64
        and re.fullmatch(r"v?\d+(\.\d+){0,3}([-+][\w.+-]+)?", version, re.ASCII)
    ):
        info["reportedVersion"] = version
    return info


def _contract(items):
    try:
        parts = []
        for item in items:
            if "inputSchema" in item:
                spec = [
                    item["name"],
                    item.get("title"),
                    item.get("description"),
                    _canonical(item["inputSchema"], "schema"),
                    _canonical(item["outputSchema"], "schema") if "outputSchema" in item else None,
                ]
            else:
                spec = [item["id"], item["name"], item["description"], item["tags"]]
            parts.append(_json(spec))
        return _hash(_json(sorted(parts, key=_order)))
    except (KeyError, TypeError, ValueError, RecursionError):
        return None


def _index(report):
    _require(
        isinstance(report, dict)
        and report.get("kind") == "agentgate-federation-inventory"
        and type(report.get("schemaVersion")) is int
        and report["schemaVersion"] == 1
        and isinstance(report.get("sources"), list)
        and report.get("status") in ("planned", "initializing", "ready", "failed", "disabled")
    )
    _label(report.get("deployment"))
    rows = {}
    for r in report["sources"]:
        _require(isinstance(r, dict))
        key = f"{r.get('protocol')}:{r.get('namespace')}"
        ops = r.get("operations")
        _require(
            key not in rows
            and re.fullmatch(_KEY, key)
            and re.fullmatch("sha256:[0-9a-f]{64}", r.get("destinationFingerprint", ""))
            and isinstance(ops, list)
            and ops
            and all(isinstance(o, dict) and isinstance(o.get("localName"), str) for o in ops)
            and len({o["localName"] for o in ops}) == len(ops)
        )
        rows[key] = r
    return rows


def _incomplete(r):
    if r["status"] == "planned":
        return any(s.get("status") != "configured" for s in r["sources"])
    return r["status"] != "ready" or any(
        s.get("status") != "imported"
        or not re.fullmatch("sha256:[0-9a-f]{64}", s.get("contractFingerprint") or "")
        for s in r["sources"]
    )


def compare_federation_inventories(approved: dict, candidate: dict) -> dict:
    """Compare observations of one deployment. Metadata edits alone do not change routing."""
    old, new = _index(approved), _index(candidate)
    _require(approved["deployment"] == candidate["deployment"])
    plans = "planned" in (approved["status"], candidate["status"])
    changes = []
    for key in sorted(old.keys() | new.keys()):
        a, b = old.get(key), new.get(key)
        prev, nxt = ({o["localName"]: o for o in (s or {}).get("operations", [])} for s in (a, b))
        added, removed = sorted(nxt.keys() - prev.keys()), sorted(prev.keys() - nxt.keys())
        fields = []

        def check(name, props, left=a, right=b):
            if name not in fields and any(
                _canonical(left.get(p)) != _canonical(right.get(p)) for p in props.split()
            ):
                fields.append(name)

        if not a or not b:
            fields.append("added" if b else "removed")
        else:
            check("destination", "destinationFingerprint")
            if added or removed:
                fields.append("selection")
            check("access", "authenticationRequired gatewayScopes")
            for name in sorted(prev.keys() & nxt.keys()):
                for field, props in [
                    ("selection", "remoteName"),
                    ("access", "access scopes"),
                    ("approval", "approval"),
                    ("annotations", "annotations titleFingerprint"),
                ]:
                    check(field, props, prev[name], nxt[name])
            check("transport", "transport serviceHeaders")
            check("switch", "switchMode")
            check("protocol", "configuredProtocol")
            if not plans:
                check("availability", "status")
                check("protocol", "observedProtocol protocolEvidence")
                check("contract", "contractFingerprint")
                check("version", "reportedVersion")
            check("metadata", "metadata")
        if fields:
            protocol, namespace = key.split(":", 1)
            changes.append(
                dict(
                    protocol=protocol,
                    namespace=namespace,
                    fields=fields,
                    addedOperations=added,
                    removedOperations=removed,
                )
            )
    partial = _incomplete(approved) or _incomplete(candidate)
    return dict(
        coverage="plan" if plans else "imports",
        incomplete=partial,
        changes=changes,
        reviewRequired=partial or any(f != "metadata" for c in changes for f in c["fields"]),
    )
