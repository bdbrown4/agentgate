"""Exercise only the offline MCP Registry profile, with no registry requests."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
import tempfile

from cli_peer import LANGUAGES, Peer

CARD = "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json"
SCHEMA = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
REMOTE = {"type": "streamable-http", "url": "https://store.example.org/shop/mcp"}
ICON = dict(src="https://store.example.org/icon.png", sizes=["any", "48x48"], mimeType="image/png", theme="light")
MANIFEST = {"$schema": SCHEMA, "name": "org.example.store/shop", "description": "Bread & tea 🥖",
            "title": "Shop", "version": "1.2.3-rc.1+test", "remotes": [REMOTE],
            "websiteUrl": "https://store.example.org/", "icons": [ICON]}
EXAMPLE = {**MANIFEST, "$schema": CARD, "capabilities": {"tools": {}}, "transport": REMOTE,
           "remotes": [dict(REMOTE, supportedProtocolVersions=["2025-11-25"])]}


def cases():
    yield "export", EXAMPLE, MANIFEST
    yield "validate", MANIFEST, True
    other = dict(type="sse", url="https://old.example.org/events")
    yield "export", dict(EXAMPLE, remotes=[REMOTE, other]), dict(MANIFEST, remotes=[REMOTE, other])
    yield "export", dict(EXAMPLE, description="🥖" * 100), dict(MANIFEST, description="🥖" * 100)
    for item in [MANIFEST, None, [], dict(EXAMPLE, remotes=[other]), dict(EXAMPLE, transport=None),
                 dict(EXAMPLE, transport=dict(REMOTE, headers=["do-not-log-this"])),
                 dict(EXAMPLE, remotes=[dict(REMOTE, variables={"data": "do-not-log-this"})])]:
        yield "export", item, False
    yield "validate", EXAMPLE, False
    for name in ["x", "org/store", "a.b/x", "a..b/team", "a.b/tool/", "a.-b/tool", "a.b/store.",
                 "a.b/..", "a.b/" + "a"*197]:
        yield "validate", dict(MANIFEST, name=name), False
    for version in ["1.x", "Latest", "2.3.X-rc", "", "3.*", "A"*256]:
        yield "validate", dict(MANIFEST, version=version), False
    for url in ["http://store.example.org", "https://localhost", "https://127.0.0.1/mcp", "https://a.local/shop",
                "https://dev.sslip.io", "https://shop.home.arpa", "https://foo", "https://user@example.org",
                "https://store.example.com:65536/x", "https://store.example.com:0/x", "https://example.org/mcp?a=do-not-log-this",
                "https://store.example.org/#do-not-log-this", "https://example.com/%7bitem%7D", "https://example.com/bad%",
                "https://do-not-log-this.invalid", "https://example.org/{id}"]:
        yield "validate", dict(MANIFEST, remotes=[dict(REMOTE, url=url)]), False
    for data in [dict(description=""),dict(description="a"*101),dict(title="\nNo"),dict(title=" x"),dict(title="a\u0080b"),
                 dict(title="a\u2028b"),dict(packages=[]),dict(icons=None),dict(icons=[dict(ICON, src="https://example.org:0")]),
                 dict(icons=[dict(ICON,theme="neutral")]),dict(icons=[dict(ICON,sizes=["large"])]),
                 dict(icons=[dict(ICON,mimeType="text/html")]),dict(icons=[dict(ICON, secret="do-not-log-this")]),
                 dict(remotes=[]),dict(remotes=[dict(REMOTE, type="stdio")]),dict(remotes=[dict(REMOTE, supportedProtocolVersions=[])]),
                 dict(remotes=[REMOTE,dict(REMOTE, url="https://Store.Example.org:443/shop/../shop/mcp")]),
                 dict(remotes=[REMOTE,dict(REMOTE, url="https://STORE.example.org/shop/%2e/mcp")]),
                 dict(remotes=[dict(REMOTE, url=f"https://r{i}.example.org/mcp") for i in range(33)]),
                 dict(icons=[ICON]*1700),dict(icons=[dict(ICON,src="https://example.org/"+"&"*100)]*200)]:
        yield "validate", dict(MANIFEST, **data), False


def run(language):
    with tempfile.TemporaryDirectory(prefix="registry-") as directory:
        cli = Peer(language, directory)
        file = Path(directory, "card.json")
        for index, (action, doc, expected) in enumerate(cases()):
            file.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8-sig")
            p = cli.command_line("registry", action, file.name)
            assert p.returncode == (0 if expected else 1), (language, index, p.returncode, p.stderr[:160])
            if isinstance(expected, dict):
                assert json.loads(p.stdout) == expected, (language, index)
            elif expected:
                assert b"server.json" in p.stdout
            else:
                assert not p.stdout and p.stderr
        for data in [b"null" + b" "*(1024*1024), b'"\xff"', b'{"do-not-log-this"', b""]:
            file.write_bytes(data)
            p = cli.command_line("registry","validate",file.name)
            assert p.returncode == 2 and not p.stdout and p.stderr, (language, p.returncode)
        for args in [("validate","//host/file"),("export", "https://example.org"),("validate","file:a"),
                     ("export","."),("publish",file.name),("export",file.name,"--write")]:
            p = cli.command_line("registry",*args)
            assert p.returncode == 2 and not p.stdout and p.stderr
        print("PASS", language, cli.runs, "local manifest checks and exports", flush=True)


if __name__ == "__main__":
    targets = sys.argv[1:] or LANGUAGES
    with ThreadPoolExecutor(max_workers=len(targets)) as pool:
        list(pool.map(run, targets))
