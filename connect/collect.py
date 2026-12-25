"""Collect reviewed build outputs and hash them. No registry credentials or uploads."""
import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = "0.1.0"


def collect(destination: Path, nuget: Path):
    rust = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "sdks/rust/target"))
    packages = [
        (ROOT / "sdks/python/dist" / f"agentgate_connect-{VERSION}-py3-none-any.whl",
         ["agentgate_connect/__init__.py", "agentgate_connect/doctor.py", "agentgate_connect/__main__.py",
          "agentgate_connect/_protocol.py", "agentgate_connect/_site.py", "agentgate_connect/_transport.py",
          "agentgate_connect/gateway.py", "agentgate_connect/a2a.py", "agentgate_connect/mcp.py",
          "agentgate_connect/baseline.py", "agentgate_connect/webmcp.js", "agentgate_connect/webmcp.mjs", "agentgate_connect/unicode-17.json", "agentgate_connect/governance.schema.json", "agentgate_connect/ucp.schema.json"]),
        (ROOT / "sdks/python/dist" / f"agentgate_connect-{VERSION}.tar.gz",
         ["pyproject.toml", "examples/bakery.py", "examples/gateway.py", "src/agentgate_connect/doctor.py",
          "src/agentgate_connect/gateway.py", "src/agentgate_connect/webmcp.js", "src/agentgate_connect/webmcp.mjs", "src/agentgate_connect/unicode-17.json", "src/agentgate_connect/governance.schema.json", "src/agentgate_connect/ucp.schema.json"]),
        (nuget / f"AgentGate.Connect.{VERSION}.nupkg",
         ["lib/net10.0/AgentGate.Connect.dll", "AgentGate.Connect.nuspec"]),
        (nuget / f"AgentGate.Connect.Doctor.{VERSION}.nupkg",
         ["DoctorCli.dll", "DotnetToolSettings.xml", "AgentGate.Connect.dll"]),
        (ROOT / "connect/artifacts" / f"agentgate-connect-go-v{VERSION}.zip",
         ["go.mod", "go.sum", "doctor/doctor.go", "cmd/agentgate-doctor-go/main.go", "examples/bakery/main.go",
          "gateway/gateway.go", "gateway/webmcp.js", "gateway/webmcp.mjs", "gateway/unicode-17.json", "gateway/governance.schema.json", "gateway/ucp.schema.json", "doctor/baseline.go", "examples/gateway/main.go"]),
        (rust / "package" / f"agentgate-connect-{VERSION}.crate",
         ["Cargo.toml", "src/lib.rs", "examples/bakery.rs", "src/doctor/mod.rs", "src/bin/agentgate-doctor-rs.rs",
          "tests/doctor.rs", "src/gateway/mod.rs", "src/gateway/webmcp.js", "src/gateway/webmcp.mjs", "src/gateway/unicode-17.json", "src/gateway/governance.schema.json", "src/gateway/ucp.schema.json", "examples/gateway.rs", "src/doctor/baseline.rs"]),
    ]
    destination.mkdir(parents=True, exist_ok=True)
    if any(destination.iterdir()):
        raise ValueError("Choose an empty review directory.")
    hashes = []
    for path, required in packages:
        if path.suffix in {".crate", ".gz"}:
            with tarfile.open(path, mode="r:gz") as archive:
                members = archive.getnames()
        else:
            with zipfile.ZipFile(path) as archive:
                members = archive.namelist()
                if archive.testzip() is not None:
                    raise ValueError("Malformed package")
        for name in required:
            if not any(member == name or member.endswith("/" + name) for member in members):
                raise ValueError(f"{name} missing from {path.name}")
        if any(m.startswith("/") or "\\" in m or ".." in m.split("/") or
               {".env", ".git", ".npmrc", ".pypirc", "__pycache__", "node_modules"}.intersection(m.split("/"))
               for m in members):
            raise ValueError(f"Unexpected member of {path.name}")
        output = destination / path.name
        shutil.copyfile(path, output)
        hashes.append(f"{hashlib.sha256(output.read_bytes()).hexdigest()}  {path.name}")
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain", "--", "sdks", "connect"], cwd=ROOT)
    if dirty and os.environ.get("GITHUB_ACTIONS") == "true":
        raise ValueError("Unexpected changes to native release inputs")
    (destination / "REVISION").write_text(revision + (" (local edits)" if dirty else "") + "\n", encoding="ascii")
    (destination / "SHA256SUMS").write_text("\n".join(hashes) + "\n", encoding="ascii", newline="\n")
    print("\n".join(hashes))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("destination", type=Path)
    parser.add_argument("--nuget", type=Path, default=ROOT / "connect/artifacts")
    options = parser.parse_args()
    collect(options.destination, options.nuget)
