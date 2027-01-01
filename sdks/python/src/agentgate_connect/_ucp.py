"""Read-only UCP business profile checks. Never fetch a URL supplied by a profile."""

from __future__ import annotations

from datetime import date
import re
from urllib.parse import urlsplit

from ._protocol import DoctorReport, strict_json
from ._transport import Page

_NAME = re.compile(r"[a-z](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]*[a-z0-9_])?)+")
_PRIVATE = {"d", "p", "q", "dp", "dq", "qi", "oth", "k"}
_KNOWN = {"2026-04-08", "2026-08-25"}


def _text(value):
    return isinstance(value, str) and bool(value.strip())


def _named(value):
    return _text(value) and bool(_NAME.fullmatch(value))


def _dated(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        return False
    try:
        date.fromisoformat(value)
        return True
    except ValueError:
        return False


def _secure(raw, namespace="", local=""):
    if not _text(raw) or re.search(r"[\s\\\x00-\x1f\x7f]|%(?![0-9a-fA-F]{2})", raw):
        return False
    try:
        url = urlsplit(raw)
        if not url.hostname or url.username is not None or "@" in url.netloc:
            return False
        port = url.port
        if url.scheme != "https":
            base = urlsplit(local)
            return (
                url.scheme == base.scheme == "http"
                and url.hostname == base.hostname
                and url.hostname in ("localhost", "127.0.0.1", "::1")
                and (port or 80) == (base.port or 80)
            )
        if not namespace:
            return True
        host = url.hostname.removesuffix(".")
        authority = ".".join(reversed(host.split(".")))
        return (
            "." in host
            and not re.fullmatch(r"[0-9.]+", host)
            and (namespace + ".").startswith(authority + ".")
        )
    except ValueError:
        return False


def _public(keys):
    if not isinstance(keys, list):
        return False
    seen = set()
    for key in keys:
        if not isinstance(key, dict) or _PRIVATE.intersection(key):
            return False
        kid, kty = key.get("kid"), key.get("kty")
        if not _text(kid) or kid in seen or not _text(kty):
            return False
        if kty == "EC" and not _text(key.get("y")):
            return False
        if kty in ("EC", "OKP") and not (_text(key.get("crv")) and _text(key.get("x"))):
            return False
        seen.add(kid)
    return True


def _validate(doc, site):
    u = doc.get("ucp") if isinstance(doc, dict) else None
    if not isinstance(u, dict) or not _dated(u.get("version")):
        return "fail", "expected a dated ucp.version"
    for field in ("keys", "signing_keys"):
        if field in doc and not _public(doc[field]):
            return "fail", "expected public keys with unique key IDs in " + field
    revision = u["version"]
    if revision not in _KNOWN:
        return "warn", "unverified UCP revision " + revision
    older = u.get("supported_versions", {})
    if not isinstance(older, dict) or any(
        not _dated(v) or v >= revision or not _secure(link) for v, link in older.items()
    ):
        return "fail", "ucp.supported_versions must map older revisions to HTTPS profile URLs"
    bindings, count = set(), 0
    for field in ("services", "capabilities", "payment_handlers"):
        if field == "capabilities" and field not in u:
            continue
        registry = u.get(field)
        if not isinstance(registry, dict):
            return "fail", "expected a ucp." + field + " object"
        for name, declarations in registry.items():
            if not _named(name) or not isinstance(declarations, list) or not declarations:
                return (
                    "fail",
                    "expected reverse-domain names and declaration arrays in ucp." + field,
                )
            for item in declarations:
                if not isinstance(item, dict) or not _dated(item.get("version")):
                    return "fail", "invalid declaration or component version in ucp." + field
                if "config" in item and not isinstance(item["config"], dict):
                    return "fail", "invalid config in ucp." + field
                if "spec" in item and not _secure(item["spec"]):
                    return "fail", "expected an HTTPS spec URL in ucp." + field
                if "schema" in item and not _secure(item["schema"], name):
                    return "fail", "invalid schema URL or namespace authority in ucp." + field
                if field == "services":
                    transport = item.get("transport")
                    if transport not in ("mcp", "a2a", "embedded", "rest"):
                        return "fail", "invalid service transport"
                    if (transport != "embedded" or "endpoint" in item) and not _secure(
                        item.get("endpoint"), local=site
                    ):
                        return "fail", "expected an HTTPS service endpoint"
                    bindings.add(transport)
                elif field == "capabilities":
                    if revision == "2026-08-25" and "schema" not in item:
                        return "fail", "missing capability schema URL"
                    if "extends" in item:
                        parents = item["extends"]
                        if not isinstance(parents, list):
                            parents = [parents]
                        if not parents or not all(_named(p) for p in parents):
                            return "fail", "invalid capability extends declaration"
                    count += 1
                elif not _text(item.get("id")):
                    return "fail", "missing payment handler ID"
    return (
        "pass",
        f"UCP {revision}, capability declarations: {count}, transports: {', '.join(sorted(bindings)) or 'none'}",
    )


def check_profile(report: DoctorReport, page: Page, advertised: bool, site: str) -> None:
    if not advertised and (
        page.status != 200 or page.media in ("text/html", "application/xhtml+xml")
    ):
        result = "skip", "no public UCP profile detected"
    elif page.status != 200:
        result = "fail", f"HTTP {page.status} at /.well-known/ucp"
    elif page.media != "application/json":
        result = "fail", "expected application/json"
    else:
        try:
            result = _validate(strict_json(page.body), site)
        except (ValueError, RecursionError):
            result = "fail", "invalid JSON"
    report.add("front-door.ucp", *result)
