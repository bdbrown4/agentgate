"""Parse a standalone Connect plan. No implicit discovery, secret expansion or remote documents."""

from __future__ import annotations

import ipaddress
import os
import re
import stat
from pathlib import Path
from urllib.parse import urlsplit

from starlette.responses import HTMLResponse

from ._federation_http import endpoint
from ._protocol import strict_json
from ._public import public_address
from .federation import create_federated_gateway, plan_federation
from .guides import guide_markdown, guide_page
from .links import agent_discovery_headers, agent_head_tags, markdown_page, prefers_markdown
from .rate_limit import RateLimiter

SOURCE = "namespace url tokenEnv timeoutMs allowLoopback"
HINTS = "readOnlyHint destructiveHint idempotentHint openWorldHint"


class ConnectError(ValueError):
    """A diagnostic safe to print. Never include a path, document or credential."""


def require(ok, message="Invalid Connect declaration"):
    if not ok:
        raise ConnectError(message)


def obj(value, keys=None):
    require(isinstance(value, dict), "Expected a configuration object")
    require(keys is None or value.keys() <= set(keys.split()), "Unknown field in configuration")
    return value


def text(value, maximum=128, pattern=None):
    require(
        isinstance(value, str)
        and value
        and len(value.encode("utf-16-le")) <= 2 * maximum
        and value == value.strip()
        and not re.search(r"[\x00-\x1f\x7f]", value)
        and (not pattern or re.fullmatch(pattern, value)),
        "Expected a valid nonempty text field",
    )
    return value


def positive(n, ceiling):
    require(
        type(n) in (int, float) and 0 < n <= ceiling and n == int(n),
        "Expected a positive integer within range",
    )
    return int(n)


def array(value):
    require(isinstance(value, list) and len(value) <= 64, "Expected a list of at most 64 entries")
    return value


def read(path: Path):
    try:
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 1 << 20 and not path.is_symlink())
        with path.open("rb") as f:
            data = f.read((1 << 20) + 1)
        require(len(data) <= 1 << 20)
        return obj(strict_json(data))
    except OSError:
        raise ConnectError("Cannot read configuration or adjacent document") from None
    except ValueError:
        raise ConnectError("Expected a local JSON object of at most 1 MiB") from None


def scopes(value):
    values = [text(item, 96, r"[a-zA-Z0-9][a-zA-Z0-9._:-]*") for item in array(value)]
    require(values and len(set(values)) == len(values), "Use a nonempty list of unique scopes")
    return values


def address(raw, *, site=False):
    require(
        not re.search(r"[?#\\\s]", text(raw, 2048)),
        "Use an absolute URL without credentials, query or fragment",
    )
    try:
        uri, origin = endpoint(raw, True)
    except ValueError:
        raise ConnectError("Use an absolute HTTPS or loopback HTTP URL") from None
    parsed = urlsplit(uri)
    local = parsed.hostname in ("127.0.0.1", "::1")
    if site:
        require(
            parsed.path == "/"
            and (parsed.scheme == "https" or local or parsed.hostname == "localhost"),
            "Use a site origin without a path",
        )
        return origin
    if parsed.scheme == "http":
        require(local, "Use a literal loopback IP address for HTTP sources")
    else:
        name = parsed.hostname
        require(name.rstrip(".") != "localhost", "Expected a public HTTPS address")
        try:
            ipaddress.ip_address(name)
        except ValueError:
            require(not re.fullmatch(r"[0-9.]+", name), "Expected a public HTTPS address")
        else:
            require(public_address(name), "Expected a public HTTPS address")
    return uri


