"""Public projection of an operator's ranked snapshot. Keep host-only fields out of responses."""

from __future__ import annotations

import json
import math
import re
from copy import deepcopy
from importlib.resources import files

from ._ucp import _secure
from .gateway import invoke
from .schema import dumps, validate_json_schema

CONTRACT = json.loads(files(__package__).joinpath("ucp.schema.json").read_text("utf-8"))
UCP_VERSION = CONTRACT["version"]
MAX_PRODUCT = 4 << 20


class UcpError(Exception):
    """An intentionally public error. Other exceptions are masked on both bindings."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def _invalid(message):
    raise UcpError(400, "invalid_request", message)


def public_condition(valid):
    if not valid:
        raise ValueError("Invalid merchant response")


def _label(text, limit=256):
    public_condition(
        isinstance(text, str) and text.strip() and len(text.encode("utf-16-le")) <= limit * 2
    )


def _snapshot(products):
    public_condition(isinstance(products, (list, tuple)))
    seen = set()

    def identify(key):
        _label(key)
        public_condition(key == key.strip() and key not in seen)
        seen.add(key)

    for p in products:
        identify(p["id"])
        _label(p["title"], 1024)
        if "description" in p:
            _label(p["description"], 16384)
        for key in ("image", "url"):
            if key in p:
                _label(p[key], 8192)
                public_condition(_secure(p[key]))
        cats = p.get("categories", [])
        public_condition(isinstance(cats, (list, tuple)) and len(cats) <= 50)
        for category in cats:
            _label(category)
        vs = p["variants"]
        public_condition(isinstance(vs, (list, tuple)) and 0 < len(vs) <= 250)
        axes = set()
        for v in vs:
            identify(v["id"])
            _label(v["title"], 1024)
            amount = v["amount"]
            public_condition(
                type(amount) in (int, float)
                and 0 <= amount < 2**53
                and math.trunc(amount) == amount
                and type(v["available"]) is bool
                and re.fullmatch("[A-Z]{3}", v["currency"])
                and v["currency"] == vs[0]["currency"]
            )
            fields = v.get("options", [])
            public_condition(isinstance(fields, (list, tuple)) and len(fields) <= 16)
            keys = set()
            for option in fields:
                _label(option["name"])
                _label(option["label"])
                public_condition(option["name"] not in keys)
                keys.add(option["name"])
            axes.update(keys)
            public_condition(len(axes) <= 16)


def _matches(variant, selected) -> bool:
    options = variant.get("options", [])
    return all(
        any(
            option["name"] == choice["name"] and option["label"] == choice["label"]
            for option in options
        )
        for choice in selected
    )


def _available_labels(variants, name: str, selected) -> dict[str, bool]:
    # When changing size, keep all other choices fixed. An unavailable
    # combination still exists and is different from an impossible one.
    other_choices = [choice for choice in selected if choice["name"] != name]
    stock: dict[str, bool] = {}
    for variant in variants:
        for option in variant.get("options", []):
            if option["name"] == name and _matches(variant, other_choices):
                label = option["label"]
                stock[label] = stock.get(label, False) or variant["available"]
    return stock


def _axes(product, selected):
    # Preserve the merchant's first-seen order for both axes and labels.
    axes: dict[str, dict[str, None]] = {}
    variants = product["variants"]
    for variant in variants:
        for option in variant.get("options", []):
            axes.setdefault(option["name"], {})[option["label"]] = None

    output = []
    for name, labels in axes.items():
        values: list[dict] = [{"label": label} for label in labels]
        if selected is not None:
            stock = _available_labels(variants, name, selected)
            for value in values:
                label = value["label"]
                value.update(exists=label in stock, available=stock.get(label, False))
        output.append({"name": name, "values": values})
    return output


def _labels(options):
    return [{"name": o["name"], "label": o["label"]} for o in options]


def _project(p, variants, selected=None, ids=None):
    def money(amount):
        return {"amount": int(amount), "currency": p["variants"][0]["currency"]}

    amounts = [v["amount"] for v in p["variants"]]
    result = {
        "id": p["id"],
        "title": p["title"],
        "description": {"plain": p.get("description", p["title"])},
        "price_range": {"min": money(min(amounts)), "max": money(max(amounts))},
        "variants": [],
    }
    if "url" in p:
        result["url"] = p["url"]
    if "image" in p:
        result["media"] = [{"type": "image", "url": p["image"], "alt_text": p["title"]}]
    if p.get("categories"):
        result["categories"] = [{"value": item} for item in p["categories"]]
    if axes := _axes(p, selected):
        result["options"] = axes
    if selected is not None:
        result["selected"] = _labels(selected)
    size = len(dumps(result).encode())
    public_condition(size <= MAX_PRODUCT)
    for i, v in enumerate(variants):
        item = {
            "id": v["id"],
            "title": v["title"],
            "description": {"plain": p.get("description", v["title"])},
            "price": money(v["amount"]),
            "availability": {"available": v["available"]},
        }
        if v.get("options"):
            item["options"] = _labels(v["options"])
        if ids is not None:
            item["inputs"] = []
            if not i and p["id"] in ids:
                item["inputs"].append({"id": p["id"], "match": "featured"})
            if v["id"] in ids:
                item["inputs"].append({"id": v["id"], "match": "exact"})
        size += len(dumps(item).encode()) + bool(i)
        public_condition(size <= MAX_PRODUCT)
        result["variants"].append(item)
    return result, size


def _detail(p, items, body):
    exact = next((v for v in items if v["id"] == body["id"]), None)
    if exact:
        selected = exact.get("options", [])
        matches = [exact] + [v for v in items if v != exact and _matches(v, selected)]
    else:
        selected = list(body.get("selected", items[0].get("options", [])))
        order = dict.fromkeys(body.get("preferences", []) + [s["name"] for s in selected])
        matches = [v for v in items if _matches(v, selected)]
        for name in reversed(order):
            if matches:
                break
            selected = [s for s in selected if s["name"] != name]
            matches = [v for v in items if _matches(v, selected)]
    return {"product": _project(p, matches, selected)[0]}


async def run_catalog(catalog, op, body):
    lookup = op["name"] == "lookup_catalog"
    if lookup and isinstance(body.get("ids"), list) and len(body["ids"]) > 50:
        raise UcpError(400, "request_too_large", "Provide at most 50 identifiers.")
    if issue := validate_json_schema(op["schema"], body):
        if issue.endswith(": not allowed"):
            _invalid("Unexpected catalog field.")
        _invalid(
            issue.replace(": pattern mismatch", ": does not match pattern").replace(
                ": anyOf", ": must match at least one schema in anyOf"
            )
        )
    filters = body.get("filters", {})
    price = filters.get("price", {})
    low, high = price.get("min", 0), price.get("max", math.inf)
    if low > high:
        _invalid("Minimum price exceeds maximum price.")
    selected = body.get("selected", [])
    if len({s["name"] for s in selected}) != len(selected):
        _invalid("Select each option name at most once.")
    products = deepcopy(
        await invoke(catalog, {"query": body["query"].strip()} if "query" in body else {})
    )
    _snapshot(products)
    page = body.get("pagination", {})
    offset = int(page.get("cursor", "p0")[1:])
    limit = min(50, page.get("limit", 10))
    ids = set(body.get("ids", []))
    count = 0
    remaining = MAX_PRODUCT
    results: list[dict] = []
    currency = body.get("context", {}).get("currency") if "price" in filters else None
    if (
        currency
        and products
        and not any(p["variants"][0]["currency"] == currency for p in products)
    ):
        _invalid("Price filters require the catalog currency.")
    for p in products:
        if currency and currency != p["variants"][0]["currency"]:
            continue
        if "categories" in filters and not set(filters["categories"]).intersection(
            p.get("categories", [])
        ):
            continue
        vs = [v for v in p["variants"] if low <= v["amount"] <= high]
        if not vs:
            continue
        if op["name"] == "get_product":
            if p["id"] == body["id"] or any(v["id"] == body["id"] for v in vs):
                return _detail(p, vs, body)
            continue
        if lookup:
            vs = [v for i, v in enumerate(vs) if v["id"] in ids or (not i and p["id"] in ids)]
            if not vs:
                continue
            item, size = _project(p, vs, ids=ids)
        else:
            count += 1
            if count <= offset or remaining <= 0 or len(results) >= limit:
                continue
            item, size = _project(p, vs[:1])
        remaining -= size + bool(results)
        if remaining >= 0:
            results.append(item)
        elif lookup:
            raise UcpError(400, "request_too_large", "Request fewer catalog identifiers.")
    if op["name"] == "get_product":
        raise UcpError(200, "not_found", "Product not found.")
    if lookup:
        return {"products": results}
    end = offset + len(results)
    pagination: dict[str, bool | int | str] = {"has_next_page": end < count, "total_count": count}
    if end < count:
        pagination["cursor"] = "p" + str(end)
    return {"products": results, "pagination": pagination}
