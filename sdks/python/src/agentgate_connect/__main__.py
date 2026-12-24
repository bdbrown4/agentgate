"""Console entry point for the native Python Doctor."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import sys

from .doctor import Doctor


def main():
    parser = argparse.ArgumentParser(prog="agentgate-doctor-py", allow_abbrev=False)
    parser.add_argument("url", nargs="?")
    for flag in ("front-door", "storefront", "domain-root", "stdio", "legacy", "json"):
        parser.add_argument("--" + flag, action="store_true")
    parser.add_argument("--timeout", type=int, default=5000)
    parser.add_argument("--expect-tools", default="")
    parser.add_argument("--disable", default="")
    parser.add_argument("--origin")
    parser.add_argument("--registry")
    parser.add_argument("--env", action="append", default=[])
    parser.add_argument("--bearer-env")
    parser.add_argument("--cases", type=Path)
    parser.add_argument("--allow-tools", default="")
    argv = sys.argv[1:]
    split = argv.index("--") if "--" in argv else len(argv)
    seen = set()
    for token in argv[:split]:
        flag, separator, value = token.partition("=")
        if not token or (flag.startswith("--") and separator and not value):
            parser.error("Doctor options cannot be empty")
        if flag.startswith("--") and flag != "--env":
            if flag in seen:
                parser.error("Only --env may be repeated")
            seen.add(flag)
    args, rest = parser.parse_known_args(argv[:split])
    if rest or split == len(argv) - 1:
        parser.error("Unknown Doctor option")
    command = argv[split+1:]
    try:
        doctor = Doctor(timeout_ms=args.timeout, front_door=args.front_door, storefront=args.storefront,
                        domain_root=args.domain_root, registry=args.registry, origin=args.origin,
                        expect_tools=tuple(args.expect_tools.split(",")) if args.expect_tools else (),
                        disable=tuple(args.disable.split(",")) if args.disable else ())
        if args.stdio and command and not args.url and not args.bearer_env:
            report = asyncio.run(doctor.check_stdio(command, env_names=tuple(args.env), legacy=args.legacy,
                                 cases=args.cases, allow_tools=tuple(args.allow_tools.split(",")) if args.allow_tools else ()))
        elif args.url and not (args.stdio or command or args.cases or args.allow_tools or args.env or args.legacy):
            headers = {}
            if args.bearer_env is not None:
                token = os.environ[args.bearer_env]
                if not token.strip():
                    raise ValueError()
                headers["Authorization"] = "Bearer " + token
            report = asyncio.run(doctor.check(args.url, headers=headers))
        else:
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        parser.error("Invalid Doctor options, environment, URL or case plan")
    if args.json:
        print(json.dumps(report.to_dict(), ensure_ascii=True))
    else:
        for c in report.checks:
            print(c.status, c.id, c.observed)
        print(f"{len(report.listed)} tools listed, {report.tool_calls} calls")
    return report.exit_code


if __name__ == "__main__":
    sys.exit(main())
