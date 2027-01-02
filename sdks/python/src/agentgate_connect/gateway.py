"""An ASGI application with its own registry, caller identity and protocol handlers."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import inspect
import logging
import math
import re
import time
import uuid
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import AsyncExitStack
from contextvars import copy_context
from copy import copy, deepcopy
from dataclasses import dataclass, field
from datetime import UTC, datetime
from threading import BoundedSemaphore
from typing import Any
from urllib.parse import quote, urlsplit

import idna
from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from . import discovery
from ._version import __version__
from .plugins import GatewayPlugin, PluginApi, Registry, ToolProvider
from .rate_limit import RateLimiter, credential
from .schema import compact_descriptor, validate_json_schema

log = logging.getLogger("agentgate")
MCP_VERSIONS = ("2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
_JSON = dict[str, Any]


class InputIssue(ValueError):
    """Raise from parse_input to return a public validation message to the caller."""


class _DeniedOrigin(Response):
    """A rejected MCP authority must never receive the gateway's wildcard CORS header."""


class IdentityUnavailable(RuntimeError):
    """Identity services did not provide an authentication decision."""


class ConfigurationError(ValueError):
    """Raised before serving a conflicting or underspecified policy."""


@dataclass(frozen=True)
class Principal:
    id: str
    name: str
    scopes: tuple[str, ...] = ()
    anonymous: bool = False
    tenant: str | None = None

    def permits(self, scopes: Iterable[str]) -> bool:
        return "*" in self.scopes or all(s in self.scopes for s in scopes)


@dataclass(frozen=True)
class ToolCallDecision:
    """Host-side scope decision for a registered tool, independent of approvals."""

    allowed: bool
    reason: str | None = None
    required_scopes: tuple[str, ...] = ()


def anonymous(session: str | None = None) -> Principal:
    identifier = (
        "sess:" + hashlib.sha256(session.encode()).hexdigest()[:16]
        if session
        else "req:" + str(uuid.uuid4())
    )
    return Principal("anon:" + identifier, "anonymous", (), True)


def no_progress(value, total=None, message=None):
    """Accept the same positional and keyword arguments when progress is disabled."""


@dataclass
class CallContext:
    gateway: AgentGateway
    principal: Principal
    request: Request
    request_id: str | int | None
    progress: Callable[..., None] = no_progress
    client_capabilities: _JSON = field(default_factory=dict)
    accepted_output_modes: list[str] | None = None
    canceled: asyncio.Event = field(default_factory=asyncio.Event)
    deadline: float | None = None
    meta: _JSON = field(default_factory=dict)


@dataclass(frozen=True)
class Entry:
    info: _JSON
    handler: Callable
    scopes: tuple[str, ...]
    project: Callable | None = None
    parse_input: Callable | None = None
    original_schema: _JSON | None = None


class _CallbackPool:
    """Bound running work, even when a timed-out request stops waiting."""

    def __init__(self, size: int, name: str):
        if type(size) is not int or size < 1:
            raise ConfigurationError("Worker count must be a positive integer")
        self._workers = ThreadPoolExecutor(max_workers=size, thread_name_prefix=name)
        self._free = BoundedSemaphore(size)

    async def call(self, handler, args):
        if not self._free.acquire(blocking=False):
            raise RuntimeError("Callback workers are busy")
        try:
            work = self._workers.submit(copy_context().run, handler, *args)
        except BaseException:
            self._free.release()
            raise
        # A cancelled asyncio wrapper is not evidence that its host thread stopped.
        work.add_done_callback(lambda _: self._free.release())
        return await asyncio.wrap_future(work)

    def close(self) -> None:
        # A timed-out handler may still be finishing on its worker thread.
        self._workers.shutdown(wait=False)


async def invoke(handler, *args, _pool=None):
    """Call host code without allowing an incidental sys.exit() to kill the server."""
    try:
        if inspect.iscoroutinefunction(handler):
            return await handler(*args)
        result = (
            await _pool.call(handler, args) if _pool else await asyncio.to_thread(handler, *args)
        )
        return await result if inspect.isawaitable(result) else result
    except SystemExit as exc:
        raise RuntimeError("Host callback exited") from exc
    except asyncio.CancelledError as exc:
        current = asyncio.current_task()
        if current and current.cancelling():
            raise
        raise RuntimeError("Host callback stopped") from exc


