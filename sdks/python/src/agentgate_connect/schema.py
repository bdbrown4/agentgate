"""The gateway's bounded JSON Schema subset, shared by inputs and outputs."""
from __future__ import annotations

import base64
from copy import deepcopy
import datetime as dt
from functools import lru_cache
import ipaddress
import json
import math
import re
from typing import Any
from urllib.parse import unquote, urlsplit

import re2

_UNSUPPORTED = frozenset(
    "not if then else dependentRequired dependentSchemas dependencies minProperties maxProperties "
    "propertyNames patternProperties unevaluatedProperties additionalItems prefixItems contains "
    "minContains maxContains unevaluatedItems multipleOf $dynamicRef $recursiveRef".split())
_MARK = "x-agentgate-compact"
_RESPONSE_MODE = {"type": "string", "enum": ["full", "compact"], "default": "full",
                  "description": "Choose compact to omit optional detail. Full is the default."}


def dumps(value: Any, *, sort: bool = False) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False, sort_keys=sort)


def _is_number(v):
    return type(v) in (int, float) and math.isfinite(v)


def _equal(a, b):
    if _is_number(a) and _is_number(b):
        return a == b
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(_equal(a[k], b[k]) for k in a)
    if isinstance(a, list):
        return len(a) == len(b) and all(_equal(x, y) for x, y in zip(a, b))
    return a == b


