"""Native, bounded MCP inspection. No transport can opt itself into functional checks."""

from __future__ import annotations

import asyncio
import json
import math
import re
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from ._compact import compact_guidance
from ._guidance import GUIDANCE
from ._version import __version__
from .schema import validate_json_schema
from .search_quality import format_quality, new_quality, score_local, valid_rule

MODERN = "2026-07-28"
LEGACY = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
TOOL = re.compile(r"[A-Za-z0-9_.-][A-Za-z0-9_.:/-]{0,127}")
HINTS = ("readOnlyHint", "destructiveHint", "openWorldHint", "idempotentHint")
META = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientCapabilities": {},
}


def legacy_offered(versions: Any) -> bool:
    """Require an explicit, well-formed offer of a supported older revision."""
    return (
        isinstance(versions, list)
        and all(isinstance(v, str) and v.strip() and v < MODERN for v in versions)
        and any(v in LEGACY for v in versions)
    )


def strict_json(data: bytes | bytearray | str, *, repair_text: bool = False) -> Any:
    def obj(pairs):
        for name, _ in pairs:
            name.encode("utf-8")
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("Duplicate key")
        return result

    def finite(value):
        number = float(value)
        if not math.isfinite(number):
            raise ValueError("Invalid number")
        return number

    try:
        result = json.loads(
            data.decode("utf-8") if isinstance(data, bytes) else data,
            object_pairs_hook=obj,
            parse_constant=finite,
            parse_float=finite,
        )
    except RecursionError as exc:
        raise ValueError("Too deep") from exc

    def check(v, depth):
        if depth > 48:
            raise ValueError("Too deep")
        if isinstance(v, str):
            try:
                v.encode("utf-8")
            except UnicodeEncodeError:
                if not repair_text:
                    raise
                # Only federated output text may be repaired. Keys remain strict.
                return v.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
        if type(v) is int and not math.isfinite(float(str(v))):
            raise ValueError("Invalid number")
        if isinstance(v, list):
            for i, element in enumerate(v):
                v[i] = check(element, depth + 1)
        if isinstance(v, dict):
            for k in v:
                v[k] = check(v[k], depth + 1)
        return v

    return check(result, 0)


@dataclass(frozen=True, slots=True)
class Check:
    id: str
    status: str
    observed: str

    @property
    def discovery_source(self) -> str | None:
        if self.id.startswith("discovery.") and self.observed in (
            "body-link",
            "head-metadata",
            "http-header",
            "conventional-fallback",
            "ai-catalog",
        ):
            return self.observed
        return None

    @property
    def title(self) -> str:
        return self._guidance()[0]

    def _guidance(self) -> tuple[str, str, str]:
        key = self.id
        while key and key not in GUIDANCE:
            key = key.rpartition(".")[0]
        return GUIDANCE[key or "fallback"]

    @property
    def expected(self) -> str:
        return self._guidance()[1]

    @property
    def remediation(self) -> str | None:
        return self._guidance()[2] if self.status in ("warn", "fail") else None


