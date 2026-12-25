"""Cross-SDK verification, credential isolation and aligned atomic quotas."""
import argparse
from collections import Counter
from hashlib import sha256
import json
import secrets
import time

from consumer import sessions, COMMANDS, race


CARD = "/.well-known/mcp-server-card.json"
PUBLIC = "/.well-known/ai-catalog.json"


def req(token="", path=CARD, *, remote="127.0.0.1", header="authorization", method="GET", **headers):
    if token:
        headers[header] = ("Bearer " if header == "authorization" else "") + token
    return dict(headers=headers, method=method, path=path, remote=remote)


def batch(c, requests, expected, maximum=2, **options):
    result = c("rate", requests=requests, max=maximum, windowMs=21600000, **options)
    codes = [r["status"] for r in result["replies"]]
    assert codes == expected, (c.name, codes, expected)
    for r in result["replies"]:
        h = r["headers"]
        if r["status"] == 204:
            assert "x-ratelimit-limit" not in h
            continue
        assert h["x-ratelimit-limit"] == str(maximum)
        assert 0 <= int(h["x-ratelimit-remaining"]) < maximum
        assert int(h["x-ratelimit-reset"]) > int(time.time())
        if r["status"] == 429:
            doc = json.loads(r["body"])
            assert doc["error"] == "rate_limited" and doc["retryAfterMs"] > 0
            assert int(h["retry-after"]) >= 1 and int(h["x-ratelimit-remaining"]) == 0
    return result


def individual(c):
    requests = [req(x) for x in ("", "", "", "bad", "bad2", "bad3", "alice", "renewed", "alice", "bob",
                                 "static", "static", "static")]
    requests[-2] = req("static", PUBLIC, header="x-api-key")
    requests += [req("bad", PUBLIC), req("bob", method="OPTIONS"), req("bob"), req("bob")]
    codes = [200, 200, 429, 401, 401, 429, 200, 200, 429, 200, 200, 200, 429, 429, 204, 200, 429]
    for local in [True, False]:
        result = batch(c, requests, codes, local=local)
        assert result["checked"] == 9, (c.name, result["checked"])
        assert [int(r["headers"]["x-ratelimit-remaining"]) for r in result["replies"][:3]] == [1, 0, 0]
    keys = c("list", key="rate:")
    expected = {"ip:127.0.0.1", "failed:ip:127.0.0.1", "key:" + sha256(b"static").hexdigest()[:16],
                *("principal:" + sha256(k).hexdigest() for k in (b"alice", b"bob"))}
    assert {key[5:].rsplit(":", 1)[0] for key in keys} == expected, (c.name, keys)
    c("clear")
    probes = [req(**{"x-forwarded-for": x}) for x in ("one, proxy", "two, proxy", "three, proxy", "proxy, other")]
    probes += [req(**{"x-real-ip": "other"}), req(remote="::1")]
    batch(c, probes, [200, 200, 429, 200, 200, 200], trust=True)
    c("clear")
    batch(c, probes, [200, 200, 429, 429, 429, 200])
    c("clear")
    limited = c("rate", max=2, windowMs=60000, parallel=True, local=True, requests=[req("alice")] * 10)
    assert limited["checked"] == 2, (c.name, "work cap", limited["checked"])
    assert Counter(row["status"] for row in limited["replies"]) == {200: 2, 429: 8}
    batch(c, [req(), req("bad"), req(path="/mcp"), req("alice")], [200, 401, 401, 200], required=True)
    c("clear")


def together(clients):
    for index, c in enumerate(clients):
        res = batch(c, [req("alice" if index % 2 == 0 else "renewed", remote="10.0.0." + str(index + 1))],
                    [200 if index < 2 else 429])
        assert int(res["replies"][0]["headers"]["x-ratelimit-remaining"]) == max(0, 1-index)
    clients[0]("clear")
    results = race(clients, dict(op="rate", max=2, windowMs=21600000, requests=[req("alice")]), 4)
    assert sum(r["replies"][0]["status"] == 200 for r in results) == 2
    clients[0]("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    opts = parser.parse_args()
    with sessions(opts.languages or list(COMMANDS)) as clients:
        for client in clients:
            client("open", store="memory", namespace="quota")
            individual(client)
            print("PASS", client.name, "static keys, bearer renewal, proxy trust, preflight and verification cap", flush=True)
        for backend in ["sqlite"] + (["postgres", "redis"] if opts.external else []):
            ns = "quota_" + secrets.token_hex(4)
            for client in clients:
                client("open", store=backend, namespace=ns)
            together(clients)
            print("PASS", backend, len(clients), "SDKs enforcing one window", flush=True)
