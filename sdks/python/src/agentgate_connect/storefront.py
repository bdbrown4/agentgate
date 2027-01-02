"""Project only host-selected public fields into menu and form markup."""

from __future__ import annotations

import re
from typing import NotRequired, TypedDict
from urllib.parse import quote, urljoin, urlsplit, urlunsplit

from .discovery import serialize_json_ld as serialize_json_ld

SCHEMA = "https://schema.org"


class CatalogBusiness(TypedDict):
    name: str
    url: str
    currency: str
    type: NotRequired[str]
    id: NotRequired[str]
    description: NotRequired[str]
    logo: NotRequired[str]
    city: NotRequired[str]


class CatalogPickup(TypedDict):
    method: str
    date: str
    time: str
    timeZone: str
    publicLocation: NotRequired[str]


class CatalogProperty(TypedDict):
    name: str
    value: str


class CatalogProduct(TypedDict):
    name: str
    url: str
    sku: str
    price: str
    inventory: int
    description: NotRequired[str]
    image: NotRequired[str]
    hideInventoryLevel: NotRequired[bool]
    properties: NotRequired[list[CatalogProperty]]
    pickups: NotRequired[list[CatalogPickup]]


def _label(s):
    if not isinstance(s, str) or not s.strip():
        raise ValueError("Expected a nonempty public catalog string")
    return s


def _url(raw, base=None):
    raw = _label(raw)
    if "\\" in raw or any(ord(c) < 0x20 for c in raw):
        raise ValueError("Invalid catalog URL")
    u = urlsplit(urljoin(base or "", raw.strip()))
    if (
        u.scheme not in ("http", "https")
        or not u.hostname
        or u.username is not None
        or u.port == 0
        or any(c.isspace() for c in u.netloc)
    ):
        raise ValueError("Expected a public HTTP(S) catalog URL")
    host = u.hostname.encode("idna").decode()
    if ":" in host:
        host = f"[{host}]"
    if u.port and u.port != {"https": 443, "http": 80}[u.scheme]:
        host += ":" + str(u.port)
    return urlunsplit(
        (
            u.scheme,
            host,
            quote(u.path or "/", safe="/%:@!$&'()*+,;=-._~"),
            quote(u.query, safe="/%:@!$&()*+,;=-._~?"),
            quote(u.fragment, safe="/%:@!$&'()*+,;=-._~?"),
        )
    )


def _seller(business):
    if not re.fullmatch("[A-Z]{3}", business.get("currency", "")):
        raise ValueError("Expected an uppercase currency code")
    return {
        "@id": _url(business.get("id", "#business"), _url(business.get("url"))),
        "@type": _label(business.get("type", "LocalBusiness")),
        "name": _label(business.get("name")),
    }


def _property(name, value):
    return {"@type": "PropertyValue", "name": _label(name), "value": _label(value)}


def _product(business, item, vendor):
    inventory, price = item.get("inventory"), item.get("price")
    if type(inventory) is not int or not 0 <= inventory <= 2**53 - 1:
        raise ValueError("Expected nonnegative whole inventory")
    if not isinstance(price, str) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", price):
        raise ValueError("Expected a nonnegative decimal price")
    url = _url(item.get("url"), business["url"])
    slots = item.get("pickups") if inventory else None
    values = [_property(p["name"], p["value"]) for p in item.get("properties", [])]
    for slot in slots or ():
        title = _label(slot["method"]) + " pickup (" + _label(slot["timeZone"]) + ")"
        fields = [_label(slot["date"]), _label(slot["time"])]
        if slot.get("publicLocation"):
            fields.append(_label(slot["publicLocation"]))
        values.append(_property(title, " · ".join(fields)))
    offer = {
        "@type": "Offer",
        "url": url,
        "priceCurrency": business["currency"],
        "price": price,
        "seller": vendor,
    }
    if not item.get("hideInventoryLevel"):
        offer["inventoryLevel"] = {"@type": "QuantitativeValue", "value": inventory}
    if not inventory:
        offer["availability"] = SCHEMA + "/OutOfStock"
    elif slots is None or slots:
        offer["availability"] = SCHEMA + "/InStock"
    if slots:
        offer["availableDeliveryMethod"] = SCHEMA + "/OnSitePickup"
    out = {
        "@id": _url("#product", url),
        "name": _label(item["name"]),
        "sku": _label(item["sku"]),
        "url": url,
        "offers": offer,
    }
    if "description" in item:
        out["description"] = _label(item["description"])
    if item.get("image"):
        out["image"] = _url(item["image"], url)
    if values:
        out["additionalProperty"] = values
    return out


def catalog_product_json_ld(business: CatalogBusiness, item: CatalogProduct) -> dict:
    return {"@context": SCHEMA, "@type": "Product", **_product(business, item, _seller(business))}


def catalog_menu_json_ld(
    business: CatalogBusiness, items: list[CatalogProduct] | None = None, menu_name="Menu"
) -> dict:
    """None means unavailable menu data. An empty list means a known empty menu."""
    vendor = _seller(business)
    out = {
        "@context": SCHEMA,
        **vendor,
        "url": _url(business["url"]),
        "currenciesAccepted": business["currency"],
    }
    if business.get("description"):
        out["description"] = _label(business["description"])
    if business.get("logo"):
        out["logo"] = _url(business["logo"], business["url"])
    if business.get("city"):
        out["areaServed"] = {"@type": "City", "name": _label(business["city"])}
    if items is not None:
        out["hasMenu"] = {
            "@id": _url("#menu", business["url"]),
            "@type": "Menu",
            "name": _label(menu_name),
            "hasMenuItem": [
                {"@type": ["MenuItem", "Product"], **_product(business, v, {"@id": vendor["@id"]})}
                for v in items
            ],
        }
    return out


class WebMcpForm:
    """Plain attribute dictionaries. Keep the host's ordinary submit button and validation."""

    def __init__(self, name, description, *, enabled=True, reserved_names=()):
        names = (reserved_names,) if isinstance(reserved_names, str) else reserved_names
        self._active = bool(
            enabled
            and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", name)
            and description.strip()
            and name not in names
        )
        self.form = {"toolname": name, "tooldescription": description} if self._active else {}

    def field(self, name, description, title=None):
        attrs = {"name": name}
        if self._active and name.strip() and description.strip():
            attrs["toolparamdescription"] = description
            if title and title.strip():
                attrs["toolparamtitle"] = title
        return attrs


def content_signal(signals):
    directives = []
    for key in ("search", "ai-input", "ai-train"):
        if key in signals:
            value = signals[key]
            if value not in ("yes", "no"):
                raise ValueError("Expected yes or no for " + key)
            directives.append(key + "=" + value)
    return ", ".join(directives)


def content_signal_headers(signals, existing=None):
    headers = {k.lower(): v for k, v in (existing or {}).items()}
    if "content-signal" not in headers and (value := content_signal(signals)):
        headers["content-signal"] = value
    return headers