@dataclass
class DoctorReport:
    """A redacted report. Never retains arguments, raw responses, process details or keys."""

    transport: str
    checks: list[Check] = field(default_factory=list)
    listed: list[str] = field(default_factory=list)
    handshake: dict[str, Any] = field(default_factory=dict)
    assessments: dict[str, Any] = field(default_factory=dict)
    tool_calls: int = 0
    incomplete: bool = False
    duration_ms: int = 0
    _start: float = field(default_factory=time.monotonic, repr=False)
    url: str | None = None
    origin: str | None = None

    def add(self, key: str, status: str | bool, detail: str = "") -> None:
        state = status if isinstance(status, str) else ("pass" if status else "fail")
        self.checks.append(Check(key, state, detail or state))

    @property
    def ok(self) -> bool:
        return not self.incomplete and not any(c.status == "fail" for c in self.checks)

    @property
    def exit_code(self) -> int:
        return 2 if self.incomplete else 0 if self.ok else 1

    def finish(self) -> DoctorReport:
        self.duration_ms = round((time.monotonic() - self._start) * 1000)
        return self

    def format(self) -> str:
        """Render a human report without printing process arguments or the contents of a case."""
        lines = ["agentgate doctor " + (self.url or "- local MCP over stdio")]
        counts = {
            s: sum(c.status == s for c in self.checks) for s in ("pass", "warn", "fail", "skip")
        }
        if "searchQuality" in self.assessments:
            lines.append(format_quality(self.assessments["searchQuality"]))
        if "machineReadable" in self.assessments:
            lines.extend([f"origin {self.origin}", "", "MCP assessments (advisory)"])
            for key, title in (
                ("machineReadable", "Machine-readable discovery"),
                ("textOnly", "Text-only discoverability"),
                ("connection", "Connection readiness"),
            ):
                section = self.assessments[key]
                lines.append(f"{section['status']:<5} {title} - {section['summary']}")
                if section.get("guidance"):
                    lines.append("      " + section["guidance"])
            lines.extend([self.assessments["clientNote"], ""])
        lines.append("Checks")
        for check in self.checks:
            line = f"{check.status:<5} {check.id} - {check.title}"
            if check.observed != check.status:
                line += " - " + check.observed
            lines.append(line)
            if check.remediation:
                lines.extend(["      Expected " + check.expected, "      " + check.remediation])
        if self.listed:
            lines.append(
                "Tools  "
                + ", ".join(self.listed[:20])
                + (" ... (see --json)" if len(self.listed) > 20 else "")
            )
        status = "INCOMPLETE" if self.incomplete else "PASS" if self.ok else "FAIL"
        plural = "" if self.tool_calls == 1 else "s"
        lines.append(
            f"{status} - {counts['pass']} passed, {counts['warn']} warning(s), {counts['fail']} failed, "
            f"{counts['skip']} skipped - {self.tool_calls} business tool call{plural} - {self.duration_ms} ms"
        )
        return "\n".join(lines)

    def to_dict(self) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "tool": "agentgate-doctor",
            "agentgate": __version__,
            "engine": "python",
            "transport": self.transport,
            "ok": self.ok,
            "incomplete": self.incomplete,
            **({"url": self.url, "origin": self.origin} if self.url else {}),
            "checks": [
                dict(
                    asdict(c),
                    title=c.title,
                    expected=c.expected,
                    **({"discoverySource": c.discovery_source} if c.discovery_source else {}),
                    **({"remediation": c.remediation} if c.remediation else {}),
                )
                for c in self.checks
            ],
            "summary": {
                s: sum(c.status == s for c in self.checks) for s in ("pass", "warn", "fail", "skip")
            },
            "tools": {"count": len(self.listed), "listed": self.listed},
            "toolCalls": self.tool_calls,
            "durationMs": self.duration_ms,
            **({"handshake": self.handshake} if self.handshake else {}),
            **({"assessments": self.assessments} if self.assessments else {}),
        }


def same(a: Any, b: Any) -> bool:
    if type(a) is not type(b):
        return type(a) in (int, float) and type(b) in (int, float) and a == b
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(same(x, y) for x, y in zip(a, b, strict=True))
    return a == b


def _safe(x: Any) -> bool:
    if isinstance(x, dict):
        return not x.keys() & {"__proto__", "prototype", "constructor"} and all(
            map(_safe, x.values())
        )
    if isinstance(x, list):
        return all(map(_safe, x))
    if type(x) in (float, int):
        return abs(x) <= 9007199254740991
    return True


def case_plan(path: Path | None, allow: tuple[str, ...]) -> list[dict]:
    if path is None and not allow:
        return []
    try:
        if (
            path is None
            or not allow
            or len(set(allow)) != len(allow)
            or str(path).startswith(("//", "\\\\"))
        ):
            raise ValueError()
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
            raise ValueError()
        with path.open("rb") as stream:
            raw = stream.read(65537)
        if len(raw) > 65536:
            raise ValueError()
        plan = strict_json(raw)
        if not isinstance(plan, dict) or set(plan) != {"cases"} or not _safe(plan):
            raise ValueError()
        cases = plan["cases"]
        if not isinstance(cases, list) or not 1 <= len(cases) <= 20:
            raise ValueError()
        for item in cases:
            if (
                not isinstance(item, dict)
                or set(item) != {"tool", "arguments", "expect"}
                or not TOOL.fullmatch(item["tool"])
                or not isinstance(item["arguments"], dict)
            ):
                raise ValueError()
            e = item["expect"]
            if isinstance(e, dict) and set(e) == {"search"} and valid_rule(e["search"]):
                continue
            if not isinstance(e, dict) or not e or set(e) - {"textIncludes", "structuredContent"}:
                raise ValueError()
            if "textIncludes" in e and (
                not isinstance(e["textIncludes"], str) or not e["textIncludes"].strip()
            ):
                raise ValueError()
            if "structuredContent" in e and (
                not isinstance(e["structuredContent"], dict) or not e["structuredContent"]
            ):
                raise ValueError()
        if len({"search" in x["expect"] for x in cases}) > 1 or {x["tool"] for x in cases} != set(
            allow
        ):
            raise ValueError()
        return cases
    except (OSError, ValueError, TypeError, RecursionError):
        raise ValueError("Review the local case file and exact allowlist") from None


