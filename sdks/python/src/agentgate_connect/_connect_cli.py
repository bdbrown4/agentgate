"""Standalone gateway entry point."""

import argparse
import sys
from ipaddress import ip_address
from pathlib import Path
from typing import NoReturn

from ._standalone import ConnectError, Standalone, positive


class PrivateArgumentParser(argparse.ArgumentParser):
    """Let the caller report a safe stage instead of echoing credentials or paths."""

    def error(self, message: str) -> NoReturn:
        raise ValueError()


def server_for(app, host, port, *, announce=True):
    import uvicorn

    address = f"[{host}]" if ":" in host else host

    class Server(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            if announce and self.started:
                print(f"AgentGate Connect listening on {address}:{port}", flush=True)

        async def shutdown(self, sockets=None):
            # Lifespan shutdown comes after Uvicorn waits for HTTP streams.
            # End idle notifications now so active tools get the grace period.
            app.mcp.close_all()
            await super().shutdown(sockets=sockets)

    return Server(
        uvicorn.Config(
            app,
            host=host,
            port=port,
            access_log=False,
            proxy_headers=False,
            timeout_graceful_shutdown=5,
            lifespan="on",
            log_level="critical",
            ws="none",
        )
    )


async def serve(app, host, port):
    server = server_for(app, host, port)
    await server.serve()
    return 0 if server.started else 1


async def run(args):
    parser = PrivateArgumentParser(prog="agentgate-doctor-py connect", allow_abbrev=False)
    parser.add_argument("config", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--host", default="127.0.0.1")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--validate", action="store_true", help="Check local files without credentials or upstreams"
    )
    mode.add_argument(
        "--check",
        action="store_true",
        help="Load credentials and check discovery without business calls",
    )
    if "--help" in args or "-h" in args:
        parser.print_help()
        return 0
    stage = "Check the configuration filename, options, listen address and port."
    try:
        flags = parser.parse_args(args)
        if "%" in flags.host:
            raise ValueError()
        host = str(ip_address(flags.host))
        if flags.port is not None:
            positive(flags.port, 65535)
        stage = "Check the configuration fields and selected contracts."
        plan = Standalone(flags.config, flags.validate)
        port = plan.port if flags.port is None else flags.port
        if flags.validate:
            print("Connect configuration valid. Credentials and upstreams were not checked.")
            return 0
        stage = "Discovery failed. Check the service addresses, credentials and selected contracts."
        app = await plan.gateway(host=host, port=port)
        if flags.check:
            await app.aclose()
            print("Connect discovery passed. No business tools or API operations called.")
            return 0
        stage = "Cannot listen on the configured address and port."
        return await serve(app, host, port)
    except ConnectError as exc:
        print(f"agentgate connect: {exc}", file=sys.stderr)
    except (Exception, SystemExit):
        print(f"agentgate connect: {stage}", file=sys.stderr)
    return 1
