"""Private stdin-only consumer for SDK contract tests. No HTTP listener."""
import asyncio
import json
import os
import sys
import traceback

from agentgate_connect import MemoryStore, SQLiteStore, RedisStore, PostgresStore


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
