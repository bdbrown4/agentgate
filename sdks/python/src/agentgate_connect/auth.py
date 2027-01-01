"""JWT and opaque bearer-token verification. Only host-configured identity endpoints are used."""

from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import json
import math
import re
import time
from urllib.parse import quote_plus, urlsplit

import httpx
import jwt

from ._http_pool import HttpPool, chunks
from .gateway import IdentityUnavailable, Principal
from .rate_limit import credential

ALGORITHMS = (
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "ES512",
    "EdDSA",
)
_CURVES = {"ES256": "P-256", "ES384": "P-384", "ES512": "P-521", "EdDSA": "Ed25519"}


def _endpoint(url):
    parsed = urlsplit(url)
    if (
        not parsed.hostname
        or parsed.username is not None
        or parsed.fragment
        or (
            parsed.scheme != "https"
            and not (
                parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1")
            )
        )
    ):
        raise ValueError("Identity endpoints require HTTPS except on loopback")
    return url


def _audience(aud, allow):
    values = (aud,) if isinstance(aud, str) else tuple(aud or ())
    if (not values and not allow) or not all(isinstance(v, str) and v for v in values):
        raise ValueError("Set an audience or allow_any_audience")
    return None if allow else frozenset(values)


def _matches(value, expected):
    return (
        expected is None
        or isinstance(value, str)
        and value in expected
        or isinstance(value, list)
        and any(isinstance(v, str) and v in expected for v in value)
    )


def _principal(body, ident, name_claim, scopes_claim):
    name = next(
        (
            body[k]
            for k in (name_claim, "name", "username", "sub")
            if k and isinstance(body.get(k), str) and body[k]
        ),
        ident,
    )
    scopes: tuple[str, ...] = ()
    for key in (scopes_claim,) if scopes_claim else ("scope", "scp", "roles", "permissions"):
        value = body.get(key)
        if isinstance(value, str):
            scopes = tuple(filter(None, re.split(r"[\s,]+", value)))
        elif isinstance(value, list):
            scopes = tuple(v for v in value if isinstance(v, str) and v)
        if scopes:
            break
    return Principal(ident, name, scopes)


async def _document(url, *, pool, timeout, max_bytes, form=None, authorization=None):
    headers = {"accept": "application/json", "accept-encoding": "identity"}
    if authorization:
        headers["authorization"] = authorization
    async with asyncio.timeout(timeout):
        req = httpx.Request("POST" if form else "GET", url, headers=headers, data=form)
        res = await pool.send(req, stream=True, timeout=timeout)
        try:
            res.raise_for_status()
            payload = bytearray()
            async for chunk in chunks(res, max_bytes):
                payload.extend(chunk)
        finally:
            await res.aclose()
    document = json.loads(payload)
    if not isinstance(document, dict):
        raise ValueError("Expected JSON object")
    return document


def _keys(jwks: dict) -> tuple[dict, ...]:
    keys = jwks.get("keys")
    if not isinstance(keys, list) or not all(
        isinstance(k, dict) and isinstance(k.get("kty"), str) for k in keys
    ):
        raise ValueError("Invalid JWKS")
    return tuple(copy.deepcopy(keys))


def _compatible(key, alg, kid):
    expected = "RSA" if alg.startswith(("RS", "PS")) else "EC" if alg.startswith("ES") else "OKP"
    return (
        key["kty"] == expected
        and (not kid or key.get("kid") == kid)
        and key.get("alg", alg) == alg
        and key.get("use", "sig") == "sig"
        and (
            "key_ops" not in key or isinstance(key["key_ops"], list) and "verify" in key["key_ops"]
        )
        and (alg not in _CURVES or key.get("crv") == _CURVES[alg])
    )


