"""Prove the guide processes load the candidate builds, including same-version rebuilds."""

import json
import subprocess
import sys
import tarfile
import tomllib
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]


def check_node_install(installation: Path) -> None:
    # Node can walk up to the npm workspace symlink when the selected
    # installation is empty. Resolve the package just as the examples do.
    resolved = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            """import {fileURLToPath} from 'node:url';
         console.log(fileURLToPath(import.meta.resolve('@bdbrown4/agentgate')))""",
        ],
        cwd=installation,
        text=True,
        timeout=30,
    )
    folder = installation.resolve() / "node_modules/@bdbrown4/agentgate"
    entry = Path(resolved.strip()).resolve()
    if entry != folder / "dist/index.js":
        raise ValueError(f"Expected the installed AgentGate under {folder}, resolved {entry}")

    manifest = ROOT / "sdks/typescript/package.json"
    version = json.loads(manifest.read_text(encoding="utf-8"))["version"]
    archive = ROOT / f"connect/artifacts/bdbrown4-agentgate-{version}.tgz"
    with tarfile.open(archive, "r:gz") as package:
        for name in package.getnames():
            if name != "package/package.json" and not (
                name.startswith("package/dist/") and name.endswith(".js")
            ):
                continue
            path = folder / name.removeprefix("package/")
            member = package.extractfile(name)
            if member is None or path.read_bytes() != member.read():
                raise ValueError(f"{path} differs from {archive.name}. Reinstall the candidate.")


def check_python_install() -> None:
    # Match the isolated interpreter used for the example. An editable
    # install or another wheel with the same version must not satisfy this.
    resolved = subprocess.check_output(
        [
            sys.executable,
            "-I",
            "-c",
            """from importlib import metadata, util
import json
d = metadata.distribution('agentgate-connect')
print(json.dumps([d.version, str(d.locate_file('')), util.find_spec('agentgate_connect').origin]))
""",
        ],
        text=True,
        timeout=30,
    )
    version, root, module = json.loads(resolved)
    sdk = ROOT / "sdks/python"
    expected = tomllib.loads((sdk / "pyproject.toml").read_text(encoding="utf-8"))["project"][
        "version"
    ]
    folder = Path(root).resolve() / "agentgate_connect"
    if version != expected or Path(module).resolve() != folder / "__init__.py":
        raise ValueError(
            f"Expected an installed AgentGate {expected} wheel, found {version} at {module}"
        )

    archive = sdk / f"dist/agentgate_connect-{version}-py3-none-any.whl"
    with ZipFile(archive) as wheel:
        for name in wheel.namelist():
            if name.startswith("agentgate_connect/") and name.endswith(".py"):
                path = Path(root) / name
                if path.read_bytes() != wheel.read(name):
                    raise ValueError(
                        f"{path} differs from {archive.name}. Reinstall the candidate."
                    )
