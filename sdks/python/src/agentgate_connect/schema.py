"""The gateway's bounded JSON Schema subset, shared by inputs and outputs."""

from __future__ import annotations

import base64
import datetime as dt
import ipaddress
import json
import math
import re
from copy import deepcopy
from typing import Any
from urllib.parse import unquote, urlsplit

from ._pattern import compile_pattern, units

_UNSUPPORTED = frozenset(
    "not if then else dependentRequired dependentSchemas dependencies minProperties maxProperties "
    "propertyNames patternProperties unevaluatedProperties additionalItems prefixItems contains "
    "minContains maxContains unevaluatedItems multipleOf $dynamicRef $recursiveRef".split()
)
_MARK = "x-agentgate-compact"
_RESPONSE_MODE = {
    "type": "string",
    "enum": ["full", "compact"],
    "default": "full",
    "description": "Choose compact to omit optional detail. Full is the default.",
}


def dumps(value: Any, *, sort: bool = False) -> str:
    return json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), allow_nan=False, sort_keys=sort
    )


def _is_number(v):
    return type(v) in (int, float) and math.isfinite(v)


def _equal(a, b, depth=0, charge=None):
    if charge:
        charge(depth)
    if _is_number(a) and _is_number(b):
        return a == b
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_equal(a[k], b[k], depth + 1, charge) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(
            _equal(x, y, depth + 1, charge) for x, y in zip(a, b, strict=True)
        )
    return a == b


def _format(s: str, fmt: str, strict: bool):
    try:
        if fmt == "date":
            return bool(
                re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", s)
                and dt.date.fromisoformat("2000" + s[4:] if s.startswith("0000-") else s)
            )
        if fmt == "date-time":
            return (
                len(s) > 10
                and s[10] in "Tt"
                and _format(s[:10], "date", strict)
                and _format(s[11:], "time", strict)
            )
        if fmt == "time":
            return bool(
                re.fullmatch(
                    r"(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)",
                    s,
                    re.ASCII,
                )
            )
        if fmt == "hostname":
            return len(s) <= 253 and all(
                re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", p)
                for p in s.split(".")
            )
        if fmt == "email":
            local, _, domain = s.partition("@")
            return (
                len(s) <= 254
                and 0 < len(local) <= 64
                and all(
                    re.fullmatch(r"[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+", part)
                    for part in local.split(".")
                )
                and _format(domain, "hostname", strict)
            )
        if fmt in ("ipv4", "ipv6"):
            return "%" not in s and ipaddress.ip_address(s).version == int(fmt[-1])
        if fmt == "uuid":
            return bool(
                re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", s, re.IGNORECASE)
            )
        if fmt == "byte":
            return base64.b64encode(base64.b64decode(s, validate=True)).decode() == s
        if fmt in ("uri", "uri-reference", "url"):
            if re.search(r"[\s\\\x00-\x1f\x7f\ufeff]|%(?![0-9a-fA-F]{2})", s):
                return False
            if fmt == "url" and not re.match(r"^https?://", s, re.ASCII | re.IGNORECASE):
                return False
            # Mirror the special-scheme parsing used by URL.canParse. No requests are made.
            text = re.sub(r"^(https?|wss?|ftp):/*", r"\1://", s, flags=re.ASCII | re.IGNORECASE)
            parts = urlsplit(text)
            _ = parts.port
            if fmt == "uri" and not parts.scheme:
                return False
            if parts.scheme in ("http", "https", "ws", "wss", "ftp") or text.startswith("//"):
                host = parts.hostname
                if not host:
                    return False
                if ":" not in host and re.fullmatch(r"[0-9]+", host.rstrip(".").split(".")[-1]):
                    labels = host.removesuffix(".").split(".")
                    if not 1 <= len(labels) <= 4 or any(
                        not re.fullmatch(r"[0-9]+|0[xX][0-9a-fA-F]*", n) for n in labels
                    ):
                        return False
                    octets = [
                        int(
                            n if n.lower() != "0x" else "0",
                            16 if n.lower().startswith("0x") else 8 if n.startswith("0") else 10,
                        )
                        for n in labels
                    ]
                    return all(n < 256 for n in octets[:-1]) and octets[-1] < 256 ** (
                        5 - len(octets)
                    )
                return True
            return fmt == "uri-reference" or fmt == "uri" and bool(parts.scheme)
        if fmt != "password" and strict:
            return None
        return True
    except (ValueError, OverflowError):
        return False