def install_home(gateway):
    links = {"absolute": True, "markdown_url": "/agents.md"}
    head = agent_head_tags(gateway, **links)
    anchors = [("/agents", "Agent guide")]
    if gateway.surfaces["mcp"]:
        head += '\n<script defer src="/webmcp.js"></script>'
        anchors.extend(
            [
                ("/mcp", "MCP endpoint"),
                ("/mcp/server-card", "MCP connection card"),
                ("/.well-known/mcp-server-card.json", "MCP tool card"),
            ]
        )
    if gateway.surfaces["a2a"]:
        anchors.append(("/.well-known/agent-card.json", "A2A agent card"))
    footer = "".join(f'<a href="{href}">{label}</a> · ' for href, label in anchors)

    @gateway.document("/")
    async def home(req):
        headers = agent_discovery_headers(gateway, **links)
        if prefers_markdown(req.headers.get("accept", "")):
            return markdown_page(guide_markdown(gateway), tokens=True, headers=headers)
        html = (
            guide_page(gateway)
            .replace("</head>", head + "\n</head>", 1)
            .replace("<footer>", "<footer>" + footer, 1)
        )
        return HTMLResponse(html, headers=headers)


def local_listener(host, port):
    """Allow the one bound local port while publishing the configured site origin."""
    if host not in ("127.0.0.1", "::1"):
        return {}
    names = [f"[{host}]" if ":" in host else host, "localhost"]
    authorities = [f"{name}:{port}" for name in names]
    return {
        "allowed_hosts": authorities + (names if port == 80 else []),
        "origins": [f"http://{name}" for name in (names if port == 80 else authorities)],
    }


