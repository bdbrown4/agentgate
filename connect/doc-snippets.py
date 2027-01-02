"""Compile native guide snippets directly from Markdown. Use only reviewed repository content."""

import argparse
import json
import os
import re
import runpy
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile

from guide_options import binding_check
from guide_packages import check_node_install, check_python_install
from guide_reference import check_go_symbols, reference_check
from guide_server import verify_server

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "connect/artifacts"
SANDBOX_GUIDES = {"native-payments", "native-checkout", "native-mpp"}
LANGUAGES = ("python", "go", "csharp", "rust")
SERVERS = {
    "native-python": "python",
    "native-dotnet": "csharp",
    "native-go": "go",
    "native-rust": "rust",
}
GUIDES = (
    "language-reference",
    "search-quality",
    "transactions",
    "mcp-analytics",
    "native-configuration",
    "native-doctor",
    "native-identity",
    "native-discovery",
    "native-openapi",
    "native-federation",
    "native-ucp",
    "native-payments",
    "native-checkout",
    "native-mpp",
    "native-tools",
    "native-operations",
    "native-oauth",
    "native-plugins",
)


def prepare_fixture(guide: str, folder: Path) -> None:
    if guide == "search-quality":
        sample = ROOT / "examples/search-quality/menu.json"
        (folder / "menu.json").write_bytes(sample.read_bytes())


def receipt(folder: Path) -> dict:
    with closing(sqlite3.connect((folder / "labels.db").as_uri() + "?mode=ro", uri=True)) as db:
        [(key, data)] = db.execute("SELECT key, value FROM label_state").fetchall()
    row = json.loads(data)
    assert key == "operations:op:label-117"
    assert row["attempt"] == 1 and row["status"] == "reconciled"
    assert row["reconciledAs"] == "succeeded" and row["resultRef"] == "receipt-117"
    return row


def check_dotnet_assembly(folder: Path) -> None:
    # Different builds can share a version while a pull request is under review.
    # NuGet can satisfy a package reference from its cache or a fallback folder.
    assets = json.loads((folder / "obj/project.assets.json").read_text(encoding="utf-8-sig"))
    [version] = [
        name.split("/", 1)[1]
        for name, library in assets["libraries"].items()
        if name.startswith("AgentGate.Connect/") and library["type"] == "package"
    ]
    with ZipFile(ARTIFACTS / f"AgentGate.Connect.{version}.nupkg") as package:
        expected = package.read("lib/net10.0/AgentGate.Connect.dll")
    if (folder / "bin/Release/net10.0/AgentGate.Connect.dll").read_bytes() != expected:
        raise ValueError(
            "Guide loaded a different AgentGate.Connect assembly. Use a fresh NUGET_PACKAGES "
            "folder and exclude earlier builds from NUGET_FALLBACK_PACKAGES."
        )


def go_module(folder: Path, packed: bool) -> Path:
    if not packed:
        return ROOT / "sdks/go"

    # Use the bytes shipped to reviewers, even when a local checkout is available.
    prefix = "github.com/bdbrown4/agentgate/sdks/go@v1.4.0/"
    module = folder / "package"
    with ZipFile(ARTIFACTS / "agentgate-connect-go-v1.4.0.zip") as package:
        for item in package.infolist():
            if not item.filename.startswith(prefix):
                raise ValueError("Unexpected module path in Go candidate")
            target = (module / item.filename[len(prefix) :]).resolve()
            if not target.is_relative_to(module.resolve()):
                raise ValueError("Go archive entry outside the module")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(package.read(item))
    return module


def template(sdk: str, name: str) -> str:
    return (
        (ROOT / "connect/clients" / sdk / name)
        .read_text(encoding="utf-8")
        .replace("../../../sdks/", (ROOT / "sdks").as_posix() + "/")
    )


def rust_manifest(packed: bool) -> str:
    manifest = template("rust", "Cargo.toml")
    if packed:
        target = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "sdks/rust/target")).resolve()
        crate = target / "package/agentgate-connect-1.4.0"
        assert (crate / "Cargo.toml").is_file()
        manifest = manifest.replace((ROOT / "sdks/rust").as_posix(), crate.as_posix())
    return manifest


