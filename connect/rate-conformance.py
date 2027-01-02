"""Cross-SDK verification, credential isolation and aligned atomic quotas."""
import argparse
from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
import secrets
import sqlite3
import time

from consumer import sessions, COMMANDS, race


CARD = "/.well-known/mcp-server-card.json"
PUBLIC = "/.well-known/ai-catalog.json"


def quota_window_seconds(now):
    # Keep the run in one window, even when CI starts near a six-hour reset.
    # A local window starting now must also be distinguishable from a shared one.
    for minutes in range(360, 300, -1):
        span = minutes * 60
        if 60 <= now % span <= span - 60:
            return span
    raise AssertionError("Could not find a stable shared quota window")


WINDOW_SECONDS = quota_window_seconds(int(time.time()))


def req(token="", path=CARD, *, remote="127.0.0.1", header="authorization", method="GET", **headers):
    if token:
        headers[header] = ("Bearer " if header == "authorization" else "") + token
    return dict(headers=headers, method=method, path=path, remote=remote)


def batch(c, requests, expected, maximum=2, **options):
    result = c("rate", requests=requests, max=maximum, windowMs=WINDOW_SECONDS * 1000, **options)
    codes = [r["status"] for r in result["replies"]]
    assert codes == expected, (c.name, codes, expected)
    for source, r in zip(requests, result["replies"], strict=True):
        h = r["headers"]
        if r["status"] == 204 or source["path"] == "/health":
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
    probes = [req(**{"x-forwarded-for": x}) for x in (
        "192.0.2.1, 192.0.2.2:45000", "192.0.2.3, 192.0.2.2:45001",
        "192.0.2.4, [::ffff:192.0.2.2]:45002", "192.0.2.2, [2001:db8::1]:45002")]
    probes += [req(**{"x-real-ip": "2001:0db8::1"}), req(remote="::1")]
    batch(c, probes, [200, 200, 429, 200, 200, 200], trust=True)
    c("clear")
    batch(c, probes, [200, 200, 429, 429, 429, 200])
    c("clear")
    limited = c("rate", max=2, windowMs=60000, parallel=True, local=True, requests=[req("alice")] * 10)
    assert limited["checked"] == 2, (c.name, "work cap", limited["checked"])
    assert Counter(row["status"] for row in limited["replies"]) == {200: 2, 429: 8}
    batch(c, [req(), req("bad"), req(path="/mcp"), req("alice")], [200, 401, 401, 200], required=True)
    c("clear")
    for local in (True, False):
        for key in ("", "static", "alice"):
            two = legacy(2, key)
            data = batch(c, [two, req(key), req(path="/health"), req(path="/health")],
                         [200, 429, 200, 200], local=local)
            assert int(data["replies"][0]["headers"]["x-ratelimit-remaining"]) == 0
            assert len(json.loads(data["replies"][0]["body"])) == 2
            c("clear")
        batch(c, [legacy(3)], [429], local=local)
        c("clear")
        too_large = batch(c, [legacy(257)], [200], local=local)
        assert json.loads(too_large["replies"][0]["body"])["error"]["code"] == -32600
        c("clear")


def legacy(size, key=""):
    envelope = [dict(jsonrpc="2.0", method="ping", id=i) for i in range(size)]
    return {**req(key, "/mcp", method="POST", **{"content-type": "application/json"}), "body": json.dumps(envelope)}


def check_race(clients, backend, request, *, maximum, per_client, admitted):
    expected_reset = (int(time.time()) // WINDOW_SECONDS + 1) * WINDOW_SECONDS
    charge = dict(op="rate", max=maximum, windowMs=WINDOW_SECONDS * 1000, requests=[request])
    started = time.monotonic()
    results = race(clients, charge, per_client)
    duration = f"{time.monotonic() - started:.3f}s"
    # race() returns one group per client in input order. Only report public
    # response metadata, never the synthetic credentials or request bodies.
    observed = []
    for index, result in enumerate(results):
        [reply] = result["replies"]
        name = clients[index // per_client].name
        observed.append((name, reply["status"], int(reply["headers"]["x-ratelimit-reset"])))

    resets = {reset for _, _, reset in observed}
    statuses = Counter(status for _, status, _ in observed)
    assert resets == {expected_reset}, (
        backend, duration, "expected shared reset", expected_reset, "check for local fallback", observed
    )
    assert statuses == {200: admitted, 429: len(results) - admitted}, (
        backend, duration, "unexpected quota decisions", observed
    )


def together(clients, backend):
    for index, c in enumerate(clients):
        res = batch(c, [req("alice" if index % 2 == 0 else "renewed", remote="10.0.0." + str(index + 1))],
                    [200 if index < 2 else 429])
        assert int(res["replies"][0]["headers"]["x-ratelimit-remaining"]) == max(0, 1-index)
    clients[0]("clear")
    check_race(clients, backend, req("alice"), maximum=2, per_client=4, admitted=2)
    clients[0]("clear")
    # Two operations cost two units. Only one whole batch fits a limit of three.
    check_race(clients, backend, legacy(2, "alice"), maximum=3, per_client=2, admitted=1)
    clients[0]("clear")


def prepare_sqlite(path):
    # Readers and writers contend on the same quota row. In rollback mode a
    # busy writer can outlast the 500 ms store budget and trigger the local
    # outage policy. Set WAL only on this temporary database before peers open it.
    with closing(sqlite3.connect(path)) as db:
        (mode,) = db.execute("PRAGMA journal_mode=WAL").fetchone()
        assert mode == "wal", mode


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
            if backend == "sqlite":
                prepare_sqlite(clients[0].folder / "test.sqlite3")
            ns = "quota_" + secrets.token_hex(4)
            for client in clients:
                client("open", store=backend, namespace=ns)
            together(clients, backend)
            print("PASS", backend, len(clients), "SDKs enforcing one window", flush=True)
