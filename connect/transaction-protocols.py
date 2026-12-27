"""Exercise real protocol handlers with the built-in disposable providers.

This is independent of the merchant journal suite. These checks intentionally
preserve protocol-specific proof, caller, session and request identities.
"""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import runpy
import secrets
from threading import Barrier

from consumer import COMMANDS, sessions


def suite(name):
    return runpy.run_path(str(Path(__file__).with_name(name + "-conformance.py")))


payments, acp, ucp, mpp = map(suite, ("payments", "acp", "ucp", "mpp"))
http = payments["http"]
limit = [dict(currency="USD", decimals=2, perWindow=12000, perOperation=2500)]


def rest(key, units=16):
    return http("payments/pay", dict(item="茶", quantity=units, idempotencyKey=key))


def rpc(key, units=16):
    return payments["mcp"](key, quantity=units)


def pay(c, *steps, **options):
    return c("payments", steps=list(steps), limits=limit, **options)


def receipt(response, key):
    assert response["status"] == 200
    body = response["body"]
    result = body["receipt"] if "receipt" in body else body["result"]["_meta"]["org.paymentauth/receipt"]
    assert result["total"]["minor"] == 2000 and result["operationId"] == payments["operation"]("alice", key)
    return result


def lost_response(c):
    c("open", store="memory", namespace="parity")
    for first, second in ((rest, rpc), (rpc, rest)):
        c("clear")
        key = "pay-drop"
        lookup = http("payments/reconcile", dict(operationId=payments["operation"]("alice", key)))
        out = pay(c, first(key), second(key), lookup, second(key), first(key), behaviors=["commit-then-drop"])
        assert len(out["dispatches"]) == out["captures"] == 1 and out["total"] == 2000, c.name
        initial, retry, resolved, back, forward = out["steps"]
        for early in (initial, retry):
            if early["status"] == 409:
                assert early["body"]["result"] == "needs-reconcile"
            else:
                error = early["body"]["result"]
                assert early["status"] == 200 and error["isError"] is True and "reconcile" in error["content"][0]["text"]
        assert resolved["body"]["result"] == "succeeded"
        assert receipt(back, key) == receipt(forward, key) == resolved["body"]["receipt"]
    c("clear")
    out = pay(c, rest("one"), rpc("one", 15), rpc("two"), rest("two", 15))
    a, b, d, e = out["steps"]
    assert out["captures"] == len(out["dispatches"]) == 2 and out["total"] == 4000
    assert b["body"]["result"]["isError"] and e["status"] == 403
    assert receipt(a, "one")["operationId"] != receipt(d, "two")["operationId"]
    print("PASS", c.name, "HTTP and MCP lost replies, changed terms, two independent purchases", flush=True)


def concurrent(clients, attempt):
    gate = Barrier(len(clients), timeout=20)

    def worker(i):
        gate.wait()
        return attempt(clients[i], i)

    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        return list(pool.map(worker, range(len(clients))))


def payments_race(clients):
    ns = "mixed_" + secrets.token_hex(6)
    for c in clients:
        c("open", store="sqlite", namespace=ns)
    for n in range(10):
        key = "purchase-" + str(n)
        clients[0]("clear")
        results = concurrent(clients, lambda c, i: pay(c, (rest if (i+n) % 2 else rpc)(key)))
        assert sum(r["captures"] for r in results) == sum(len(r["dispatches"]) for r in results) == 1
        original = receipt(next(r for r in results if r["captures"])["steps"][0], key)
        for i, client in enumerate(clients):
            replay = pay(client, (rpc if (i+n) % 2 else rest)(key))
            assert replay["captures"] == 0 and not replay["dispatches"] and replay["total"] == 2000
            assert receipt(replay["steps"][0], key) == original
    print("PASS ten mixed SDK HTTP and MCP races, one capture and stable receipt per purchase", flush=True)


def complete_race(clients):
    ns = "checkout_" + secrets.token_hex(6)
    acp["request"].count = 0
    for c in clients:
        c("open", store="sqlite", namespace=ns)
    for n, first in enumerate(clients):
        session = acp["start"](first, f"create-{n}")["id"]

        def complete(c, i):
            return c("acp", path=acp["CHECKOUT"] + "/" + session + "/complete", clock=acp["NOW"], method="POST",
                     body=json.dumps(acp["PAY"]), headers={"content-type": "application/json", "request-id": "shop",
                           "api-version": "2026-04-17", "idempotency-key": f"finish-{n}-{i}", "authorization": "Bearer alice"})

        data = concurrent(clients, complete)
        assert all(x["status"] in (200, 409) for x in data), [x["status"] for x in data]
        assert sum(x["captures"] for x in data) == sum(x["dispatches"] for x in data) == 1
        result = acp["request"](first, "/" + session, state="completed")
        for i, c in enumerate(clients):
            replay = acp["request"](c, "/" + session + "/complete", acp["PAY"], key=f"again-{n}-{i}", captures=0)
            assert replay == result
    print("PASS ACP session and revision races with independent request keys", flush=True)


def ucp_writes(c):
    c("open", store="memory", namespace="shop")
    for operation in ["create_cart", "update_cart", "cancel_cart", "create_checkout", "update_checkout",
                      "complete_checkout", "cancel_checkout"]:
        _, config, requests, _ = next(entry for entry in ucp["cases"]() if entry[0] == operation)
        for order in [requests, list(reversed(requests))]:
            response = c("ucp", **{**ucp["DEFAULT"], "products": ucp["PRODUCTS"], **config, "requests": order})
            steps = [e["step"] for e in response["events"]]
            keys = [e["key"]["fingerprint"] for e in response["events"] if e["step"] == "journal"]
            assert steps.count(operation) == 1 and len(keys) == 3 and len(set(keys)) == 1
            if operation == "complete_checkout":
                assert steps.count("consent") == 1
            assert len(response["replies"]) == 3
            for reply in response["replies"]:
                wire = json.loads(reply["body"]) if isinstance(reply["body"], str) else reply["body"]
                assert reply["status"] in (200, 201) and not wire.get("error") and not wire.get("result", {}).get("isError")
    print("PASS", c.name, "seven UCP writes via REST and both MCP formats in both directions", flush=True)


def mpp_challenge(c):
    c("open", store="memory", namespace="mpp")
    for source, other in [(mpp["paid"], mpp["rpc"]), (mpp["rpc"], mpp["paid"])]:
        _, token = mpp["challenge"](c, source("transfer", owner="alice"))
        refused, body = mpp["process"](c, other("transfer", token, owner="alice"))
        assert refused["verifies"] == refused["deliveries"] == 0 and (refused["status"] == 402 or "error" in body)
        original, before = mpp["process"](c, source("transfer", token, owner="alice"))
        assert original["verifies"] == original["deliveries"] == 1
        retry, after = mpp["process"](c, source("transfer", token, owner="alice"))
        assert retry["verifies"] == retry["deliveries"] == 0 and after == before
    print("PASS", c.name, "MPP proofs bound to their original transport and delivered once", flush=True)


if __name__ == "__main__":
    with sessions(list(COMMANDS)) as clients:
        for client in clients:
            lost_response(client)
            ucp_writes(client)
            mpp_challenge(client)
        payments_race(clients)
        complete_race(clients)