def rust_server(folder: Path, env: dict[str, str]) -> str:
    # Ask Cargo for the executable. CARGO_TARGET_DIR can be outside the snippet.
    output = subprocess.check_output(
        [
            "cargo",
            "build",
            "--bin",
            "guide_quote",
            "--message-format=json",
            "--locked",
            "--offline",
        ],
        cwd=folder,
        timeout=360,
        env=env,
    )
    binaries = [
        row["executable"]
        for row in map(json.loads, output.splitlines())
        if row.get("executable") and row.get("target", {}).get("name") == "guide_quote"
    ]
    assert len(binaries) == 1, binaries
    return binaries[0]


def run(guide: str, lang: str, code: str, folder: Path, packed: bool, request: str | None) -> None:
    # The examples opt in just for their child process. Keep every other
    # snippet on the normal defaults, even on a developer's test machine.
    env = os.environ.copy()
    env.pop("AGENTGATE_ALLOW_SANDBOX", None)
    if guide in SANDBOX_GUIDES:
        env["AGENTGATE_ALLOW_SANDBOX"] = "1"

    def check(*args: str) -> None:
        subprocess.run(args, cwd=folder, check=True, timeout=360, env=env)

    def launch(*args: str) -> None:
        if request:
            verify_server(folder, list(args), request, "dotnet" if lang == "csharp" else lang)
        else:
            check(*args)

    def write(name: str, content: str) -> None:
        f = folder / name
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(content, encoding="utf-8")

    if lang == "python":
        write("snippet.py", code)
        if packed:
            launch(sys.executable, "-I", "snippet.py")
        else:
            launch(
                sys.executable,
                "-I",
                "-c",
                "import runpy, sys; sys.path.insert(0, sys.argv[1]); "
                "runpy.run_path('snippet.py', run_name='__main__')",
                str(ROOT / "sdks/python/src"),
            )
    elif lang == "go":
        module = go_module(folder, packed)
        if guide == "language-reference":
            check_go_symbols(module, code)
            return
        write(
            "go.mod",
            template("go", "go.mod").replace(
                "=> " + (ROOT / "sdks/go").as_posix(), '=> "' + module.as_posix() + '"'
            ),
        )
        write("go.sum", template("go", "go.sum"))
        write("snippet.go", code)
        if request:
            exe = folder / ("quote.exe" if os.name == "nt" else "quote")
            check("go", "build", "-mod=readonly", "-o", str(exe), "snippet.go")
            launch(str(exe))
        elif re.search(r"^func main\(\)", code, re.MULTILINE):
            check("go", "run", "-mod=readonly", "snippet.go")
        else:
            check("go", "test", "-mod=readonly", "./...")
    elif lang == "csharp":
        write("Snippet.csproj", template("dotnet", "Conformance.csproj"))
        write("Program.cs", code)
        extra = (
            [
                "-p:UsePackedConnect=true",
                "-p:RestoreAdditionalProjectSources=" + str(ARTIFACTS),
            ]
            if packed
            else []
        )
        check("dotnet", "build", "-c", "Release", "-warnaserror", "--nologo", *extra)
        if packed:
            check_dotnet_assembly(folder)
        launch("dotnet", "bin/Release/net10.0/Snippet.dll")
    elif lang == "rust":
        write("Cargo.toml", rust_manifest(packed))
        write("Cargo.lock", template("rust", "Cargo.lock"))
        if guide == "language-reference":
            write("src/lib.rs", code)
            check("cargo", "doc", "--lib", "--no-deps", "--locked", "--offline", "--quiet")
            return
        # Doctor examples exit with the report status. Run them as binaries
        # so process::exit cannot terminate the cargo test harness early.
        if request or guide == "native-doctor":
            write("src/bin/guide_quote.rs", code)
            launch(rust_server(folder, env))
            return
        executable = re.search(r"^(?:async )?fn main\(\) -> ", code, re.MULTILINE)
        if executable:
            code += "\n#[test]\nfn documented_example() { main().unwrap(); }\n"
        write("src/lib.rs", "#![allow(dead_code)]\n" + code)
        check(
            "cargo",
            "test" if executable else "check",
            "--lib",
            "--locked",
            "--offline",
            "--quiet",
        )