def validate_json_schema(
    schema: Any, value: Any, *, output: bool = False, strict_formats: bool = False
) -> str | None:
    """Return the first error, or None. Remote references never trigger I/O."""
    remaining = 500_000 if output else 50_000
    pattern_budget = 4_000_000
    pattern_source = 32_768
    patterns = {}

    def charge(depth):
        nonlocal remaining
        remaining -= 1
        if depth > 64:
            raise ValueError("schema nesting exceeds the depth limit")
        if remaining < 0:
            raise ValueError("schema validation exceeds the work limit")

    def normalize_item(item, depth):
        charge(depth)
        if isinstance(item, list):
            return [normalize_item(el, depth + 1) for el in item]
        if isinstance(item, dict):
            return {k: normalize_item(v, depth + 1) for k, v in item.items()}
        # JSON equality compares numbers exactly. Do not round integer inputs
        # through float, and keep true distinct from 1 (including nested data).
        return int(item) if type(item) is float and item.is_integer() else item

    # Carry a parent and component by reference. Even failed alternatives
    # must not copy a caller's large property name once per array element.
    def check(s, v, path=None, depth=0):
        nonlocal pattern_budget, pattern_source
        charge(depth)
        if isinstance(s, bool):
            return None if s else (path, "not allowed")
        if not isinstance(s, dict):
            raise ValueError("invalid schema")
        if "type" in s:
            types = s["type"] if isinstance(s["type"], list) else [s["type"]]
            kinds = {
                "null": v is None,
                "string": isinstance(v, str),
                "object": isinstance(v, dict),
                "array": isinstance(v, list),
                "boolean": isinstance(v, bool),
                "number": _is_number(v),
                "integer": _is_number(v) and int(v) == v,
            }
            if not types or any(t not in kinds for t in types):
                raise ValueError("invalid schema type")
            if not any(kinds[t] for t in types):
                return path, "expected " + " or ".join(types)
        if s.keys() & _UNSUPPORTED:
            raise ValueError("unsupported or invalid schema")
        if any(k in s and not _is_number(s[k]) for k in ("exclusiveMinimum", "exclusiveMaximum")):
            raise ValueError("invalid exclusive bound")
        if "$ref" in s:
            ref = s["$ref"]
            if not isinstance(ref, str) or not ref.startswith("#"):
                raise ValueError("only local $ref pointers are supported")
            target = schema
            if re.search(r"%(?![0-9a-fA-F]{2})", ref):
                raise ValueError("malformed reference")
            pointer = unquote(ref[1:], errors="strict")
            if pointer and (not pointer.startswith("/") or re.search(r"~(?![01])", pointer)):
                raise ValueError("invalid reference")
            for token in pointer.split("/")[1:]:
                key = token.replace("~1", "/").replace("~0", "~")
                if isinstance(target, list) and re.fullmatch(r"0|[1-9][0-9]*", key):
                    target = target[int(key)]
                else:
                    target = target[key]
            if error := check(target, v, path, depth + 1):
                return error
        for keyword in ("allOf", "anyOf", "oneOf"):
            if keyword not in s:
                continue
            nodes = s[keyword]
            if not isinstance(nodes, list) or not nodes:
                raise ValueError("invalid alternatives")
            matches = 0
            for branch in nodes:
                if check(branch, v, path, depth + 1) is None:
                    matches += 1
                elif keyword == "allOf":
                    return path, "allOf"
            if (
                not matches
                or (keyword == "oneOf" and matches != 1)
                or (keyword == "allOf" and matches != len(nodes))
            ):
                return path, keyword
        if "const" in s and not _equal(s["const"], v, depth, charge):
            return path, "unexpected value"
        if "enum" in s and not isinstance(s["enum"], list):
            raise ValueError("invalid enum")
        if "enum" in s and not any(_equal(item, v, depth, charge) for item in s["enum"]):
            return path, "value outside enum"
        if isinstance(v, dict):
            for key in s.get("required", []):
                if key not in v:
                    return (path, key), "required"
            props = s.get("properties", {})
            for key, item in v.items():
                if key not in props:
                    if s.get("additionalProperties", True) is True:
                        continue
                    if s["additionalProperties"] is False:
                        return (path, key), "not allowed"
                child = props.get(key, s.get("additionalProperties"))
                if error := check(child, item, (path, key), depth + 1):
                    return error
        if isinstance(v, list):
            if not s.get("minItems", 0) <= len(v) <= s.get("maxItems", math.inf):
                return path, "array size outside bounds"
            if "uniqueItems" in s and not isinstance(s["uniqueItems"], bool):
                raise ValueError("invalid uniqueItems")
            if s.get("uniqueItems"):
                distinct = set()
                for item in v:
                    # Hash text, not Python integers (whose hash is predictable
                    # modulo a fixed prime). Sort object keys only, never arrays.
                    key = dumps(normalize_item(item, depth + 1), sort=True)
                    if key in distinct:
                        return path, "duplicate items"
                    distinct.add(key)
            if "items" in s:
                for idx, item in enumerate(v):
                    if error := check(s["items"], item, (path, idx), depth + 1):
                        return error
        if isinstance(v, str):
            if not s.get("minLength", 0) <= len(v) <= s.get("maxLength", math.inf):
                return path, "string length outside bounds"
            if "pattern" in s:
                p = s["pattern"]
                if not isinstance(p, str) or len(p) > 512 or len(v) > 4096:
                    raise ValueError("oversized pattern or input")
                width, size = units(p), units(v)
                if width > 512 or size > 4096:
                    raise ValueError("oversized pattern or input")
                pattern_budget -= (width + 1) * (size + 1)
                if pattern_budget < 0:
                    raise ValueError("schema pattern exceeds the work limit")
                if p not in patterns:
                    pattern_source -= width + 1
                    if pattern_source < 0:
                        raise ValueError("schema compilation exceeds the work limit")
                    patterns[p] = compile_pattern(p)
                if not patterns[p](v):
                    return path, "pattern mismatch"
            if "format" in s:
                if not isinstance(s["format"], str):
                    raise ValueError("invalid format")
                known = _format(v, s["format"], strict_formats)
                if known is None:
                    raise ValueError("unsupported format")
                if not known:
                    return path, "invalid format"
        if _is_number(v):
            for field in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"):
                if field not in s:
                    continue
                x = s[field]
                if not _is_number(x):
                    raise ValueError("invalid numeric constraint")
                if {
                    "minimum": v < x,
                    "maximum": v > x,
                    "exclusiveMinimum": v <= x,
                    "exclusiveMaximum": v >= x,
                }[field]:
                    return path, field
        return None

    try:
        error = check(schema, value)
        if error is None:
            return None
        path, message = error
        parts = []
        while path is not None:
            path, component = path
            parts.append(f"[{component}]" if type(component) is int else f".{component}")
        return "$" + "".join(reversed(parts)) + ": " + message
    except (
        ValueError,
        TypeError,
        KeyError,
        IndexError,
        OverflowError,
        AttributeError,
        RecursionError,
    ) as exc:
        return str(exc) if type(exc) is ValueError else "invalid schema"


