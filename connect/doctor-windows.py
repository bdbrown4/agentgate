"""Windows command resolution check. The local JS fixture stands in for npm.

It has no install or command execution behavior. Use installed Doctor programs.
"""
import json
import os
from pathlib import Path
import shutil
import tempfile

from cli_peer import LANGUAGES, Peer

SERVER = r"""
const fs = require('node:fs');
const [trace, ...values] = process.argv.slice(2);
const data = { argv: values, keep: process.env.KEEP, locale: process.env.LANG,
               unintended: process.env.OMIT, shell: process.env.SHELL_FUNC, methods: [] };
const input = require('node:readline').createInterface({input:process.stdin});
input.on('line', line => {
  const {method, id} = JSON.parse(line);
  data.methods.push(method);
  fs.writeFileSync(trace, JSON.stringify(data));
  const result = method === 'server/discover'
    ? {supportedVersions:['2026-07-28'], protocolVersion:'2026-07-28', capabilities:{tools:{}}, resultType:'complete'}
    : {tools:[{name:'test',description:'An inert fixture',inputSchema:{type:'object'}}], ttlMs:1,cacheScope:'private'};
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
});
"""


def test(folder):
    assert os.name == "nt", "Requires Windows"
    root = folder / "stand in"
    script = root / "node_modules/npm/bin/npx-cli.js"
    script.parent.mkdir(parents=True)
    script.write_text(SERVER, encoding="utf-8")
    node = root / "node.exe"
    shutil.copyfile(shutil.which("node.exe"), node)
    argv = ["an argument", "two & three", "has%percent", "(parens)", "quotes\"here", "end\\", "🥖"]
    for lang in LANGUAGES:
        client = Peer(lang, folder)
        cli = []
        if lang == "typescript":
            # The TS CLI locates npm relative to the process executable.
            client.command[0] = str(node)
            if os.environ.get("AGENTGATE_TEST_INSTALL"):
                client.command[1] = str(Path(os.environ["AGENTGATE_TEST_INSTALL"]) /
                                        "node_modules/@bdbrown4/agentgate/bin/agentgate.js")
            cli = ["doctor"]
        client.env.update(PATH=str(root), KEEP="yes", OMIT="private-value", LANG="extra",
                          SHELL_FUNC="() never passed")
        for i, spelling in enumerate(("npx", "npx.cmd", "NPX.CmD")):
            trace = folder / f"{lang}-{i}.json"
            run = client.command_line(*cli, "--stdio", "--json", "--timeout", "8000",
                                      "--env", "KEEP", "--env", "SHELL_FUNC", "--", spelling, str(trace), *argv)
            assert run.returncode == 0, (lang, spelling, run.stderr[-256:], run.stdout[-400:])
            assert json.loads(run.stdout)["toolCalls"] == 0
            assert json.loads(trace.read_text(encoding="utf-8")) == {
                "argv": argv, "keep": "yes", "methods": ["server/discover", "tools/list"]
            }, (lang, spelling)
        print("PASS", lang, "npx and npx.cmd, literal argv, minimal environment and no calls")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        test(Path(folder))
