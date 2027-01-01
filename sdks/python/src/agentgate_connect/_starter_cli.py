"""The portable starter has no callbacks, imports or peer addresses in its input."""

import asyncio
import json
import os
import re
import socket
import sys
import uuid
from ipaddress import ip_address
from pathlib import Path

import httpx

from ._connect_cli import PrivateArgumentParser, serve, server_for
from ._http_pool import USER_AGENT, tls_context
from ._standalone import (
    address,
    array,
    install_home,
    local_listener,
    obj,
    positive,
    read,
    require,
    text,
)
from .gateway import AgentGateway

_FILE = "agentgate.config.json"
_ITEMS = [
    {"id": "kettle-01", "name": "Stainless kettle", "price": 34},
    {"id": "pan-12", "name": "12-inch skillet", "price": 49},
]


def ask(prompt: str, default: str):
    print(prompt + (f" ({default})" if default else "") + ": ", end="", flush=True)
    return sys.stdin.readline(8192).strip() or default


def settings(cfg):
    obj(cfg, "version site auth starterTool a2aSkill catalog")
    positive(cfg["version"], 1)
    site = obj(cfg["site"], "name url description")
    name = text(site["name"])
    url = address(site["url"], site=True)
    description = site.get("description", "")
    if description != "":
        text(description, 1024)
    require(cfg["auth"] in ("public", "if-set", "required") and type(cfg["a2aSkill"]) is bool)
    require(cfg["starterTool"] in ("catalog", "echo", "none"))
    ids = set()
    for item in array(cfg["catalog"]):
        obj(item, "id name price")
        key = text(item["id"])
        require(key not in ids)
        ids.add(key)
        text(item["name"])
        n = item["price"]
        require(type(n) in (float, int) and 0 <= n <= 1_000_000_000 and int(n) == n)
    return name, url, description


def create(path, guided):
    name, url, description = "My Company", "https://example.com", "What we do, in one line."
    auth, tool, skill = "if-set", "catalog", False
    if guided:
        name = ask("What is your site or product called?", name)
        url = ask("What is its public URL?", url)
        description = ask("One line describing what agents can do here", "")
        required = ask("Require an API key for MCP and A2A?", "y").lower().startswith("y")
        auth = "required" if required else "public"
        tool = {"e": "echo", "n": "none"}.get(
            ask("Choose catalog, echo or none", "catalog")[0].lower(), "catalog"
        )
        skill = ask("Also expose an A2A skill?", "n").lower().startswith("y")
    cfg = {
        "version": 1,
        "site": {"name": name, "url": url, "description": description},
        "starterTool": tool,
        "auth": auth,
        "a2aSkill": skill,
        "catalog": _ITEMS if tool == "catalog" else [],
    }
    settings(cfg)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"Created {path}")
    if auth == "required":
        print("Set AGENT_API_KEY before running check.")
    print("Run agentgate-doctor-py check in that directory.")


def starter(cfg, host=None, port=None):
    name, url, desc = settings(cfg)
    key = None if cfg["auth"] == "public" else os.environ.get("AGENT_API_KEY")
    scoped = cfg["auth"] == "required"
    require((not key and not scoped) or (key and key.strip()))
    grants = ["starter:read"] if scoped else []
    tool = {"catalog": "search_products", "echo": "echo", "none": ""}[cfg["starterTool"]]

    async def answer(message, context):
        return {
            "kind": "message",
            "messageId": str(uuid.uuid4()),
            "role": "agent",
            "parts": [{"kind": "text", "text": "Thanks for the message."}],
        }

    gw = AgentGateway(
        name=name,
        url=url,
        description=desc,
        required=bool(key),
        keys=[{"name": "default", "key": key, "scopes": grants}] if key else [],
        guides={"agents": True, "agentsMarkdown": True, "llmsTxt": True, "tokens": True},
        web_mcp={"credentials": "omit"},
        **local_listener(host, port),
        a2a={
            "on_message": answer,
            "skills": [
                {
                    "id": "main",
                    "name": name,
                    "description": desc or "Answer questions about the site.",
                }
            ]
            if cfg["a2aSkill"]
            else [],
        },
    )

    if tool:
        search = tool == "search_products"
        field = "query" if search else "text"

        @gw.tool(
            tool,
            public=not scoped,
            scopes=grants,
            description="Search the product catalog (read-only)."
            if search
            else "Return the text it was given.",
            input_schema={
                "type": "object",
                "properties": {field: {"type": "string"}},
                "required": [field],
            },
        )
        async def handle(args, context):
            value = args[field]
            if search:
                value = (
                    "\n".join(
                        f"{p['id']}: {p['name']} - ${int(p['price'])}"
                        for p in cfg["catalog"]
                        if value.lower() in p["name"].lower()
                    )
                    or "No products match."
                )
            return {"content": [{"type": "text", "text": value}]}

    install_home(gw)
    return gw, bool(key), tool


