"""Bounded MCP transports. Only an explicit local command can receive a tools/call."""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import zlib
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx

from ._http_pool import USER_AGENT, chunks
from ._protocol import MODERN, legacy_offered, strict_json
from ._public import public_client


def unpack(message, expected: int):
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        raise ValueError()
    if (
        "method" in message
        or type(message.get("id")) not in (int, float)
        or message["id"] != expected
    ):
        return None
    if "error" in message:
        if not isinstance(message["error"], dict) or "result" in message:
            raise ValueError()
        error = message["error"]
        code = error.get("code")
        if (
            not isinstance(error.get("message"), str)
            or not isinstance(code, (int, float))
            or isinstance(code, bool)
            or abs(code) > 2**53 - 1
            or code != int(code)
        ):
            raise ValueError()
        # Only server/discover can trigger a retry. An explicit version
        # rejection must name at least one compatible older revision.
        data = error.get("data")
        if code != -32022 or (isinstance(data, dict) and legacy_offered(data.get("supported"))):
            raise NotImplementedError()
        raise ValueError()
    if not isinstance(message.get("result"), dict):
        raise ValueError()
    return message["result"]


class Stdio:
    session = ""
    version = ""
    calls = 0
    count = 0
    messages = 0
    size = 0

    def __init__(self, proc: asyncio.subprocess.Process, timeout: float, close_tree=None):
        self.proc = proc
        self.timeout = timeout
        self._close_tree = close_tree
        self._expired_probe: int | None = None

    async def _send(self, obj):
        assert self.proc.stdin is not None
        self.proc.stdin.write(json.dumps(obj, allow_nan=False).encode() + b"\n")
        await self.proc.stdin.drain()

    async def initialized(self):
        async with asyncio.timeout(self.timeout):
            await self._send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    async def request(self, method: str, params: dict):
        self.count += 1
        try:
            return await self._exchange(method, params)
        except TimeoutError:
            if method == "server/discover":
                self._expired_probe = self.count
            raise

    async def _exchange(self, method: str, params: dict):
        async with asyncio.timeout(self.timeout):
            if method == "tools/call":
                self.calls += 1
            await self._send(
                {"jsonrpc": "2.0", "id": self.count, "method": method, "params": params}
            )
            assert self.proc.stdout is not None
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    raise EOFError()
                self.size += len(raw)
                self.messages += 1
                if (
                    self.messages > 2048
                    or self.size > 8 << 20
                    or len(raw) > 1 << 20
                    or not raw.endswith(b"\n")
                ):
                    raise ValueError()
                msg = strict_json(raw)
                if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                    raise ValueError()
                if "method" in msg:
                    if (
                        not isinstance(msg["method"], str)
                        or not msg["method"]
                        or "result" in msg
                        or "error" in msg
                        or not isinstance(msg.get("params", {}), dict)
                    ):
                        raise ValueError()
                    if "id" not in msg:
                        continue
                    peer_id = msg["id"]
                    valid_id = (
                        isinstance(peer_id, str) and len(peer_id.encode("utf-16-le")) <= 512
                    ) or (
                        type(peer_id) in (int, float)
                        and abs(peer_id) <= 2**53 - 1
                        and peer_id == int(peer_id)
                    )
                    if method == "server/discover" or self.version == MODERN or not valid_id:
                        raise ValueError()
                    reply = (
                        {"result": {}}
                        if msg["method"] == "ping"
                        else {"error": {"code": -32601, "message": "Method not found"}}
                    )
                    await self._send({"jsonrpc": "2.0", "id": msg["id"], **reply})
                    continue
                # Stdio has one outstanding request. Only a delayed discovery
                # response may arrive while we negotiate with a legacy peer.
                if type(msg.get("id")) not in (int, float):
                    raise ValueError()
                if msg["id"] == self._expired_probe:
                    self._expired_probe = None
                    continue
                if msg["id"] != self.count:
                    raise ValueError()
                return unpack(msg, self.count)

    async def close(self):
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
            await asyncio.wait_for(self.proc.wait(), 0.4)
        except TimeoutError:
            pass
        finally:
            # A Windows runner may finish while the tool server keeps a
            # timer, network pool or pipe open. Reap our job in either case.
            if self._close_tree is not None:
                self._close_tree()
        if self.proc.returncode is None:
            try:
                self.proc.kill()
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(self.proc.wait(), 1)
            except TimeoutError:
                pass


