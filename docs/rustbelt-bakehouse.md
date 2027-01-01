# How Rustbelt Bakehouse quoted two sliced loaves for $20

[Rustbelt Bakehouse](https://rustbeltbakehouse.com/) sells bread for scheduled
pickup in Mentor, Ohio. An assistant asked the bakery to price two Original
Sourdough Batards, both sliced. On December 16, 2026, the store quoted
**$20.00** for pickup on Friday, January 8, 2027, from 3:30 to 6:30 p.m.
Eastern. The assistant stopped there. The bakery created no order, reserved
no bread and took no payment.

The original quote ran on AgentGate 2.5.1. This walkthrough covers the
bakery’s integration with **AgentGate for TypeScript 4.4.0**. Use a
current product and pickup date if you request a fresh quote.

How do you know a price check won’t reserve bread? And what happens if
a shopper opens the same review in two tabs? Rustbelt tests the first
question with two loaves. It starts the second test with 40, so running
out of bread cannot hide a duplicate checkout.

## Follow the quote from the homepage

1. Follow the homepage’s `rel="ai-catalog"` link to the
   [AI catalog](https://rustbeltbakehouse.com/.well-known/ai-catalog.json).
   The MCP entry points to a [connection card](https://rustbeltbakehouse.com/mcp/server-card).
2. Select the Streamable HTTP remote in `remotes[]`. Connect an MCP client
   to `https://rustbeltbakehouse.com/mcp` and list the tools. No login is
   needed. The [shopper guide](https://rustbeltbakehouse.com/agents) describes
   the same tools in plain language.
3. Call `search_products` with `{"query":"Original Sourdough Batard"}`. Take
   the matching product’s `id` and check `available` and `slicable`.
4. Call `get_pickup_options` with `{}`. Choose a date from `house` and use
   the returned `timeZone` to display the pickup window. Check any date
   restriction on the chosen product before quoting.
5. Call `quote_cart` with that ID and date. Stop after the quote.

Here are the MCP `tools/call` parameters from the example, with the product
ID replaced by a placeholder. The client sends quantities and preferences.
Only the store supplies prices.

```json
{
  "name": "quote_cart",
  "arguments": {
    "items": [
      { "id": "<id from search_products>", "quantity": 2, "sliced": true }
    ],
    "deliveryOption": "pickup",
    "pickupDate": "2027-01-08"
  }
}
```

The client read these fields from `result.structuredContent.quote`. The
example omits the item details and other fields for brevity.

```json
{
  "subtotalCents": 2000,
  "discountCents": 0,
  "totalCents": 2000,
  "currency": "USD",
  "groups": [
    {
      "pickupDate": "2027-01-08",
      "pickupTime": "3:30PM - 6:30PM",
      "totalCents": 2000
    }
  ]
}
```

Two loaves at 1,000 cents each came to 2,000 cents. A basket can span
several pickup dates, so the assistant needs to show every group in the
quote. A general pickup window alone cannot establish that a particular
product is available that day.

## Can a shopper find the bread?

Rustbelt’s first search found 17 products for “sourdough” and none for
“sourdough bread.” The server accepted both requests. The old matcher
looked for the phrase in a title or category. A product called
“Original Sourdough Batard” never used the word “bread.”

The bakery now shares one matcher across its shop, Markdown and agent
routes. It looks for a direct match first, then checks each requested
term against the title and the bakery’s vocabulary. A baguette counts
as bread. It stays out of the narrower search for a loaf. Doctor scores
the results. The bakery decides which products belong in each answer.

| Query | Original results | Shared search |
| --- | ---: | ---: |
| sourdough | 17 | 17 |
| sourdough bread | 0 | 7 |
| batard | 6 | 6 |
| sourdough loaf | 0 | 6 |
| bread | 1 | 16 |

The comparison uses a December 2026 snapshot of 37 public menu entries
and 70 hand-written searches. **41 of 70** passed before the change.
Of the 50 searches with expected products, 27 came back empty and two
missed some products. **70 of 70** passed afterward, including the same
20 negative controls. For example, “6 dinner rolls” finds two options
while “7 dinner rolls” stays empty. These checks measure coverage of
this fixture. They cannot tell us how often customers run these searches.

### Replay both results offline

Download the [original results](../examples/search-quality/rustbelt-before.json)
and the [shared search results](../examples/search-quality/rustbelt-after.json)
to the same directory. The two files use identical queries, expected
products and synthetic IDs. Only the returned IDs change. Run these
commands from that directory with [Doctor](search-quality.md) installed.

```sh
agentgate doctor --search-quality rustbelt-before.json
agentgate doctor --search-quality rustbelt-after.json
```

The first exits with code 1 and reports 29 failed cases. The second
exits with code 0. All five SDKs can [score these files](search-quality.md#reproduce-a-miss-in-one-minute)
without contacting Rustbelt. The storefront also runs nine searches
through MCP, WebMCP, A2A, UCP, Markdown and the browser grid in an
isolated test. It compares the result order and checks for writes.

## What the integration took

Rustbelt chose which operations to offer, wrote the schemas and connected
each handler to the store. Installing the SDK does not scan the repository
or automatically turn application routes into tools.

| Part of the app | What Rustbelt implemented | What AgentGate provides |
|---|---|---|
| `src/lib/agents/store.ts` | Firestore reads, stock and slicing checks, discounts, pickup groups and USD totals | Calls the registered handler after input validation |
| `src/lib/agents/gateway.ts` | Nine named tools with explicit access policies, order instructions and an A2A pickup skill | `createAgentGateway`, MCP tool listing and dispatch, A2A message handling |
| `src/lib/agents/handler.ts` and `src/app/mcp/route.ts` | Next.js routes, request limits, public URLs and which documents anonymous callers can read | `nextHandlers`, `publicDocumentHandler`, catalog and connection card builders |
| `src/features/agents/StorefrontTools.tsx` | Cart state, pickup selection and the handoff to a private review | `loadWebMcp` registers the public tools and lets React add actions for the current tab |
| `src/lib/orders/reviewPurchase.ts` | Authorization, repricing, the Firestore transaction and Stripe recovery | `transactionClaim` builds a stable key and binds the purchase to the approved terms |

### Connect the business functions

Rustbelt’s local `tool()` helper builds an `McpTool`. It marks the public
access policy, adds read-only hints where appropriate, applies the bakery’s
per-operation limits and returns the handler result as both text and
`structuredContent`. The helper also converts store errors into messages
suitable for shoppers.

These two entries from the bakery’s tool list illustrate the difference
between reading a calendar and checking a basket. The helpers and business
functions in this excerpt belong to the bakery.

```ts
const quoteModeGuidance =
  'Prefer "responseMode": "compact" to show totals and pickup groups. ' +
  'The default "full" includes images and extra product details.';
const tools = [
  tool(
    'get_pickup_options', 'Find pickup times',
    'List available house and market pickup dates and times in Mentor, Ohio.',
    object({}),
    getPickupOptions,
  ),
  tool(
    'quote_cart', 'Price a basket',
    'Validate a basket, discounts and pickup dates. Returns USD cents. No inventory hold or charge. ' + quoteModeGuidance,
    quoteInput,
    async ({ responseMode, ...args }: CartInput & { responseMode?: 'full' | 'compact' }) => {
      await checkExpiredHolds();
      const quote = await quoteCart(args);
      return { quote: selectResponse(quote, responseMode, compactQuote) };
    },
  ),
];
```

The `quoteInput` schema requires 1–50 lines, each with a product ID and an integer
quantity from 1 to 99. The optional `sliced` field must be a boolean.
AgentGate can reject a malformed quantity. Only Rustbelt can tell whether
the bakery slices that loaf or has two left.

The MCP handler periodically checks for expired holds from prior
checkouts. Pricing this basket creates no hold. The `quoteCart` function
reads the products, discounts and pickup calendar from Firestore. It checks the combined
quantity for each product because sliced and unsliced loaves share stock.
The store groups items by pickup date and computes the price in cents.
Its A2A handler also calls `quoteCart` when it receives a structured basket.

For a shorter answer, pass `responseMode: "compact"` to `quote_cart`.
The SDK’s [`selectResponse` helper](efficiency.md) applies Rustbelt’s
`compactQuote` only when requested. Each line appears once in
`quote.groups[].items[]` with its ID, title, quantity, slicing choice and
`unitPriceCents`. The pickup windows, discounts and totals stay intact.
Omit the option for the original full quote. The pricing function runs once
in either mode.

Rustbelt shares `quoteModeGuidance` between the tool description and MCP
server instructions. Clients can discover the option as soon as they connect.
[Doctor checks for that guidance](doctor.md#compact-response-guidance) using
the same handshake and tool list.

AgentGate also supports [automatic field omission](efficiency.md#automatic-compact-responses).
Rustbelt retains its manual formatter because it groups basket lines by
pickup window and converts a dollar price into integer cents.

### Mount the gateway and publish discovery links

Rustbelt puts its tool array in `mcp.tools`, enables
`access.requireExplicitPolicy` and supplies the ordering steps in
`mcp.instructions`. The bakery uses [federation](federation.md) with
empty upstream lists. All nine tools run locally. Only server-side
configuration can add an external service.

This excerpt combines initialization and routing to show the SDK calls.
Rustbelt’s `gatewayOptions` takes a callback so handlers can refer to the
same gateway after initialization. The app shares that gateway across
requests on each worker.

```ts
import {
  buildAiCatalog, buildMcpConnectionCard, nextHandlers, type AgentGateway, type GatewayOptions,
} from '@bdbrown4/agentgate';
import { createFederatedGateway } from '@bdbrown4/agentgate/federation';

// Supplied by the bakery's server module.
declare function gatewayOptions(getGateway: () => Promise<AgentGateway>): GatewayOptions;

const pending: Promise<AgentGateway> = createFederatedGateway(
  gatewayOptions(() => pending),
  { mcp: [], a2a: [] },
);
const gateway = await pending;
const handlers = nextHandlers(gateway);
const catalog = buildAiCatalog(gateway);
const card = buildMcpConnectionCard(gateway);
```

The Next.js route delegates to the bakery’s `serveAgentRequest` wrapper.
It checks request size and rate limits before forwarding a tool request to
`handlers.POST`. Rustbelt also adds its own guide and WebMCP links to the
catalog. Its homepage advertises the catalog in HTML and HTTP headers.
The [Markdown menu](https://rustbeltbakehouse.com/index.md) puts the MCP
address near the start for text readers.

### Keep the browser cart in the browser

Rustbelt uses [`loadWebMcp`](storefront.md#load-browser-tools) to load
the same `/webmcp.js` file that the AI catalog advertises. The loader
skips the download when the browser lacks a registration API. In a
supported browser the script registers the nine public tools and calls
`/mcp` with cookies omitted.
Rustbelt sets `webMcp: { credentials: 'omit', result: 'structured' }` so
browser callers receive the same structured data over JSON or a streamed
reply. React adds five actions tied to the shopper’s current tab.

| Browser action | Effect |
|---|---|
| `get_cart` | Read the visible basket |
| `set_cart_line` | Set the quantity and slicing preference |
| `remove_cart_line` | Remove a variant |
| `select_pickup` | Select a pickup option for the basket |
| `review_checkout` | Request a private review link and open it for the shopper |

With assisted checkout enabled, that makes 14 registered tools on shopping
pages. Rustbelt checks that the nine server tools keep the same
[output schemas](validation.md#structured-tool-results) in WebMCP and the
[public tool card](https://rustbeltbakehouse.com/.well-known/mcp-server-card.json).
The eight read-only server tools and `get_cart` carry `readOnlyHint: true`.
On browsers using `window.toolManager`, the bridge translates that hint to
`effectHint: 'none'`. It leaves the effect unspecified for `prepare_checkout`
and the four browser actions that can change state. The bakery still
enforces permissions and checkout rules on the server.

On an available product, the HTML form also declares
`add_current_product`. The shopper confirms quantity and slicing by
pressing **Add to Cart**. A test that watches only JavaScript registration
will miss that form. Leaving the shopping pages removes the registered tools.

## How the bakery tests the quote

Rustbelt uses [one read-only contract](contract-testing.md) with its Next.js
app, a Firestore emulator and a browser. The test sends the same basket to
MCP `quote_cart`, the registered WebMCP tool in Chrome and an A2A 1.0 data
message. Each adapter extracts the fields that matter to the shopper.

| Fixture | Expected result on each route |
| --- | --- |
| Two loaves available | Two sliced loaves, $20.00 USD, the same pickup date and window |
| One loaf available | The bakery’s availability error for this basket. A transport error fails the test. |

An independent observer checks stock, product revision, holds, proposals,
checkout records, orders and attempts to contact the payment provider.
A $20 response accompanied by a new stock hold fails the test. Request
counters can still advance. The runner can detect only effects the observer
covers, so automated tests use isolated data and block live payments.

## One review, two checkout paths

`prepare_checkout` creates a private review link. It usually lasts 30
minutes, or 10 near a pickup cutoff. Use the returned `expiresAt`. The
deadline applies to the review. At this stage the bakery has reserved
no inventory and the shopper has approved no payment. Keep the entire
link out of logs.

The shopper can continue to hosted Stripe Checkout or choose **Use this
basket in regular checkout**. Opening an external link leaves the browser
cart unchanged. The browser tool `review_checkout` can link the review to
the current cart after confirming that the basket still matches.

1. **Identify the purchase.** Both paths use the same review ID after the
   handoff. Rustbelt verifies permission and recalculates the approved
   terms. Separately requested reviews stay independent even when their
   totals and products match.
2. **Choose one path.** Rustbelt uses [`transactionClaim`](transactions.md)
   inside its own Firestore transaction for the `open-checkout` effect.
   The winning path contacts Stripe outside the database transaction.
   If the reply is lost, the other path stays blocked. The original
   attempt can resume with its original Stripe idempotency key while
   the review is valid.
3. **Open checkout.** The bakery rechecks the basket and commits the
   stock reservation and checkout record together before giving the
   shopper a payment URL or confirmation secret. A successful
   `open-checkout` claim means the shopper can proceed to payment.
4. **Confirm payment.** Rustbelt verifies the Stripe outcome before
   marking a purchase paid. `get_order_status` reads committed state.
   A paid result includes an order number for each pickup group.
   An uncertain result requires reconciliation with the original attempt.

### What the recovery test proves

In the 40-loaf fixture, two tabs race to start checkout for the same
two loaves. The test requires **one provider object and one stock hold**.
Other cases drop the provider reply on each route, restart the app and
retry. Duplicate signed notifications and a status lookup must agree on
the order. A confirmed wallet cancellation or expired hosted session must
restore the two loaves exactly once without creating an order.

These tests use an offline Stripe fixture. They exercise the bakery’s
coordination and recovery code. Each adopter still needs to verify the
provider’s retry and lookup behavior and enroll every writer in the same
[transaction contract](transactions.md#storage-and-rollout).

## What the bakery can measure

[Doctor](doctor.md) checks machine-readable discovery, text-only
discoverability and MCP connection readiness. On a website it can list
tools without calling any of them. Run it against your own deployment.

```sh
npx @bdbrown4/agentgate doctor https://shop.example/ --front-door
```

Rustbelt sends [MCP operation counts](mcp-analytics.md) to its own
monitoring system. A monitor can list nine tools without requesting a
price. A successful `tools/call` could be a search or a quote. The
counter omits tool names, arguments and session IDs, so a quote-specific
total would require a separate application event. Keep known probes and
test traffic separate. An unmarked call alone cannot identify who sent
it or how they discovered the bakery.

[Choose an SDK](https://bdbrown4.github.io/agentgate/docs/languages/) or
[try the same two-loaf quote locally](https://bdbrown4.github.io/agentgate/docs/languages/#try-the-same-quote).