def _known_fields(fields, allowed, kind):
    if not isinstance(fields, Mapping) or any(key not in allowed for key in fields):
        # Do not copy configuration values (including keys) into the exception.
        raise ConfigurationError(
            f"Unknown {kind} option. Supported fields: {', '.join(sorted(allowed))}"
        )


def _scopes(scopes):
    if (
        not isinstance(scopes, (list, tuple))
        or any(not isinstance(k, str) or not k.strip() for k in scopes)
        or len(scopes) != len(set(scopes))
    ):
        raise ConfigurationError("Expected distinct nonempty scopes")
    return tuple(scopes)


def _origin(url: str) -> str:
    try:
        u = urlsplit(url)
        if (
            u.scheme not in ("http", "https")
            or not u.hostname
            or u.username is not None
            or not u.netloc
            or u.query
            or u.fragment
            or u.path not in ("", "/")
            or re.search(r"[\s\\%]", url)
        ):
            return ""
        host = (
            u.hostname
            if ":" in u.hostname
            else idna.encode(u.hostname, uts46=True).decode("ascii").lower()
        )
        port = u.port
        if ":" in host:
            host = "[" + host + "]"
        suffix = (
            "" if port is None or port == (443 if u.scheme == "https" else 80) else ":" + str(port)
        )
        return f"{u.scheme}://{host}{suffix}"
    except ValueError:
        return ""


