# Production reference

A production-shaped AgentGate deployment assembled from dependency-free
pieces, with the reasoning behind each choice. Everything here is an example,
not part of the published package; it imports AgentGate through its public
entry points only.

| File | What it shows |
| --- | --- |
| `idp.ts` | Verifying human identity: OIDC ID tokens (RS256/ES256) against a JWKS with a key cache, issuer/audience/expiry checks and clock skew. |
| `metrics.ts` | Operations: counters and latency histograms rendered in Prometheus text format. |
| `audit-sink.ts` | A durable audit trail: events are appended to disk first, delivered in batches, and the checkpoint only advances after the collector acknowledges them (at-least-once, ids for dedup). The queue is consumed as a stream - each record is read and parsed once in bounded chunks - so a large backlog drains in linear time while appends keep flowing. |
| `catalog.ts` | The upstream service the gateway fronts - a plain HTTP catalog, kept intentionally dumb so gateway latency can be separated from backend time. |
| `gateway.ts` | The assembly: OIDC-verified humans for approvals, per-tenant assistant API keys, one shared `StateStore`, human approvals on writes, durable audit delivery and metrics. |
| `test-idp.ts` | A local OIDC provider for tests and the demo (a stand-in - the verifier is standard OIDC, so point it at your real provider). |

## Layout

- Humans (approvers) authenticate with an OIDC bearer token; the `sub`,
  `name` and `tenant` claims become the `Approver`.
- Each tenant gets assistant credentials with explicit scopes. Assistant keys
  are secrets: they never appear in logs or audit events.
- One `StateStore` (SQLite here, Redis/PostgreSQL in larger setups) is shared
  by every gateway instance: approvals, A2A tasks and rate-limit windows are
  all coordinated through it. Two instances over the same store behave as one.
- Reads (`catalog_search`) run directly. Writes (`create_quote`) require a
  human approval; the approval is single-use and bound to the exact
  arguments and the requesting principal.
- Audit events go to the sink, which owns delivery. If the collector is down
  the backlog grows on disk and drains later instead of losing events.
- Metrics cover requests (by status), tool-call denials, approval outcomes
  and request latency.

## Running it

```sh
node --experimental-strip-types examples/production/benchmark.ts 300
```

The benchmark starts the catalog and one gateway and prints p50/p95/p99 for
the upstream call, an MCP tool call through the gateway, and a write that
pends an approval. On the reference machine (Windows 11, Node 22, SQLite
state) that is roughly:

```
upstream   p50    0.63 ms   p95    1.24 ms   p99    2.62 ms
gateway    p50   11.04 ms   p95   23.42 ms   p99   37.74 ms
approval   p50   10.98 ms   p95   13.43 ms   p99   31.50 ms
gateway overhead over upstream (p50): 10.41 ms
```

Most of the overhead is SQLite round-trips for the shared rate-limit counter
and approval bookkeeping - the price of multi-instance correctness. With a
Redis store the per-request cost drops further.

## Tests

The [production reference test](../../sdks/typescript/test/production-reference.test.ts) exercises the application end to end.

- A valid signed token succeeds. A tampered token, an expired token or a wrong audience fails.
- A reviewer signs in through OIDC on instance B to approve a request from instance A. The retry on A consumes the decision once.
- An approval belonging to another tenant returns the same HTTP 404 as a missing approval.
- Two instances share a rate limit. The fourth call receives HTTP 429.
- Audit events survive a collector outage and drain in order.
- The test checks the metrics, Prometheus output and latency budget against the upstream service.
