"""Offline policy capture and comparison. Only the aggregate result is suitable for sharing."""

from __future__ import annotations

import json
import re
from collections import Counter
from datetime import datetime, timezone
from hashlib import sha256
from importlib.resources import files
from threading import Lock

from ._version import __version__
from .approval import ApprovalGate
from .oauth import OAuthServer
from .rate_limit import RateLimiter
from .schema import dumps, validate_json_schema

_SCHEMA = json.loads(files(__package__).joinpath("governance.schema.json").read_text("utf-8"))
_AREAS = ("transport", "authentication", "browser", "approvals", "quota", "hooks")
_LISTS = {
    "tools": "name",
    "prompts": "name",
    "resources": "id",
    "skills": "id",
    "declarations": "tool",
}
_INVALID = "Invalid AgentGate governance report."


def _timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class GovernanceCounter:
    """Thread-safe single-worker counts. Neither raw events nor identifiers are retained."""

    def __init__(self):
        self._started = _timestamp()
        self._counts = {"request": 0, "tool_call": 0, "a2a_message": 0, "approval": 0}
        self._saturated = False
        self._lock = Lock()

    def on_event(self, event):
        k = event.get("type")
        with self._lock:
            if k in self._counts:
                if self._counts[k] == 9007199254740991:
                    self._saturated = True
                else:
                    self._counts[k] += 1

    def snapshot(self):
        with self._lock:
            return {
                "source": "onEvent",
                "coverage": "single-worker",
                "startedAt": self._started,
                "endedAt": _timestamp(),
                "counts": dict(self._counts),
                "saturated": self._saturated,
            }


def _hash(value: str):
    return "#" + sha256(value.encode("utf-8")).hexdigest()


def _set_hash(values):
    return _hash(dumps(sorted(set(values), key=lambda x: x.encode("utf-16-be"))))


def _id(value):
    return value if re.fullmatch(r"[a-zA-Z0-9_.:*-]{1,200}", value) else _hash(value)


def _scopes(values):
    return [_id(k) for k in set(values)]


def build_governance_report(
    gateway, *, deployment: str, release: str, declarations=(), activity=None
):
    """Read live registrations and settings. No handler, verifier, matcher or storage calls."""
    g = gateway
    a, q = g.approvals, g.rate_limit
    if (
        (a is not None and not isinstance(a, ApprovalGate))
        or (q is not None and not isinstance(q, RateLimiter))
        or (g.oauth is not None and not isinstance(g.oauth, OAuthServer))
    ):
        raise ValueError("Governance capture requires inspectable gateway services.")
    rules = a.require if a else ()
    mode = (
        "dynamic" if callable(rules) else "all" if "*" in rules else "listed" if rules else "none"
    )
    policy = {
        "transport": {
            "mcp": g.surfaces["mcp"],
            "a2a": g.surfaces["a2a"],
            "explicitToolPolicy": g.strict,
            "a2aScopes": _scopes(g.a2a.options.get("scopes", ())),
        },
        "authentication": {
            "required": g.required,
            "staticKeys": bool(g.keys),
            "verify": g.verify is not None,
            "oauth": g.oauth is not None,
            "oauthWildcardScope": bool(g.oauth and g.oauth._wild),
            "authenticators": len(g.authenticators),
        },
        "browser": {
            "corsWildcard": g.wildcard,
            "allowPrivateNetwork": g.allow_private_network,
            "originSet": _set_hash(g.origins | ({"*"} if g.wildcard else set())),
            "additionalMcpHosts": _set_hash(g._additional_hosts),
        },
        "approvals": {
            "require": mode,
            "authenticateApprover": a.authenticate is not None,
            "separateRequester": a.separate,
            "allowAnonymousDecisions": a.allow_anonymous,
            "ttlMs": a.ttl_ms,
        }
        if a
        else None,
        "quota": {
            "max": q.max_requests,
            "windowMs": q.window_ms,
            "trustProxy": q.trust_proxy,
            "storeConfigured": q.store is not None,
        }
        if q
        else None,
        "hooks": {
            "audit": g.on_event is not None,
            "beforeToolCall": g.before is not None,
            "afterToolCall": g.after is not None,
        },
        "skills": [
            {"id": _id(key), "owner": _id(owner)} for key, (owner, _) in g._skills._registrations()
        ],
    }
    for kind, reg in g._entries.items():
        entries: list[dict] = []
        policy[kind] = entries
        for key, (owner, entry) in reg._registrations():
            info = entry.info
            row = {"owner": _id(owner), "consistent": True, "scopes": _scopes(entry.scopes)}
            if kind == "resources":
                row["id"] = _hash(key)
            else:
                row["name"] = _id(key)
            if kind == "tools":
                meta = info.get("annotations", {})
                label = info.get("title", meta.get("title"))
                flag = info.get("requiresApproval", False)
                review = flag or mode == "all" or mode == "listed" and key in rules
                access = "public" if info.get("public") else "legacy"
                if entry.scopes:
                    access = "scoped"
                approval = "conditional" if mode == "dynamic" else "none"
                row.update(
                    access=access,
                    titleDigest=_hash(label) if label is not None else None,
                    readOnlyHint=meta.get("readOnlyHint"),
                    requiresApproval=flag,
                    approval="required" if review else approval,
                )
            entries.append(row)
    return read_governance_report(
        {
            "schemaVersion": 1,
            "kind": "agentgate-governance",
            "source": "gateway",
            "agentgate": __version__,
            "deployment": deployment,
            "release": release,
            "capturedAt": _timestamp(),
            "policy": policy,
            "declarations": list(declarations),
            "activity": activity,
            "limitations": {
                "dynamicRules": "unevaluated",
                "events": "best-effort",
                "businessEffects": "unverified",
            },
        }
    )