class JwtAuthenticator:
    """Pass the instance in AgentGateway(authenticators=[...]) or use verify(token).

    Configure an inline JWKS or a fixed JWKS URL. Refreshes are coalesced
    per instance. A failed early refresh never extends a key's lifetime.
    """

    def __init__(
        self,
        *,
        issuer: str,
        audience=None,
        allow_any_audience=False,
        jwks=None,
        jwks_uri=None,
        algorithms=None,
        scopes_claim=None,
        name_claim=None,
        clock_tolerance_seconds=0,
        jwks_cache_ms=600_000,
        jwks_refresh_cooldown_ms=30_000,
        jwks_timeout_ms=5000,
        jwks_max_bytes=1 << 20,
        transport=None,
    ):
        if not isinstance(issuer, str) or not issuer or (jwks is None and not jwks_uri):
            raise ValueError("Supply issuer and JWKS or JWKS URL")
        if not all(
            isinstance(n, (int, float)) and math.isfinite(n) and n >= 0
            for n in (clock_tolerance_seconds, jwks_cache_ms, jwks_refresh_cooldown_ms)
        ):
            raise ValueError("Invalid JWT timing option")
        if any(type(n) is not int or n < 1 for n in (jwks_timeout_ms, jwks_max_bytes)):
            raise ValueError("Invalid JWKS bounds")
        self._issuer = issuer
        self._aud = _audience(audience, allow_any_audience)
        self._algs = set(ALGORITHMS if algorithms is None else algorithms).intersection(ALGORITHMS)
        self._names = name_claim, scopes_claim
        self._skew = clock_tolerance_seconds
        self._interval = jwks_cache_ms / 1000
        self._cooldown = jwks_refresh_cooldown_ms / 1000
        self._max_bytes = jwks_max_bytes
        self._timeout = jwks_timeout_ms / 1000
        self._pool = HttpPool(transport)
        self._inline = _keys(jwks) if jwks is not None else None
        self._url = _endpoint(jwks_uri) if self._inline is None else None
        self._cache: tuple[dict, ...] = ()
        self._until = self._retry = self._refresh = 0.0
        self._pending: asyncio.Task[tuple[dict, ...]] | None = None

    async def aclose(self):
        if self._pending is not None:
            await asyncio.gather(asyncio.shield(self._pending), return_exceptions=True)
        await self._pool.aclose()

    async def _read(self) -> tuple[dict, ...]:
        try:
            result = await _document(
                self._url, pool=self._pool, timeout=self._timeout, max_bytes=self._max_bytes
            )
            self._cache = _keys(result)
            self._until, self._retry = time.monotonic() + self._interval, 0.0
            return self._cache
        except Exception:
            now = time.monotonic()
            self._retry = now + max(1, min(5, self._cooldown))
            if now < self._until:
                return self._cache
            raise IdentityUnavailable("JWKS unavailable") from None
        finally:
            self._pending = None

    async def _get_keys(self, kid: str | None) -> tuple[dict, ...]:
        if self._inline is not None:
            return self._inline
        now = time.monotonic()
        fresh = now < self._until
        if fresh and (not kid or any(k.get("kid") == kid for k in self._cache)):
            return self._cache
        if self._pending is not None:
            return await asyncio.shield(self._pending)
        # A failed early refresh must not discard a still-valid key set.
        if now < self._retry or (fresh and now < self._refresh):
            if fresh:
                return self._cache
            raise IdentityUnavailable("JWKS unavailable")
        if fresh:
            self._refresh = now + self._cooldown
        self._pending = asyncio.create_task(self._read())
        return await asyncio.shield(self._pending)

    def _valid(self, claims):
        now = int(time.time())
        exp, nbf = claims.get("exp"), claims.get("nbf")
        return (
            isinstance(claims.get("sub"), str)
            and claims["sub"]
            and claims.get("iss") == self._issuer
            and _matches(claims.get("aud"), self._aud)
            and type(exp) in (int, float)
            and math.isfinite(exp)
            and exp + self._skew > now
            and (
                "nbf" not in claims
                or type(nbf) in (int, float)
                and math.isfinite(nbf)
                and nbf - self._skew <= now
            )
        )

    async def verify(self, token: str) -> Principal | None:
        if not token:
            return None
        try:
            header = jwt.get_unverified_header(token)
            alg, kid = header.get("alg"), header.get("kid")
            if (
                alg not in self._algs
                or header.get("crit")
                or "kid" in header
                and (not isinstance(kid, str) or not kid)
            ):
                return None
            # Reject irrelevant tokens before contacting a provider. Trust
            # claims only after PyJWT verifies the original signed bytes.
            preview = jwt.decode(token, options={"verify_signature": False})
            if not self._valid(preview):
                return None
            for key in await self._get_keys(kid):
                if not _compatible(key, alg, kid):
                    continue
                try:
                    public = jwt.PyJWK.from_dict(key, algorithm=alg)
                    claims = jwt.decode(
                        token,
                        public.key,
                        algorithms=[alg],
                        options={
                            "verify_aud": False,
                            "verify_iss": False,
                            "verify_exp": False,
                            "verify_nbf": False,
                            "verify_iat": False,
                            "verify_jti": False,
                        },
                    )
                    if self._valid(claims):
                        return _principal(
                            claims, f"jwt:{self._issuer}#{claims['sub']}", *self._names
                        )
                except Exception:
                    continue
        except IdentityUnavailable:
            raise
        except Exception:
            return None
        return None

    async def __call__(self, request):
        return await self.verify(credential(request))


