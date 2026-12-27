"""Private stdin-only consumer for SDK contract tests. No HTTP listener."""
import asyncio
import json
import os
import sys
import traceback
import fixture_cancel
import fixture_host
import fixture_lifecycle
import fixture_schema
import fixture_mpp
import fixture_ap2
import fixture_acp
import fixture_payments
import fixture_money
import fixture_ucp
import fixture_federation
import fixture_governance
import fixture_routing
import fixture_plugin
import fixture_openapi
import fixture_guides
import fixture_traffic
import fixture_links
import fixture_markup
import fixture_tasks
import fixture_oauth
import fixture_auth
import fixture_rate
import fixture_approval
import fixture_contract
import fixture_transaction
import fixture_policy

from agentgate_connect import MemoryStore, SQLiteStore, RedisStore, PostgresStore


from agentgate_connect import (Principal, OperationJournal, OperationTransitionError, OperationOwnershipError,
                               OperationConflictError, hash_arguments, stable_stringify, migrate_operations)


def identity(name):
    return Principal(name, name, ("operations:admin",) if name == "admin" else ()) if name else None


async def journal(store, c):
    j = OperationJournal(store)
    who, ident = identity(c.get("caller")), c.get("id")
    try:
        match c["action"]:
            case "begin":
                return await j.begin(c["tool"], c["args"], who, id=ident, upstream_idempotent=c.get("safe", False))
            case "get" | "status" | "cancel":
                return await getattr(j, c["action"])(ident, who)
            case "start": return await j.start(ident)
            case "fenceLegacyId": return await j.fence_legacy_id(ident)
            case "markUnknown": return await j.mark_unknown(ident, c.get("detail"))
            case "fail" | "succeed": return await getattr(j, c["action"])(ident, c.get("detail"))
            case "retry": return await j.retry(ident, caller=who, force=c.get("force", False))
            case "reconcile":
                o = c["outcome"]
                return await j.reconcile(ident, o["status"], result_ref=o.get("resultRef"), note=o.get("note"))
            case "stable": return dict(encoded=stable_stringify(c["args"]), hash=hash_arguments(c["args"]))
            case "migrate": return await migrate_operations(store, c["to"], apply=c.get("apply", False))
            case _: raise ValueError("Unknown journal action")
    except (OperationConflictError, OperationTransitionError, OperationOwnershipError) as exc:
        return {"error": type(exc).__name__}


class Consumer:
    def __init__(self):
        self.store = None
        self.close = None

    async def stop(self):
        if self.close:
            await self.close()
        self.close = self.store = None

    async def open(self, kind, namespace):
        await self.stop()
        if kind == "memory":
            self.store = MemoryStore()
        elif kind == "sqlite":
            self.store = SQLiteStore(os.environ["AGENTGATE_TEST_SQLITE"], table=namespace)
            self.close = self.store.close
        elif kind == "redis":
            import redis.asyncio as redis
            client = redis.from_url(os.environ["AGENTGATE_TEST_REDIS_URL"])
            self.close = client.aclose
            self.store = RedisStore(client, prefix=namespace + ":")
        elif kind == "postgres":
            import asyncpg
            pool = await asyncpg.create_pool(os.environ["AGENTGATE_TEST_POSTGRES_URL"], min_size=1, max_size=4)
            self.close = pool.close
            self.store = PostgresStore(pool, table=namespace)
        else:
            raise ValueError("Unknown backend")
        return self.store.take_is_atomic

    async def command(self, call):
        op, key, value = call["op"], call.get("key", ""), call.get("value")
        ttl = call["ttlMs"] / 1000 if "ttlMs" in call else None
        match op:
            case "journal": return await journal(self.store, call)
            case "transaction": return await fixture_transaction.run(self.store, call)
            case "contract": return await fixture_contract.run(call)
            case "policy": return fixture_policy.run(call)
            case "approval": return await fixture_approval.run(self.store, call)
            case "rate": return await fixture_rate.run(self.store,call)
            case "auth": return await fixture_auth.run(call)
            case "oauth": return await fixture_oauth.run(self.store,call)
            case "tasks": return await fixture_tasks.run(self.store,call)
            case "markup": return fixture_markup.run(call)
            case "links": return await fixture_links.run(call)
            case "traffic": return await fixture_traffic.run(call)
            case "guides": return fixture_guides.run(self.store,call)
            case "openapi": return await fixture_openapi.run(self.store,call)
            case "plugin": return await fixture_plugin.run(call)
            case "routing": return await fixture_routing.run(call)
            case "governance": return fixture_governance.run(self.store,call)
            case "federation": return await fixture_federation.run(self.store,call)
            case "ucp": return await fixture_ucp.run(call)
            case "money": return await fixture_money.run(self.store,call)
            case "payments": return await fixture_payments.run(self.store,call)
            case "acp": return await fixture_acp.run(self.store,call)
            case "ap2": return await fixture_ap2.run(self.store,call)
            case "mpp": return await fixture_mpp.run(self.store,call)
            case "schema": return fixture_schema.run(call)
            case "lifecycle": return await fixture_lifecycle.run(call)
            case "host": return await fixture_host.run(call)
            case "cancel": return await fixture_cancel.run(self.store, call)
            case "open":
                return await self.open(call["store"], call["namespace"])
            case "race":
                return await asyncio.gather(*(self.command(call["request"]) for _ in range(call["count"])))
            case "get" | "delete" | "take":
                return await getattr(self.store, op)(key)
            case "set" | "add":
                return await getattr(self.store, op)(key, value, ttl)
            case "compare":
                return await self.store.compare_and_set(key, call["expected"], value, ttl)
            case "incr":
                return await self.store.incr(key, ttl)
            case "list":
                return await self.store.list(key)
            case "clear":
                return await self.store.clear()
            case _:
                raise ValueError("Unknown command")


async def main():
    consumer = Consumer()
    try:
        for line in sys.stdin:
            try:
                response = {"result": await consumer.command(json.loads(line))}
                print(json.dumps(response, allow_nan=False, separators=(",", ":")), flush=True)
            except Exception as error:
                traceback.print_exc(file=sys.stderr)
                print(json.dumps({"error": type(error).__name__}), flush=True)
    finally:
        await consumer.stop()


if __name__ == "__main__":
    asyncio.run(main())
