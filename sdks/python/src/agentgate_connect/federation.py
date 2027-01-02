"""Host-defined MCP and A2A federation. Descriptors and policies are frozen before discovery."""

from __future__ import annotations

import asyncio
import re

from . import _federation_a2a as a2a
from . import _federation_mcp as mcp
from ._federation_http import Source, can_start, origins
from .federation_inventory import (
    FederationInventory,
    _require,
)
from .federation_inventory import compare_federation_inventories as compare_federation_inventories
from .gateway import AgentGateway
from .plugins import GatewayPlugin


def _access(g, policy):
    _require(
        isinstance(policy, dict)
        and type(policy.get("public", False)) is bool
        and bool(policy.get("public")) != ("scopes" in policy)
    )
    if "scopes" in policy:
        values = policy["scopes"]
        _require(
            g.has_identity
            and isinstance(values, (list, tuple))
            and values
            and all(isinstance(v, str) and v.strip() for v in values)
        )


class _PlanGateway(AgentGateway):
    def _attach_services(self):
        """A plan must leave stateful OAuth and approval hooks available for the real gateway."""


def _prepare(options, config, *, planning=False):
    controls = config.get("controls", {})
    _require(isinstance(controls, dict))
    allowed = origins(controls.get("allowedOrigins"))
    enabled, sink = controls.get("enabled"), controls.get("onEvent")
    _require("enabled" not in controls or type(enabled) is bool or callable(enabled))
    _require(sink is None or callable(sink))
    g = (_PlanGateway if planning else AgentGateway)(**options)
    servers: list[Source] = []
    agents: list[Source] = []
    selectors = set()
    for protocol, rows in (("mcp", servers), ("a2a", agents)):
        items = config.get(protocol, [])
        _require(isinstance(items, (list, tuple)) and (not items or g.surfaces.get(protocol)))
        seen = set()
        for src in items:
            _require(isinstance(src, dict))
            s = Source(protocol, src, allowed, enabled, sink)
            _require(s.namespace not in seen and s.selection)
            seen.add(s.namespace)
            if protocol == "mcp":
                _require(
                    s.version in ("2025-11-25", "2026-07-28") and isinstance(s.selection, dict)
                )
                for name, policy in s.selection.items():
                    _require(
                        isinstance(name, str)
                        and re.fullmatch("[a-zA-Z0-9_.-]+", name)
                        and len(s.namespace + "__" + name) <= 128
                        and not g.provider().has(s.namespace + "__" + name)
                    )
                    _access(g, policy)
                    _require(
                        type(policy.get("requiresApproval", False)) is bool
                        and (not policy.get("requiresApproval") or g.approvals)
                    )
                    ann = policy.get("annotations", {})
                    _require(
                        isinstance(ann, dict)
                        and all(
                            isinstance(v, str)
                            if k == "title"
                            else k in mcp._HINTS and type(v) is bool
                            for k, v in ann.items()
                        )
                    )
            else:
                _access(g, s.access)
                _require(
                    s.version in ("0.3", "1.0")
                    and isinstance(s.selection, (list, tuple))
                    and all(
                        isinstance(v, str)
                        and v.strip()
                        and not g.provider("skills").has(s.namespace + "__" + v)
                        for v in s.selection
                    )
                    and len(set(s.selection)) == len(s.selection)
                )
                for skill in s.selection:
                    selector = s.namespace + "__" + skill
                    _require(selector not in selectors)
                    selectors.add(selector)
            rows.append(s)
    return g, servers, agents


def plan_federation(options: dict, federation: dict, review: dict) -> dict:
    """Return private review evidence without discovery, switch or credential reads."""
    g, servers, agents = _prepare(options, federation, planning=True)
    recorder = FederationInventory(**review)
    recorder._begin(g, servers + agents)
    return recorder.plan()


async def create_federated_gateway(options: dict, federation: dict) -> AgentGateway:
    """Return a new gateway after validating all declarations and completing discovery."""
    g, servers, agents = _prepare(options, federation)
    sources = servers + agents
    recorder = federation.get("inventory")
    if recorder is not None:
        _require(isinstance(recorder, FederationInventory))
        recorder._begin(g, sources)
    status = "failed"
    try:
        if not await can_start(sources):
            status = "disabled"
            return g
        results = await asyncio.gather(
            *(mcp.discover(s) for s in servers),
            *(a2a.discover(s) for s in agents),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result
        # gather preserves input order. An A2A result must never register as an MCP tool.
        server_results = results[: len(servers)]
        for server, tools in zip(servers, server_results, strict=True):

            def setup(api, items=tools):
                for item in items:
                    item.register(api)

            g.use(GatewayPlugin("federation:" + server.namespace, setup))
        if agents:
            a2a.install(g, agents, results[len(servers) :])
        status = "ready"
        return g
    finally:
        if recorder:
            recorder._finish(status)
