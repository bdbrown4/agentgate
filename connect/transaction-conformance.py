"""One independent oracle for the five installed journals and recovery test runners."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import secrets
from threading import Barrier

from consumer import COMMANDS, sessions

INTENT = dict(merchant="shop:us", purchaseId="order-42", effect="capture", subject="buyer:1", termsHash="a" * 64)
ROUTES = ["http", "mcp", "acp", "ucp", "a2a"]  # adapter labels, no protocol or payment credentials


def row(intent, route, status):
    key = "agt1_" + sha256("agentgate/transaction/v1\n{merchant}\n{purchaseId}\n{effect}".format(**intent).encode()).hexdigest()
    binding = sha256(("agentgate/binding/v1\n" + key + "\n{subject}\n{termsHash}".format(**intent)).encode()).hexdigest()
    return dict(key=key, binding=binding, route=route, status=status, reference="receipt" if status == "succeeded" else "")


def request(c, intent=INTENT, route="http", action="execute", **kwargs):
    return c("transaction", intent=intent, route=route, action=action, **kwargs)


def refusal(code):
    return dict(result=dict(status=code), dispatches=0, lookups=0, seen=None)


def journal(c):
    for field, bad in [("merchant", ""), ("purchaseId", "\n"), ("subject", " "), ("subject", "é"),
                       ("effect", "pay?"), ("termsHash", "0" * 63), ("termsHash", "A" * 64),
                       ("merchant", "x" * 257), ("purchaseId", "id\n"), ("effect", "r" * 65)]:
        assert request(c, {**INTENT, field: bad}) == refusal("invalid")
    assert request(c, route="a\nb") == refusal("invalid")
    for action in ("inspect", "execute", "recover"):
        assert request(c, action=action, allow=False) == refusal("forbidden")
    for action in ("inspect", "recover"):
        assert request(c, action=action) == refusal("missing")
    assert not c("list", key="transactions:")
    for change in ({}, dict(purchaseId="another"), dict(merchant="shop:uk"), dict(effect="fulfill")):
        intent = {**INTENT, **change}
        expect = row(intent, "http", "succeeded")
        actual = request(c, intent)
        assert actual == dict(result=expect, dispatches=1, lookups=0, seen=dict(key=expect["key"], route="http")), actual
        for action in ("execute", "recover", "inspect"):
            assert request(c, intent, "mcp", action, allow=False) == refusal("forbidden")
            assert request(c, intent, "mcp", action) == dict(result=expect, dispatches=0, lookups=0, seen=None)
            for changed in (dict(subject="bob"), dict(termsHash="b" * 64)):
                assert request(c, {**intent, **changed}, "mcp", action) == refusal("conflict")
    assert len(c("list", key="transactions:")) == 4
    for status in ("failed", "cancelled"):
        intent = {**INTENT, "purchaseId": status}
        assert request(c, intent, outcome=status)["result"] == row(intent, "http", status)
        assert request(c, intent, "ucp") == dict(result=row(intent, "http", status), dispatches=0, lookups=0, seen=None)
    running = row(INTENT, "mcp", "running")
    key = "transactions:v1:" + running["key"]
    for change in (dict(status="approved"), dict(status="succeeded"), dict(route=""), dict(key="other"),
                   dict(reference="receipt"), dict(extra="tampered"), dict(binding="oops")):
        c("set", key=key, value={**running, **change})
        assert request(c) == refusal("store")
        assert request(c, action="recover") == refusal("store")
    # Simulate process death after the atomic claim, before the completion write.
    c("set", key=key, value=running)
    assert request(c)["result"] == running
    assert request(c, action="recover", outcome="unknown")["result"] == running
    assert request(c, action="recover")["result"] == row(INTENT, "mcp", "succeeded")


def contracts(c):
    base = dict(routes=ROUTES, reference="receipt", before=dict(dispatches=0, lookups=0),
                after=dict(dispatches=1, lookups=0))
    recovery = dict(uncertain=base["after"], after=dict(dispatches=1, lookups=1))
    cases = [
        ("race", {}, None), ("recovery", recovery, None),
        ("cancelled", dict(reference=""), None), ("failed", dict(reference=""), None),
        ("race", dict(fault="bypass"), "denied/state"),
        ("race", dict(fault="extra"), "execute/state"),
        ("race", dict(fault="pending"), "execute/response"),
        ("race", dict(reference="wrong"), "execute/response"),
        ("race", dict(fault="transport"), "retry/invoke"),
        ("recovery", dict(**recovery, fault="restart"), "restart/invoke"),
        ("recovery", dict(**recovery, fault="extra"), "execute/state"),
        ("race", dict(before=dict(dispatches=False, lookups=0)), "setup/state"),
        ("race", dict(routes=["one"]), "setup/setup"), ("race", dict(routes=["a", "a"]), "setup/setup"),
        ("race", dict(after=base["before"]), "setup/setup"),
        ("recovery", {}, "setup/setup"), ("recovery", dict(uncertain=base["before"]), "setup/setup"),
        ("race", dict(before=dict(unsafe=2**54)), "setup/setup"), ("wrong", {}, "setup/setup"),
    ]
    for n, (scenario, options, error) in enumerate(cases):
        intent = {**INTENT, "purchaseId": "test-" + str(n)}
        actual = c("transaction", intent=intent, scenario=scenario, **{**base, **options})
        expected = "Transaction contract failed: " + error if error else ROUTES
        assert actual == expected, (c.name, scenario, n, actual, expected)
    print("PASS", c.name, "journal and", len(cases), "transaction contracts including negative controls", flush=True)


def interop(clients, backend):
    namespace = "tx_" + secrets.token_hex(6)
    for c in clients:
        c("open", store=backend, namespace=namespace)
    n = len(clients)
    for index, first in enumerate(clients):
        intent = {**INTENT, "purchaseId": "race-" + str(index)}
        barrier = Barrier(n, timeout=20)

        def attempt(i):
            barrier.wait()
            return request(clients[i], intent, ROUTES[(i + index) % len(ROUTES)])

        with ThreadPoolExecutor(max_workers=n) as pool:
            results = list(pool.map(attempt, range(n)))
        assert sum(r["dispatches"] for r in results) == 1, results
        winner = next(r for r in results if r["dispatches"])
        route = winner["seen"]["route"]
        assert winner["result"] == row(intent, route, "succeeded")
        for r in results:
            assert r["result"] in (row(intent, route, "succeeded"), row(intent, route, "running")), r
        for c in clients:
            assert request(c, intent, "alternate") == dict(result=winner["result"], dispatches=0, lookups=0, seen=None)
        for j, peer in enumerate(clients):
            intent = {**INTENT, "purchaseId": f"lost-{index}-{j}"}
            lost = request(first, intent, "acp", outcome="lost")
            assert lost["dispatches"] == 1 and lost["result"] == row(intent, "acp", "unknown")
            peer("open", store=backend, namespace=namespace)
            assert request(peer, intent, "ucp") == dict(result=lost["result"], dispatches=0, lookups=0, seen=None)
            recovery = request(peer, intent, "ucp", "recover")
            assert recovery == dict(result=row(intent, "acp", "succeeded"), dispatches=0, lookups=1, seen=lost["seen"])
            assert request(first, intent)["result"] == recovery["result"]
    clients[0]("clear")
    print(f"PASS {backend}: {n} concurrent races and {n*n} ordered recovery handoffs", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true")
    args = parser.parse_args()
    with sessions(args.languages or list(COMMANDS)) as clients:
        for c in clients:
            c("open", store="memory", namespace="transactions")
            journal(c)
            contracts(c)
        for backend in ["sqlite"] + (["postgres", "redis"] if args.external else []):
            interop(clients, backend)
