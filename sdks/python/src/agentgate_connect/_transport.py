"""Bounded MCP transports. Only an explicit local command can receive a tools/call."""
from __future__ import annotations

import asyncio
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urljoin

import httpx

from ._protocol import LEGACY, MODERN, strict_json
from ._public import public_client
from contextlib import nullcontext


def unpack(message, expected: int):
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        raise ValueError()
    if "method" in message or type(message.get("id")) not in (int, float) or message["id"] != expected:
        return None
    if "error" in message:
        if not isinstance(message["error"], dict) or "result" in message:
            raise ValueError()
        error = message["error"]
        if error.get("code") in (-32600, -32601):
            raise NotImplementedError()
        if error.get("code") == -32022 and isinstance(error.get("data"), dict):
            versions = error["data"].get("supported")
            if (isinstance(versions, list) and all(isinstance(v, str) and v.strip() and v < MODERN for v in versions)
                    and any(v in LEGACY for v in versions)):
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

    def __init__(self, proc: asyncio.subprocess.Process, timeout: float):
        self.proc = proc
        self.timeout = timeout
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
            await self._send({"jsonrpc": "2.0", "id": self.count, "method": method, "params": params})
            assert self.proc.stdout is not None
            while True:
                raw = await self.proc.stdout.readline()
                if not raw:
                    raise EOFError()
                self.size += len(raw)
                self.messages += 1
                if self.messages > 2048 or self.size > 8 << 20 or len(raw) > 1 << 20 or not raw.endswith(b"\n"):
                    raise ValueError()
                msg = strict_json(raw)
                if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                    raise ValueError()
                if "method" in msg:
                    if (not isinstance(msg["method"], str) or not msg["method"] or "result" in msg or
                            "error" in msg or not isinstance(msg.get("params", {}), dict)):
                        raise ValueError()
                    if "id" not in msg:
                        continue
                    peer_id = msg["id"]
                    valid_id = (isinstance(peer_id, str) and len(peer_id.encode("utf-16-le")) <= 512 or
                                type(peer_id) in (int, float) and abs(peer_id) <= 2**53 - 1 and peer_id == int(peer_id))
                    if method == "server/discover" or self.version == MODERN or not valid_id:
                        raise ValueError()
                    reply = {"result": {}} if msg["method"] == "ping" else {
                        "error": {"code": -32601, "message": "Method not found"}}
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
                if "error" in msg:
                    error = msg["error"]
                    if not isinstance(error, dict) or "result" in msg or not isinstance(error.get("message"), str):
                        raise ValueError()
                    code = error.get("code")
                    if type(code) not in (int, float) or abs(code) > 2**53 - 1 or code != int(code):
                        raise ValueError()
                    if method == "server/discover" and code != -32022:
                        raise NotImplementedError()
                return unpack(msg, self.count)

    async def close(self):
        if self.proc.stdin:
            self.proc.stdin.close()
        try:
            await asyncio.wait_for(self.proc.wait(), .4)
        except TimeoutError:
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
    if (not isinstance(command, (tuple, list)) or not command or not command[0]
            or not all(isinstance(x, str) and "\x00" not in x for x in command) or not command[0].strip()):
        raise ValueError("Expected a trusted executable and literal arguments")
    keep = {"HOME", "LOGNAME", "PATH", "SHELL", "TERM", "TMPDIR", "USER"}
    if os.name == "nt":
        if command[0].lower() in ("npx", "npx.cmd"):
            command = _npx_command(list(command[1:]))
        elif command[0].lower().endswith((".cmd", ".bat")):
            raise ValueError("Expected an executable, not a batch file")
        keep = {"APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATH", "PATHEXT", "PROGRAMFILES",
                "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR"}
    if any(not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) or name not in os.environ for name in extra):
        raise ValueError("Invalid or missing environment name")
    env = {k: os.environ[k] for k in keep.union(extra)
           if k in os.environ and not os.environ[k].startswith("()")}
    proc = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env=env, limit=1 << 20)
    return Stdio(proc, timeout)


def absolute(base: str, ref: str) -> str:
    if not isinstance(ref, str) or not ref or len(ref) > 4096 or re.search(r"[\s\\\x00-\x1f#?{}]", ref):
        raise ValueError("Invalid URL")
    parsed = httpx.URL(urljoin(base, ref))
    if not parsed.host or parsed.scheme not in ("http", "https") or parsed.userinfo or parsed.query:
        raise ValueError("Expected an HTTP(S) URL without credentials or query")
    return str(parsed)


