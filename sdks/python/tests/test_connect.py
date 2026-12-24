import json

import pytest
from starlette.testclient import TestClient

from agentgate_connect import Connect

ENV = "AGENTGATE_TEST_TOKEN"
TOKEN = "s" * 40


def ping() -> dict[str, bool]:
    """Return an application response."""
    return {"ok": True}


def test_policy_and_lifecycle(monkeypatch):
    monkeypatch.delenv(ENV, raising=False)
    for namespace in ("", ".", "a__b", "x" * 49):
        with pytest.raises(ValueError):
            Connect(namespace, token_env=ENV)
    with pytest.raises(ValueError):
        Connect("store", token_env="PATH")
    server = Connect("store", token_env=ENV)
    with pytest.raises(ValueError):
        server.source(8001)
    for kwargs in ({}, {"public": 1}, {"scopes": []}, {"scopes": ["*"]}, {"scopes": "read"},
                   {"scopes": ["a", "a"]}, {"public": True, "scopes": ["x"]}, {"public": True, "name": "bad!"}):
        with pytest.raises(ValueError):
            server.tool(**kwargs)(ping)
    server.tool(public=True, read_only=True)(ping)
    with pytest.raises(ValueError):
        server.tool(public=True)(ping)
    with pytest.raises(ValueError):
        server.asgi()
    with pytest.raises(ValueError):
        server.source(0)
    policy = server.source(8001)
    policy["tools"].clear()
    assert server.source(8001)["tools"]["ping"] == {"public": True, "annotations": {"readOnlyHint": True}}
    with pytest.raises(RuntimeError):
        server.tool(scopes=["read"], name="extra")(ping)


def test_service_boundary(monkeypatch):
    monkeypatch.setenv(ENV, TOKEN)
    server = Connect("store", token_env=ENV)
    server.tool(scopes=["inventory:read"])(ping)
    assert TOKEN not in json.dumps(server.source(9000))
    assert server.asgi() is server.asgi()
    auth = ("Authorization", "Bearer " + TOKEN)
    with TestClient(server.asgi(), base_url="http://127.0.0.1:9000") as client:
        assert client.post("/mcp").status_code == 401
        assert client.post("/mcp", headers=[auth, auth]).status_code == 401
        assert client.post("/mcp", headers=[auth, ("Origin", "null")]).status_code == 403
        reply = client.post("/mcp", headers=[auth, ("Accept", "application/json, text/event-stream")],
                            json={"jsonrpc": "2.0", "method": "tools/list", "id": 1})
        assert reply.json()["result"]["tools"][0]["name"] == "ping"
