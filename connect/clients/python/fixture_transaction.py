"""Exercise both public APIs with a disposable provider and store."""
import asyncio
from dataclasses import replace

from agentgate_connect.transactions import TransactionIntent, TransactionJournal, TransactionError, TransactionResolution
from agentgate_connect.testing import run_transaction_contract, TransactionContractFailure


async def run(store, c):
    journal = TransactionJournal(store)
    scenario, fault = c.get("scenario"), c.get("fault")
    counters = {"dispatches": 0, "lookups": 0}
    seen = None
    args = c["intent"]
    intent = TransactionIntent(args["merchant"], args["purchaseId"], args["effect"], args["subject"], args["termsHash"])

    async def invoke(route, step):
        target = replace(intent, terms_hash="b" * 64) if step == "altered" else intent

        def permit():
            return c.get("allow", True) and (step != "denied" or fault == "bypass")

        async def provider(context):
            nonlocal seen
            seen = {"key": context.key, "route": context.route}
            if step == "recover":
                counters["lookups"] += 1
            else:
                counters["dispatches"] += 2 if fault == "extra" else 1
                await asyncio.sleep(0.003)
                if scenario == "recovery" or c.get("outcome") == "lost":
                    raise RuntimeError("private provider failure")
            status = c.get("outcome", scenario if scenario in ("failed", "cancelled") else "succeeded")
            return TransactionResolution(status, "receipt" if status == "succeeded" else "")

        try:
            if step == "recover":
                row = await journal.recover(target, permit, provider)
            elif step == "inspect":
                row = await journal.inspect(target, permit)
            else:
                row = await journal.execute(target, route, permit, provider)
            if not scenario:
                return row
            if fault == "transport" and step == "retry":
                raise RuntimeError("private socket error")
            if fault == "pending" and step == "execute":
                return {"status": "running"}
            return {"status": row["status"], "reference": row["reference"]}
        except TransactionError as error:
            return {"status": error.code}

    def restart():
        nonlocal journal
        if fault == "restart":
            raise RuntimeError("private startup error")
        journal = TransactionJournal(store)

    if not scenario:
        return {"result": await invoke(c["route"], c["action"]), **counters, "seen": seen}
    try:
        return await run_transaction_contract(
            routes=c["routes"], scenario=scenario, before=c["before"], after=c["after"], reference=c["reference"],
            uncertain=c.get("uncertain"), observe=lambda: counters, invoke=invoke, restart=restart)
    except TransactionContractFailure as error:
        return str(error)
