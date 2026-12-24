"""One-shot public HTTPS transports for explicitly trusted public destinations."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import ipaddress
import socket

import httpx

# In addition to the interpreter's special-purpose ranges, reject transition
# networks even if their embedded IPv4 address appears globally routable.
_EXCLUDED = tuple(ipaddress.ip_network(prefix) for prefix in (
    "192.0.0.0/24", "192.88.99.0/24", "::/96", "::ffff:0:0:0/96", "fec0::/10",
    "2001::/32", "2002::/16", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64",
))


def public_address(raw: str) -> bool:
    if "%" in raw:
        return False
    try:
        address = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_global and not address.is_multicast and not any(address in n for n in _EXCLUDED)


@asynccontextmanager
async def public_client(request: httpx.Request, timeout: float):
    """Resolve once, validate every answer and bind the approved IP to this connection.

    Build a separate pool for each TLS authority. Keep the original Host header,
    SNI and certificate check while the TCP layer receives a numeric IP only.
    """
    url = request.url
    if url.scheme != "https" or not url.host or url.userinfo or "%" in url.host:
        raise PermissionError()
    name = url.raw_host.decode("ascii")
    answers = await asyncio.get_running_loop().getaddrinfo(name, url.port or 443, type=socket.SOCK_STREAM)
    if not answers or not all(public_address(str(v[4][0])) for v in answers):
        raise PermissionError()
    request.extensions["sni_hostname"] = name
    request.url = url.copy_with(host=str(answers[0][4][0]))
    async with httpx.AsyncClient(trust_env=False, timeout=timeout) as client:
        yield client