def _npx_command(args: list[str]) -> list[str]:
    # Resolve the JS entry point beside Node without running a Windows command shim.
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        base = Path(directory.strip('"'))
        if not base.is_absolute():
            continue
        node = base / "node.exe"
        if node.is_file():
            entry = base / "node_modules/npm/bin/npx-cli.js"
            if entry.is_file():
                return [str(node), str(entry), *args]
            break
    raise FileNotFoundError("A Node installation with its matching npm is required for npx")


async def launch(command: list[str], extra: tuple[str, ...], timeout: float):
    if (
        not isinstance(command, (tuple, list))
        or not command
        or not command[0]
        or not all(isinstance(x, str) and "\x00" not in x for x in command)
        or not command[0].strip()
    ):
        raise ValueError("Expected a trusted executable and literal arguments")
    keep = {"HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"}
    flags = 0
    if sys.platform == "win32":
        from . import _windows_job

        flags = _windows_job.CREATION_FLAGS
        if command[0].lower() in ("npx", "npx.cmd"):
            command = _npx_command(list(command[1:]))
        elif command[0].lower().endswith((".cmd", ".bat")):
            raise ValueError("Expected an executable, not a batch file")
        keep = {
            "APPDATA",
            "COMSPEC",
            "HOMEDRIVE",
            "HOMEPATH",
            "LOCALAPPDATA",
            "PATH",
            "PATHEXT",
            "PROGRAMFILES",
            "SYSTEMROOT",
            "TEMP",
            "TMP",
            "USERPROFILE",
            "WINDIR",
        }
    if any(
        not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) or name not in os.environ
        for name in extra
    ):
        raise ValueError("Invalid or missing environment name")
    env = {
        k: os.environ[k]
        for k in keep.union(extra)
        if k in os.environ and not os.environ[k].startswith("()")
    }
    proc = await asyncio.create_subprocess_exec(
        *command,
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        env=env,
        limit=1 << 20,
        creationflags=flags,
    )
    if sys.platform == "win32":
        try:
            close_tree = _windows_job.start(proc.pid)
        except BaseException:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
            await proc.wait()
            raise
        return Stdio(proc, timeout, close_tree)
    return Stdio(proc, timeout)


def absolute(base: str, ref: str) -> str:
    # Operator-supplied roots must be clean URLs. A site may publish links
    # with query parameters. Never put a discovered fragment on the wire.
    if (
        not isinstance(ref, str)
        or not ref
        or len(ref) > 4096
        or re.search(r"[\s\\\x00-\x1f\x7f{}]", ref)
        or (not base and ("?" in ref or "#" in ref))
    ):
        raise ValueError("Invalid URL")
    try:
        target = urljoin(base, ref)
        parts = urlsplit(target)
        if "@" in parts.netloc or "%" in parts.netloc or not parts.hostname or parts.port == 0:
            raise ValueError()
        parsed = httpx.URL(target).copy_with(fragment=None)
    except (httpx.InvalidURL, ValueError):
        raise ValueError("Invalid URL") from None
    if not parsed.host or parsed.scheme not in ("http", "https") or parsed.userinfo:
        raise ValueError("Expected an HTTP(S) URL without credentials")
    return str(parsed)


def origin(url: str) -> str:
    return str(httpx.URL(url).copy_with(path="/", query=None, fragment=None))


@dataclass
class Page:
    status: int
    body: str
    headers: httpx.Headers
    address: str = ""

    @property
    def media(self):
        return self.headers.get("content-type", "").split(";")[0].strip().lower()

    def json(self):
        if self.status != 200 or not (
            self.media == "application/json" or self.media.endswith("+json")
        ):
            return {}
        value = strict_json(self.body)
        return value if isinstance(value, dict) else {}


