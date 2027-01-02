"""Shared connection pools for configured providers and imported APIs."""

from __future__ import annotations

import asyncio
import ssl
from threading import Lock

import httpx

from ._version import __version__

USER_AGENT = f"agentgate-connect/{__version__} (Python)"
_tls: ssl.SSLContext | None = None
_tls_lock = Lock()


def _init_tls():
    global _tls
    with _tls_lock:
        if _tls is None:
            _tls = httpx.create_ssl_context(trust_env=False)
        return _tls


async def tls_context() -> ssl.SSLContext:
    """Share certificate roots across isolated clients without sharing sessions."""
    return _tls if _tls is not None else await asyncio.to_thread(_init_tls)


async def chunks(response: httpx.Response, limit: int):
    """Enforce the transport cap before a decoder can expand a response."""
    if response.headers.get("content-encoding", "identity").lower().strip() != "identity":
        raise ValueError("Unexpected Content-Encoding")
    if not 0 <= int(response.headers.get("content-length", "0")) <= limit:
        raise ValueError("Response exceeds byte limit")
    if response.is_stream_consumed:  # A custom transport may provide a buffered response.
        if len(response.content) > limit:
            raise ValueError("Response exceeds byte limit")
        yield response.content
        return
    remaining = limit
    async for chunk in response.aiter_raw():
        remaining -= len(chunk)
        if remaining < 0:
            raise ValueError("Response exceeds byte limit")
        yield chunk


class HttpPool:
    """Reuse TLS state and connections. Each call owns its headers, body and credentials."""

    def __init__(self, transport=None):
        self._transport = transport
        self._client = None
        self._lock = asyncio.Lock()

    async def _get(self):
        async with self._lock:
            if self._client is None:
                self._client = httpx.AsyncClient(
                    follow_redirects=False,
                    trust_env=False,
                    transport=self._transport,
                    verify=await tls_context() if self._transport is None else True,
                )
            return self._client

    async def send(self, request, *, stream=False, timeout=5.0):
        client = await self._get()
        # Use a standalone request. Never merge a cookie jar or other values
        # obtained during a previous caller's request.
        request.extensions["timeout"] = httpx.Timeout(timeout).as_dict()
        request.headers.setdefault("user-agent", USER_AGENT)
        request.headers.setdefault("accept-encoding", "identity")
        try:
            return await client.send(request, stream=stream)
        finally:
            client.cookies.clear()

    async def aclose(self):
        async with self._lock:
            client, self._client = self._client, None
            if client is not None:
                await client.aclose()