def _count(v: Any) -> bool:
    # JSON numbers like 2 and 2.0 denote the same whole number. bool is not a count.
    return (type(v) is int or (type(v) is float and v.is_integer())) and 0 <= v <= 9007199254740991


def valid_schema(schema: Any, depth: int = 0) -> bool:
    if depth > 48:
        return False
    if depth and isinstance(schema, bool):
        return True
    if not isinstance(schema, dict):
        return False
    types = schema.get("type", [])
    if isinstance(types, str):
        types = [types]
    if "type" in schema and (
        not isinstance(types, list)
        or not types
        or not all(
            t in ("integer", "number", "object", "array", "boolean", "string", "null")
            for t in types
        )
        or len(types) != len(set(types))
    ):
        return False
    required = schema.get("required", [])
    if (
        not isinstance(required, list)
        or not all(isinstance(s, str) for s in required)
        or len(required) != len(set(required))
    ):
        return False
    for k, v in schema.items():
        if k in ("properties", "patternProperties", "definitions", "$defs", "dependentSchemas"):
            if not isinstance(v, dict) or not all(valid_schema(x, depth + 1) for x in v.values()):
                return False
        if k in (
            "items",
            "additionalProperties",
            "not",
            "contains",
            "if",
            "then",
            "else",
            "propertyNames",
            "unevaluatedProperties",
            "contentSchema",
            "unevaluatedItems",
        ) and not valid_schema(v, depth + 1):
            return False
        if k in ("anyOf", "oneOf", "allOf", "prefixItems") and (
            not isinstance(v, list) or not v or not all(valid_schema(x, depth + 1) for x in v)
        ):
            return False
        if k in (
            "title",
            "description",
            "pattern",
            "format",
            "$ref",
            "$schema",
            "$id",
        ) and not isinstance(v, str):
            return False
        if k in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum") and type(v) not in (
            float,
            int,
        ):
            return False
        if k in (
            "minLength",
            "maxLength",
            "minItems",
            "maxItems",
            "minProperties",
            "maxProperties",
        ) and not _count(v):
            return False
        if k == "enum" and not isinstance(v, list):
            return False
    return not (
        schema.get("additionalProperties") is False
        and "patternProperties" not in schema
        and set(required) - schema.get("properties", {}).keys()
    )


def accepts(schema: Any, v: Any) -> bool:
    """Preflight only operator-approved arguments with the local bounded validator."""
    return isinstance(schema, dict) and validate_json_schema(schema, v) is None


def _valid_part(part: Any) -> bool:
    if not isinstance(part, dict):
        return False
    kind = part.get("type")
    if kind == "text":
        return isinstance(part.get("text"), str)
    if kind in ("image", "audio"):
        return isinstance(part.get("data"), str) and isinstance(part.get("mimeType"), str)
    if kind == "resource_link":
        return isinstance(part.get("uri"), str) and isinstance(part.get("name"), str)
    resource = part.get("resource")
    return (
        kind == "resource"
        and isinstance(resource, dict)
        and isinstance(resource.get("uri"), str)
        and (isinstance(resource.get("text"), str) or isinstance(resource.get("blob"), str))
    )


def _matches(result: dict, expect: dict, modern: bool) -> bool:
    parts = result.get("content")
    if (
        result.get("isError", False) is not False
        or "error" in result
        or result.get("resultType", "complete") != "complete"
        or not isinstance(parts, list)
        or not all(map(_valid_part, parts))
        or (
            not modern
            and "structuredContent" in result
            and not isinstance(result["structuredContent"], dict)
        )
    ):
        return False
    if "textIncludes" in expect and not any(
        p.get("type") == "text"
        and isinstance(p.get("text"), str)
        and expect["textIncludes"] in p["text"]
        for p in parts
    ):
        return False
    return "structuredContent" not in expect or same(
        result.get("structuredContent"), expect["structuredContent"]
    )