def _format(s: str, fmt: str, strict: bool):
    try:
        if fmt == "date":
            return bool(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", s) and dt.date.fromisoformat(s))
        if fmt == "date-time":
            return len(s) > 10 and s[10] in "Tt" and _format(s[:10], "date", strict) and _format(s[11:], "time", strict)
        if fmt == "time":
            return bool(re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)", s, re.ASCII))
        if fmt == "hostname":
            return len(s) <= 253 and all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", p)
                                         for p in s.split("."))
        if fmt == "email":
            local, _, domain = s.partition("@")
            return (len(s) <= 254 and 0 < len(local) <= 64 and all(
                re.fullmatch(r"[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+", part) for part in local.split("."))
                and _format(domain, "hostname", strict))
        if fmt in ("ipv4", "ipv6"):
            return "%" not in s and ipaddress.ip_address(s).version == int(fmt[-1])
        if fmt == "uuid":
            return bool(re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", s, re.I))
        if fmt == "byte":
            return base64.b64encode(base64.b64decode(s, validate=True)).decode() == s
        if fmt in ("uri", "uri-reference", "url"):
            parts = urlsplit(s)
            _ = parts.port
            if re.search(r"[\s\\\x00-\x1f\x7f]|%(?![\da-fA-F]{2})", s):
                return False
            if parts.scheme in ("http", "https"):
                return bool(parts.hostname)
            return fmt == "uri-reference" or fmt == "uri" and bool(parts.scheme)
        return fmt == "password" or not strict
    except (ValueError, OverflowError):
        return False


@lru_cache(maxsize=128)
def _pattern(p):
    if len(p) > 512 or re.search(r"\\(?:[1-9]|k<)|\(\?[=!<]", p):
        raise ValueError("unsupported pattern")
    options = re2.Options()
    options.log_errors = False
    options.max_mem = 1 << 20
    try:
        return re2.compile(p, options)
    except re2.error as exc:
        raise ValueError("unsupported pattern") from exc


def validate_json_schema(schema: Any, value: Any, *, output: bool = False,
                         strict_formats: bool = False) -> str | None:
    """Return the first error, or None. Remote references never trigger I/O."""
    remaining = 500_000 if output else 50_000
    pattern_budget = 8_000_000

    def check(s, v, path="$", depth=0):
        nonlocal remaining, pattern_budget
        remaining -= 1
        if depth > 64 or remaining < 0:
            raise ValueError("schema validation exceeds the work limit")
        if isinstance(s, bool):
            return None if s else path + ": not permitted"
        if not isinstance(s, dict) or s.keys() & _UNSUPPORTED:
            raise ValueError("unsupported or invalid schema")
        if "$ref" in s:
            ref = s["$ref"]
            if not isinstance(ref, str) or not ref.startswith("#"):
                raise ValueError("only local $ref pointers are supported")
            target = schema
            pointer = unquote(ref[1:], errors="strict")
            if pointer and (not pointer.startswith("/") or re.search(r"~(?![01])", pointer)):
                raise ValueError("invalid reference")
            for token in pointer.split("/")[1:]:
                key = token.replace("~1", "/").replace("~0", "~")
                if isinstance(target, list) and key.isdecimal():
                    target = target[int(key)]
                else:
                    target = target[key]
            if error := check(target, v, path, depth + 1):
                return error
        for keyword in ("anyOf", "oneOf", "allOf"):
            if keyword not in s:
                continue
            nodes = s[keyword]
            if not isinstance(nodes, list) or not nodes:
                raise ValueError("invalid alternatives")
            matches = sum(check(branch, v, path, depth + 1) is None for branch in nodes)
            if not matches or (keyword == "oneOf" and matches != 1) or (keyword == "allOf" and matches != len(nodes)):
                return path + ": " + keyword
        if "type" in s:
            types = s["type"] if isinstance(s["type"], list) else [s["type"]]
            kinds = {"null": v is None, "string": isinstance(v, str), "object": isinstance(v, dict),
                     "array": isinstance(v, list), "boolean": isinstance(v, bool), "number": _is_number(v),
                     "integer": _is_number(v) and int(v) == v}
            if not types or any(t not in kinds for t in types):
                raise ValueError("invalid schema type")
            if not any(kinds[t] for t in types):
                return f"{path}: expected {' or '.join(types)}"
        if "const" in s and not _equal(s["const"], v):
            return path + ": unexpected value"
        if "enum" in s and not any(_equal(item, v) for item in s["enum"]):
            return path + ": value outside enum"
        if isinstance(v, dict):
            for key in s.get("required", []):
                if key not in v:
                    return f"{path}.{key}: required"
            props = s.get("properties", {})
            for key, item in v.items():
                child = props.get(key, s.get("additionalProperties", True))
                if error := check(child, item, f"{path}.{key}", depth + 1):
                    return error
        if isinstance(v, list):
            if not s.get("minItems", 0) <= len(v) <= s.get("maxItems", math.inf):
                return path + ": array size outside bounds"
            if s.get("uniqueItems") and len({dumps(item, sort=True) for item in v}) != len(v):
                return path + ": duplicate items"
            if "items" in s:
                for idx, item in enumerate(v):
                    if error := check(s["items"], item, f"{path}[{idx}]", depth + 1):
                        return error
        if isinstance(v, str):
            if not s.get("minLength", 0) <= len(v) <= s.get("maxLength", math.inf):
                return path + ": string length outside bounds"
            if "pattern" in s:
                p = s["pattern"]
                pattern_budget -= (len(p) + 1) * (len(v) + 1)
                if len(v) > 4096 or pattern_budget < 0:
                    raise ValueError("schema pattern exceeds the work limit")
                if not _pattern(p).search(v):
                    return path + ": pattern mismatch"
            if "format" in s and not _format(v, s["format"], strict_formats):
                return path + ": invalid format"
        if _is_number(v):
            for field in ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"):
                if field not in s:
                    continue
                x = s[field]
                if not _is_number(x):
                    raise ValueError("invalid numeric constraint")
                if {"minimum": v < x, "maximum": v > x, "exclusiveMinimum": v <= x,
                    "exclusiveMaximum": v >= x}[field]:
                    return path + ": " + field
        return None

    try:
        return check(schema, value)
    except (ValueError, TypeError, KeyError, IndexError, OverflowError, AttributeError, RecursionError) as exc:
        return str(exc) if type(exc) is ValueError else "invalid schema"


def compact_descriptor(tool: dict) -> tuple[dict, Any]:
    """Compile unconditional projection paths once. Never retry a business handler."""
    tool = deepcopy(tool)
    root = tool.get("outputSchema")
    references = False

    def walk(node, named=False):
        nonlocal references
        if not isinstance(node, dict):
            return node, node, None
        references |= bool(node.keys() & {"$ref", "$dynamicRef", "$id", "$anchor", "$dynamicAnchor", "$recursiveRef", "$recursiveAnchor"})
        if _MARK in node and (not named or node[_MARK] != "omit"):
            raise ValueError("Use x-agentgate-compact: omit only on a property")
        for key in ("$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"):
            for child in node.get(key, {}).values():
                if walk(child)[2] is not None:
                    raise ValueError("Compact projection through a schema map")
        for key in ("oneOf", "anyOf", "allOf", "prefixItems", "items", "additionalProperties", "not",
                    "contains", "if", "then", "else", "unevaluatedProperties", "additionalItems",
                    "unevaluatedItems", "contentSchema", "propertyNames"):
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
        if (kind not in types or types - {kind, "null"} or changes and array or
                node.keys() & (_UNSUPPORTED | {"allOf", "oneOf", "anyOf", "const", "enum"})):
            raise ValueError("Ambiguous compact output constraints")
        for key in ("default", "example", "examples"):
            small.pop(key, None)
        if array:
            full["items"], small["items"] = left, right
            small.pop("uniqueItems", None)
            return full, small, lambda value: [array(item) for item in value] if isinstance(value, list) else value
        if "required" in small:
            small["required"] = [k for k in small["required"] if changes.get(k) is not False]

        def project(value):
            if not isinstance(value, dict):
                return value
            return {k: changes[k](v) if k in changes else v for k, v in value.items() if changes.get(k) is not False}

        return full, small, project

    full, small, project = walk(root)
    if project is None:
        return tool, None
    input_schema = tool["inputSchema"]
    if (references or root.get("type") != "object" or input_schema.get("type") != "object" or
            input_schema.keys() & (_UNSUPPORTED | {"$ref", "allOf", "oneOf", "anyOf", "const", "enum"}) or
            "responseMode" in input_schema.get("required", []) or "responseMode" in input_schema.get("properties", {})):
        raise ValueError("Automatic compact projection requires plain objects and an unused responseMode")
    input_schema.setdefault("properties", {})["responseMode"] = deepcopy(_RESPONSE_MODE)
    tool["outputSchema"] = {"type": "object", "anyOf": [full, small]}
    tool["description"] = (tool.get("description", "").strip() +
                           ' Use responseMode: "compact" for a smaller result. Omit it for the full result.').strip()
    return tool, project
