"""Public OAuth clients, explicit consent and single-use cross-worker grants."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from html import escape
from urllib.parse import urlsplit

import httpx
from starlette.datastructures import URL, QueryParams
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

from ._http_pool import chunks
from ._public import public_address, public_client
from .gateway import AgentGateway, ConfigurationError, Principal, invoke
from .operations import stable_stringify
from .rate_limit import credential
from .state import MemoryStore

PROTECTED = "/.well-known/oauth-protected-resource"
AUTHORIZATION = "/.well-known/oauth-authorization-server"
_DAY = 86_400_000
_NOCACHE = {"cache-control": "no-store"}


def _now():
    return time.time_ns() // 1_000_000


def _b64(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _hash(s):
    return _b64(hashlib.sha256(s.encode()).digest())


def _random(prefix=""):
    return prefix + secrets.token_urlsafe(32)


def _error(code, description=None):
    doc = {"error": code}
    if description:
        doc["error_description"] = description
    if code == "invalid_client":
        return JSONResponse(doc, 401, {**_NOCACHE, "www-authenticate": 'Basic realm="agentgate"'})
    return JSONResponse(doc, 400, _NOCACHE)


def _redirects(doc):
    if not isinstance(doc, dict) or not isinstance(doc.get("redirect_uris"), list):
        return None
    if "client_name" in doc and (
        not isinstance(doc["client_name"], str) or len(doc["client_name"]) > 200
    ):
        return None
    uris = [s for s in doc["redirect_uris"] if isinstance(s, str)]
    if not 1 <= len(uris) <= 5:
        return None
    for raw in uris:
        try:
            u = urlsplit(raw)
            if (
                len(raw) > 2048
                or not u.hostname
                or "#" in raw
                or "\\" in raw
                or u.username is not None
                or any(ord(c) <= 32 for c in raw)
                or u.port == 0
                or not (
                    u.scheme == "https"
                    or u.scheme == "http"
                    and u.hostname in {"localhost", "127.0.0.1", "::1"}
                )
            ):
                return None
        except ValueError:
            return None
    return uris


async def _remote_metadata(url):
    async with asyncio.timeout(5):
        req = httpx.Request(
            "GET", url, headers={"accept": "application/json", "accept-encoding": "identity"}
        )
        async with public_client(req, 5) as client:
            res = await client.send(req, stream=True, follow_redirects=False)
            try:
                res.raise_for_status()
                raw = bytearray()
                async for chunk in chunks(res, 65_536):
                    raw.extend(chunk)
                return json.loads(raw)
            finally:
                await res.aclose()


def _allowed_host(url, hosts):
    import ipaddress

    try:
        u = urlsplit(url)
        host = (u.hostname or "").lower().rstrip(".")
        if (
            u.scheme != "https"
            or not host
            or "#" in url
            or u.username is not None
            or "\\" in url
            or "%" in host
            or (hosts is not None and host not in hosts)
            or host == "localhost"
            or host.endswith((".local", ".localhost"))
        ):
            return False
        try:
            return public_address(str(ipaddress.ip_address(host)))
        except ValueError:
            return not re.fullmatch(r"[0-9.]+", host)
    except ValueError:
        return False


class OAuthServer:
    """Mount in AgentGateway(oauth=server). Use separate servers with a shared atomic store per worker."""

    def __init__(
        self,
        *,
        store=None,
        issuer=None,
        on_authorize=None,
        on_refresh=None,
        code_ttl_ms=300_000,
        access_token_ttl_ms=3_600_000,
        refresh_token_ttl_ms=30 * _DAY,
        refresh_family_ttl_ms=None,
        allow_wildcard_scope=False,
        allow_client_metadata_documents=False,
        client_metadata_hosts=None,
        fetch_metadata=None,
    ):
        self.store = store if store is not None else MemoryStore()
        if not self.store.take_is_atomic:
            raise ConfigurationError("OAuth requires atomic consumption")
        family = refresh_token_ttl_ms if refresh_family_ttl_ms is None else refresh_family_ttl_ms
        if (
            any(
                type(v) is not int or v < 0
                for v in (code_ttl_ms, access_token_ttl_ms, refresh_token_ttl_ms, family)
            )
            or not code_ttl_ms
            or not access_token_ttl_ms
            or refresh_token_ttl_ms
            and not family
        ):
            raise ConfigurationError("Invalid OAuth lifetime")
        self.issuer = issuer.rstrip("/") if issuer else None
        self._authorize, self._refresh = on_authorize, on_refresh
        self._code, self._access, self._rotation, self._family = (
            code_ttl_ms,
            access_token_ttl_ms,
            refresh_token_ttl_ms,
            family,
        )
        self._wild = allow_wildcard_scope
        self._metadata = allow_client_metadata_documents
        self._hosts = (
            None
            if client_metadata_hosts is None
            else frozenset(h.lower() for h in client_metadata_hosts)
        )
        self._fetch = fetch_metadata or _remote_metadata
        self._mounted_gateway: AgentGateway | None = None

    @property
    def _gateway(self) -> AgentGateway:
        if self._mounted_gateway is None:
            raise ConfigurationError("Mount the OAuth server before using gateway settings")
        return self._mounted_gateway

    def mount(self, gateway):
        if self._mounted_gateway is not None:
            raise ConfigurationError("Use a separate OAuthServer per gateway")
        self._mounted_gateway = gateway
        self.issuer = self.issuer or gateway._configured_origin + gateway.base_path
        self.audience = tuple(v.rstrip("/") for v in gateway.audience) or (self.issuer,)
        self._prefix = "oauth:" + _hash(self.issuer) + ":"
        gateway.route("GET", AUTHORIZATION)(
            lambda _: JSONResponse(self.authorization_server_metadata())
        )
        gateway.route("GET", PROTECTED)(lambda _: JSONResponse(self.protected_resource_metadata()))
        gateway.route("POST", "/oauth/register")(self.register)
        gateway.route("GET", "/oauth/authorize")(self.authorize)
        gateway.route("POST", "/oauth/token")(self.token)

    def _key(self, kind, handle):
        return self._prefix + "grants2:" + kind + ":" + _hash(handle)

    async def verify(self, token):
        if not token.startswith("agt_"):
            return None
        row = await self.store.get(self._key("access", token))
        if not row or not row.get("family") or not any(v in self.audience for v in row["audience"]):
            return None
        grant = await self.store.get(self._key("family", row["family"]))
        if not grant or min(row["expiresAt"], grant["expiresAt"]) <= _now():
            return None
        who = grant["approver"]
        identity = "oauth:" + _hash(
            stable_stringify([self.issuer, grant["clientId"], who["kind"], who["id"]])
        )
        return Principal(identity, identity, tuple(grant["scopes"]))

    def supported_scopes(self):
        return list(dict.fromkeys(s for _, key in self._gateway.keys for s in key.scopes)) or ["*"]

    def _can_refresh(self, approver=None):
        return (
            self._rotation > 0
            and (self._authorize is None or self._refresh is not None)
            and (approver or {}).get("kind") != "grant"
        )

    def _grants(self):
        return (
            ["authorization_code", "refresh_token"]
            if self._can_refresh()
            else ["authorization_code"]
        )

    def authorization_server_metadata(self):
        return {
            "issuer": self.issuer,
            "authorization_endpoint": self._gateway.absolute("/oauth/authorize"),
            "token_endpoint": self._gateway.absolute("/oauth/token"),
            "registration_endpoint": self._gateway.absolute("/oauth/register"),
            "response_types_supported": ["code"],
            "grant_types_supported": self._grants(),
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": self.supported_scopes(),
        }

    def protected_resource_metadata(self):
        return {
            "resource": self.audience[0],
            "authorization_servers": [self.issuer],
            "bearer_methods_supported": ["header"],
            "scopes_supported": self.supported_scopes(),
        }

    def _client(self, doc, client_id, uris):
        c = {
            "client_id": client_id,
            "redirect_uris": uris,
            "token_endpoint_auth_method": "none",
            "grant_types": self._grants(),
            "response_types": ["code"],
        }
        if isinstance(doc.get("client_name"), str):
            c["client_name"] = doc["client_name"]
        return c

    async def register(self, req):
        try:
            body = bytearray()
            async for part in req.stream():
                if len(body) + len(part) > 65536:
                    return _error("invalid_client_metadata", "Provide up to 64 KiB of JSON")
                body.extend(part)
            doc = json.loads(body.decode("utf-8"))
            if (
                isinstance(doc, dict)
                and "client_name" in doc
                and (not isinstance(doc["client_name"], str) or len(doc["client_name"]) > 200)
            ):
                return _error(
                    "invalid_client_metadata",
                    "client_name must be a string of at most 200 characters",
                )
            json.dumps(doc, ensure_ascii=False, allow_nan=False).encode("utf-8")
        except (ValueError, RecursionError):
            return _error("invalid_client_metadata", "Body must be JSON")
        uris = _redirects(doc)
        if not uris:
            return _error(
                "invalid_redirect_uri", "Supply 1–5 registered HTTPS or loopback redirect URIs"
            )
        slot = await self.store.incr(self._prefix + "registrations") % 1000
        client = self._client(doc, _random(f"agc_{slot}_"), uris)
        if not await self.store.add(
            self._prefix + f"client:{slot}", {**client, "registeredAt": _now()}, _DAY / 1000
        ):
            return JSONResponse(
                {
                    "error": "temporarily_unavailable",
                    "error_description": "Registration capacity reached",
                },
                429,
                {**_NOCACHE, "retry-after": "60"},
            )
        return JSONResponse(client, 201, _NOCACHE)

    async def _lookup(self, client_id, *, refreshing=False):
        matched = re.match(r"agc_([0-9]{1,3})_", client_id)
        if matched:
            key = self._prefix + "client:" + str(int(matched[1]))
        elif self._metadata and _allowed_host(client_id, self._hosts):
            index = int.from_bytes(hashlib.sha256(client_id.encode()).digest()[:4], "big") % 1000
            key = self._prefix + f"metadata:{index}"
        else:
            return _error("invalid_client")
        client = await self.store.get(key)
        if (
            client
            and client.get("client_id") == client_id
            and client["registeredAt"] + _DAY > _now()
        ):
            return key, client
        if matched:
            return _error("invalid_client")
        try:
            async with asyncio.timeout(5):
                doc = await invoke(self._fetch, client_id)
            if (
                not isinstance(doc, dict)
                or doc.get("client_id") != client_id
                or len(json.dumps(doc).encode()) > 65_536
            ):
                return _error("invalid_client")
        except Exception:
            if refreshing:
                return JSONResponse(
                    {"error": "temporarily_unavailable"}, 503, {**_NOCACHE, "retry-after": "5"}
                )
            return _error("invalid_client")
        uris = _redirects(doc)
        if not uris:
            return _error("invalid_redirect_uri")
        client = dict(self._client(doc, client_id, uris), registeredAt=_now())
        await self.store.set(key, client, _DAY / 1000)
        return key, client

    def _binding(self, params, allowed=None):
        requested = [v.rstrip("/") for v in params.getlist("resource")]
        if any(
            v not in self.audience or (allowed is not None and v not in allowed) for v in requested
        ):
            return None
        return requested or allowed or list(self.audience)

    async def authorize(self, req):
        params = req.query_params
        client_id = params.get("client_id", "")
        lookup = await self._lookup(client_id)
        if isinstance(lookup, Response):
            return lookup
        key, client = lookup
        uri = params.get("redirect_uri", "")
        if uri not in client["redirect_uris"]:
            return _error("invalid_request", "redirect_uri is not registered for this client")
        used = _hash(stable_stringify([client_id, client["registeredAt"], client["redirect_uris"]]))

        def redirect(**values):
            if "state" in params:
                values["state"] = params["state"]
            return RedirectResponse(
                str(URL(uri).include_query_params(**values)), 302, headers=_NOCACHE
            )

        async def denied(reason, detail=""):
            if await self.store.get(key + ":used") != used:
                return HTMLResponse(
                    "<!doctype html><title>Authorization error</title><h1>Authorization error</h1>"
                    f"<p>{escape(reason)} {escape(detail)}</p>",
                    400,
                    _NOCACHE,
                )
            return redirect(error=reason, **({"error_description": detail} if detail else {}))

        if params.get("response_type") != "code":
            return await denied("unsupported_response_type")
        challenge = params.get("code_challenge")
        if not challenge or params.get("code_challenge_method") != "S256":
            return await denied("invalid_request", "PKCE with S256 is required")
        audience = self._binding(params)
        if not audience:
            return await denied("invalid_target")
        supported = self.supported_scopes()
        requested = [
            s
            for s in params.get("scope", " ".join(supported)).split()
            if s in supported and (s != "*" or self._wild)
        ]
        granted = requested
        if self._authorize:
            decision = await invoke(
                self._authorize,
                {
                    "clientId": client_id,
                    "clientName": client.get("client_name"),
                    "redirectUri": uri,
                    "scopes": list(requested),
                    "request": req,
                },
            )
            if isinstance(decision, Response):
                return decision
            if decision is True or isinstance(decision, (list, tuple)):
                who = {"kind": "grant", "id": _random()}
                if decision is not True:
                    granted = [s for s in requested if s in decision]
            elif (
                isinstance(decision, dict)
                and isinstance(decision.get("subject"), str)
                and decision["subject"].strip()
                and ("scopes" not in decision or isinstance(decision["scopes"], (list, tuple)))
            ):
                who = {"kind": "subject", "id": decision["subject"]}
                granted = [s for s in requested if s in decision.get("scopes", requested)]
            else:
                return await denied("access_denied")
        else:
            if not self._gateway.keys:
                return await denied("access_denied")
            key_hash = hashlib.sha256(credential(req).encode()).digest()
            caller = next(
                (p for raw, p in self._gateway.keys if hmac.compare_digest(raw, key_hash)), None
            )
            if not caller:
                return JSONResponse(
                    {"error": "unauthorized"},
                    401,
                    {
                        **_NOCACHE,
                        "www-authenticate": f'Bearer realm="agentgate", resource_metadata="{self._gateway.absolute(PROTECTED)}"',
                    },
                )
            who = {"kind": "key", "id": _b64(key_hash)}
            if not caller.permits(granted):
                return await denied("invalid_scope")
        if not granted:
            return await denied("invalid_scope")
        code = _random("agcode_")
        await self.store.set(
            self._key("code", code),
            {
                "clientId": client_id,
                "redirectUri": uri,
                "approver": who,
                "codeChallenge": challenge,
                "scopes": granted,
                "audience": audience,
                "expiresAt": _now() + self._code,
            },
            self._code / 1000,
        )
        left = client["registeredAt"] + _DAY - _now()
        if left > 0:
            await self.store.set(key + ":used", used, left / 1000)
        return redirect(code=code)

    async def _authorized(self, consent, rotating, lookup=None):
        if lookup is None:
            lookup = await self._lookup(consent["clientId"])
        if isinstance(lookup, Response) or consent["redirectUri"] not in lookup[1]["redirect_uris"]:
            return False
        scopes, who = consent["scopes"], consent["approver"]
        supported = self.supported_scopes()
        if any(s not in supported or (s == "*" and not self._wild) for s in scopes):
            return False
        if who["kind"] == "key":
            return not self._authorize and any(
                hmac.compare_digest(_b64(raw), who["id"]) and p.permits(scopes)
                for raw, p in self._gateway.keys
            )
        if not self._authorize:
            return False
        if not rotating:
            return True
        if not self._refresh or who["kind"] != "subject":
            return False
        return (
            await invoke(
                self._refresh,
                {"clientId": consent["clientId"], "subject": who["id"], "scopes": list(scopes)},
            )
            is True
        )

    async def token(self, req):
        if (
            req.headers.get("content-type", "").split(";")[0].strip().lower()
            != "application/x-www-form-urlencoded"
        ):
            return _error("invalid_request", "Use application/x-www-form-urlencoded")
        fields = QueryParams((await req.body()).decode("utf-8", "replace"))
        kind = fields.get("grant_type")
        client = fields.get("client_id")
        if kind == "authorization_code":
            row = await self.store.take(self._key("code", fields.get("code", "")))
            verifier = fields.get("code_verifier", "")
            if (
                not row
                or not row.get("approver")
                or row["expiresAt"] <= _now()
                or row["clientId"] != client
                or fields.get("redirect_uri") != row["redirectUri"]
                or not 43 <= len(verifier) <= 128
                or not hmac.compare_digest(_hash(verifier).encode(), row["codeChallenge"].encode())
            ):
                return _error("invalid_grant")
            audience = self._binding(fields, row["audience"])
            if not audience:
                return _error("invalid_target")
            if not await self._authorized(row, False) or row["expiresAt"] <= _now():
                return _error("invalid_grant")
            family = _random()
            ttl = self._family if self._can_refresh(row["approver"]) else self._access
            grant = {k: row[k] for k in ("clientId", "redirectUri", "approver", "scopes")}
            grant["expiresAt"] = _now() + ttl
            await self.store.set(self._key("family", family), grant, ttl / 1000)
        elif kind == "refresh_token":
            token = fields.get("refresh_token", "")
            row = await self.store.get(self._key("refresh", token))
            if not row or not row.get("family"):
                return _error("invalid_grant")
            family = row["family"]
            family_key = self._key("family", family)
            grant = await self.store.get(family_key)
            if not grant or grant["expiresAt"] <= _now():
                return _error("invalid_grant")
            # Validate the audience before redeeming the single-use ticket.
            audience = self._binding(fields, row["audience"])
            if not audience:
                return _error("invalid_target")
            lookup = await self._lookup(grant["clientId"], refreshing=True)
            if isinstance(lookup, Response) and lookup.status_code == 503:
                return lookup
            redeemed = await self.store.take(self._key("redeem", token))
            if (
                not redeemed
                or not self._can_refresh(grant["approver"])
                or row["expiresAt"] <= _now()
                or client != grant["clientId"]
                or not await self._authorized(grant, True, lookup)
            ):
                await self.store.delete(family_key)
                return _error("invalid_grant")
        else:
            return _error("unsupported_grant_type")
        return await self._issue(family, grant, audience)

    async def _issue(self, family, grant, audience):
        now = _now()
        left = grant["expiresAt"] - now
        if left <= 0:
            return _error("invalid_grant")
        access, ttl = _random("agt_"), min(self._access, left)
        await self.store.set(
            self._key("access", access),
            {"family": family, "audience": audience, "expiresAt": now + ttl},
            ttl / 1000,
        )
        out = {
            "access_token": access,
            "token_type": "Bearer",
            "expires_in": ttl // 1000,
            "scope": " ".join(grant["scopes"]),
        }
        if self._can_refresh(grant["approver"]):
            refresh, ticket = _random("agr_"), min(self._rotation, left)
            # The link outlives the one-use ticket so replay invalidates the entire family.
            await self.store.set(
                self._key("refresh", refresh),
                {"family": family, "audience": audience, "expiresAt": now + ticket},
                left / 1000,
            )
            await self.store.set(self._key("redeem", refresh), True, ticket / 1000)
            out["refresh_token"] = refresh
        return JSONResponse(out, headers={**_NOCACHE, "pragma": "no-cache"})
