"""Run the same independent oracle against the five installed test APIs."""
import json
import subprocess
import sys

from consumer import COMMANDS, ROOT, sessions

basket = {"items": [{"quantity": 2, "sliced": True}]}
quote = {"currency": "USD", "sliced": True, "totalCents": 2000}
routes = ["mcp", "webmcp", "a2a"]
full = ["observe", "mcp", "observe", "observe", "webmcp", "bridge", "observe", "observe", "a2a", "observe"]
# (host behavior, application expectation, use projection, first failure, trace length)
cases = [
    ("exact", {"quote": quote}, False, None, 10),
    ("projected", quote, True, None, 10),
    ("unavailable", {"unavailable": True}, True, None, 10),
    ("unavailable", quote, False, "mcp/project", 3),
    ("empty", quote, True, "mcp/before", 1),
    ("after", quote, True, "mcp/after", 3),
    ("drift", quote, True, "webmcp/state", 4),
    ("broken", quote, True, "mcp/invoke", 3),
    ("broken-and-hold", quote, True, "mcp/state", 3),
    ("hold", quote, True, "mcp/state", 3),
    ("charge", quote, True, "webmcp/state", 7),
    ("stock", quote, True, "a2a/state", 10),
    ("bool", quote, True, "mcp/state", 3),
    ("unsafe", quote, True, "mcp/after", 3),
    ("missing-browser", quote, True, "webmcp/response", 7),
    ("web-price", quote, True, "webmcp/expect", 7),
    ("wrong-currency", quote, True, "a2a/expect", 10),
    ("wrong-expectation", {**quote, "totalCents": 1900}, True, "mcp/expect", 3),
    ("empty-expectation", {}, True, "setup/setup", 0),
    ("unsafe-expectation", {"amount": 2**54}, True, "setup/setup", 0),
    *((mode, quote, True, "mcp/response", 3) for mode in
      ("bad-id", "bad-rpc", "rpc-error", "bad-flag", "bad-content", "denied")),
    *((mode, quote, True, "a2a/response", 10) for mode in
      ("task", "bad-role", "two-parts", "missing-data")),
]


def main(langs):
    host = subprocess.Popen(["node", "connect/contract-host.mjs"], cwd=ROOT, text=True,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def control(command):
        host.stdin.write(command + "\n")
        host.stdin.flush()
        return json.loads(host.stdout.readline())

    try:
        port = json.loads(host.stdout.readline())["port"]
        with sessions(langs) as clients:
            for client in clients:
                for mode, expected, project, failure, length in cases:
                    assert control(mode) == {"ready": mode}
                    actual = client("contract", input=basket, expected=expected, project=project, port=port)
                    observed = control("trace")
                    want = "Read-only contract failed: " + failure if failure else routes
                    assert observed == {"trace": full[:length], "errors": []}, (client.name, mode, observed, actual)
                    assert actual == want, (client.name, mode, want, actual)
                print(f"PASS {client.name}: {len(cases)} read-only contracts including browser and fault injection", flush=True)
    finally:
        host.stdin.close()
        try:
            host.wait(timeout=10)
        except subprocess.TimeoutExpired:
            host.kill()
            host.wait()
        host.stdout.close()
    assert host.returncode == 0


if __name__ == "__main__":
    main(sys.argv[1:] or list(COMMANDS))
