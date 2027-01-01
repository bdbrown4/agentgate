"""Run Doctor natively in Python using asyncio. No JavaScript runtime or remote proxy."""

from __future__ import annotations

import asyncio
import re
from .registry import is_registry_name
from .search_quality import assess_search_quality as assess_search_quality
from dataclasses import dataclass
from pathlib import Path

import httpx

from ._http_pool import tls_context
from ._protocol import TOOL, DoctorReport, case_plan, inspect_mcp
from ._site import inspect_site
from ._transport import Http, absolute, launch, origin


@dataclass(frozen=True)
class Doctor:
    timeout_ms: int = 5000
    expect_tools: tuple[str, ...] = ()
    front_door: bool = False
    domain_root: bool = False
    storefront: bool = False
    disable: tuple[str, ...] = ()
    registry: str | None = None
    origin: str | None = None
    allow_cross_origin: bool = False
    max_redirects: int = 3
    max_response_bytes: int = 524288
    max_duration_ms: int = 30000

    def __post_init__(self):
        if (
            type(self.timeout_ms) is not int
            or not 1 <= self.timeout_ms <= 120000
            or type(self.max_redirects) is not int
            or not 0 <= self.max_redirects <= 10
            or type(self.max_response_bytes) is not int
            or not 1 <= self.max_response_bytes <= 16 << 20
            or type(self.max_duration_ms) is not int
            or not 1 <= self.max_duration_ms <= 600000
            or type(self.allow_cross_origin) is not bool
            or any(not TOOL.fullmatch(name) for name in self.expect_tools)
            or set(self.disable) - {"mcp", "a2a", "aiCatalog", "guides", "llmsTxt", "ucp"}
            or ("mcp" in self.disable and (self.expect_tools or self.registry))
            or (self.registry is not None and not is_registry_name(self.registry))
        ):
            raise ValueError("Invalid Doctor settings")
        if self.origin is not None:
            parsed = httpx.URL(absolute("", self.origin))
            if parsed.path != "/":
                raise ValueError("Origin must not include a path")
            object.__setattr__(self, "origin", str(parsed).rstrip("/"))

    async def check(self, url: str, *, headers: dict[str, str] | None = None) -> DoctorReport:
        """Inspect a site you operate. No tools are executed, including on authenticated checks."""
        url = absolute("", url)
        auth: dict[str, str] = {}
        for key, value in (headers or {}).items():
            name = key.lower()
            if (
                name not in ("authorization", "x-api-key")
                or name in auth
                or not value.strip()
                or re.search(r"[\x00-\x1f\x7f]", value)
            ):
                raise ValueError("Use one Authorization or X-API-Key value per header")
            auth[name] = value
        target = httpx.URL(url)
        if auth and target.scheme != "https" and target.host not in ("127.0.0.1", "::1"):
            raise ValueError("Credentials require HTTPS or a literal loopback address")
        report = DoctorReport(
            "http",
            url=url if url != origin(url).rstrip("/") else url + "/",
            origin=origin(url).rstrip("/"),
        )
        http = None
        try:
            async with asyncio.timeout(self.max_duration_ms / 1000):
                async with httpx.AsyncClient(
                    trust_env=False, timeout=self.timeout_ms / 1000, verify=await tls_context()
                ) as client:
                    http = Http(client, url, self.timeout_ms / 1000, auth)
                    http.max_bytes = self.max_response_bytes
                    http.max_redirects = self.max_redirects
                    http.cross_origin = self.allow_cross_origin
                    await inspect_site(report, http, self)
        except Exception:
            report.incomplete = True
            report.add(
                "doctor.transport", False, "Could not complete bounded same-origin inspection"
            )
        if self.domain_root and not any(c.id == "domain-root.mcp" for c in report.checks):
            report.add("domain-root.mcp", "skip")
            report.add("domain-root.alias", "skip")
        if self.registry and not any(c.id == "registry.mcp" for c in report.checks):
            report.add("registry.mcp", "skip")
        report.add("doctor.never-calls-tools", True, "No business tools called")
        if http is not None and http.origin_violation:
            report.add("network.origin-bound", False, "Redirect left the allowed origin")
        if not report.assessments:
            from ._assessments import assess

            assess(report, "incomplete" if report.incomplete else "no-endpoint")
        return report.finish()

    async def check_stdio(
        self,
        command: list[str],
        *,
        env_names: tuple[str, ...] = (),
        legacy: bool = False,
        cases: Path | None = None,
        allow_tools: tuple[str, ...] = (),
    ) -> DoctorReport:
        """Launch a trusted command directly. Only a local case plan with an exact allowlist permits calls."""
        if (
            self.front_door
            or self.domain_root
            or self.storefront
            or self.disable
            or self.registry
            or self.origin
            or self.allow_cross_origin
        ):
            raise ValueError("Website options are incompatible with stdio")
        plan = case_plan(cases, allow_tools)
        report = DoctorReport("stdio")
        channel = None
        try:
            async with asyncio.timeout(max(30, self.timeout_ms / 500)):
                channel = await launch(command, env_names, self.timeout_ms / 1000)
                await inspect_mcp(report, channel, self.expect_tools, legacy, plan)
        except (OSError, TimeoutError, NotImplementedError):
            report.incomplete = True
            report.add("doctor.transport", False, "Could not complete local inspection")
        finally:
            if channel:
                report.tool_calls = channel.calls
                await channel.close()
        return report.finish()
