"""Application adapters for the isolated bakery and browser fixture."""
import httpx

from agentgate_connect.testing import ContractFailure, run_read_only_contract


async def run(c):
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{int(c['port'])}", trust_env=False, timeout=10) as client:
        async def exchange(req):
            res = await client.post(req["path"], headers=req["headers"], json=req["body"])
            return {"status": res.status_code, "body": res.json()}

        async def observe():
            return (await client.post("/state", json={})).raise_for_status().json()

        async def browser(name, args):
            return (await client.post("/browser", json={"name": name, "input": args})).raise_for_status().json()

        def project(outcome):
            if outcome.get("toolError", outcome.get("data", {}).get("error")) == "insufficient stock":
                return {"unavailable": True}
            return outcome["data"]["quote"]

        try:
            return await run_read_only_contract(
                tool="quote_cart", input=c["input"], expected=c["expected"], observe=observe,
                exchange=exchange, web_mcp=browser, project=project if c["project"] else None)
        except ContractFailure as error:
            return str(error)
