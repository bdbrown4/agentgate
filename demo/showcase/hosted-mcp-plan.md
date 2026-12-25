# Hosted MCP catalog

See the [remote catalog guide](../hosted/README.md) for the connection URL,
sample calls, local setup, deployment and rollback.

The [catalog service](../hosted/service.ts) and [browser shop](README.md)
use the same [product fixtures](catalog.ts). The public service exposes only
three read-only lookups. Simulated orders change inventory in the shop alone.

The [Vercel adapter](../hosted/vercel.ts) serves stateless requests on Hobby
with a $0 paid spend limit. Clients can move between workers without session
affinity. The browser shop works even when the public service is offline.

The [local tests](../../sdks/typescript/test/hosted-catalog.test.ts) cover the service.
The [deployment check](../hosted/verify.ts) runs Doctor and exercises the
three lookups with both v1 and v2 MCP clients.
