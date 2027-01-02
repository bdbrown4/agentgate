"""Console entry point for the native Python Doctor."""

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

from ._version import __version__
from .doctor import Doctor


def _run_server(coro):
    try:
        return asyncio.run(coro)
    except KeyboardInterrupt:
        # Uvicorn re-raises the signal after draining active requests.
        return 0


def main() -> int:
    # Load each command only when selected. Some have optional dependencies.
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    args = sys.argv[2:]
    if command in ("--version", "version", "-v"):
        print("agentgate-doctor-py", __version__)
        return 0
    if command in ("init", "check", "serve", "simulate"):
        from . import _starter_cli

        runner = _run_server if command == "serve" else asyncio.run
        return runner(_starter_cli.run(command, args))
    if command == "efficiency":
        from . import _efficiency_cli

        return _efficiency_cli.run(args)
    if command == "registry":
        from . import _registry_cli

        return _registry_cli.run(args)
    if command == "governance":
        from . import _governance_cli

        return _governance_cli.run(args)
    if command == "operations-migrate":
        from . import _migration_cli

        return asyncio.run(_migration_cli.run(args))
    if command == "connect":
        from . import _connect_cli

        return _run_server(_connect_cli.run(args))
    if command == "baseline":
        from . import _baseline_cli

        return asyncio.run(_baseline_cli.run(args))
    return _doctor(args if command == "doctor" else sys.argv[1:])


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agentgate-doctor-py",
        allow_abbrev=False,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""AgentGate Connect commands
  init [dir] [--guided]   Create agentgate.config.json without overwriting an existing file.
  check [dir]             Inspect this starter and its access policies.
  simulate [dir]          Call a public starter on loopback over MCP and A2A.
  serve [dir]             Serve the starter on 127.0.0.1:3000. Accepts --host IP and --port N.
  --portable              Optional on these four commands. Required in the TypeScript CLI to use JSON.
  connect FILE            Serve reviewed MCP, A2A and OpenAPI sources. --validate offline or --check discovery.
  doctor URL              Inspect a website. The doctor prefix is optional. Use --stdio for local MCP.
  --search-quality FILE [--json]   Score recorded search results offline. Makes no calls.
  baseline capture|compare    Capture or compare one caller's tool listing.
  registry export|validate    Prepare local MCP Registry files without submitting.
  governance summary|diff     Inspect private policy reports offline.
  efficiency FILE|-           Measure serialized responses. Add --max-bytes N for CI.
  operations-migrate          Review journal migration. Writes require --apply.
  --version                   Display this package's version.""",
    )
    parser.add_argument("url", nargs="?")
    for flag in (
        "front-door",
        "storefront",
        "domain-root",
        "allow-cross-origin",
        "stdio",
        "legacy",
        "json",
    ):
        parser.add_argument("--" + flag, action="store_true")
    parser.add_argument("--timeout", type=int, default=5000)
    parser.add_argument("--expect-tools", default="")
    parser.add_argument("--disable", default="")
    parser.add_argument("--origin")
    parser.add_argument("--registry")
    parser.add_argument("--env", action="append", default=[])
    parser.add_argument("--bearer-env")
    parser.add_argument("--header", action="append", default=[])
    parser.add_argument("--cases", type=Path)
    parser.add_argument("--allow-tools", default="")
    return parser


def _request_headers(args: argparse.Namespace) -> dict[str, str]:
    headers: dict[str, str] = {}
    if args.bearer_env is not None:
        token = os.environ[args.bearer_env]
        if not token.strip():
            raise ValueError()
        headers["Authorization"] = "Bearer " + token
    for raw in args.header:
        key, separator, value = raw.partition(":")
        key = key.strip().lower()
        if not separator or not value.strip() or any(k.lower() == key for k in headers):
            raise ValueError()
        headers[key] = value.strip()
    return headers


def _doctor(argv: list[str]) -> int:
    parser = _parser()
    if argv[:1] == ["--search-quality"]:
        from .search_quality import run

        return run(argv[1:])
    if not argv:
        parser.print_help(file=sys.stderr)
        return 2
    if argv == ["help"]:
        parser.print_help()
        return 0
    split = argv.index("--") if "--" in argv else len(argv)
    seen = set()
    for token in argv[:split]:
        flag, separator, value = token.partition("=")
        if not token or (flag.startswith("--") and separator and not value):
            parser.error("Doctor options cannot be empty")
        if flag.startswith("--") and flag not in ("--env", "--header"):
            if flag in seen:
                parser.error("Only --env and --header may be repeated")
            seen.add(flag)
    args, rest = parser.parse_known_args(argv[:split])
    if rest or split == len(argv) - 1:
        parser.error("Unknown Doctor option")
    command = argv[split + 1 :]
    try:
        doctor = Doctor(
            timeout_ms=args.timeout,
            front_door=args.front_door,
            storefront=args.storefront,
            domain_root=args.domain_root,
            registry=args.registry,
            origin=args.origin,
            allow_cross_origin=args.allow_cross_origin,
            expect_tools=tuple(args.expect_tools.split(",")) if args.expect_tools else (),
            disable=tuple(args.disable.split(",")) if args.disable else (),
        )
        if args.stdio and command and not args.url and not args.bearer_env and not args.header:
            report = asyncio.run(
                doctor.check_stdio(
                    command,
                    env_names=tuple(args.env),
                    legacy=args.legacy,
                    cases=args.cases,
                    allow_tools=tuple(args.allow_tools.split(",")) if args.allow_tools else (),
                )
            )
        elif args.url and not (
            args.stdio or command or args.cases or args.allow_tools or args.env or args.legacy
        ):
            report = asyncio.run(doctor.check(args.url, headers=_request_headers(args)))
        else:
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        parser.error("Invalid Doctor options, environment, URL or case plan")
    if args.json:
        print(json.dumps(report.to_dict(), ensure_ascii=True))
    else:
        if os.name == "nt" and hasattr(sys.stdout, "reconfigure") and not sys.stdout.isatty():
            sys.stdout.reconfigure(encoding="utf-8", errors="backslashreplace")
        print(report.format())
    return report.exit_code


if __name__ == "__main__":
    sys.exit(main())
