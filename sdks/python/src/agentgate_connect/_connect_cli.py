"""Standalone gateway entry point."""

import argparse
from ipaddress import ip_address
from pathlib import Path
import sys

from ._standalone import Standalone, positive


async def serve(app, host, port):
    import uvicorn
    address = f"[{host}]" if ":" in host else host

    class Server(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            if self.started:
                print(f"AgentGate Connect listening on {address}:{port}", flush=True)

    server = Server(uvicorn.Config(app, host=host, port=port, access_log=False, proxy_headers=False,
                                   lifespan="off", log_level="critical", ws="none"))
    await server.serve()
    return 0 if server.started else 1


async def run(args):
    parser = argparse.ArgumentParser(prog="agentgate-doctor-py connect", allow_abbrev=False)
    parser.add_argument("config", type=Path)
    parser.add_argument("--port", type=int)
    parser.add_argument("--host", default="127.0.0.1")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--validate", action="store_true", help="Check local files without credentials or upstreams")
    mode.add_argument("--check", action="store_true", help="Load credentials and check discovery without business calls")
    if "--help" in args or "-h" in args:
        parser.print_help()
        return 0
    try:
        # Keep operator-provided text out of the console, even for parser errors.
        parser.error = lambda _: (_ for _ in ()).throw(ValueError())
        flags = parser.parse_args(args)
        if "%" in flags.host:
            raise ValueError()
        host = str(ip_address(flags.host))
        plan = Standalone(flags.config, flags.validate)
        port = plan.port if flags.port is None else positive(flags.port, 65535)
        if flags.validate:
            print("Connect configuration valid. Credentials and upstreams were not checked.")
            return 0
        app = await plan.gateway(host=host, port=port)
        if flags.check:
            print("Connect discovery passed. No business tools or API operations called.")
            return 0
        return await serve(app, host, port)
    except (Exception, SystemExit):
        print("agentgate connect: check configuration, selected contracts, service credentials, addresses and listen port.",
              file=sys.stderr)
        return 1