def inspect_tools(
    report: DoctorReport, tools: list, expected: tuple[str, ...], info: dict, modern: bool
) -> dict:
    named: dict[str, dict] = {}
    stdio = report.transport == "stdio"
    bad_name = bad_schema = bad_desc = bad_hints = conflict = missing_desc = False
    readonly = hints = 0
    for t in tools:
        name = t.get("name") if isinstance(t, dict) else None
        if (
            not isinstance(name, str)
            or not name
            or name in named
            or (
                not TOOL.fullmatch(name)
                if stdio
                else re.search(
                    r"[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]", name
                )
            )
        ):
            bad_name = True
            continue
        named[name] = t
        for key in ("inputSchema", "outputSchema"):
            if key == "outputSchema" and key not in t:
                continue
            s = t.get(key)
            if (
                not isinstance(s, dict)
                or not valid_schema(s)
                or ((not modern or key == "inputSchema") and s.get("type") != "object")
            ):
                bad_schema = True
        bad_desc |= any(k in t and not isinstance(t[k], str) for k in ("description", "title"))
        desc = t.get("description", "")
        missing_desc |= not isinstance(desc, str) or not desc.strip()
        h = t.get("annotations", {})
        if (
            not isinstance(h, dict)
            or any(k in h and type(h[k]) is not bool for k in HINTS)
            or not isinstance(h.get("title", ""), str)
        ):
            bad_hints = True
        elif h.get("readOnlyHint"):
            readonly += 1
            conflict |= h.get("destructiveHint", False)
        elif any(k in h for k in HINTS):
            hints += 1
    if not stdio and (bad_name or bad_schema or bad_desc or bad_hints):
        # HTTP discovery is a contract. A malformed page invalidates the inventory.
        raise ValueError()
    report.listed = list(named)
    state = "warn" if stdio and any(":" in n or "/" in n for n in named) else "pass"
    report.add("mcp.tools-list", "fail" if bad_name else state, f"{len(named)} tools")
    if named and stdio:
        report.add("mcp.schemas", not bad_schema)
        report.add("mcp.descriptions", "fail" if bad_desc else "warn" if missing_desc else "pass")
        report.add(
            "mcp.annotations",
            "fail" if bad_hints else "warn" if conflict else "pass",
            f"{readonly} marked read-only, {hints} with other hints, {len(named) - readonly - hints} using MCP defaults",
        )
    guidance = compact_guidance(named, info.get("instructions", ""))
    if guidance is not None:
        report.add("mcp.compact-guidance", "pass" if guidance else "warn")
    if expected:
        report.add("mcp.expected-tools", set(expected).issubset(named))
    return named


async def _negotiate(report: DoctorReport, channel, legacy: bool) -> tuple[dict[str, Any], bool]:
    info: dict[str, Any] | None = None
    if not legacy:
        try:
            info = await channel.request("server/discover", {"_meta": META})
        except (TimeoutError, NotImplementedError):
            info = None
    # Some stateful peers answer discover successfully with only older
    # revisions. Negotiate the actual session before listing any tools.
    if info is not None and not legacy_offered(info.get("supportedVersions")):
        modern = True
        if (
            not isinstance(info.get("supportedVersions"), list)
            or MODERN not in info["supportedVersions"]
            or not all(isinstance(v, str) and v.strip() for v in info["supportedVersions"])
            or info.get("protocolVersion", MODERN) != MODERN
            or info.get("resultType", "complete") != "complete"
        ):
            raise ValueError()
        channel.version = MODERN
    else:
        modern = False
        info = await channel.request(
            "initialize",
            {
                "protocolVersion": LEGACY[0],
                "capabilities": {},
                "clientInfo": {"name": "agentgate-doctor-py", "version": __version__},
            },
        )
        if info.get("protocolVersion") not in LEGACY:
            raise ValueError()
        channel.version = info["protocolVersion"]
    if not isinstance(info, dict):
        raise ValueError()
    capabilities = info.get("capabilities")
    if (
        not isinstance(capabilities, dict)
        or not isinstance(capabilities.get("tools", {}), dict)
        or not isinstance(info.get("instructions", ""), str)
    ):
        raise ValueError()
    meta = info.get("_meta", {})
    if not isinstance(meta, dict):
        raise ValueError()
    server = info.get("serverInfo", meta.get("io.modelcontextprotocol/serverInfo"))
    supplied = "serverInfo" in info or "io.modelcontextprotocol/serverInfo" in meta
    if (not modern or supplied) and (
        not isinstance(server, dict)
        or not isinstance(server.get("name"), str)
        or not server["name"].strip()
        or not isinstance(server.get("version"), str)
    ):
        raise ValueError()
    if not modern:
        await channel.initialized()
    report.handshake = {
        "method": "server/discover" if modern else "initialize",
        "protocolVersion": channel.version,
    }
    if report.transport != "stdio":
        report.handshake["session"] = bool(channel.session)
        if server and len(server["name"]) <= 128 and server["name"].isprintable():
            report.handshake["serverName"] = server["name"]
    return info, modern


