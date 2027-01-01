"""Offline conversion of reviewed MCP connection cards to remote-only listings."""

import json
import re
import unicodedata
from copy import deepcopy

REGISTRY_SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
SERVER_CARD_SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
_DNS = re.compile(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?")
_LOCAL = re.compile(
    r"(?:^|\.)(?:localhost|local|internal|home\.arpa|invalid|onion|lan|localtest\.me|lvh\.me|vcap\.me|nip\.io|sslip\.io|xip\.io|traefik\.me)$"
)
_KEYS = "$schema name title description version websiteUrl icons remotes"
_TYPES = ("image/png", "image/jpeg", "image/jpg", "image/svg+xml", "image/webp")


def _dns(host):
    return "." in host and all(_DNS.fullmatch(label) for label in host.split("."))


def is_registry_name(name: object) -> bool:
    if not isinstance(name, str) or len(name) > 200:
        return False
    namespace, _, server = name.partition("/")
    return _dns(namespace) and bool(re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._-]*[a-zA-Z0-9]", server))


def _check(condition, message):
    if not condition:
        raise ValueError(message)


def _fields(value, keys, path):
    _check(isinstance(value, dict), path + " must be an object")
    _check(set(value) <= set(keys.split()), path + " has unsupported fields")


def _url(value, path, limit=4096):
    problem = path + " must be a fixed public HTTPS URL without credentials, query or fragment"
    _check(isinstance(value, str) and len(value) <= limit, problem)
    parts = re.fullmatch(
        r"https://([a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?(/[a-zA-Z0-9._~!$&'()*+,;=:@%/-]*)?", value
    )
    if parts is None or re.search("%(?![a-fA-F0-9]{2})|%7[bdBD]", value):
        raise ValueError(problem)
    host = parts[1].lower()
    port = int(parts[2] or "443")
    _check(
        0 < port <= 65535
        and len(host) <= 253
        and not _LOCAL.search(host)
        and _dns(host)
        and re.match("[a-z]{2}", host.split(".")[-1]),
        problem,
    )
    # Compare WHATWG dot segments without decoding ordinary percent escapes.
    segments = []
    raw = (parts[3] or "/")[1:].split("/")
    for i, segment in enumerate(raw):
        dot = re.sub("%2[eE]", ".", segment)
        if dot not in (".", ".."):
            segments.append(segment)
            continue
        if dot == ".." and segments:
            segments.pop()
        if i == len(raw) - 1:
            segments.append("")
    return host, port, tuple(segments)


def _parse(doc, card):
    _fields(
        doc,
        _KEYS
        + (" capabilities protocolVersion supportedProtocolVersions transport" if card else ""),
        "connection card" if card else "server.json",
    )
    _check(
        doc.get("$schema") == (SERVER_CARD_SCHEMA_URL if card else REGISTRY_SCHEMA_URL),
        "expected a v1 MCP connection card"
        if card
        else "expected the 2025-12-11 MCP Registry $schema",
    )
    _check(
        is_registry_name(doc.get("name")), "name must identify a server in a reverse-DNS namespace"
    )
    version = doc.get("version")
    _check(
        isinstance(version, str)
        and re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._+-]{0,254}", version)
        and not re.search(r"^latest$|(?:^|\.)x(?:[.+-]|$)", version, re.IGNORECASE),
        "version must be a specific release",
    )
    remotes = doc.get("remotes")
    _check(
        isinstance(remotes, list) and remotes, "remotes must contain at least one public endpoint"
    )
    for field in ("description", "title"):
        if field == "title" and field not in doc:
            continue
        label = doc.get(field)
        _check(
            isinstance(label, str)
            and 0 < len(label) <= 100
            and label == label.strip().strip("\ufeff")
            and all(unicodedata.category(c) not in ("Cc", "Cs", "Zl", "Zp") for c in label),
            field + " must be a single line of 1–100 characters",
        )
    out = {k: doc[k] for k in ("name", "title", "description", "version", "websiteUrl") if k in doc}
    out["$schema"], out["remotes"] = REGISTRY_SCHEMA_URL, []
    seen, hosts = set(), set()
    for i, item in enumerate(remotes):
        path = f"remotes[{i}]"
        _fields(item, "type url" + (" supportedProtocolVersions" if card else ""), path)
        _check(
            item.get("type") in ("streamable-http", "sse"),
            path + ".type must be streamable-http or sse",
        )
        key = _url(item.get("url"), path + ".url")
        _check(key not in seen, path + " repeats an endpoint")
        seen.add(key)
        hosts.add(key[0])
        out["remotes"].append({"type": item["type"], "url": item["url"]})
    _check(len(hosts) <= 32, "remotes exceed the 32-host registry limit")
    if "transport" in doc:
        _fields(doc["transport"], "type url", "transport")
        _check(doc["transport"] in out["remotes"], "transport must match a listed remote")
    if "websiteUrl" in doc:
        _url(doc["websiteUrl"], "websiteUrl")
    if "icons" in doc:
        _check(isinstance(doc["icons"], list), "icons must be an array")
        for i, icon in enumerate(doc["icons"]):
            path = f"icons[{i}]"
            _fields(icon, "src mimeType sizes theme", path)
            _url(icon.get("src"), path + ".src", 255)
            _check(
                "mimeType" not in icon or icon["mimeType"] in _TYPES,
                path + ".mimeType must be a supported image type",
            )
            _check(
                "theme" not in icon or icon["theme"] in ("light", "dark"),
                path + ".theme must be light or dark",
            )
            if "sizes" in icon:
                _check(
                    isinstance(icon["sizes"], list)
                    and all(
                        isinstance(s, str)
                        and len(s) <= 4096
                        and re.fullmatch("[0-9]+x[0-9]+|any", s)
                        for s in icon["sizes"]
                    ),
                    path + ".sizes must use WxH or any",
                )
        out["icons"] = deepcopy(doc["icons"])
    raw = json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode()
    _check(
        len(raw) + 5 * sum(raw.count(c) for c in b"<>&") <= 128 * 1024,
        "server.json exceeds the 128 KiB registry limit",
    )
    return out


def build_registry_manifest(card: dict) -> dict:
    """Project a public connection card to a new server.json or raise ValueError."""
    return _parse(card, True)


def validate_registry_manifest(manifest: object) -> str | None:
    """Return the first validation issue or None. Performs no DNS or network access."""
    try:
        _parse(manifest, False)
    except ValueError as e:
        return str(e)
    return None