class Standalone:
    """A strictly local version 1 configuration, fully checked before discovery."""

    def __init__(self, path: Path, offline: bool):
        from ._standalone_api import api_tools

        self._path = path
        self._offline = offline
        self._namespaces: set[str] = set()
        self._secrets: set[str] = set()
        root = obj(read(path), "version site clients rateLimit instructions mcp a2a openapi")
        require(
            type(root.get("version")) in (int, float) and root["version"] == 1,
            "Expected Connect configuration version 1",
        )
        site = obj(root["site"], "name url description")
        url = address(site["url"], site=True)
        self.port = urlsplit(url).port or 3000
        self._clients: list[dict] = []
        for entry in array(root.get("clients", [])):
            client = obj(entry, "name keyEnv scopes")
            name = text(client["name"])
            require(all(c["name"] != name for c in self._clients), "Duplicate client name")
            self._clients.append(
                {
                    "name": name,
                    "key": self._secret(client["keyEnv"]),
                    "scopes": scopes(client["scopes"]),
                }
            )
        limit = obj(root.get("rateLimit", {}), "max windowMs trustProxy")
        trust_proxy = limit.get("trustProxy", False)
        require(type(trust_proxy) is bool, "Expected a boolean trustProxy setting")
        maximum = positive(limit.get("max", 120), 1_000_000)
        window = positive(limit.get("windowMs", 60000), 86_400_000)
        servers, agents, self._tools = [], [], []
        for entry in array(root.get("mcp", [])):
            raw = obj(
                self._adjacent(entry) if isinstance(entry, str) else entry,
                SOURCE + " tools protocolVersion",
            )
            version = raw.get("protocolVersion", "2025-11-25")
            require(version in ("2025-11-25", "2026-07-28"), "Unsupported MCP revision")
            servers.append(
                dict(
                    self._source(raw),
                    protocolVersion=version,
                    tools=self._tools_policy(raw["tools"]),
                )
            )
        for entry in array(root.get("a2a", [])):
            raw = obj(entry, SOURCE + " skills cardUrl version public scopes")
            skills = [text(item) for item in array(raw["skills"])]
            require(
                skills and len(set(skills)) == len(skills), "Use a nonempty list of unique skills"
            )
            card = text(
                raw.get("cardUrl", "/.well-known/agent-card.json"), 512, r"/(?!/)[a-zA-Z0-9._/-]+"
            )
            revision = raw.get("version", "0.3")
            require(revision in ("0.3", "1.0"), "Unsupported A2A revision")
            agents.append(
                dict(
                    self._source(raw),
                    cardUrl=card,
                    skills=skills,
                    version=revision,
                    **self._access(raw),
                )
            )
        for entry in array(root.get("openapi", [])):
            raw = obj(entry, SOURCE + " document operations")
            self._tools.extend(
                api_tools(
                    self._adjacent(raw["document"]),
                    self._source(raw),
                    self._tools_policy(raw["operations"]),
                )
            )
        require(self._namespaces, "Configure at least one source")
        self._settings = {
            "name": text(site["name"]),
            "url": url,
            "keys": self._clients,
            "description": text(site["description"], 1024) if "description" in site else "",
            "instructions": text(root["instructions"], 4096) if "instructions" in root else "",
            "guides": {"agents": True, "agentsMarkdown": True, "llmsTxt": True, "tokens": True},
            "surfaces": {"mcp": bool(servers or self._tools), "a2a": bool(agents)},
            "web_mcp": {"credentials": "omit"},
            "rate_limit": RateLimiter(maximum, window, trust_proxy=trust_proxy),
        }
        self._federation = {"mcp": servers, "a2a": agents}
        plan_federation(self._settings, self._federation, {"deployment": "connect"})

    def _secret(self, name):
        require(
            isinstance(name, str) and re.fullmatch(r"AGENTGATE_[A-Z][A-Z0-9_]{0,95}", name),
            "Use an AGENTGATE_ environment variable",
        )
        value = (
            "offline-configuration-validation-" + name if self._offline else os.environ.get(name)
        )
        if not value or not re.fullmatch(r"[A-Za-z0-9._~+/-]{32,2048}={0,2}", value):
            raise ConnectError(f"Missing or invalid credential in {name}")
        require(value not in self._secrets, "Use a different credential for each client and source")
        self._secrets.add(value)
        return value

    def _source(self, cfg):
        name = text(cfg["namespace"], 48, r"[a-zA-Z0-9][a-zA-Z0-9_-]*")
        require(
            "__" not in name and name not in self._namespaces,
            "Use unique namespaces without double underscores",
        )
        self._namespaces.add(name)
        url = address(cfg["url"])
        local = urlsplit(url).scheme == "http"
        require(
            cfg.get("allowLoopback", False) is local,
            "Set allowLoopback to true only for loopback HTTP sources",
        )
        result = {
            "namespace": name,
            "url": url,
            "allowLoopback": local,
            "_pinPublic": not local,
            "timeoutMs": positive(cfg.get("timeoutMs", 10000), 60000),
        }
        if "tokenEnv" in cfg:
            token = self._secret(cfg["tokenEnv"])
            result["headers"] = lambda: {"authorization": "Bearer " + token}
        return result

    def _adjacent(self, name):
        return read(self._path.parent / text(name, 125, r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.json"))

    def _access(self, policy):
        if policy.get("public") is True and "scopes" not in policy:
            return {"public": True}
        require(
            "public" not in policy and "scopes" in policy,
            "Choose public: true or a nonempty scopes list",
        )
        required = scopes(policy["scopes"])
        require(
            any(set(required) <= set(c["scopes"]) for c in self._clients),
            "Configure a client with every scope required by the selected tool or skill",
        )
        return {"scopes": required}

    def _tools_policy(self, tools):
        require(1 <= len(obj(tools)) <= 128, "Select 1 to 128 tools per source")
        result = {}
        for name, policy in tools.items():
            text(name, 78, "[a-zA-Z0-9][a-zA-Z0-9_.-]*")
            rule = self._access(obj(policy, "public scopes annotations"))
            if "annotations" in policy:
                hints = obj(policy["annotations"], HINTS)
                require(all(type(v) is bool for v in hints.values()), "Expected boolean tool hints")
                rule["annotations"] = dict(hints)
            result[name] = rule
        return result

    async def gateway(self, *, host=None, port=None):
        require(not self._offline)
        gateway = await create_federated_gateway(
            {**self._settings, **local_listener(host, port)}, self._federation
        )
        for tool in self._tools:
            tool.register(gateway)
        install_home(gateway)
        return gateway
