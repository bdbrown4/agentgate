"""Transport negotiation against isolated stateful MCP fixtures."""
import asyncio
from contextlib import nullcontext
import json
import sys

import httpx
import pytest

from agentgate_connect import Doctor
from agentgate_connect._protocol import DoctorReport, LEGACY, MODERN, inspect_mcp
from agentgate_connect._transport import Http


@pytest.mark.parametrize(("target", "ids", "valid"), [
    ("https://shop.invalid/alias", ["fixture"], True),
    ("https://peer.invalid/mcp", [], True),
    ("https://peer.invalid/mcp", ["fixture"], False),
    ("https://shop.invalid:444/mcp", ["fixture"], False),
    ("https://shop.invalid/alias", [""], False),
    ("https://shop.invalid/alias", ["one", "two"], False),
    ("https://shop.invalid/alias", ["has space"], False),
])
def test_session_id_is_bound_to_the_original_mcp_origin(monkeypatch, target, ids, valid):
    endpoint = "https://shop.invalid/mcp"
    calls = []

    def handler(request):
        calls.append(str(request.url))
        assert ("authorization" in request.headers) == (request.url.netloc == b"shop.invalid")
        if str(request.url) == endpoint:
            return httpx.Response(307, headers={"location": target})
        return httpx.Response(200, headers=[("mcp-session-id", value) for value in ids],
                              json={"jsonrpc": "2.0", "id": 1, "result": {}})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            monkeypatch.setattr("agentgate_connect._transport.public_client", lambda *_: nullcontext(client))
            channel = Http(client, endpoint, 1, {"authorization": "synthetic"})
            channel.max_redirects, channel.cross_origin = 1, True
            if valid:
                await channel.request("initialize", {})
            else:
                with pytest.raises(ValueError):
                    await channel.request("initialize", {})
            assert channel.session == ("fixture" if valid and ids else "")

    asyncio.run(check())
    assert calls == [endpoint, target]


class Events(httpx.AsyncByteStream):
    async def __aiter__(self):
        # Keepalive data is deliberately not JSON. Both the event field and
        # the CRLF delimiter may cross transport chunks.
        yield b"event: pi"
        yield b"ng\r\ndata: heartbeat\r\n\r"
        yield b"\nevent: custom\ndata: {}\n\nevent: message\ndata: " + self.answer
        yield b"\n\n"
        pytest.fail("Doctor should stop reading once the reply arrives")


def negotiate(discovery, tool_name="café"):
    calls = []

    async def handler(request):
        assert request.headers["user-agent"].startswith("agentgate")
        obj = json.loads(request.content)
        method = obj["method"]
        calls.append(method)
        headers = {"content-type": "text/event-stream"}
        if method == "server/discover":
            if isinstance(discovery, int):
                return httpx.Response(discovery)
            body = discovery
        elif method == "initialize":
            headers["mcp-session-id"] = "synthetic-session"
            body = {"result": {"protocolVersion": LEGACY[1], "serverInfo": {"name": "fixture", "version": "1"},
                               "capabilities": {"tools": {}}}}
        else:
            assert request.headers["mcp-session-id"] == "synthetic-session"
            assert request.headers["mcp-protocol-version"] == LEGACY[1]
            if method == "notifications/initialized":
                return httpx.Response(202)
            assert method == "tools/list"
            body = {"result": {"tools": [{"name": tool_name, "inputSchema": {
                "type": "object", "properties": {"colour": {"enum": []}}
            }}]}}
        stream = Events()
        stream.answer = json.dumps({"jsonrpc": "2.0", "id": obj["id"], **body}).encode()
        return httpx.Response(200, headers=headers, stream=stream)

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            channel = Http(client, "https://fixture.invalid/mcp", 1, {})
            report = DoctorReport("http")
            await inspect_mcp(report, channel, ())
            return report

    return asyncio.run(check()), calls


@pytest.mark.parametrize("discovery", [
    {"result": {"supportedVersions": list(LEGACY)}},
    {"error": {"code": -32602, "message": "Invalid params"}},
    {"error": {"code": -32022, "message": "Unsupported", "data": {"supported": [LEGACY[0]]}}},
    409, 501,
])
def test_initialize_after_legacy_offer_or_discovery_refusal(discovery):
    report, calls = negotiate(discovery)
    assert report.ok and report.listed == ["café"]
    assert report.handshake["method"] == "initialize" and report.handshake["session"]
    assert calls == ["server/discover", "initialize", "notifications/initialized", "tools/list"]


@pytest.mark.parametrize("discovery", [
    {"result": {}},
    {"result": {"supportedVersions": [None, LEGACY[0]]}},
    {"result": {"supportedVersions": ["2100-01-01", LEGACY[0]]}},
    {"error": {"code": True, "message": "bad"}},
    {"error": {"code": -32022, "message": "Unsupported", "data": {"supported": [MODERN]}}},
    401, 403,
])
def test_auth_denial_and_malformed_offers_never_fall_back(discovery):
    report, calls = negotiate(discovery)
    assert not report.ok and not report.listed
    assert calls == ["server/discover"]


@pytest.mark.parametrize("mark", ["\x9b", "\x7f", "\u061c", "\u200e", "\u202e", "\u2069"])
def test_unsafe_tool_names_never_reach_report(mark):
    report, calls = negotiate(409, f"test{mark}tool")
    assert calls[-1] == "tools/list"
    assert not report.ok and not report.listed
    assert mark not in report.format()


def test_stdio_legacy_offer_and_empty_enum():
    program = """
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if m["method"] == "notifications/initialized":
        continue
    result = {"server/discover": {"supportedVersions": ["2025-11-25"]},
              "initialize": {"protocolVersion": "2025-11-25", "capabilities": {"tools": {}},
                             "serverInfo": {"name": "fixture", "version": "0"}},
              "tools/list": {"tools": [{"name": "lookup", "inputSchema": {"type": "object", "enum": []}}]}}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": result[m["method"]]}), flush=True)
"""
    report = asyncio.run(Doctor().check_stdio([sys.executable, "-I", "-c", program]))
    assert report.ok and report.listed == ["lookup"]
    assert report.handshake["method"] == "initialize" and report.tool_calls == 0