async def _response_chunks(response: httpx.Response, limit: int):
    """Some sites send gzip despite Accept-Encoding: identity. Bound both representations."""
    if response.headers.get("content-encoding", "identity").strip().lower() != "gzip":
        async for block in chunks(response, limit):
            yield block
        return
    if not 0 <= int(response.headers.get("content-length", "0")) <= limit:
        raise ValueError("Response exceeds byte limit")
    if response.is_stream_consumed:  # A custom transport may return an already decoded response.
        if len(response.content) > limit:
            raise ValueError("Response exceeds byte limit")
        yield response.content
        return
    decoder = zlib.decompressobj(16 + zlib.MAX_WBITS)
    wire = decoded = limit
    async for block in response.aiter_raw():
        wire -= len(block)
        if wire < 0:
            raise ValueError("Response exceeds byte limit")
        try:
            data = decoder.decompress(block, decoded + 1)
        except zlib.error:
            raise ValueError("Invalid gzip response") from None
        decoded -= len(data)
        if decoded < 0 or decoder.unconsumed_tail or decoder.unused_data:
            raise ValueError("Oversized or invalid gzip response")
        if data:
            yield data
    if not decoder.eof:
        raise ValueError("Incomplete gzip response")


def _html_text(raw: bytearray, charset: str | None) -> str:
    # Restrict server-selected encodings to text codecs used on the web.
    charset = (charset or "").strip().lower().replace("_", "-")
    if re.fullmatch(
        r"utf-?8|utf-?16(?:-?[bl]e)?|(?:us-)?ascii|(?:iso-?8859-?|latin)\d{1,2}"
        r"|(?:windows-|cp)125\d|shift-jis|sjis|euc-jp|euc-kr|gbk|gb18030|big5|koi8-[ru]",
        charset,
    ):
        try:
            return raw.decode(charset, errors="replace")
        except (LookupError, UnicodeError):
            pass
    return raw.decode("utf-8-sig", errors="replace")


