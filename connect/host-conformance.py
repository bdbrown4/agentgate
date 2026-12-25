"""Reuse the real gateway auth policy in host routes and compare it to the public MCP view."""
import hashlib
import json
import sys
from urllib.parse import urljoin

from consumer import COMMANDS, sessions


KEYS = [
    dict(key="empty", scopes=[]),
    dict(key="reader", scopes=["read"], name="Counter"),
    dict(key="operator", scopes=["read", "edit"], name="Counter"),
    dict(key="all", scopes=["*"]),
]
CARDS = [None, "cards/mcp.json", "/cards/mcp.json", "https://assets.example/server-card.json"]
CASES = [
    ({}, None),
    ({"Authorization": "Bearer junk"}, False),
    ({"X-Api-Key": "junk"}, False),
    ({"X-Api-Key": "empty"}, "empty"),
    ({"X-Api-Key": "reader"}, "reader"),
    ({"authorization": "Bearer operator"}, "operator"),
    ({"authorization": "bEARer\toperator"}, "operator"),
    ({"authorization": "BEARER    all"}, "all"),
    ({"Authorization": "Bearer junk", "X-Api-Key": "operator"}, False),
    ({"Authorization": "Bearer operator elsewhere", "X-Api-Key": "operator"}, False),
    ({"Authorization": "Basic fake", "X-Api-Key": "reader"}, "reader"),
    ({"Authorization": "Bearer reader", "X-Api-Key": "operator"}, "reader"),
    ({"Authorization": "Bearer", "X-API-KEY": "operator"}, "operator"),
    ({"Authorization": "Basic fake"}, None),
    ({"Authorization": "BearerX all"}, None),
]


def exercise(peer, required, headers, token, card):
    args = dict(required=required, headers=headers, keys=KEYS, card=card)
    host = peer("host", **args)
    req = {**args, "path": "/api/mcp", "method": "POST",
           "headers": {**headers, "Content-Type": "application/json", "Accept": "application/json"},
           "body": json.dumps(dict(id=1, jsonrpc="2.0", method="tools/list", params={}))}
    wire = peer("host", **req)
    if token is False or (required and token is None):
        assert host == dict(status=401, challenge='Bearer realm="agentgate"'), (peer.name, args, host)
        assert wire["status"] == 401 and wire["headers"]["www-authenticate"] == host["challenge"], (peer.name, wire)
        return
    key = next((v for v in KEYS if v["key"] == token), {})
    digest = hashlib.sha256(token.encode()).hexdigest()[:8] if token else None
    edit = token in ("operator", "all")
    read = edit or token == "reader"
    expected = dict(
        id="key:" + digest if token else "guest", name=key.get("name", "key-" + digest if token else "anonymous"),
        scopes=key.get("scopes", []), anonymous=token is None, allow=edit,
        reason=None if edit else "missing_scopes", requiredScopes=[] if edit else ["read", "edit"],
        price=True, visible=["price", "reserve"] if edit else ["price"], resource=read, prompt=read, unknown=False,
        card=urljoin("https://review.example/api/", card or "mcp/server-card"),
    )
    assert host == expected, (peer.name, headers, host, expected)
    assert wire["status"] == 200, (peer.name, wire)
    names = [t["name"] for t in json.loads(wire["body"])["result"]["tools"]]
    assert names == host["visible"], (peer.name, host, names)


if __name__ == "__main__":
    with sessions(sys.argv[1:] or COMMANDS) as peers:
        for p in peers:
            p("open", store="memory", namespace="host")
            assert p("host", constants=True) == dict(
                mandates=dict(checkoutClosed="mandate.checkout.1", checkoutOpen="mandate.checkout.open.1",
                              paymentClosed="mandate.payment.1", paymentOpen="mandate.payment.open.1"),
                paths={"llms": "/llms.txt", "agents-md": "/agents.md", "agents": "/agents",
                       "catalog": "/.well-known/ai-catalog.json", "a2a-card": "/.well-known/agent-card.json",
                       "a2a-alias": "/.well-known/agent.json", "webmcp-script": "/webmcp.js",
                       "mcp-tool-card": "/.well-known/mcp-server-card.json",
                       "mcp-connection-card": "/mcp/server-card",
                       "mcp-connection-alias": "/.well-known/mcp/server-card.json"},
                schema="https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
                media=["application/mcp-server-card+json", "application/a2a-agent-card+json", "application/ai-catalog+json"],
            ), p.name
            for mandatory in (False, True):
                for index, (headers, token) in enumerate(CASES):
                    exercise(p, mandatory, headers, token, CARDS[index % len(CARDS)])
            print("PASS", p.name, 4 * len(CASES), "host decisions and MCP responses, key precedence and card paths", flush=True)
