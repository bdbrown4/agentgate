"""Offline checks on a reviewed Connect build before registry authentication."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re

from collect import VERSION


def check_run(run: dict, revision: str) -> None:
    """Only the read-only job on this repository's main can supply releases."""
    if not re.fullmatch("[a-f0-9]{40}", revision):
        raise ValueError("Expected a full Git revision")
    if (run["repository"]["full_name"] != "bdbrown4/agentgate" or
            run["head_repository"]["id"] != run["repository"]["id"] or
            run["head_sha"] != revision or run["head_branch"] != "main" or
            run["path"] != ".github/workflows/connect.yml" or
            run["event"] not in {"push", "workflow_dispatch"} or
            run["status"] != "completed" or run["conclusion"] != "success"):
        raise ValueError("Release requires successful Connect checks on main at the reviewed commit")


def files() -> set[str]:
    return {
        "REVISION", "TOOLCHAINS.json",
        f"agentgate_connect-{VERSION}-py3-none-any.whl", f"agentgate_connect-{VERSION}.tar.gz",
        f"AgentGate.Connect.{VERSION}.nupkg", f"AgentGate.Connect.Doctor.{VERSION}.nupkg",
        f"agentgate-connect-go-v{VERSION}.zip", f"agentgate-connect-{VERSION}.crate",
    }


def verify(folder: Path, revision: str, manifest_sha: str) -> None:
    expected = files()
    if {f.name for f in folder.iterdir()} != expected | {"SHA256SUMS"}:
        raise ValueError("Expected exactly six packages and three release metadata files")
    if any(p.is_symlink() or not p.is_file() for p in folder.iterdir()):
        raise ValueError("Only regular files are accepted")
    manifest = (folder / "SHA256SUMS").read_bytes()
    if sha256(manifest).hexdigest() != manifest_sha:
        raise ValueError("Manifest differs from the digest approved for release")
    if (folder / "REVISION").read_bytes() != (revision + "\n").encode("ascii"):
        raise ValueError("Unexpected release revision")
    for line in manifest.decode("ascii").splitlines():
        digest, name = line.split("  ", 1)
        if name not in expected or sha256((folder / name).read_bytes()).hexdigest() != digest:
            raise ValueError("Missing, duplicate, unexpected or changed file")
        expected.remove(name)
    if expected:
        raise ValueError("Incomplete manifest")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("revision")
    parser.add_argument("manifest_sha")
    parser.add_argument("--run", type=Path, help="GitHub Actions run metadata")
    opts = parser.parse_args()
    if opts.run:
        check_run(json.loads(opts.run.read_text(encoding="utf-8")), opts.revision)
    verify(opts.directory, opts.revision, opts.manifest_sha)
    print(f"Verified Connect {VERSION} artifacts at {opts.revision}")
