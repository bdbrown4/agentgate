"""Optional private service for a separate AgentGate gateway."""

from __future__ import annotations

import hmac
import os
import re
from collections.abc import Callable, Sequence
from copy import deepcopy
from typing import Any, TypeVar

from mcp.server import MCPServer
from mcp.types import CallToolResult, TextContent, Tool
from starlette.applications import Starlette
from starlette.responses import Response
from starlette.types import ASGIApp, Receive, Scope, Send

from ._version import __version__

_F = TypeVar("_F", bound=Callable[..., Any])


class _ToolServer(MCPServer):
    """Apply an opt-in argument policy to both MCP listing and execution."""

    def __init__(self, namespace: str) -> None:
        super().__init__(namespace, version=__version__, log_level="WARNING")
        self.closed: set[str] = set()
        self._allowed: dict[str, frozenset[str]] | None = None

    async def list_tools(self) -> list[Tool]:
        tools = await super().list_tools()
        # Serving begins only after registration is sealed. Use the published
        # wire names, including aliases, and never mutate the upstream schema.
        for tool in tools:
            if tool.name in self.closed:
                tool.input_schema = {**tool.input_schema, "additionalProperties": False}
        self._allowed = {
            tool.name: frozenset(tool.input_schema.get("properties", {}))
            for tool in tools
            if tool.name in self.closed
        }
        return tools

    async def call_tool(self, name: str, arguments: dict[str, Any], context: Any = None) -> Any:
        if name in self.closed:
            if self._allowed is None:
                await self.list_tools()
            if self._allowed is None or arguments.keys() - self._allowed.get(name, frozenset()):
                return CallToolResult(
                    is_error=True,
                    content=[TextContent(type="text", text="Unexpected tool argument")],
                )
        return await super().call_tool(name, arguments, context)


class _ServiceAuth:
    def __init__(self, app: ASGIApp, expected: bytes) -> None:
        self.app = app
        self.expected = expected

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            headers = scope["headers"]
            values = [v for k, v in headers if k.lower() == b"authorization"]
            if any(k.lower() == b"origin" for k, _ in headers):
                await Response(status_code=403)(scope, receive, send)
                return
            if len(values) != 1 or not hmac.compare_digest(values[0], self.expected):
                await Response(status_code=401, headers={"WWW-Authenticate": "Bearer"})(
                    scope, receive, send
                )
                return
        await self.app(scope, receive, send)


class Connect:
    """Register native functions and export an operator-reviewed gateway source.

    The service token grants access to all registered handlers. End-user
    policies apply at the public gateway. Keep the service on a private listener.
    """

    def __init__(self, namespace: str, *, token_env: str) -> None:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,47}", namespace) or "__" in namespace:
            raise ValueError("Invalid namespace")
        if not re.fullmatch(r"AGENTGATE_[A-Z][A-Z0-9_]{0,95}", token_env):
            raise ValueError("Expected an AGENTGATE_ environment variable name")
        self._namespace = namespace
        self._token_env = token_env
        self._server = _ToolServer(namespace)
        self._tools: dict[str, dict[str, Any]] = {}
        self._sealed = False
        self._app: Starlette | None = None

    def tool(
        self,
        *,
        public: bool = False,
        scopes: Sequence[str] | None = None,
        read_only: bool | None = None,
        name: str | None = None,
        reject_unknown_arguments: bool = False,
    ) -> Callable[[_F], _F]:
        """Register exactly one access policy. Hints never grant permission."""
        if type(public) is not bool or public == (scopes is not None):
            raise ValueError("Choose public=True or nonempty scopes")
        if type(reject_unknown_arguments) is not bool:
            raise ValueError("Expected a boolean reject_unknown_arguments setting")
        if scopes is not None and (
            not isinstance(scopes, (list, tuple))
            or not 1 <= len(scopes) <= 64
            or any(
                not isinstance(s, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,95}", s)
                for s in scopes
            )
            or len(set(scopes)) != len(scopes)
        ):
            raise ValueError("Invalid or duplicate scope")
        policy: dict[str, Any] = {"public": True} if public else {"scopes": list(scopes or ())}
        if read_only is not None:
            if type(read_only) is not bool:
                raise ValueError("Expected a boolean read_only hint")
            policy["annotations"] = {"readOnlyHint": read_only}

        def register(func: _F) -> _F:
            if self._sealed:
                raise RuntimeError("Register all tools before exporting or serving")
            key = func.__name__ if name is None else name
            if (
                not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,77}", key)
                or key in self._tools
                or len(self._tools) >= 128
            ):
                raise ValueError("Invalid, duplicate or excess tool")
            self._server.tool(name=key, structured_output=True)(func)
            if reject_unknown_arguments:
                self._server.closed.add(key)
            self._tools[key] = policy
            return func

        return register

    def _seal(self) -> None:
        if not self._tools:
            raise ValueError("Register a tool first")
        self._sealed = True

    def source(self, port: int) -> dict[str, Any]:
        """Emit a local source without reading the service credential."""
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Invalid port")
        self._seal()
        return {
            "namespace": self._namespace,
            "url": f"http://127.0.0.1:{port}/mcp",
            "allowLoopback": True,
            "tokenEnv": self._token_env,
            "tools": deepcopy(self._tools),
        }

    def asgi(self) -> Starlette:
        """Return a stateless ASGI application with a protected /mcp endpoint."""
        if self._app is None:
            token = os.environ.get(self._token_env, "")
            if not re.fullmatch(r"[A-Za-z0-9._~+/-]{32,2048}={0,2}", token):
                raise ValueError("Missing or invalid Connect service credential")
            self._seal()
            app = self._server.streamable_http_app(stateless_http=True, json_response=True)
            app.add_middleware(_ServiceAuth, expected=("Bearer " + token).encode("ascii"))
            self._app = app
        return self._app
