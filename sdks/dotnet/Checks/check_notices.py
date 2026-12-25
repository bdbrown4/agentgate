"""Verify the shipped .NET tool's notices against its runtime graph, offline."""

import argparse
from collections import Counter
import json
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

BINARY_EXTENSIONS = (".dll", ".so", ".dylib", ".a")


def identity(archive: ZipFile, package_id: str) -> str:
    metadata = ElementTree.fromstring(archive.read(f"{package_id}.nuspec")).find("{*}metadata")
    version = metadata.findtext("{*}version")
    license_tag = metadata.find("{*}license")
    if (metadata.findtext("{*}id") != package_id or not version or
            license_tag is None or license_tag.get("type") != "expression" or license_tag.text != "MIT"):
        raise ValueError(f"Unexpected identity or license for {package_id}")
    if metadata.findtext("{*}readme") != "README.md" or version not in archive.read("README.md").decode("utf-8"):
        raise ValueError(f"Missing versioned README for {package_id}")
    source = Path(__file__).resolve().parents[1]
    unicode = json.loads((source / "AgentGate.Connect/unicode-17.json").read_text(encoding="utf-8"))
    for name, expected in (
        ("LICENSE", (source / "LICENSE").read_text(encoding="utf-8")),
        ("notices/UNICODE-LICENSE.txt", unicode["license"]),
    ):
        actual = archive.read(name).decode("utf-8").replace("\r\n", "\n")
        if actual.strip() != expected.strip():
            raise ValueError(f"Unexpected {name} in {package_id}")
    return version


def verify(package: Path, sdk: Path | None = None) -> None:
    with ZipFile(package) as archive:
        names = archive.namelist()
        version = identity(archive, "AgentGate.Connect.Doctor")
        if sdk is not None:
            with ZipFile(sdk) as library:
                if identity(library, "AgentGate.Connect") != version:
                    raise ValueError("SDK and CLI versions differ")
                bundled_sdk, = (name for name in names if name.endswith("/AgentGate.Connect.dll"))
                if library.read("lib/net10.0/AgentGate.Connect.dll") != archive.read(bundled_sdk):
                    raise ValueError("CLI must contain the reviewed SDK assembly")
                print(f"PASS {version} SDK and CLI metadata, licenses and identical SDK assembly")
        metadata = next(name for name in names if name.endswith("/DoctorCli.deps.json"))
        deps = json.loads(archive.read(metadata))
        target = deps["targets"][deps["runtimeTarget"]["name"]]
        notices = archive.read("THIRD-PARTY-NOTICES.txt").decode("utf-8")
        listed = set(notices.splitlines())
        covered = Counter()
        packages = set()
        for name, assets in target.items():
            if name.split("/")[0] in {"DoctorCli", "AgentGate.Connect.Doctor", "AgentGate.Connect"}:
                continue
            for section in ("runtime", "runtimeTargets", "native"):
                for source in assets.get(section, {}):
                    if source.endswith(BINARY_EXTENSIONS):
                        packages.add(name)
                        covered[Path(source).name] += 1

        bundled = Counter(Path(name).name for name in names if name.endswith(BINARY_EXTENSIONS)
                          and Path(name).name not in {"AgentGate.Connect.dll", "DoctorCli.dll"})
        if not bundled or bundled - covered:
            raise ValueError(f"Unidentified binaries in {package.name} {bundled - covered}")
        if packages - listed:
            raise ValueError(f"Review licenses for {sorted(packages - listed)}")
        for phrase in ("Permission is hereby granted", "END OF TERMS AND CONDITIONS", "PostgreSQL License"):
            if phrase not in notices:
                raise ValueError(f"Missing license text near {phrase}")
        for file in ("notices/dotnet-10.txt", "notices/dotnet-11.txt"):
            if not archive.read(file).strip():
                raise ValueError(f"Empty {file}")
        print(f"PASS notices for {len(packages)} packages and {bundled.total()} bundled third-party binaries")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("--sdk", type=Path, help="Also check the SDK and compare the bundled assembly")
    args = parser.parse_args()
    verify(args.package, args.sdk)