def exercise_doctor(lang: str, example: str, folder: Path, packed: bool) -> None:
    # Start a private copy of the conformance fixture for this guide. Only
    # the ephemeral port changes in the published code.
    fixture = runpy.run_path(str(ROOT / "connect/doctor-conformance.py"))
    fixture["TOOL"]["name"] = "bakery__quote_cart"
    address = "http://127.0.0.1:3000"
    assert example.count(address) == 1
    with fixture["serve"]() as peer:
        peer.mode = "modern"
        run(
            "native-doctor",
            lang,
            example.replace(address, peer.base),
            folder,
            packed,
            None,
        )
        methods = [method for verb, method in peer.events if verb == "POST"]
        assert methods == ["server/discover", "tools/list"], (lang, methods)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--packed", action="store_true")
    parser.add_argument("--guide", choices=(*GUIDES, *SERVERS))
    parser.add_argument("languages", nargs="*")
    args = parser.parse_args()
    ARTIFACTS.mkdir(exist_ok=True)
    installed = Path(os.environ.get("AGENTGATE_TEST_INSTALL", ARTIFACTS / "installed"))
    guides = [args.guide] if args.guide else (*GUIDES, *SERVERS)
    js_examples = {"search-quality", "transactions", "native-plugins", "mcp-analytics"}
    if args.packed:
        if not args.languages and js_examples.intersection(guides):
            check_node_install(installed)
        if (
            "python" in (args.languages or LANGUAGES)
            and SERVERS.get(args.guide, "python") == "python"
        ):
            check_python_install()
    for name in guides:
        source = (ROOT / "docs" / (name + ".md")).read_text(encoding="utf-8")
        if name in SANDBOX_GUIDES:
            assert "AGENTGATE_ALLOW_SANDBOX=1" in source, (
                name,
                "missing sandbox instructions",
            )
        if name in js_examples and not args.languages:
            [script] = re.findall(r"^```js\n(.*?)^```$", source, re.DOTALL | re.MULTILINE)
            # Resolve imports from the chosen installation and keep the fixture
            # out of the repository root and any existing consumer project.
            with tempfile.TemporaryDirectory(dir=installed if args.packed else ARTIFACTS) as temp:
                prepare_fixture(name, Path(temp))
                subprocess.run(
                    ["node", "--input-type=module"],
                    input=script,
                    cwd=temp,
                    encoding="utf-8",
                    check=True,
                    timeout=30,
                )
            print("PASS", name, "typescript", flush=True)
        request = "oauth" if name == "native-oauth" else None
        if name in SERVERS:
            [request] = re.findall(r"^```json\n(.*?)^```$", source, re.DOTALL | re.MULTILINE)
        for lang in args.languages or LANGUAGES:
            if lang not in LANGUAGES:
                parser.error(f"Unknown language {lang}. Choose from {', '.join(LANGUAGES)}.")
            if name in SERVERS and lang != SERVERS[name]:
                if args.guide and args.languages:
                    parser.error(f"{name} expects {SERVERS[name]}, got {lang}")
                continue
            if name == "language-reference":
                snippets = [reference_check(source, lang)]
            else:
                snippets = re.findall(
                    "^```" + lang + r"\n(.*?)^```$", source, re.DOTALL | re.MULTILINE
                )
                if name == "native-configuration":
                    snippets.append(binding_check(source, lang))
            assert snippets, (name, lang)
            for example in snippets:
                with tempfile.TemporaryDirectory(prefix="snippet-", dir=ARTIFACTS) as folder:
                    path = Path(folder)
                    prepare_fixture(name, path)
                    if name == "native-doctor":
                        exercise_doctor(lang, example, path, args.packed)
                    else:
                        run(name, lang, example, path, args.packed, request)
                    if name == "native-operations":
                        original = receipt(path)
                        run(name, lang, example, path, args.packed, request)
                        assert receipt(path) == original, (
                            "A restart must preserve the first decision"
                        )
                print("PASS", name, lang, flush=True)