class IntrospectionAuthenticator:
    """Verify an opaque token with an RFC 7662 provider, without caching decisions."""

    def __init__(
        self,
        *,
        endpoint,
        client_id,
        client_secret,
        audience=None,
        allow_any_audience=False,
        scopes_claim=None,
        name_claim=None,
        timeout_ms=5000,
        max_bytes=1 << 20,
        transport=None,
        namespace=None,
    ):
        self._endpoint = _endpoint(endpoint)
        self._aud = _audience(audience, allow_any_audience)
        if not client_id or not client_secret or timeout_ms < 1 or max_bytes < 1:
            raise ValueError("Missing client credentials or invalid introspection bounds")
        namespace = endpoint if namespace is None else namespace
        if not isinstance(namespace, str) or not namespace.strip():
            raise ValueError("Provide a non-empty introspection namespace")
        self._scope = (
            base64.urlsafe_b64encode(hashlib.sha256(namespace.encode()).digest())
            .decode()
            .rstrip("=")
        )

        # application/x-www-form-urlencoded, including the '*' and '~' rules.
        def form(value):
            return quote_plus(value, safe="*").replace("~", "%7E")

        self._basic = (
            "Basic "
            + base64.b64encode(f"{form(client_id)}:{form(client_secret)}".encode()).decode()
        )
        self._pool = HttpPool(transport)
        self._names = name_claim, scopes_claim
        self._timeout, self._size = timeout_ms / 1000, max_bytes

    async def aclose(self):
        await self._pool.aclose()

    async def verify(self, token: str) -> Principal | None:
        if not token:
            return None
        try:
            claims = await _document(
                self._endpoint,
                pool=self._pool,
                authorization=self._basic,
                timeout=self._timeout,
                max_bytes=self._size,
                form={"token": token, "token_type_hint": "access_token"},
            )
            if claims.get("active") is not True or not _matches(claims.get("aud"), self._aud):
                return None
            kind, field = (
                ("user", "sub")
                if "sub" in claims
                else ("username", "username")
                if "username" in claims
                else ("client", "client_id")
            )
            subject = claims.get(field)
            if not isinstance(subject, str) or not subject.strip():
                return None
            return _principal(claims, f"introspect-{kind}:{self._scope}:{subject}", *self._names)
        except httpx.HTTPStatusError as error:
            if 400 <= error.response.status_code < 500 and error.response.status_code != 429:
                return None
            raise IdentityUnavailable("Token introspection unavailable") from None
        except Exception:
            raise IdentityUnavailable("Token introspection unavailable") from None

    async def __call__(self, request):
        return await self.verify(credential(request))
