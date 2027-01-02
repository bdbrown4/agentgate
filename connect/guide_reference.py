"""Resolve SDK names from the comparison tables using each host's own tools.

The TypeScript check covers the row keys. These checks expand the shorthand
described in "Read the names". Framework adapters are outside the SDKs.
"""

import re
import subprocess
from pathlib import Path

from guide_options import COLUMNS

Rows = list[tuple[str, bool]]


def reference_check(markdown: str, language: str) -> str:
    """Build a name check for the SDK column, skipping the npm entry point table."""
    rows: Rows = []
    payments = False
    for line in markdown.splitlines():
        if not line.startswith("| `") or line.startswith("| `@"):
            continue
        cells = [cell.strip().strip("`") for cell in line[1:-1].split("|")]
        if len(cells) != 5:
            raise ValueError(f"Expected five SDK names in {line}")
        # The last three tables share the payments module in Python, Go and Rust.
        if cells[0] == "moneyFormat":
            payments = True
        name = cells[COLUMNS[language]].removesuffix("()")
        if not re.fullmatch(r"[\w*][\w. :+<>]*", name):
            raise ValueError(f"Unexpected {language} reference for {cells[0]}: {name}")
        rows.append((name, payments))
    if not payments:
        raise ValueError("Missing SDK comparison tables")
    checks = {"python": _python, "csharp": _csharp, "go": _go, "rust": _rust}
    return checks[language](rows)


def _python(rows: Rows) -> str:
    lines = [
        "import inspect",
        "import agentgate_connect as sdk",
        "import agentgate_connect.doctor",
        "import agentgate_connect.payments",
        "import agentgate_connect.testing",
        "import agentgate_connect.transactions",
    ]
    for name, payments in rows:
        if name in {
            "ASGI mount",
            "ASGI application",
            "ASGI send",
            "Starlette Request",
            "JSONResponse",
            "PlainTextResponse",
            "ValueError",
        }:
            continue
        if name == "parse_input option":
            lines.append(
                "assert 'parse_input' in inspect.signature(sdk.AgentGateway.tool).parameters"
            )
            continue
        name = (
            name.removesuffix(" keyword arguments")
            .removesuffix(" constructor")
            .removesuffix(" class methods")
        )
        if name.startswith("g."):
            name = "AgentGateway." + name[2:]
        lines.append(("sdk.payments." if payments else "sdk.") + name)
    return "\n".join(lines)


def _csharp(rows: Rows) -> str:
    lines = [
        "using AgentGate.Connect;",
        "using AgentGate.Connect.Payments;",
        "using Testing = AgentGate.Connect.Testing;",
    ]
    for name, _ in rows:
        if name in {
            "HttpRequest",
            "HttpResponse",
            "HttpResponse.WriteAsync",
            "HttpResponse.WriteAsJsonAsync",
        }:
            continue
        if name == "Money + Money":
            lines.append("Func<Money, Money, Money> add = (a, b) => a + b;")
            continue
        name = (
            name.removesuffix(" constructor")
            .removesuffix(" static methods")
            .replace("Registry<T>", "Registry<object>")
        )
        if name.startswith("g."):
            name = "AgentGateway." + name[2:]
        lines.append(f"_ = nameof({name});")
    return "\n".join(lines)


def _go(rows: Rows) -> str:
    symbols = set()
    for name, payments in rows:
        if name.startswith(("http.", "*http.", "json.", "io.")):
            continue
        name = name.removeprefix("error from ").removesuffix(" and peers")
        if name == "g.Agent.Card":
            symbols.update(["gateway.Gateway.Agent", "gateway.AgentServer.Card"])
        elif name.startswith("g."):
            symbols.add("gateway.Gateway." + name[2:])
        else:
            symbols.add(("payments." if payments else "") + name)
    return "\n".join(sorted(symbols))


def check_go_symbols(module: Path, symbols: str) -> None:
    # go doc resolves fields, types and functions without invoking any of them.
    for symbol in symbols.splitlines():
        if not re.fullmatch(r"[a-z]+(?:\.[A-Z]\w*){1,2}", symbol):
            raise ValueError(f"Expected an exported Go symbol, got {symbol}")
        subprocess.run(
            ["go", "doc", "-short", "-c", "./" + symbol],
            cwd=module,
            stdout=subprocess.DEVNULL,
            check=True,
            timeout=30,
        )


def _rust(rows: Rows) -> str:
    lines = ["#![deny(rustdoc::broken_intra_doc_links)]"]
    gateway = {
        "approval",
        "auth",
        "federation",
        "governance",
        "openapi",
        "schema",
        "ucp",
    }
    for name, payments in rows:
        if name.startswith("axum::") or name in {"IntoResponse", "String"}:
            continue
        name = name.removesuffix(" Display")
        if name.startswith("g."):
            name = "AgentGateway::" + name[2:]
        elif payments:
            name = "payments::" + name
        elif name.partition("::")[0] in gateway:
            name = "gateway::" + name
        lines.append(f"//! - [agentgate_connect::{name}]")
    return "\n".join(lines)