_COMPACT_INPUT = frozenset(
    "$ref $dynamicRef $recursiveRef allOf anyOf oneOf not if const enum minProperties maxProperties "
    "patternProperties dependentSchemas dependentRequired dependencies propertyNames".split()
)
_COMPACT_OUTPUT = frozenset(
    "allOf anyOf oneOf prefixItems not if then else const enum dependencies dependentRequired "
    "dependentSchemas minProperties maxProperties patternProperties propertyNames unevaluatedProperties "
    "contains minContains maxContains additionalItems unevaluatedItems".split()
)


def compact_descriptor(tool: dict) -> tuple[dict, Any]:
    """Compile unconditional projection paths once. Never retry a business handler."""
    tool = deepcopy(tool)
    root = tool.get("outputSchema")
    references = False

    def walk(node, named=False):
        nonlocal references
        if not isinstance(node, dict):
            return node, node, None
        references |= bool(
            node.keys()
            & {
                "$ref",
                "$dynamicRef",
                "$id",
                "$anchor",
                "$dynamicAnchor",
                "$recursiveRef",
                "$recursiveAnchor",
            }
        )
        if _MARK in node and (not named or node[_MARK] != "omit"):
            raise ValueError("Use x-agentgate-compact: omit only on a property")
        for key in (
            "$defs",
            "definitions",
            "patternProperties",
            "dependentSchemas",
            "dependencies",
        ):
            for child in node.get(key, {}).values():
                if walk(child)[2] is not None:
                    raise ValueError("Compact projection through a schema map")
        for key in (
            "oneOf",
            "anyOf",
            "allOf",
            "prefixItems",
            "items",
            "additionalProperties",
            "not",
            "contains",
            "if",
            "then",
            "else",
            "unevaluatedProperties",
            "additionalItems",
            "unevaluatedItems",
            "contentSchema",
            "propertyNames",
        ):
            children = node.get(key, [])
            if key == "items" and isinstance(children, dict):
                continue
            for child in children if isinstance(children, list) else [children]:
                if walk(child)[2] is not None:
                    raise ValueError("Compact projection through alternatives")
        full, small, changes = deepcopy(node), deepcopy(node), {}
        for name, sub in node.get("properties", {}).items():
            left, right, plan = walk(sub, True)
            if plan is None:
                continue
            changes[name] = plan
            full["properties"][name] = left
            if plan is False and node.get("additionalProperties") is False:
                small["properties"].pop(name)
            else:
                small["properties"][name] = right
        left, right, array = walk(node.get("items"))
        if _MARK in full:
            del full[_MARK]
            if array:
                full["items"] = left
            return full, False, False
        if not changes and not array:
            return node, node, None
        kind = "array" if array else "object"
        types = node.get("type", kind)
        types = set(types if isinstance(types, list) else [types])
        if (
            kind not in types
            or types - {kind, "null"}
            or changes
            and array
            or node.keys() & _COMPACT_OUTPUT
        ):
            raise ValueError("Ambiguous compact output constraints")
        for key in ("default", "example", "examples"):
            small.pop(key, None)
        if array:
            full["items"], small["items"] = left, right
            small.pop("uniqueItems", None)
            return (
                full,
                small,
                lambda value: [array(item) for item in value] if isinstance(value, list) else value,
            )
        if "required" in small:
            small["required"] = [k for k in small["required"] if changes.get(k) is not False]

        def project(value):
            if not isinstance(value, dict):
                return value
            return {
                k: changes[k](v) if k in changes else v
                for k, v in value.items()
                if changes.get(k) is not False
            }

        return full, small, project

    full, small, project = walk(root)
    if project is None or not isinstance(root, dict):
        return tool, None
    input_schema = tool["inputSchema"]
    if (
        references
        or root.get("type") != "object"
        or input_schema.get("type") != "object"
        or input_schema.keys() & _COMPACT_INPUT
        or "responseMode" in input_schema.get("required", [])
        or "responseMode" in input_schema.get("properties", {})
    ):
        raise ValueError(
            "Automatic compact projection requires plain objects and an unused responseMode"
        )
    input_schema.setdefault("properties", {})["responseMode"] = deepcopy(_RESPONSE_MODE)
    tool["outputSchema"] = {"type": "object", "anyOf": [full, small]}
    tool["description"] = (
        tool.get("description", "").strip()
        + ' Use responseMode: "compact" for a smaller result. Omit it for the full result.'
    ).strip()
    return tool, project
