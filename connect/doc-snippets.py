"""Compile native guide snippets directly from Markdown. Use only reviewed repository content."""
import argparse
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "connect/artifacts"
LANGUAGES = ("python", "go", "csharp", "rust")
GUIDES = ("native-identity", "native-discovery", "native-openapi", "native-federation", "native-ucp", "native-payments", "native-checkout", "native-mpp", "native-tools")


def check(folder, *args):
    subprocess.run(args, cwd=folder, check=True, timeout=360)


def run(lang, code, folder, packed):
    def write(name, content):
        f = folder / name
        f.parent.mkdir(exist_ok=True)
        f.write_text(content, encoding="utf-8")

    def template(sdk, name):
        return (ROOT / "connect/clients" / sdk / name).read_text(encoding="utf-8").replace(
            "../../../sdks/", (ROOT / "sdks").as_posix() + "/")

    if lang == "python":
        write("snippet.py", code)
        check(folder, sys.executable, "-I", "snippet.py")
    if lang == "go":
        module = ROOT / "sdks/go"
        if packed:
            # Use the bytes shipped to reviewers, even when a local checkout is available.
            prefix = "github.com/bdbrown4/agentgate/sdks/go@v0.1.0/"
            module = folder / "package"
            with ZipFile(ARTIFACTS / "agentgate-connect-go-v0.1.0.zip") as package:
                for item in package.infolist():
                    if not item.filename.startswith(prefix):
                        raise ValueError("Unexpected module path in Go candidate")
                    target = (module / item.filename[len(prefix):]).resolve()
                    if not target.is_relative_to(module.resolve()):
                        raise ValueError("Go archive entry outside the module")
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(package.read(item))
        write("go.mod", template("go", "go.mod").replace("=> " + (ROOT / "sdks/go").as_posix(),
              '=> "' + module.as_posix() + '"'))
        write("go.sum", template("go", "go.sum"))
        write("snippet.go", code)
        if re.search(r"^func main\(\)", code, re.M):
            check(folder, "go", "run", "-mod=readonly", "snippet.go")
        else:
            check(folder, "go", "test", "-mod=readonly", "./...")
    if lang == "csharp":
        write("Snippet.csproj", template("dotnet", "Conformance.csproj"))
        write("Program.cs", code)
        extra = ["-p:UsePackedConnect=true", "-p:RestoreAdditionalProjectSources=" + str(ARTIFACTS)] if packed else []
        check(folder, "dotnet", "build", "-c", "Release", "-warnaserror", "--nologo", *extra)
        check(folder, "dotnet", "bin/Release/net10.0/Snippet.dll")
    if lang == "rust":
        manifest = template("rust", "Cargo.toml")
        if packed:
            crate = ROOT / "sdks/rust/target/package/agentgate-connect-0.1.0"
            assert (crate / "Cargo.toml").is_file()
            manifest = manifest.replace((ROOT / "sdks/rust").as_posix(), crate.as_posix())
        write("Cargo.toml", manifest)
        write("Cargo.lock", template("rust", "Cargo.lock"))
        executable = re.search(r"^async fn main\(\) -> ", code, re.M)
        if executable:
            code += "\n#[test]\nfn documented_example() { main().unwrap(); }\n"
        write("src/lib.rs", "#![allow(dead_code)]\n" + code)
        check(folder, "cargo", "test" if executable else "check", "--lib", "--locked", "--offline", "--quiet")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--packed", action="store_true")
    parser.add_argument("--guide", choices=GUIDES)
    parser.add_argument("languages", nargs="*")
    args = parser.parse_args()
    ARTIFACTS.mkdir(exist_ok=True)
    for name in ([args.guide] if args.guide else GUIDES):
        source = (ROOT / "docs" / (name + ".md")).read_text(encoding="utf-8")
        for lang in args.languages or LANGUAGES:
            assert lang in LANGUAGES
            snippets = re.findall("^```" + lang + r"\n(.*?)^```$", source, re.S | re.M)
            assert snippets, (name, lang)
            for example in snippets:
                with tempfile.TemporaryDirectory(prefix="snippet-", dir=ARTIFACTS) as folder:
                    run(lang, example, Path(folder), args.packed)
                print("PASS", name, lang, flush=True)