def read_governance_report(report):
    """Validate strict keys and cross-field invariants, returning detached, normalized JSON."""
    try:
        r = json.loads(dumps(report))
        if validate_json_schema(_SCHEMA, r, output=True):
            raise ValueError
        policy = r["policy"]
        a = policy["approvals"]
        mode = a["require"] if a else "none"
        policy["transport"]["a2aScopes"].sort()
        for area, key in _LISTS.items():
            rows = (r if area == "declarations" else policy)[area]
            if len({v[key] for v in rows}) != len(rows):
                raise ValueError
            rows.sort(key=lambda v: v[key])
            for v in rows:
                if "scopes" in v:
                    v["scopes"].sort()
        names = {row["name"] for row in policy["tools"]}
        if any(d["tool"] not in names for d in r["declarations"]):
            raise ValueError
        for t in policy["tools"]:
            if (t["access"] == "scoped") != bool(t["scopes"]):
                raise ValueError
            if (
                t["consistent"]
                and policy["transport"]["explicitToolPolicy"]
                and t["access"] == "legacy"
            ):
                raise ValueError
            valid = (
                (["required"] if a else [])
                if t["requiresApproval"] or mode == "all"
                else {"none": ["none"], "listed": ["none", "required"], "dynamic": ["conditional"]}[
                    mode
                ]
            )
            if t["approval"] not in valid:
                raise ValueError
        if r["activity"] and r["activity"]["startedAt"] > r["activity"]["endedAt"]:
            raise ValueError
        return r
    except (TypeError, ValueError, KeyError, RecursionError, OverflowError):
        raise ValueError(_INVALID) from None


def _inconsistent(r):
    return sum(
        not row["consistent"]
        for kind in ("tools", "prompts", "resources")
        for row in r["policy"][kind]
    )


def summarize_governance_report(report):
    """Redact identifiers and declarations, retaining totals and optional observation coverage."""
    r = read_governance_report(report)
    p = r["policy"]
    count = _inconsistent(r)
    access = Counter(t["access"] for t in p["tools"])
    approvals = Counter(t["approval"] for t in p["tools"])
    return dict(
        schemaVersion=1,
        kind="agentgate-governance-summary",
        ok=not count,
        inconsistent=count,
        tools={
            "total": len(p["tools"]),
            "public": access["public"],
            "scoped": access["scoped"],
            "legacy": access["legacy"],
            "approvalRequired": approvals["required"],
            "conditional": approvals["conditional"],
        },
        **{
            k: {"total": len(p[k]), "scoped": sum(bool(v["scopes"]) for v in p[k])}
            for k in ("prompts", "resources")
        },
        skills=len(p["skills"]),
        authenticationRequired=p["authentication"]["required"],
        explicitToolPolicy=p["transport"]["explicitToolPolicy"],
        quota=p["quota"] is not None,
        declarations=len(r["declarations"]),
        activity=r["activity"],
        limitations=r["limitations"],
    )


def compare_governance_reports(approved, candidate):
    """Compare one deployment. Ignore reporting time, SDK version, release and activity."""
    a, b = map(read_governance_report, (approved, candidate))
    if a["deployment"] != b["deployment"]:
        raise ValueError("Governance deployment labels differ.")
    changes: Counter[tuple[str, str]] = Counter()

    def fields(area, x, y):
        if x is None or y is None:
            if x != y:
                changes[area, "configured"] += 1
            return
        for k in _SCHEMA["$defs"][area]["required"]:
            if x[k] != y[k]:
                changes[area, k] += 1

    for area in _AREAS:
        fields(area, a["policy"][area], b["policy"][area])
    for area, key in _LISTS.items():
        old = (a if area == "declarations" else a["policy"])[area]
        new = {row[key]: row for row in (b if area == "declarations" else b["policy"])[area]}
        for row in old:
            if row[key] in new:
                fields(area, row, new.pop(row[key]))
            else:
                changes[area, "removed"] += 1
        if new:
            changes[area, "added"] += len(new)
    total = _inconsistent(a) + _inconsistent(b)
    return {
        "schemaVersion": 1,
        "kind": "agentgate-governance-diff",
        "ok": not changes and not total,
        "inconsistent": total,
        "changes": [{"area": k, "field": f, "count": n} for (k, f), n in changes.items()],
    }
