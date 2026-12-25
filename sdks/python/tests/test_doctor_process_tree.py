"""Check Windows process-tree ownership with inert, time-bounded local peers."""
import asyncio
import os
import sys
import time

import pytest

from agentgate_connect import Doctor

pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows job object lifecycle")


@pytest.mark.parametrize("wait_for_worker", [True, False])
def test_windows_child_is_reaped_even_if_package_runner_exits_first(tmp_path, wait_for_worker):
    import msvcrt

    worker = tmp_path / "worker.py"
    worker.write_text("""
import msvcrt, sys, time
from pathlib import Path
marker = Path(sys.argv[1])
with marker.open("wb") as file:
    msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    marker.with_suffix(".ready").write_bytes(b"ready")
    time.sleep(12)
""")
    launcher = tmp_path / "runner.py"
    launcher.write_text("""
import json, subprocess, sys, time
from pathlib import Path
child = subprocess.Popen([sys.executable, "-I", sys.argv[1], sys.argv[2]], stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
deadline = time.monotonic() + 5
while not Path(sys.argv[2]).with_suffix(".ready").exists():
    if child.poll() is not None or time.monotonic() > deadline:
        raise SystemExit(1)
    time.sleep(.01)
for line in sys.stdin:
    m = json.loads(line)
    assert m["method"] == "server/discover"
    print(json.dumps({"jsonrpc":"2.0","id":m["id"],"result":{
        "supportedVersions":["2026-07-28"],"capabilities":{}}}), flush=True)
if sys.argv[3] == "wait":
    child.wait(12)
""")
    lock = tmp_path / "worker.lock"
    command = [sys.executable, "-I", str(launcher), str(worker), str(lock), "wait" if wait_for_worker else "exit"]
    report = asyncio.run(Doctor().check_stdio(command))
    assert report.ok and report.handshake["method"] == "server/discover"
    assert lock.with_suffix(".ready").read_bytes() == b"ready"
    # A held byte-range lock proves that the child is still alive even when
    # it owns none of the runner's stdio handles.
    with lock.open("r+b") as file:
        deadline = time.monotonic() + 1
        while True:
            try:
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    pytest.fail("child outlived Doctor")
                time.sleep(.01)