class Http:
    version = ""
    session = ""
    count = 0
    denied = 0

    max_redirects = 0
    max_bytes = 524288
    cross_origin = False
    origin_violation = False

    def __init__(
        self, client: httpx.AsyncClient, url: str, timeout: float, headers: dict[str, str]
    ):
        self.client, self.url, self.timeout = client, url, timeout
        self.origin = origin(url)
        self.headers = headers

    async def fetch(
        self,
        url: str,
        method="GET",
        headers=None,
        body=None,
        *,
        anonymous=False,
        registry=False,
        rpc_id: int | None = None,
    ):
        for n in range(self.max_redirects + 1):
            remote = origin(url) != self.origin
            approved = (
                anonymous
                and registry
                and method == "GET"
                and origin(url) == "https://registry.modelcontextprotocol.io/"
            )
            if remote and not (approved or self.cross_origin):
                raise PermissionError()
            anonymous |= remote
            request = httpx.Request(
                method,
                url,
                headers={
                    **({} if anonymous else self.headers),
                    "accept-encoding": "identity",
                    **(headers or {}),
                },
                content=body,
            )
            request.headers.setdefault("user-agent", USER_AGENT)
            page = await self._read(request, remote, rpc_id)
            if (
                registry
                or n == self.max_redirects
                or not 300 <= page.status < 400
                or not page.headers.get("location")
                or httpx.URL(url).path == "/.well-known/ucp"
            ):
                return page
            target = absolute(url, page.headers["location"])
            if origin(target) != self.origin and not self.cross_origin:
                self.origin_violation = True
                raise PermissionError()
            if origin(url) != origin(target) and "mcp-session-id" in request.headers:
                raise PermissionError()
            url = target
        raise ValueError("Invalid redirect limit")

    async def _read(self, request, remote, rpc_id):
        try:
            scope = public_client(request, self.timeout) if remote else nullcontext(self.client)
            async with asyncio.timeout(self.timeout), scope as client:
                response = await client.send(request, stream=True, follow_redirects=False)
                page = Page(response.status_code, "", response.headers, str(request.url))
                try:
                    # Error pages can still carry diagnostic discovery links. Never read an RPC error body here.
                    inspect_html = (
                        request.method == "GET" and "html" in page.media and page.status >= 400
                    )
                    if request.method == "HEAD" or (
                        response.status_code != 200 and not inspect_html
                    ):
                        return page
                    raw = bytearray()
                    line, data = bytearray(), bytearray()
                    cr = False
                    event = b""
                    async for block in _response_chunks(response, self.max_bytes):
                        raw.extend(block)
                        if rpc_id is not None and page.media == "text/event-stream":
                            # Consume each byte once even for a slow or long-running stream.
                            for b in block:
                                if cr and b == 10:
                                    cr = False
                                    continue
                                cr = b == 13
                                if not cr and b != 10:
                                    line.append(b)
                                    continue
                                if not line:
                                    # An empty data event can prime the SSE reconnect cursor.
                                    if (
                                        event in (b"", b"message")
                                        and data.strip()
                                        and unpack(strict_json(data), rpc_id) is not None
                                    ):
                                        page.body = data.decode("utf-8")
                                        return page
                                    data.clear()
                                    event = b""
                                elif line == b"event" or line.startswith(b"event:"):
                                    event = bytes(line[6:]).removeprefix(b" ")
                                elif line.startswith(b"data:"):
                                    data.extend(line[5:].removeprefix(b" ") + b"\n")
                                line.clear()
                    if rpc_id is not None and page.media == "text/event-stream":
                        raise ValueError("Incomplete event")
                    page.body = (
                        _html_text(raw, response.charset_encoding)
                        if page.media in ("text/html", "application/xhtml+xml")
                        else raw.decode("utf-8")
                    )
                    return page
                finally:
                    await response.aclose()
        except PermissionError:
            raise ValueError("Public HTTPS destination required") from None
        except httpx.InvalidURL:
            raise ValueError("Invalid URL") from None
        except httpx.HTTPError:
            raise OSError() from None

    async def initialized(self):
        page = await self._post("notifications/initialized", {}, None)
        if not 200 <= page.status < 300:
            raise ValueError()

    async def _post(self, method: str, params: dict, request_id: int | None):
        if method not in (
            "server/discover",
            "initialize",
            "notifications/initialized",
            "tools/list",
        ):
            raise ValueError()
        headers = {
            "accept": "application/json, text/event-stream",
            "content-type": "application/json",
        }
        if method == "server/discover" or self.version == MODERN:
            headers.update({"mcp-method": method, "mcp-protocol-version": MODERN})
        elif self.version:
            headers["mcp-protocol-version"] = self.version
        if self.session:
            headers["mcp-session-id"] = self.session
        body: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        return await self.fetch(
            self.url, "POST", headers, json.dumps(body).encode(), rpc_id=request_id
        )

    async def request(self, method: str, params: dict):
        self.count += 1
        page = await self._post(method, params, self.count)
        if page.status in (401, 403):
            self.denied = page.status
            raise ValueError()
        if method == "server/discover" and page.status >= 400:
            raise NotImplementedError()
        if page.status != 200 or page.media not in ("application/json", "text/event-stream"):
            raise ValueError()
        result = unpack(strict_json(page.body), self.count)
        if result is None:
            raise ValueError()
        if method == "initialize" and "mcp-session-id" in page.headers:
            # Subsequent RPCs start at self.url. Never forward another
            # origin's session ID there after a redirect.
            ids = page.headers.get_list("mcp-session-id")
            if (
                len(ids) != 1
                or origin(page.address) != origin(self.url)
                or not re.fullmatch(r"[!-~]{1,2048}", ids[0])
            ):
                raise ValueError()
            self.session = ids[0]
        return result
