"""Run with python examples/bakery.py [--source] [port]."""

import argparse
import json
from typing import Annotated

from pydantic import BaseModel, Field

from agentgate_connect import Connect

service = Connect("bakery", token_env="AGENTGATE_BAKERY_TOKEN")


class Quote(BaseModel):
    totalCents: int
    currency: str
    sliced: bool


@service.tool(public=True, read_only=True, reject_unknown_arguments=True)
def quote_cart(quantity: Annotated[int, Field(ge=1, le=12)], sliced: bool) -> Quote:
    """Quote sourdough loaves without reserving stock or taking payment."""
    return Quote(totalCents=1000 * quantity, currency="USD", sliced=sliced)


@service.tool(scopes=["inventory:read"], read_only=True)
def check_inventory() -> dict[str, int]:
    """Report the bakery's sample stock."""
    return {"available": 12}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", action="store_true")
    parser.add_argument("port", type=int, default=8001, nargs="?")
    args = parser.parse_args()
    if args.source:
        print(json.dumps(service.source(args.port), indent=2))
    else:
        import uvicorn
        uvicorn.run(service.asgi(), host="127.0.0.1", port=args.port, log_level="warning")
