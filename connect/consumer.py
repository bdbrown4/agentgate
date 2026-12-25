"""Exercise installed SDKs from independent processes. No proxy, npm, or Node for native consumers."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
from queue import Queue
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
CLIENT = ROOT / "connect/clients"
RUST = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "connect/clients/rust/target"))
SUFFIX = ".exe" if os.name == "nt" else ""
COMMANDS = {
    "typescript": [shutil.which("node"), str(CLIENT / "typescript/contract.mjs")],
    "python": [sys.executable, str(CLIENT / "python/contract.py")],
    "go": [str(ROOT / ("connect/artifacts/agentgate-conformance-go" + SUFFIX))],
    "dotnet": [shutil.which("dotnet"), str(CLIENT / "dotnet/bin/Release/net10.0/Conformance.dll")],
    "rust": [str(RUST / ("debug/agentgate-conformance" + SUFFIX))],
}

class Session:
    def __init__(self, lang, temp, env=None):
        self.name = lang
        self.folder = Path(temp)
        self.log = tempfile.TemporaryFile()
        runtime = {key: value for key, value in os.environ.items() if key.upper() in {
            "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOME", "TMP", "TEMP", "TMPDIR", "LANG", "DOTNET_ROOT", "PATHEXT"}}
        runtime.update(PATH=str(self.folder), DOTNET_NOLOGO="1", PYTHONUTF8="1", DOTNET_CLI_TELEMETRY_OPTOUT="1",
                       AGENTGATE_ALLOW_SANDBOX="1", AGENTGATE_TEST_SQLITE=str(self.folder / "test.sqlite3"))
        if lang == "typescript" and "AGENTGATE_TEST_INSTALL" in os.environ:
            runtime["AGENTGATE_TEST_INSTALL"] = os.environ["AGENTGATE_TEST_INSTALL"]
        for key in ("AGENTGATE_TEST_POSTGRES_URL", "AGENTGATE_TEST_REDIS_URL"):
            if url := os.environ.get(key):
                if urlsplit(url).hostname not in ("127.0.0.1", "::1", "localhost"):
                    raise ValueError("Integration tests require disposable loopback databases")
                runtime[key] = url
        runtime.update(env or {})
        self.process = subprocess.Popen(COMMANDS[lang], env=runtime, cwd=ROOT if lang == "typescript" else self.folder,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log)
        self.inbox = Queue()

        def pump():
            try:
                for line in self.process.stdout:
                    self.inbox.put(line)
            finally:
                self.inbox.put(None)
        self.thread = Thread(target=pump, daemon=True)
        self.thread.start()
        self.calls = 0

    def __call__(self, op, **payload):
        self.calls += 1
        self.process.stdin.write((json.dumps(dict(payload, op=op), allow_nan=False) + "\n").encode())
        self.process.stdin.flush()
        line = self.inbox.get(timeout=45)
        if not line:
            raise RuntimeError((self.name, op, self.process.poll()))
        data = json.loads(line)
        if "result" not in data:
            raise RuntimeError((self.name, op, data.get("error")))
        return data["result"]

    def stop(self):
        try:
            if self.process.poll() is None:
                self.process.stdin.close()
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self.process.kill()
                    self.process.wait(5)
            self.thread.join(timeout=2)
            if self.process.returncode or sys.exc_info()[0]:
                self.log.seek(0)
                print(self.log.read(4096).decode("utf-8", errors="replace"), file=sys.stderr)
        finally:
            self.log.close()


@contextmanager
def sessions(langs, env=None):
    with ExitStack() as stack:
        temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="ag-consumer-"))
        items = []
        for lang in langs:
            client = Session(lang, temp, env)
            stack.callback(client.stop)
            items.append(client)
        yield items


def race(clients, request, count=8):
    with ThreadPoolExecutor(max_workers=len(clients)) as pool:
        results = list(pool.map(lambda c: c("race", count=count, request=request), clients))
    assert all(len(batch) == count for batch in results)
    return [value for batch in results for value in batch]
