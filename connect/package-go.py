"""Assemble a module zip and install it from a temporary file proxy. Never creates a tag."""

import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
SDK = ROOT / "sdks/go"
OUT = ROOT / "connect/artifacts"
MODULE = "github.com/bdbrown4/agentgate/sdks/go"
VERSION = "v1.0.0"
TAG = f"{SDK.relative_to(ROOT).as_posix()}/{VERSION}"
FILES = ("go.mod", "go.sum", "LICENSE", "README.md", "gateway/webmcp.js", "gateway/webmcp.mjs", "gateway/unicode-17.json",
         "gateway/governance.schema.json",
         "gateway/ucp.schema.json",
         *(p.relative_to(SDK).as_posix() for p in sorted(SDK.rglob("*.go"))))

def main():
    OUT.mkdir(parents=True, exist_ok=True)
    mod = (SDK / "go.mod").read_bytes()
    if mod.splitlines()[0].decode() != f"module {MODULE}":
        raise ValueError("Module name changed")
    expected = f"{MODULE} {VERSION}"
    client_mod = (ROOT / "connect/clients/go/go.mod").read_text(encoding="utf-8")
    if expected not in {line.strip() for line in client_mod.splitlines()}:
        raise ValueError(f"The Go consumer must require {expected}")
    # Verify the exact archive through Go's module loader without contacting a registry.
    with TemporaryDirectory(prefix="connect-go-") as directory:
        work = Path(directory)
        proxy = work / "proxy"
        versions = proxy / MODULE / "@v"
        versions.mkdir(parents=True)
        (versions / f"{VERSION}.mod").write_bytes(mod)
        (versions / f"{VERSION}.info").write_text(json.dumps({
            "Version": VERSION, "Time": "2026-12-24T00:00:00Z",
        }), encoding="utf-8")
        archive = versions / f"{VERSION}.zip"
        with ZipFile(archive, "w") as z:
            for filename in FILES:
                info = ZipInfo(f"{MODULE}@{VERSION}/{filename}")
                info.external_attr = 0o644 << 16
                z.writestr(info, (SDK / filename).read_bytes(), compress_type=ZIP_DEFLATED)
        options = dict(os.environ, GOPROXY=proxy.as_uri(), GONOSUMDB=MODULE, GONOPROXY="none",
                       GOMODCACHE=str(work / "cache"), GOWORK="off", GOTOOLCHAIN="local")
        details = json.loads(subprocess.check_output(
            ["go", "mod", "download", "-json", f"{MODULE}@{VERSION}"], cwd=work, env=options))
        if details["Path"] != MODULE or details["Version"] != VERSION:
            raise ValueError("Wrong module or version")
        installed = Path(details["Dir"])
        for filename in FILES:
            if (installed / filename).read_bytes() != (SDK / filename).read_bytes():
                raise ValueError(f"Changed in package: {filename}")
        for args in (["test", "-mod=readonly", "./..."], ["vet", "-mod=readonly", "./..."],
                     ["build", "-mod=readonly", "-o", str(OUT / ("agentgate-doctor-go.exe" if os.name == "nt" else "agentgate-doctor-go")),
                      "./cmd/agentgate-doctor-go"],
                     ["build", "-mod=readonly", "-o", str(OUT / ("bakery-go.exe" if os.name == "nt" else "bakery-go")),
                      "./examples/bakery"],
                     ["build", "-mod=readonly", "-o", str(OUT / ("gateway-go.exe" if os.name == "nt" else "gateway-go")),
                      "./examples/gateway"]):
            subprocess.run(["go", *args], cwd=installed, check=True, env=dict(os.environ, GOWORK="off"))
        # Exercise the packaged module in the cross-language consumer too.
        from shutil import copytree
        client = work / "go-client"
        copytree(ROOT / "connect/clients/go", client)
        for args in (["mod", "edit", f"-replace={MODULE}={installed.as_posix()}"],
                     ["build", "-mod=readonly", "-o", str(OUT / ("agentgate-conformance-go.exe" if os.name == "nt" else "agentgate-conformance-go")), "."]):
            subprocess.run(["go", *args], cwd=client, check=True, env=dict(os.environ, GOWORK="off"))
        cli = OUT / ("agentgate-doctor-go.exe" if os.name == "nt" else "agentgate-doctor-go")
        reported = subprocess.check_output([str(cli), "--version"], cwd=work, text=True).strip()
        if reported != f"agentgate-doctor-go {VERSION.removeprefix('v')}":
            raise ValueError("Packaged Doctor and Go module versions differ")
        (OUT / f"agentgate-connect-go-{VERSION}.zip").write_bytes(archive.read_bytes())
        print("PASS", MODULE, VERSION, details["Sum"], "expected repository tag", TAG)

if __name__ == "__main__":
    main()