class AgentGateway:
    """Mount on ASGI. Register HTTP routes before serving and validated tools at any time."""

    def __init__(
        self,
        *,
        name: str,
        url: str,
        description: str = "",
        base_path: str = "",
        server_info: _JSON | None = None,
        instructions: str = "",
        protocol_versions: Sequence[str] = (),
        server_card_url: str | None = None,
        surfaces: Mapping[str, bool] | None = None,
        keys: Iterable[Mapping[str, Any]] = (),
        verify: Callable | None = None,
        authenticators: Iterable[Callable] = (),
        required: bool = False,
        oauth=None,
        audience: Sequence[str] = (),
        authorization_servers: Sequence[str] = (),
        require_explicit_policy: bool = True,
        origins: Sequence[str] = (),
        allow_private_network: bool = False,
        allowed_hosts: Sequence[str] = (),
        guides: _JSON | None = None,
        ai_catalog: _JSON | None = None,
        web_mcp: _JSON | None = None,
        a2a: _JSON | None = None,
        expose_errors: bool = False,
        before_tool_call=None,
        after_tool_call=None,
        on_event=None,
        mcp_analytics=None,
        rate_limit=None,
        approvals=None,
        state=None,
        validator=None,
        max_body_bytes: int = 1 << 20,
        sync_workers: int = 16,
        request_body_timeout: float = 30.0,
        max_sessions: int = 1000,
        max_sessions_per_principal: int = 100,
    ):
        from .a2a import A2AServer
        from .mcp import McpServer

        if any(
            type(value) is not bool
            for value in (required, require_explicit_policy, allow_private_network, expose_errors)
        ):
            raise ConfigurationError("Expected boolean gateway access and error settings")
        if a2a is not None:
            hooks = {"task_owner", "on_message", "on_get_task", "on_cancel_task"}
            _known_fields(
                a2a,
                hooks
                | {
                    "store",
                    "skills",
                    "version",
                    "provider",
                    "documentation_url",
                    "public",
                    "scopes",
                },
                "A2A",
            )
            if type(a2a.get("public", False)) is not bool or any(
                a2a.get(k) is not None and not callable(a2a[k]) for k in hooks
            ):
                raise ConfigurationError("Invalid A2A visibility or callback")
            configured = a2a.get("scopes", ())
            if not isinstance(configured, (list, tuple)) or any(
                not isinstance(k, str) or not k.strip() for k in configured
            ):
                raise ConfigurationError("Expected a list of nonempty A2A scopes")
            a2a = {**a2a, "scopes": tuple(dict.fromkeys(configured))}
            if a2a.get("public") and a2a["scopes"]:
                raise ConfigurationError("A2A public access conflicts with scopes")
        self._sync = _CallbackPool(sync_workers, "agentgate-host")
        self._audit = _CallbackPool(4, "agentgate-audit")
        self._retained: set[asyncio.Task] = set()
        self._shutdown_task: asyncio.Task[None] | None = None
        self.name, self.url, self.description = name, _origin(url), description
        self._configured_origin = url.rstrip("/")
        if (
            not name.strip()
            or not self.url
            or not re.fullmatch(r"(?:/[a-zA-Z0-9_.~-]+)*/?", base_path)
            or any(k in (".", "..") for k in base_path.split("/"))
        ):
            raise ConfigurationError("Supply a site name, an HTTP(S) origin and a safe base path")
        self.base_path = base_path.rstrip("/")
        self._server_name = server_info["name"] if server_info else None
        self.info = dict(server_info or {"name": "agentgate", "version": __version__})
        self._instructions = instructions.strip() or f"Agent endpoint for {name}."
        self.versions = [*protocol_versions, *MCP_VERSIONS]
        try:
            self.server_card_url = (
                discovery._safe_url(self, server_card_url)
                if server_card_url is not None
                else self.absolute(discovery.SERVER)
            )
        except ValueError as exc:
            raise ConfigurationError("Invalid MCP server card URL") from exc
        self.surfaces = {
            "llmsTxt": True,
            "mcp": True,
            "aiCatalog": True,
            "a2a": True,
            **(surfaces or {}),
        }
        self.guides, self.catalog = deepcopy(guides or {}), deepcopy(ai_catalog or {})
        self.web_mcp = dict(web_mcp or {})
        if self.web_mcp.get("credentials", "same-origin") not in (
            "omit",
            "same-origin",
        ) or self.web_mcp.get("result", "raw") not in ("raw", "structured"):
            raise ConfigurationError("Invalid WebMCP transport")
        self.required = required
        self.strict = require_explicit_policy
        self.keys: list[tuple[bytes, Principal]] = []
        for k in keys:
            _known_fields(k, {"key", "name", "scopes"}, "API key")
            if k.get("name") is not None and not isinstance(k["name"], str):
                raise ConfigurationError("Expected an API key name")
            value = k.get("key")
            if not isinstance(value, str) or not value.strip():
                raise ConfigurationError("Empty API key")
            digest = hashlib.sha256(value.encode()).digest()
            if any(hmac.compare_digest(digest[:4], d[:4]) for d, _ in self.keys):
                raise ConfigurationError("Duplicate API key identity")
            short_id = digest.hex()[:8]
            self.keys.append(
                (
                    digest,
                    Principal(
                        "key:" + short_id,
                        k.get("name") or "key-" + short_id,
                        _scopes(k.get("scopes", ("*",))),
                    ),
                )
            )
        self.audience = (audience,) if isinstance(audience, str) else tuple(audience)
        self.authorization_servers = (
            (authorization_servers,)
            if isinstance(authorization_servers, str)
            else tuple(authorization_servers)
        )
        self.oauth, self.verify, self.authenticators = oauth, verify, tuple(authenticators)
        self.has_identity = bool(self.keys or oauth or verify or self.authenticators)
        # A client can back several registrations. Close it once per shutdown.
        self._closers: dict[int, Callable[[], Awaitable[None]]] = {}
        for authenticator in self.authenticators:
            close = getattr(authenticator, "aclose", None)
            if callable(close):
                self._closers[id(authenticator)] = close
        if (required or (a2a or {}).get("scopes")) and not self.has_identity:
            raise ConfigurationError("An identity source is required")
        self.origins = frozenset(o for o in origins if o and _origin(o) == o)
        self.allow_private_network = allow_private_network is True
        self._additional_hosts = tuple(allowed_hosts)
        self.wildcard = "*" in origins
        self.authorities = {urlsplit(self.url).netloc}
        for extra in self._additional_hosts:
            normalized = _origin(urlsplit(self.url).scheme + "://" + extra)
            if not normalized or "/" in extra or "?" in extra or "#" in extra:
                raise ConfigurationError("Invalid allowed authority")
            self.authorities.add(urlsplit(normalized).netloc)
        self.expose_errors, self.on_event = expose_errors, on_event
        self.mcp_analytics = mcp_analytics
        self.before, self.after = before_tool_call, after_tool_call
        self.approvals, self.rate_limit, self.state = approvals, rate_limit, state
        self.validator = validator or validate_json_schema
        if type(max_body_bytes) is not int or max_body_bytes < 1:
            raise ConfigurationError("max_body_bytes must be a positive integer")
        self.max_body_bytes = max_body_bytes
        if (
            type(request_body_timeout) not in (int, float)
            or request_body_timeout <= 0
            or not math.isfinite(request_body_timeout)
        ):
            raise ConfigurationError("request_body_timeout must be a positive number of seconds")
        self.request_body_timeout = request_body_timeout
        if any(type(n) is not int or n < 1 for n in (max_sessions, max_sessions_per_principal)):
            raise ConfigurationError("MCP session limits must be positive integers")
        self.max_sessions, self.max_sessions_per_principal = (
            max_sessions,
            max_sessions_per_principal,
        )
        self._entries: dict[str, Registry[Entry]] = {
            "tools": Registry(lambda e: e.info["name"]),
            "resources": Registry(lambda e: e.info["uri"]),
            "prompts": Registry(lambda e: e.info["name"]),
        }
        self._skills: Registry[_JSON] = Registry(lambda skill: skill["id"])
        for skill in (a2a or {}).get("skills", ()):
            self.skill(skill, _owner="config")
        self._routes: dict[tuple[str, str], tuple[Callable, bool, bool]] = {}
        self._started = False
        self.mcp = McpServer(self)
        self.a2a = A2AServer(self, a2a or {})
        if not oauth and self.authorization_servers:
            self.route("GET", "/.well-known/oauth-protected-resource")(
                lambda _: JSONResponse(
                    {
                        "resource": self.audience[0] if self.audience else self.url,
                        "authorization_servers": list(self.authorization_servers),
                        "bearer_methods_supported": ["header"],
                    }
                )
            )
        self._attach_services()

    def _attach_services(self):
        for plugin in (self.oauth, self.approvals):
            if plugin:
                plugin.mount(self)

    @property
    def instructions(self) -> str:
        return "\n".join(
            [self._instructions]
            + [
                f'For {entry.info["name"]}, use responseMode: "compact" for a smaller result or omit it for full details.'
                for entry in self._entries["tools"].list()
                if entry.project and not entry.scopes
            ]
        )

    def path(self, path: str) -> str:
        return self.base_path + "/" + path.lstrip("/")

    def absolute(self, path: str) -> str:
        return self.url + self.path(path)

    def use(self, plugin, *, namespace=None):
        """Install trusted code. A named plugin receives a namespace-aware API."""
        if isinstance(plugin, GatewayPlugin):
            prefix = plugin.namespace if namespace is None else namespace
            plugin.setup(PluginApi(self, plugin.name, prefix or ""))
        else:
            plugin(self)
        return self

    def skill(self, descriptor, *, _owner="gateway"):
        self._skills.register(deepcopy(descriptor), _owner)
        return self

    def provider(self, kind="tools") -> ToolProvider:
        if kind == "skills":
            return ToolProvider(self._skills, True)
        return ToolProvider(self._entries[kind])

    def unregister(self, kind, key) -> bool:
        return (self._skills if kind == "skills" else self._entries[kind]).unregister(key)

    def _custom(self, method, path):
        for (verb, pattern), target in self._routes.items():
            if (method is None or verb in ("ANY", method)) and (
                pattern == path or (pattern.endswith("/*") and path.startswith(pattern[:-1]))
            ):
                return target
        return None

    def is_document(self, pathname: str) -> bool:
        """Check the first matching GET and HEAD registrations. This does not grant access."""
        from .traffic import document_enabled

        raw = pathname.rstrip("/") or "/"
        if not raw.startswith(self.base_path + "/"):
            return False
        path = raw[len(self.base_path) :]
        return document_enabled(self, path) or all(
            (selected := self._custom(verb, path)) and selected[2] for verb in ("GET", "HEAD")
        )

    def matches_path(self, pathname: str) -> bool:
        """True when an HTTP adapter should dispatch a path to this gateway."""
        raw = urlsplit(pathname).path.rstrip("/") or "/"
        if self.base_path and (
            (
                (self.oauth or self.authorization_servers)
                and raw == "/.well-known/oauth-protected-resource" + self.base_path
            )
            or (self.oauth and raw == "/.well-known/oauth-authorization-server" + self.base_path)
        ):
            return True
        if not raw.startswith(self.base_path + "/"):
            return False
        path = raw[len(self.base_path) :]
        return (
            self.is_document(raw)
            or path == "/health"
            or (path in ("/mcp", "/a2a") and self.surfaces[path[1:]])
            or self._custom(None, path) is not None
        )

    def _mount(self, methods, path, authenticated, document):
        def register(fn):
            fixed = path.rstrip("/") or "/"
            if (
                self._started
                or not path.startswith("/")
                or fixed in discovery.BUILTINS
                or any((method, fixed) in self._routes for method in methods)
            ):
                raise ConfigurationError("Late, conflicting or invalid route")
            for method in methods:
                self._routes[method, fixed] = fn, authenticated, document
            return fn

        return register

    def route(self, method: str, path: str, *, authenticated: bool = False):
        return self._mount((method.upper(),), path, authenticated, False)

    def document(self, path: str, *, authenticated: bool = False):
        """Register one renderer and access policy for both GET and HEAD."""
        return self._mount(("GET", "HEAD"), path, authenticated, True)

    def _register(
        self,
        collection,
        key,
        info,
        scopes,
        project=None,
        owner="gateway",
        parse_input=None,
        original_schema=None,
    ):
        scopes = _scopes(scopes)
        if scopes and not self.has_identity:
            raise ConfigurationError("Scoped entries require an identity source")

        def register(fn):
            entries = self._entries[collection]
            if not key or not callable(fn):
                raise ConfigurationError("Invalid declaration")
            entries.register(
                Entry(deepcopy(info), fn, scopes, project, parse_input, deepcopy(original_schema)),
                owner,
            )
            return fn

        return register

    def tool(
        self,
        name: str,
        *,
        description: str = "",
        input_schema: _JSON | None = None,
        public: bool = False,
        scopes: Sequence[str] = (),
        output_schema: _JSON | None = None,
        title: str | None = None,
        annotations: _JSON | None = None,
        requires_approval: bool = False,
        timeout_ms: int | None = None,
        parse_input: Callable | None = None,
        _owner="gateway",
        **metadata,
    ):
        """Bind a parser to this tool. It replaces JSON Schema input validation and may return a transformed object."""
        if parse_input is not None and not callable(parse_input):
            raise ConfigurationError("parse_input must be callable")
        if output_schema is not None and (
            not isinstance(output_schema, dict) or output_schema.get("type") != "object"
        ):
            raise ConfigurationError("Tool output schema requires an object root")
        if (
            type(public) is not bool
            or type(requires_approval) is not bool
            or (public and scopes)
            or (self.strict and not (public or scopes))
            or (requires_approval and not self.approvals)
            or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", name)
            or (timeout_ms is not None and (type(timeout_ms) is not int or timeout_ms < 1))
        ):
            raise ConfigurationError("Invalid tool name, approval, timeout or access policy")
        _known_fields(metadata, {"icons", "_meta", "execution"}, "tool metadata")
        info = {
            **metadata,
            "name": name,
            "description": description,
            "inputSchema": input_schema or {"type": "object"},
        }
        for k, v in (
            ("title", title),
            ("public", public or None),
            ("scopes", list(scopes) or None),
            ("annotations", annotations),
            ("outputSchema", output_schema),
            ("requiresApproval", requires_approval or None),
            ("timeoutMs", timeout_ms),
        ):
            if v is not None:
                info[k] = v
        original = info["inputSchema"]
        info, project = compact_descriptor(info)
        return self._register("tools", name, info, scopes, project, _owner, parse_input, original)

    def resource(
        self,
        uri: str,
        *,
        name: str,
        mime_type: str | None = None,
        scopes=(),
        _owner="gateway",
        **metadata,
    ):
        _known_fields(
            metadata,
            {"title", "description", "icons", "_meta", "annotations", "size"},
            "resource metadata",
        )
        info = {**metadata, "uri": uri, "name": name}
        if mime_type:
            info["mimeType"] = mime_type
        return self._register("resources", uri, info, scopes, owner=_owner)

    def prompt(self, name: str, *, scopes=(), _owner="gateway", **metadata):
        _known_fields(
            metadata, {"title", "description", "icons", "_meta", "arguments"}, "prompt metadata"
        )
        return self._register("prompts", name, {**metadata, "name": name}, scopes, owner=_owner)

    def visible(self, collection: str, principal: Principal | None = None) -> list[dict]:
        caller = principal or anonymous()
        return [
            deepcopy(entry.info)
            for entry in self._entries[collection].list()
            if caller.permits(entry.scopes)
        ]

    def decide_tool_call(self, principal: Principal, name: str) -> ToolCallDecision | None:
        """Return None for an unknown tool. Never expose a missing tool's scopes to a caller."""
        entry = self._entries["tools"].get(name)
        if entry is None:
            return None
        if principal.permits(entry.scopes):
            return ToolCallDecision(True)
        return ToolCallDecision(False, "missing_scopes", entry.scopes)

    def can_read(self, principal: Principal, collection: str, key: str) -> bool:
        if collection not in ("resources", "prompts"):
            return False
        entry = self._entries[collection].get(key)
        return entry is not None and principal.permits(entry.scopes)

    def capabilities(self):
        return {
            kind: (
                {"listChanged": False, "subscribe": False}
                if kind == "resources"
                else {"listChanged": False}
            )
            for kind, items in self._entries.items()
            if items
        }

    async def _call(self, handler, *args):
        return await invoke(handler, *args, _pool=self._sync)

    def _retain(self, work):
        # asyncio only retains weak task references. Keep accepted writes and
        # cancellation audit events alive until completion, including on disconnect.
        task = asyncio.create_task(work)
        self._retained.add(task)

        def finished(t):
            self._retained.discard(t)
            if not t.cancelled():
                t.exception()

        task.add_done_callback(finished)
        return task

    async def _finish_write(self, work):
        """Only for dispatched mutations. A disconnected client stops waiting."""
        return await asyncio.shield(self._retain(work))

    async def drain(self):
        """Wait for retained payment, journal and audit work before closing stores."""
        while self._retained:
            pending = tuple(self._retained)
            await asyncio.gather(*(asyncio.shield(t) for t in pending), return_exceptions=True)
            # Completed tasks can be gathered before their done callbacks run.
            # Remove the settled snapshot without dropping later additions.
            self._retained.difference_update(pending)

    async def aclose(self) -> None:
        """Share one shutdown across waiters, even if the first caller disconnects."""
        if self._shutdown_task is None:
            self._shutdown_task = asyncio.create_task(self._shutdown())
        await asyncio.shield(self._shutdown_task)

    async def _shutdown(self) -> None:
        self.mcp.close_all()
        await self.drain()
        # Keep registration order and close the remaining resources on failure.
        async with AsyncExitStack() as cleanup:
            cleanup.callback(self._audit.close)
            cleanup.callback(self._sync.close)
            for close in reversed(self._closers.values()):
                cleanup.push_async_callback(close)

    async def emit(self, kind, **data):
        if self.on_event:
            try:
                timestamp = (
                    datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
                )
                await invoke(
                    self.on_event, {"type": kind, "ts": timestamp, **data}, _pool=self._audit
                )
            except Exception:
                log.exception("Audit hook failed")

    async def identify(self, request: Request) -> Principal | None:
        key = credential(request)
        if not key:
            return None if self.required else anonymous(request.headers.get("mcp-session-id"))
        digest = hashlib.sha256(key.encode()).digest()
        for expected, principal in self.keys:
            if hmac.compare_digest(digest, expected):
                return principal
        try:
            if self.oauth and (principal := await self.oauth.verify(key)):
                return principal
            if self.verify and (principal := await invoke(self.verify, key, request)):
                return principal
            for handler in self.authenticators:
                if principal := await invoke(handler, request):
                    return principal
            return None
        except Exception:
            raise IdentityUnavailable("Identity provider unavailable") from None

    def _unauthorized(self, headers=None):
        challenge = 'Bearer realm="agentgate"'
        if self.oauth or self.authorization_servers:
            challenge += (
                ', resource_metadata="'
                + self.absolute("/.well-known/oauth-protected-resource")
                + '"'
            )
        return JSONResponse(
            {
                "error": "unauthorized",
                "message": "Send a bearer token in Authorization or an API key in X-Api-Key.",
            },
            401,
            headers={**(headers or {}), "www-authenticate": challenge},
        )

    async def require_auth(self, request: Request) -> Principal | Response:
        """Resolve this gateway's identity policy for a host route. Route quotas remain a separate concern."""
        caller = await self.identify(request)
        return caller if caller is not None else self._unauthorized()

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            while True:
                event = await receive()
                if event["type"] == "lifespan.startup":
                    await send({"type": "lifespan.startup.complete"})
                if event["type"] == "lifespan.shutdown":
                    await self.aclose()
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if scope["type"] != "http":
            await send({"type": "websocket.close", "code": 1008})
            return
        if (
            scope["method"] == "POST"
            and self.surfaces["mcp"]
            and self._route_path(scope) == self.path("/mcp")
        ):
            reply = await self._mcp_request(scope, receive)
            if reply is None:
                return
        else:
            reply = await self.handle(Request(scope, receive))
        await reply(scope, receive, send)

    def _route_path(self, scope):
        raw = scope["path"].rstrip("/") or "/"
        if self.base_path and (raw == self.base_path or raw.startswith(self.base_path + "/")):
            return raw
        root = scope.get("root_path", "")
        return raw[len(root) :] if root and raw.startswith(root + "/") else raw

    async def _mcp_request(self, scope, receive) -> Response | None:
        # ASGI has one receive channel. The body reader owns it through the
        # last chunk, then a watcher listens while the RPC runs. Stop the
        # watcher before handing the channel back to a streaming response.
        complete = asyncio.Event()
        disconnected = False

        async def read_body():
            nonlocal disconnected
            event = await receive()
            if event["type"] == "http.disconnect":
                disconnected = True
                raise asyncio.CancelledError()
            if not event.get("more_body"):
                complete.set()
            return event

        async def watch():
            nonlocal disconnected
            await complete.wait()
            if (await receive())["type"] == "http.disconnect":
                disconnected = True
                request.cancel()

        request = asyncio.create_task(self.handle(Request(scope, read_body)))
        watcher = asyncio.create_task(watch())
        try:
            reply = await request
            return None if disconnected else reply
        except asyncio.CancelledError:
            if not disconnected:
                raise
            return None
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)

    def asgi(self):
        return self

    async def handle(self, request: Request) -> Response:
        self._started = True
        start = time.monotonic()
        origin = request.headers.get("origin")
        allowed = origin is None or origin == self.url or origin in self.origins
        audit_path = quote(request.scope["path"], safe="/", errors="replace").rstrip("/") or "/"
        try:
            response = await self._route(request, allowed)
        except IdentityUnavailable:
            log.warning("AgentGate identity provider unavailable")
            response = JSONResponse(
                {"error": "temporarily_unavailable"},
                503,
                headers={"retry-after": "5", "cache-control": "private, no-store"},
            )
        except asyncio.CancelledError:
            self._retain(
                self.emit(
                    "request",
                    method=request.method,
                    path=audit_path,
                    status=499,
                    durationMs=round((time.monotonic() - start) * 1000),
                )
            )
            raise
        except Exception as exc:
            log.exception("Gateway handler failed")
            response = JSONResponse(
                {"error": str(exc) if self.expose_errors else "internal_error"}, 500
            )
        headers = response.headers
        if self.surfaces["aiCatalog"]:
            headers.setdefault(
                "link",
                f'<{self.absolute(discovery.CATALOG)}>; rel="ai-catalog"; type="{discovery.CATALOG_TYPE}"',
            )
        headers["vary"] = discovery.merge_vary(*headers.getlist("vary"), "Origin")
        if not isinstance(response, _DeniedOrigin) and (self.wildcard or origin in self.origins):
            headers.setdefault("access-control-allow-origin", "*" if self.wildcard else origin)
        if request.method == "HEAD":
            head = Response(status_code=response.status_code, background=response.background)
            head.raw_headers = response.raw_headers
            response = head
        headers["access-control-expose-headers"] = (
            "link, www-authenticate, payment-receipt, mcp-session-id, mcp-protocol-version, x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset"
        )
        if request.method != "OPTIONS" or response.status_code != 204:
            await self.emit(
                "request",
                method=request.method,
                path=audit_path,
                status=response.status_code,
                durationMs=round((time.monotonic() - start) * 1000),
            )
        return response

    async def _route(self, req, allowed):
        unknown = JSONResponse({"error": "not_found"}, 404)
        raw = self._route_path(req.scope)
        if self.base_path and (self.oauth or self.authorization_servers):
            for metadata in (
                "/.well-known/oauth-authorization-server",
                "/.well-known/oauth-protected-resource",
            ):
                if raw == metadata + self.base_path:
                    raw = self.path(metadata)
                    break
        if not raw.startswith(self.base_path + "/"):
            return unknown
        path, verb = raw[len(self.base_path) :], req.method
        if any(
            len(req.headers.getlist(h)) > 1
            for h in (
                "host",
                "origin",
                "authorization",
                "payment-authorization",
                "x-api-key",
                "mcp-session-id",
                "mcp-name",
                "mcp-method",
                "mcp-protocol-version",
            )
        ):
            return Response(status_code=400)
        if path == "/mcp" and self.surfaces["mcp"]:
            actual = _origin(urlsplit(self.url).scheme + "://" + req.headers.get("host", ""))
            if (
                not allowed
                or not actual
                or urlsplit(actual).netloc not in self.authorities
                or re.search(r"[/#?]", req.headers.get("host", ""))
            ):
                return _DeniedOrigin(
                    status_code=403, headers={"cache-control": "no-store", "vary": "Origin"}
                )
        if verb == "OPTIONS":
            methods = "GET, POST, DELETE, OPTIONS"
            fields = "content-type, authorization, payment-authorization, x-api-key, mcp-session-id, mcp-protocol-version, mcp-method, mcp-name, last-event-id"
            if self.surfaces["a2a"] and path in ("/a2a", discovery.AGENT, discovery.LEGACY):
                methods = "POST, OPTIONS" if path == "/a2a" else "GET, HEAD, OPTIONS"
                fields = "accept, content-type, authorization, x-api-key"
                if path != discovery.LEGACY:
                    fields += ", a2a-version"
            headers = {
                "allow": methods,
                "access-control-allow-methods": methods,
                "access-control-allow-headers": fields,
                "access-control-max-age": "86400",
                "vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Private-Network",
            }
            origin = req.headers.get("origin")
            if (
                self.allow_private_network
                and origin in self.origins
                and req.headers.get("access-control-request-method")
                and req.headers.getlist("access-control-request-private-network") == ["true"]
            ):
                headers["access-control-allow-origin"] = origin
                headers["access-control-allow-private-network"] = "true"
            return Response(status_code=204, headers=headers)
        if path == "/health" and verb == "GET":
            return JSONResponse({"ok": True, "name": self.name})
        if verb not in ("GET", "HEAD"):
            size = 0
            chunks = []
            try:
                async with asyncio.timeout(self.request_body_timeout):
                    async for block in req.stream():
                        size += len(block)
                        if size > self.max_body_bytes:
                            return JSONResponse(
                                {
                                    "error": "payload_too_large",
                                    "message": f"Request body exceeds {self.max_body_bytes} bytes",
                                },
                                413,
                            )
                        chunks.append(block)
            except TimeoutError:
                close = (
                    {"connection": "close"}
                    if req.scope.get("http_version", "1.1").startswith("1.")
                    else {}
                )
                return JSONResponse({"error": "request_timeout"}, 408, headers=close)
            req._body = b"".join(chunks)
        # Keep SDK routes authoritative and match custom routes in registration order.
        from .traffic import document_enabled

        custom = (
            None
            if path in discovery.BUILTINS
            or (verb in ("GET", "HEAD") and document_enabled(self, path))
            else self._custom(verb, path)
        )
        needs_auth = (
            (path == "/mcp" and self.surfaces["mcp"] and verb in ("GET", "POST", "DELETE"))
            or (
                path == discovery.TOOLS and document_enabled(self, path) and verb in ("GET", "HEAD")
            )
            or (path == "/a2a" and self.surfaces["a2a"] and verb == "POST")
            or (custom and custom[1])
        )
        quota = {}
        units = 1
        if self.rate_limit and path == "/mcp" and verb == "POST" and self.surfaces["mcp"]:
            try:
                message = await self.mcp.envelope(req)
            except (ValueError, RecursionError):
                message = None
            if isinstance(message, list) and 0 < len(message) <= 256:
                units = len(message)
        if isinstance(self.rate_limit, RateLimiter):
            principal, decision = await self.rate_limit._admit(self, req, bool(needs_auth), units)
            if not decision.ok:
                return decision.refused()
            quota = decision.headers()
        else:
            principal = await self.identify(req) if needs_auth else None
            if self.rate_limit:
                for _ in range(units):
                    ok, quota = await self.rate_limit.check(req, principal, bool(needs_auth))
                    if not ok:
                        return JSONResponse({"error": "rate_limited"}, 429, headers=quota)
        if (
            path == discovery.TOOLS
            and verb in ("GET", "HEAD")
            and not principal
            and not req.headers.get("authorization")
            and not req.headers.get("x-api-key")
        ):
            principal = anonymous()
        if needs_auth and not principal:
            if path == discovery.TOOLS:
                quota.update(
                    {"cache-control": "private, no-store", "vary": "authorization, x-api-key"}
                )
            return self._unauthorized(quota)
        if custom:
            response = (
                await self._call(custom[0], req, principal)
                if custom[1]
                else await self._call(custom[0], req)
            )
        elif path == "/mcp" and self.surfaces["mcp"] and verb in ("POST", "GET", "DELETE"):
            response = await self.mcp.handle(req, principal)
        elif path == "/a2a" and self.surfaces["a2a"] and verb == "POST":
            response = await self.a2a.handle(req, principal)
        elif verb in ("GET", "HEAD"):
            response = discovery.document(self, path, req, principal) or unknown
        else:
            response = unknown
        # Application routes can reuse a prepared response. Detach both the
        # raw header list and Starlette's cached MutableHeaders before edits.
        response = copy(response)
        response.raw_headers = list(response.raw_headers)
        vars(response).pop("_headers", None)
        response.headers.update(quota)
        return response