def report(cfg, auth, tool):
    name, url, _ = settings(cfg)
    policy = "scopes: starter:read" if cfg["auth"] == "required" else "public"
    print(f"site        {name} ({url})")
    print("interfaces  mcp, a2a, llms.txt, ai-catalog")
    print("auth       ", "1 API key(s): default" if auth else "no identity source")
    print("access      explicit tool policies")
    print("tools      ", f"{tool} ({policy})" if tool else "none")
    issues = []
    if name == "My Company":
        issues.append("Replace the placeholder site.name")
    if re.fullmatch(r"https?://(www\.)?example\.com/?", url):
        issues.append("Replace the placeholder site.url")
    if not tool:
        issues.append("no MCP tools are registered")
    return issues


async def simulate(cfg):
    # Keep probes on a single pre-bound IPv4 loopback port with no proxy or redirects.
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        gateway, auth, _ = starter(cfg, *sock.getsockname())
        require(not auth)
        base = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = server_for(gateway, *sock.getsockname(), announce=False)
        peer = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with (
                asyncio.timeout(15),
                httpx.AsyncClient(
                    base_url=base,
                    trust_env=False,
                    verify=await tls_context(),
                    headers={"user-agent": USER_AGENT},
                ) as client,
            ):
                while not server.started:
                    require(not peer.done())
                    await asyncio.sleep(0.01)
                print(f"simulating {base}")

                async def rpc(method, params, path="/mcp", modern=False):
                    headers = {"Accept": "application/json, text/event-stream"}
                    if modern:
                        headers.update({"mcp-method": method, "mcp-protocol-version": "2026-07-28"})
                    reply = await client.post(
                        path,
                        headers=headers,
                        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params},
                    )
                    reply.raise_for_status()
                    result = reply.json()["result"]
                    require(not result.get("isError"))
                    return result

                await rpc(
                    "initialize",
                    {
                        "protocolVersion": "2025-11-25",
                        "capabilities": {},
                        "clientInfo": {"name": "agentgate simulate", "version": "1"},
                    },
                )
                print("ok   MCP initialize")
                tools = (await rpc("tools/list", {}))["tools"]
                require(tools)
                print("ok   MCP tools/list")
                for tool in tools:
                    args = dict.fromkeys(tool["inputSchema"]["required"], "example")
                    result = await rpc("tools/call", {"name": tool["name"], "arguments": args})
                    print(
                        "ok   MCP tools/call",
                        tool["name"],
                        json.dumps(args),
                        "-",
                        result["content"][0]["text"][:90],
                    )
                card = (await client.get("/.well-known/agent-card.json")).json()
                require(
                    card["name"]
                    and (card.get("protocolVersion") or card.get("supportedInterfaces"))
                )
                print("ok   A2A agent card")
                version = "2026-07-28"
                doc = await rpc(
                    "server/discover",
                    {
                        "_meta": {
                            "io.modelcontextprotocol/protocolVersion": version,
                            "io.modelcontextprotocol/clientCapabilities": {},
                        }
                    },
                    modern=True,
                )
                require(version in doc["supportedVersions"])
                print("ok   MCP 2026-07-28 server/discover")
                await rpc(
                    "message/send",
                    {
                        "message": {
                            "kind": "message",
                            "role": "user",
                            "messageId": str(uuid.uuid4()),
                            "parts": [{"kind": "text", "text": "Hello from agentgate simulate"}],
                        }
                    },
                    "/a2a",
                )
                print("ok   A2A message/send")
        finally:
            server.should_exit = True
            await peer


async def run(command, args):
    parser = PrivateArgumentParser(prog="agentgate-doctor-py " + command, allow_abbrev=False)
    parser.add_argument("dir", type=Path, nargs="?", default=Path.cwd())
    parser.add_argument("--portable", action="store_true")
    if command == "init":
        parser.add_argument("--guided", "-g", action="store_true")
    if command == "serve":
        parser.add_argument("--host", default="127.0.0.1")
        parser.add_argument("--port", type=int, default=3000)
    if "--help" in args or "-h" in args:
        parser.print_help()
        return 0
    try:
        flags = parser.parse_args(args)
        path = flags.dir / _FILE
        if command == "init":
            create(path, flags.guided)
            return 0
        cfg = read(path)
        host, port = None, None
        if command == "serve":
            require("%" not in flags.host)
            host, port = str(ip_address(flags.host)), positive(flags.port, 65535)
        gateway, auth, tool = starter(cfg, host, port)
        if command == "simulate":
            if auth:
                print(
                    "Simulation is anonymous. Use a public starter for this command.",
                    file=sys.stderr,
                )
                return 1
            await simulate(cfg)
            return 0
        issues = report(cfg, auth, tool)
        if command == "check":
            print("\n".join(issues) or "No problems found.")
            return int(bool(issues))
        return await serve(gateway, host, port)
    except FileExistsError:
        print("agentgate.config.json already exists, not overwriting.", file=sys.stderr)
    except (Exception, SystemExit):
        print(
            "Check the directory, portable declaration, AGENT_API_KEY for protected starters, and listen address.",
            file=sys.stderr,
        )
    return 1
