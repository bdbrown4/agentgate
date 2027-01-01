"""Bind MCP 2026-07-28 parameter headers to the imported tool's actual arguments."""

from __future__ import annotations

from base64 import b64encode
import re

from .federation_inventory import _require

_TOKEN = re.compile(r"[!#$%&'*+.^_\x60|~0-9A-Za-z-]+")
_MAPS = {"$defs", "definitions", "patternProperties", "dependentSchemas", "dependencies"}
_SCHEMAS = {
    "items",
    "prefixItems",
    "additionalItems",
    "additionalProperties",
    "unevaluatedItems",
    "unevaluatedProperties",
    "contains",
    "propertyNames",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "contentSchema",
}


def field_value(value: str) -> str:
    if (
        value.startswith(" ")
        or value.endswith(" ")
        or re.search(r"[^ -~]", value)
        or (value.startswith("=?base64?") and value.endswith("?="))
    ):
        return "=?base64?" + b64encode(value.encode("utf-8")).decode("ascii") + "?="
    return value


def compile_param_headers(schema):
    fields = {}

    def visit(node, path, depth):
        _require(depth <= 128)
        if not isinstance(node, dict):
            return
        if "x-mcp-header" in node:
            key = node["x-mcp-header"]
            kind = node.get("type")
            _require(
                path
                and isinstance(key, str)
                and _TOKEN.fullmatch(key)
                and kind in ("boolean", "integer", "string")
            )
            name = "mcp-param-" + key.lower()
            _require(name not in fields)
            fields[name] = (path, kind)
        for key, child in node.items():
            if (key == "properties" or key in _MAPS) and isinstance(child, dict):
                for part, sub in child.items():
                    # Only a chain of named properties identifies a single argument.
                    visit(
                        sub,
                        (*path, part) if key == "properties" and path is not None else None,
                        depth + 1,
                    )
            elif key in _SCHEMAS:
                for sub in child if isinstance(child, list) else [child]:
                    visit(sub, None, depth + 1)

    visit(schema, (), 0)

    def headers(args):
        out = {}
        for name, (path, kind) in fields.items():
            value = args
            for part in path:
                if not isinstance(value, dict) or part not in value:
                    break
                value = value[part]
            else:
                if kind == "boolean":
                    _require(type(value) is bool)
                    out[name] = "true" if value else "false"
                elif kind == "integer":
                    _require(
                        type(value) in (int, float) and abs(value) < 2**53 and int(value) == value
                    )
                    out[name] = str(int(value))
                else:
                    _require(isinstance(value, str))
                    out[name] = field_value(value)
        return out

    return headers