def origin(url: str) -> str:
    return str(httpx.URL(url).copy_with(path="/"))


@dataclass
class Page:
    status: int
    body: str
    headers: httpx.Headers

    @property
    def media(self):
        return self.headers.get("content-type", "").split(";")[0].strip().lower()

    def json(self):
        if not self.status == 200 or not (self.media == "application/json" or self.media.endswith("+json")):
            return {}
        value = strict_json(self.body)
        return value if isinstance(value, dict) else {}


class Http:
    version = ""
    session = ""
    count = 0
    denied = 0

    max_redirects = 0
    max_bytes = 524288
    cross_origin = False
    origin_violation = False

    def __init__(self, client: httpx.AsyncClient, url: str, timeout: float, headers: dict[str, str]):
        self.client, self.url, self.timeout = client, url, timeout
        self.origin = origin(url)
        self.headers = headers

    async def fetch(self, url: str, method="GET", headers=None, body=None, *, anonymous=False, registry=False,
                    rpc_id: int | None = None):
        for n in range(self.max_redirects + 1):
            remote = origin(url) != self.origin
            approved = anonymous and registry and method == "GET" and origin(url) == "https://registry.modelcontextprotocol.io/"
            if remote and not (approved or self.cross_origin):
                raise PermissionError()
            anonymous |= remote
            request = httpx.Request(method, url, headers={
                **({} if anonymous else self.headers), "accept-encoding": "identity", **(headers or {})}, content=body)
            page = await self._read(request, remote, rpc_id)
            if (registry or n == self.max_redirects or not 300 <= page.status < 400 or
                    not page.headers.get("location") or httpx.URL(url).path == "/.well-known/ucp"):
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
                page = Page(response.status_code, "", response.headers)
                try:
                    # Error pages can still carry diagnostic discovery links. Never read an RPC error body here.
                    inspect_html = request.method == "GET" and "html" in page.media and page.status >= 400
                    if request.method == "HEAD" or (response.status_code != 200 and not inspect_html):
                        return page
                    raw = bytearray()
                    line, data = bytearray(), bytearray()
                    cr = False
                    async for block in response.aiter_raw():
                        raw.extend(block)
                        if len(raw) > self.max_bytes:
                            raise ValueError("Response exceeds byte limit")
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
                                if not line and data:
                                    # An empty data event can prime the SSE reconnect cursor.
                                    if data.strip() and unpack(strict_json(data), rpc_id) is not None:
                                        page.body = data.decode("utf-8")
                                        return page
                                    data.clear()
                                if line.startswith(b"data:"):
                                    data.extend(line[5:].removeprefix(b" ") + b"\n")
                                line.clear()
                    if rpc_id is not None and page.media == "text/event-stream":
                        raise ValueError("Incomplete event")
                    page.body = raw.decode("utf-8")
                    return page
                finally:
                    await response.aclose()
        except PermissionError:
            raise ValueError("Public HTTPS destination required") from None
        except httpx.HTTPError:
            raise OSError() from None

    async def initialized(self):
        page = await self._post("notifications/initialized", {}, None)
        if not 200 <= page.status < 300:
            raise ValueError()

    async def _post(self, method: str, params: dict, request_id: int | None):
        if method not in ("server/discover", "initialize", "notifications/initialized", "tools/list"):
            raise ValueError()
        headers = {"accept": "application/json, text/event-stream", "content-type": "application/json"}
        if method == "server/discover" or self.version == MODERN:
            headers.update({"mcp-method": method, "mcp-protocol-version": MODERN})
        elif self.version:
            headers["mcp-protocol-version"] = self.version
        if self.session:
            headers["mcp-session-id"] = self.session
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        return await self.fetch(self.url, "POST", headers, json.dumps(body).encode(), rpc_id=request_id)

    async def request(self, method: str, params: dict):
        self.count += 1
        page = await self._post(method, params, self.count)
        if page.status in (401, 403):
            self.denied = page.status
            raise ValueError()
        if method == "server/discover" and page.status in (400, 404, 405, 406, 415, 422):
            raise NotImplementedError()
        if page.status != 200 or page.media not in ("application/json", "text/event-stream"):
            raise ValueError()
        result = unpack(strict_json(page.body), self.count)
        if result is None:
            raise ValueError()
        if method == "initialize":
            self.session = page.headers.get("mcp-session-id", "")
            if self.session and not re.fullmatch(r"[!-~]{1,2048}", self.session):
                raise ValueError()
        return result
