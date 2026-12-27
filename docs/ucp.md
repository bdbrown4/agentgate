# Universal Commerce Protocol

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

**Experimental · Shopping subset · 2026-08-25**

A shopping assistant can use one catalog to search for bread, look up a
variant and compare prices. The merchant still decides whether to offer
cart transfer or checkout. Installing AgentGate alone publishes no UCP routes.

Start with the [UCP overview](https://ucp.dev/2026-08-25/specification/overview/)
and the shopping catalog's [REST](https://ucp.dev/2026-08-25/specification/shopping/catalog/rest/)
and [MCP](https://ucp.dev/2026-08-25/specification/shopping/catalog/mcp/) bindings.
The regular `/mcp` server, its tools, and the [payment adapters](payments.md)
stay independent of this mount.

For Python, .NET, Go and Rust, follow [Native UCP shopping](native-ucp.md) for the equivalent setup, callbacks and verification steps.

## Serve a public catalog

This example implements a one-product shop. In production, use the same
catalog and availability functions that render your storefront. Mount
`shopping.handle` on `/.well-known/ucp` and `/ucp/*` at the site origin.
On other routes, keep your existing router.

```ts
import { createUcpGateway, ucpCatalogPlatform } from '@bdbrown4/agentgate/ucp';

const site = 'https://shop.example';
const shopping = createUcpGateway({
  site,
  platforms: { [site + '/.well-known/ucp']: ucpCatalogPlatform() },
  catalog({ query }) {
    const title = 'Sourdough loaf';
    if (query && !title.toLowerCase().includes(query.toLowerCase())) return [];
    return [{
      id: 'loaf', title, url: site + '/bread', categories: ['Bread'],
      variants: [{
        id: 'loaf-whole', title: 'Unsliced loaf',
        options: [{ name: 'Slicing', label: 'Unsliced' }],
        amount: 1000, currency: 'USD', available: true,
      }],
    }];
  },
});

export const handleShopping = (request: Request) => shopping.handle(request);
```

The profile is public, cacheable for five minutes and available through
GET and HEAD. This example uses the same site as a reference platform
for testing. Its profile satisfies both roles for this catalog.
A caller who sends that public URL can read the public catalog.
**A platform URL proves no identity.** For a separate platform, review
its profile and pin its document under its exact HTTPS
`/.well-known/ucp` URL in `platforms`. Refresh snapshots when the
platform changes. AgentGate never fetches a caller-selected URL.

Each request must match the pinned 2026-08-25 version, transport and
capability. The adapter accepts a single quoted `profile` dictionary
member. It rejects other versions and unrecognized platforms.
The schema host must match the declaration's reverse-domain namespace.
The profile declares compatibility. Authenticate commerce callers separately.
Use HTTPS with a canonical host. Plain HTTP works for loopback development.
Only the public discovery document allows cross-origin browser reads.
Set your own request quota and configure any trusted proxy before dispatch.

## Try a search

Replace the two example domains with the site and its pinned platform.
Generate a fresh Request-Id for each REST call.

```sh
curl -sS https://shop.example/ucp/catalog/search \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json' \
  -H 'UCP-Agent: profile="https://shop.example/.well-known/ucp"' \
  -H 'Request-Id: 59b97014-aef7-4724-a61f-9f03d6117f25' \
  -d '{"query":"sourdough","pagination":{"limit":5}}'
```

| REST POST | MCP tool on `/ucp/mcp` | Inner request |
| --- | --- | --- |
| `/ucp/catalog/search` | `search_catalog` | `{"query":"sourdough"}` |
| `/ucp/catalog/lookup` | `lookup_catalog` | `{"ids":["loaf-whole"]}` |
| `/ucp/catalog/product` | `get_product` | `{"id":"loaf","selected":[{"name":"Slicing","label":"Unsliced"}]}` |

For MCP, send the inner request as `catalog` inside `tools/call`.
After normal MCP negotiation, the arguments for that search are

```json
{
  "meta": { "ucp-agent": { "profile": "https://shop.example/.well-known/ucp" } },
  "catalog": { "query": "sourdough", "pagination": { "limit": 5 } }
}
```

The same response appears in the REST JSON body and MCP
`structuredContent`. Check `ucp.status` and `messages`, including on
HTTP 200. A missing product can be a business error in a successful
transport response. The endpoint accepts one operation per request,
caps bodies at 256 KiB and issues no process-local MCP session IDs.
Send uncompressed UTF-8 `application/json` with unique property names and
at most 48 levels of nesting. The adapter stops reading after 10 seconds.
REST checks the pinned profile before reading. MCP tool calls require a
JSON-RPC request ID. If you also send `UCP-Agent` or `Idempotency-Key`
HTTP headers, their values must agree with the corresponding MCP metadata.
Choose a single transport credential, either Authorization or X-API-Key.

### Keep the upload deadline on Node.js

Pass the original Fetch request to `shopping.handle` when your framework
provides one. For a Node HTTP server, stream the body on the UCP routes.
That lets the gateway check the platform before consuming any REST body
and start its 10-second clock immediately. Mount this function before a
JSON body parser. Use the same HTTPS authority as `site`.

```ts
import type { IncomingMessage, ServerResponse } from 'node:http';
import { toWebRequest, writeWebResponse } from '@bdbrown4/agentgate/node';

async function serveShopping(req: IncomingMessage, res: ServerResponse) {
  const controller = new AbortController();
  const disconnect = () => { if (!res.writableFinished) controller.abort(); };
  res.once('close', disconnect);
  try {
    const request = await toWebRequest(req, { streamBody: true, signal: controller.signal });
    const reply = await shopping.handle(request);
    if (!req.complete) {
      res.setHeader('connection', 'close');
      await request.body?.cancel().catch(() => {});
    }
    await writeWebResponse(reply, res);
  } finally {
    res.off('close', disconnect);
  }
}
```

The streaming option delegates size and time limits to the receiver.
Keep it specific to routes that enforce both. The default Node and Express
gateway adapters buffer up to 1 MiB and wait at most 30 seconds for the
upload. Setting `requestBodyTimeoutMs: 10000` on a buffered adapter limits
that first wait, but a buffered request still delays the platform check.
Set a header deadline on the HTTP server or the reverse proxy too.

### Catalog size and filtering

The small-catalog adapter expects a complete ranked snapshot per query.
It applies category and price filters and paginates in memory. Supply
integer minor units, one currency per product, globally distinct product
and variant IDs, and public HTTPS media links. Search defaults to 10
results and caps pages and batch lookups at 50. A product can have
250 variants and 16 option axes. The host receives the search string
and an abort signal. It should omit unpublished products and private fields.
The projected product JSON has a 4 MiB budget before transport wrapping.
Search can return fewer results with a continuation cursor. Split a lookup
that exceeds this budget. Trim any single product that exceeds it.

## Add merchant operations deliberately

Pass `commerce` only for operations your service can fulfill. The SDK
advertises only configured capability groups. The table lists paths
relative to `/ucp`. MCP uses `meta`, an `id` for existing records and
a `cart` or `checkout` object where a request body is required.

| Capability | Handlers | REST operations |
| --- | --- | --- |
| Cart transfer | `cart.create` | POST `/carts`. Return an editable cart with a same-origin HTTPS `continue_url`. |
| Full cart | `create`, `get`, `update`, `cancel` | Also GET and PUT `/carts/{id}` and POST `/carts/{id}/cancel`. |
| Checkout | `create`, `get`, `update`, `complete`, `cancel` | POST `/checkout-sessions`, GET and PUT `/checkout-sessions/{id}`, POST to its `/complete` or `/cancel` path. |
| Order read | `order.get` | GET `/orders/{id}` after verifying ownership. |

1. **Authenticate and check ownership.** Implement `authorize` for every
   commerce operation, including replays. Verify the platform and caller,
   permission for this operation, and ownership of referenced resources
   such as a cart being converted. Return a stable principal ID or
   `null` to deny. The callback receives headers on `request` and the
   original bytes in `rawBody` for signature verification. The request
   stream has already been read. For MCP bearer credentials also configure
   `mcpAuth` to admit those credentials through the MCP transport.
   Each phase receives its own snapshot. Leave authorization and approval
   inputs unchanged. A change to terms requires fresh approval.
2. **Persist mutations.** Supply a UUID in the REST `Idempotency-Key`
   header or MCP `meta["idempotency-key"]`. Implement `executeOnce`
   with a durable, atomic journal keyed by platform, principal and key.
   Compare the operation, resource and fingerprint on reuse. Reject
   mismatches, replay completed outcomes and reconcile unknown outcomes
   before retrying. Coordinate journal and business writes across workers.
3. **Price and validate on the server.** Resolve authoritative inventory,
   taxes, currency and totals. Inputs support whole units and up to 200
   lines. Return only public UCP records without the `ucp` envelope.
   Treat links, expiry, payment references and order data as sensitive.
4. **Pin payment handlers.** For checkout, pass public `paymentHandlers`
   keyed by provider namespace. Each entry has `id`, `version`, `spec`
   and `schema`. The pinned platform must support the same provider,
   revision and URLs. Only the merchant's handler ID is accepted. With
   no matching handler, submitted and returned instruments are refused.
   Use public descriptors and keep credentials out of nested fields too.
   The host must validate credentials with the provider.
5. **Verify buyer approval.** Checkout requires `approveCompletion`.
   Before completion the SDK loads an owner-scoped, ready checkout and
   checks expiry. Approve only when verified consent binds this buyer,
   payment and current terms. Recheck that same snapshot atomically at
   commit. Keep payment credentials out of logs and response bodies.

See the [merchant callback fixtures](../sdks/typescript/test/ucp-commerce.test.ts)
for request shapes and rejection paths. The test journal runs in memory.
Use durable storage for a live deployment. A fixed quote or review link
alone cannot serve as an editable cart.

## Verify the integration

Run `npx @bdbrown4/agentgate doctor https://shop.example --front-door`
and inspect [front-door.ucp](doctor.md#inspect-a-ucp-business-profile).
Doctor checks discovery without calling a shopping operation. Counters
can record `ucp-profile`, `ucp-search`, `ucp-lookup`, `ucp-product`
and `ucp-mcp` using the existing [traffic API](storefront.md).
These labels omit queries, item IDs and platform URLs.

From the repository, `node --experimental-strip-types scripts/verify-ucp.mjs --fetch`
retrieves a digest-pinned set of official schemas. Run again without
`--fetch` to use the local cache. The check runs against fixtures.
Also test the [REST and MCP contracts](../sdks/typescript/test/ucp.test.ts) with your
own app, approved platform and payment sandbox before enabling writes.

## Limits

This revision implements a shopping subset. The merchant supplies
platform authentication, account linking, validation of any signed payment
mandate, settlement, order storage and event delivery. The adapter does
not enroll merchants in Google, attach AP2 handlers automatically, provide
a wallet or deliver order webhooks. Its experimental status covers the
tested bindings and fixtures. Check [Google's merchant requirements](https://developers.google.com/merchant/ucp/guides/overview/merchant-center)
before planning a Google checkout rollout.
