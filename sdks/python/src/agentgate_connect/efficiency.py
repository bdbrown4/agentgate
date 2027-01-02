"""Local JSON response analysis. Results contain only counts and fixed advice."""

from __future__ import annotations

import json
import re

from .baseline import _canonical

LIMIT = 4 * 1024 * 1024
_MAX_SAFE = 2**53 - 1
_IMAGE_FIELD = re.compile(
    r"^(?:img|image|photo|thumbnail)s?(?:[_-]?(?:url|src)s?)?$", re.IGNORECASE
)
_IMAGE_SUFFIX = re.compile(r"\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$", re.IGNORECASE)


def pick_fields(value, fields):
    """Use only with an already-public record. Nested values are shared."""
    return {k: value[k] for k in fields if k in value}


def select_response(value, mode, compact):
    """Invoke the projection exactly once, and only for an explicit compact request."""
    if mode in (None, "full"):
        return value
    if mode == "compact":
        return compact(value)
    raise ValueError("Expected a full or compact response mode")


def _measure(value):
    remaining, size = 100_000, 0

    def charge(n):
        nonlocal size
        size += n
        if size > LIMIT:
            raise ValueError("Tool result exceeds the size limit")

    def visit(v, depth):
        nonlocal remaining
        remaining -= 1
        if remaining < 0 or depth > 64:
            raise ValueError("Tool result exceeds the analysis limits")
        if type(v) in (dict, list):
            if len(v) > remaining:
                raise ValueError("Too many values")
            charge(2 + max(0, len(v) - 1))
            if type(v) is dict:
                for k, item in v.items():
                    if type(k) is not str or len(k) > LIMIT:
                        raise ValueError("Expected JSON object keys")
                    charge(1 + len(_canonical(k).encode()))
                    visit(item, depth + 1)
            else:
                for item in v:
                    visit(item, depth + 1)
        elif v is None or type(v) in (bool, int, float, str):
            if type(v) is str and len(v) > LIMIT:
                raise ValueError("String too long")
            charge(len(_canonical(v).encode()))
        else:
            raise TypeError("Expected plain JSON data")

    visit(value, 0)
    return size


def _mirror(content, structured):
    if not isinstance(content, list):
        return False
    expected = _canonical(structured)
    attempts = 0
    for part in content:
        if not isinstance(part, dict) or part.get("type") != "text":
            continue
        text = part.get("text")
        if not isinstance(text, str) or not text.lstrip().startswith("{"):
            continue
        attempts += 1
        if attempts > 8:
            break
        try:
            parsed = json.loads(text)
            _measure(parsed)
            if _canonical(parsed) == expected:
                return True
        except (ValueError, RecursionError, OverflowError):
            continue
    return False


def analyze_tool_result(value, *, max_bytes=None):
    """Analyze one JSON value, MCP result or complete JSON-RPC response."""
    if max_bytes is not None and (type(max_bytes) is not int or not 0 <= max_bytes <= _MAX_SAFE):
        raise ValueError("max_bytes must be a non-negative safe integer")
    size = _measure(value)
    if isinstance(value, dict) and value.get("jsonrpc") == "2.0" and "result" in value:
        value = value["result"]
    mirror = False
    if isinstance(value, dict) and isinstance(value.get("structuredContent"), dict):
        mirror = _mirror(value.get("content"), value["structuredContent"])
        value = value["structuredContent"]

    ids: dict[tuple | str, int] = {}
    images: set[str] = set()
    repeated = 0

    def visit(v, image=False):
        nonlocal repeated
        count = 0
        if isinstance(v, dict):
            pairs = []
            for k in sorted(v):
                hint = bool(_IMAGE_FIELD.fullmatch(k)) or (
                    image and k.lower() in {"src", "url", "href"}
                )
                code, nested = visit(v[k], hint)
                pairs.append((k, code))
                count += nested
            key = ("object", tuple(pairs))
            if key in ids:
                count = 1
        elif isinstance(v, list):
            children = []
            for item in v:
                code, nested = visit(item, image)
                children.append(code)
                count += nested
            key = ("array", tuple(children))
        else:
            if (
                isinstance(v, str)
                and v.lower().startswith(("https://", "http://", "/"))
                and (image or _IMAGE_SUFFIX.search(v.split("?", 1)[0].split("#", 1)[0]))
            ):
                repeated += int(v in images)
                images.add(v)
            key = _canonical(v)
        return ids.setdefault(key, len(ids)), count

    _, objects = visit(value)
    over = max_bytes is not None and size > max_bytes
    recommendations = []
    if over:
        recommendations.append(
            "Consider pagination or an opt-in compact response to meet the byte budget."
        )
    if objects:
        recommendations.append(
            "Return each repeated record once and use stable references where clients support them."
        )
    if repeated:
        recommendations.append("Consider moving repeated image URLs to a detail view.")
    if mirror:
        recommendations.append(
            "The JSON text mirrors structured content. Keep compatibility copies in sync when simplifying the data."
        )
    report = {
        "bytes": size,
        "estimatedTokens": (size + 3) // 4,
        "repeatedObjects": objects,
        "repeatedImageUrls": repeated,
        "textMirror": mirror,
        "overBudget": over,
        "recommendations": recommendations,
    }
    if max_bytes is not None:
        report["maxBytes"] = max_bytes
    return report