async def _list_tools(channel, modern: bool) -> list[dict]:
    """Require a complete, bounded inventory before checking any requested case."""
    raw: list = []
    cursors: set[str] = set()
    params: dict[str, Any] = {"_meta": META} if modern else {}
    for _ in range(20):
        result = await channel.request("tools/list", params)
        if (
            not isinstance(result.get("tools"), list)
            or result.get("resultType", "complete") != "complete"
            or len(raw) + len(result["tools"]) > 4096
        ):
            raise ValueError()
        if modern and (
            not _count(result.get("ttlMs")) or result.get("cacheScope") not in ("private", "public")
        ):
            raise ValueError()
        raw.extend(result["tools"])
        if "nextCursor" not in result:
            break
        cursor = result["nextCursor"]
        if not isinstance(cursor, str) or not 1 <= len(cursor) <= 4096 or cursor in cursors:
            raise ValueError()
        cursors.add(cursor)
        params["cursor"] = cursor
    else:
        raise ValueError()
    return raw


async def inspect_mcp(
    report: DoctorReport,
    channel,
    expected: tuple[str, ...],
    legacy: bool = False,
    cases: list[dict] | None = None,
) -> dict:
    cases = cases or []
    quality = None
    if cases and "search" in cases[0]["expect"]:
        quality = new_quality(len(cases))
        report.assessments["searchQuality"] = quality
    names: dict = {}
    sent = 0
    stage = "mcp.handshake"
    try:
        info, modern = await _negotiate(report, channel, legacy)
        report.add(stage, True, channel.version)
        stage = "mcp.tools-list"
        if "tools" not in info["capabilities"]:
            report.add(stage, "skip", "No tools capability")
            if expected or cases:
                report.add("mcp.expected-tools", False)
            return {}
        raw = await _list_tools(channel, modern)
        names = inspect_tools(report, raw, expected, info, modern)
        if cases and report.ok:
            stage = "mcp.preflight"
            if quality is not None:
                for c in cases:
                    hints = names.get(c["tool"], {}).get("annotations")
                    if (
                        not isinstance(hints, dict)
                        or hints.get("readOnlyHint") is not True
                        or hints.get("destructiveHint")
                    ):
                        report.add(
                            stage,
                            False,
                            "Search cases require an explicitly read-only tool without a destructive hint",
                        )
                        return names
            if not all(
                c["tool"] in names and accepts(names[c["tool"]]["inputSchema"], c["arguments"])
                for c in cases
            ):
                report.add(stage, False, "No calls sent")
                return names
            for i, case in enumerate(cases, 1):
                stage = f"mcp.case.{i}"
                args = {"name": case["tool"], "arguments": case["arguments"]}
                if modern:
                    args["_meta"] = META
                sent = i
                result = await channel.request("tools/call", args)
                ok = _matches(result, case["expect"], modern)
                if ok and quality is not None:
                    issues = score_local(
                        quality, case["expect"]["search"], result.get("structuredContent")
                    )
                    if issues is None:
                        report.add(stage, False, "Invalid search results")
                        break
                    report.add(stage, not issues, ", ".join(issues) or "Search matched")
                    continue
                report.add(
                    stage, ok, "Expectations matched" if ok else "Result mismatch or tool error"
                )
                if not ok:
                    break
    except (OSError, asyncio.IncompleteReadError, TimeoutError, EOFError):
        report.incomplete = True
        report.add(stage, False, "Transport unavailable or request deadline reached")
    except Exception:
        report.add(stage, False, "Invalid or rejected MCP exchange")
    finally:
        for i in range(sent + 1, len(cases) + 1):
            report.add(f"mcp.case.{i}", "skip")
    return names
