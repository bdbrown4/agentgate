"""Single-consumer contracts, competing processes, literal prefixes and fixed windows."""
import argparse
import secrets
import time

from consumer import COMMANDS, race, sessions


def contract(client, backend, space):
    assert client("open", store=backend, namespace=space) is True
    assert client("list") == []
    assert client("get", key="absent") is None
    assert client("compare", key="missing", expected=None, value="bad") is False
    original = {"one": ["salt", 2, {"nested": True}], "state": "pending"}
    key = "orders:é"
    client("set", key=key, value=original)
    assert client("get", key=key) == original
    assert client("add", key=key, value="bad") is False
    assert client("compare", key=key, expected="other", value="bad") is False
    assert client("compare", key=key, expected=original, value="done") is True
    assert client("take", key=key) == "done"
    assert client("take", key=key) is None
    for base in ["a?b", "a*b", "a[b]", "a_b", "a%b", "a\\b", "axb"]:
        client("set", key=base + "2", value=2)
        client("set", key=base + "1", value=1)
        assert client("list", key=base) == [base + "1", base + "2"]
    client("set", key="renews", value="v1", ttlMs=240)
    assert client("compare", key="renews", expected="v1", value="v2", ttlMs=3000)
    assert client("incr", key="window", ttlMs=240) == 1
    assert client("incr", key="window", ttlMs=3000) == 2
    client("set", key="expire", value=1, ttlMs=240)
    assert client("compare", key="expire", expected=1, value=2)
    time.sleep(.34)
    assert client("get", key="renews") == "v2"
    assert client("get", key="expire") is None
    assert client("incr", key="window", ttlMs=3000) == 1
    assert client("add", key="expire", value=1) is True
    client("delete", key="expire")
    assert "expire" not in client("list")
    assert sum(race([client], {"op": "add", "key": "once", "value": "ok"}, 26)) == 1
    assert race([client], {"op": "take", "key": "once"}, 26).count("ok") == 1
    assert sorted(race([client], {"op": "incr", "key": "count"}, 26)) == list(range(1, 27))
    client("clear")
    assert not client("list")
    print("PASS", client.name, backend, "independent state contract", flush=True)


def interop(clients, backend, namespace):
    first = clients[0]
    for c in clients:
        c("open", store=backend, namespace=namespace)
    try:
        first("set", key="unrelated", value="retained")
        for i, writer in enumerate(clients):
            row = {"z": "🧁 & bread", "a": [i, "scope:one", False, None]}
            writer("set", key="transfer", value=row)
            for c in clients:
                assert c("get", key="transfer") == row, (writer.name, c.name)
            # Object property order and serializer-specific escaping must not
            # prevent an update. Recheck exact stored bytes when committing.
            for c in clients:
                assert c("compare", key="transfer", expected={"a": row["a"], "z": row["z"]}, value=row), (writer.name, c.name)
            # An approval may be issued in one process and taken in another.
            first("set", key="approval", value="approved", ttlMs=20000)
            values = race(clients, {"op": "take", "key": "approval"})
            assert values.count("approved") == 1 and values.count(None) == len(values) - 1
            slot = "single_" + str(i)
            assert sum(race(clients, {"op": "add", "key": slot, "value": "v1"})) == 1
            assert sum(race(clients, {"op": "compare", "key": slot, "expected": "v1", "value": "v2"})) == 1
            assert writer("get", key=slot) == "v2"
        counted = race(clients, {"op": "incr", "key": "count", "ttlMs": 5000})
        assert sorted(counted) == list(range(1, len(counted) + 1))
        for c in clients[1:]:
            c("open", store=backend, namespace=namespace + "_other")
            c("set", key="unrelated", value="temporary")
            c("clear")
            assert first("get", key="unrelated") == "retained"
        print("PASS", len(clients), "processes on", backend, "one winner per race", flush=True)
    finally:
        first("clear")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("languages", nargs="*")
    parser.add_argument("--external", action="store_true", help="Also require disposable Redis and PostgreSQL")
    args = parser.parse_args()
    with sessions(args.languages or list(COMMANDS)) as clients:
        for backend in ["memory", "sqlite"] + (["postgres", "redis"] if args.external else []):
            ns = "test_" + secrets.token_hex(6)
            for index, client in enumerate(clients):
                contract(client, backend, ns + "_" + str(index))
            if backend != "memory":
                interop(clients, backend, ns)
