"""Collect reviewed build outputs and hash them. No registry credentials or uploads."""
import argparse
import hashlib
from importlib import metadata
import json
import os
import platform
from pathlib import Path
import shutil
import subprocess
import tarfile
import zipfile
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[1]
VERSION = "1.0.0"


def toolchains():
    versions = {"python": platform.python_version()}
    for name, args in (("dotnet", ["--version"]), ("go", ["version"]),
                       ("rustc", ["--version"]), ("cargo", ["--version"]),
                       ("node", ["--version"]), ("npm", ["--version"])):
        executable = shutil.which(name)
        if not executable:
            raise ValueError(f"Missing {name} in release environment")
        versions[name] = subprocess.check_output(
            [executable, *args], cwd=ROOT, text=True, timeout=30).strip().splitlines()[-1]
    for name in ("build", "twine"):
        try:
            versions[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            if os.environ.get("GITHUB_ACTIONS") == "true":
                raise
            versions[name] = "not installed in this environment"
    return versions


def collect(destination: Path, nuget: Path):
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    dirty = subprocess.check_output(["git", "status", "--porcelain", "--", "sdks", "connect"], cwd=ROOT)
    if dirty or os.environ.get("GITHUB_SHA", revision) != revision:
        raise ValueError("Expected a clean SDK checkout at the reviewed revision")
    rust = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "sdks/rust/target"))
    packages = [
        (ROOT / "sdks/python/dist" / f"agentgate_connect-{VERSION}-py3-none-any.whl",
         ["agentgate_connect/__init__.py", "agentgate_connect/doctor.py", "agentgate_connect/__main__.py", "agentgate_connect/_version.py",
          "agentgate_connect/_protocol.py", "agentgate_connect/_site.py", "agentgate_connect/_transport.py",
          "agentgate_connect/gateway.py", "agentgate_connect/a2a.py", "agentgate_connect/mcp.py",
          "agentgate_connect/baseline.py", "agentgate_connect/webmcp.js", "agentgate_connect/webmcp.mjs", "agentgate_connect/unicode-17.json", "agentgate_connect/governance.schema.json", "agentgate_connect/ucp.schema.json"]),
        (ROOT / "sdks/python/dist" / f"agentgate_connect-{VERSION}.tar.gz",
         ["pyproject.toml", "examples/bakery.py", "examples/gateway.py", "src/agentgate_connect/doctor.py", "src/agentgate_connect/_version.py",
          "src/agentgate_connect/gateway.py", "src/agentgate_connect/webmcp.js", "src/agentgate_connect/webmcp.mjs", "src/agentgate_connect/unicode-17.json", "src/agentgate_connect/governance.schema.json", "src/agentgate_connect/ucp.schema.json"]),
        (nuget / f"AgentGate.Connect.{VERSION}.nupkg",
         ["lib/net10.0/AgentGate.Connect.dll", "AgentGate.Connect.nuspec"]),
        (nuget / f"AgentGate.Connect.Doctor.{VERSION}.nupkg",
         ["THIRD-PARTY-NOTICES.txt", "DoctorCli.dll", "DotnetToolSettings.xml", "AgentGate.Connect.dll"]),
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
                if any(not (m.isfile() or m.isdir()) for m in archive):
                    raise ValueError("Unexpected link or device in package")
                if path.suffix == ".crate":
                    info = archive.extractfile(f"agentgate-connect-{VERSION}/.cargo_vcs_info.json")
                    vcs = json.load(info)
                    if (vcs["git"]["sha1"] != revision or vcs["git"].get("dirty")
                            or vcs["path_in_vcs"] != "sdks/rust"):
                        raise ValueError("Rust package came from a different revision")
        else:
            with zipfile.ZipFile(path) as archive:
                members = archive.namelist()
                if archive.testzip() is not None:
                    raise ValueError("Malformed package")
                if path.suffix == ".nupkg":
                    name = path.name.removesuffix(f".{VERSION}.nupkg")
                    meta = ElementTree.fromstring(archive.read(f"{name}.nuspec")).find("{*}metadata")
                    repo = meta.find("{*}repository")
                    if (meta.findtext("{*}id") != name or meta.findtext("{*}version") != VERSION
                            or repo is None or repo.get("commit") != revision):
                        raise ValueError(f"Unexpected identity or revision for {name}")
        if len(set(members)) != len(members):
            raise ValueError(f"Duplicate package member in {path.name}")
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
    (destination / "REVISION").write_text(revision + "\n", encoding="ascii", newline="\n")
    (destination / "TOOLCHAINS.json").write_text(
        json.dumps(toolchains(), indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")
    for name in ("REVISION", "TOOLCHAINS.json"):
        hashes.append(f"{hashlib.sha256((destination / name).read_bytes()).hexdigest()}  {name}")
    (destination / "SHA256SUMS").write_text("\n".join(hashes) + "\n", encoding="ascii", newline="\n")
    print("\n".join(hashes))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("destination", type=Path)
    parser.add_argument("--nuget", type=Path, default=ROOT / "connect/artifacts")
    options = parser.parse_args()
    collect(options.destination, options.nuget)
