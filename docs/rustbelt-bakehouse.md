# How Rustbelt Bakehouse quoted two sliced loaves for $20

[Rustbelt Bakehouse](https://rustbeltbakehouse.com/) sells bread for scheduled
pickup in Mentor, Ohio. An assistant asked the bakery to price two Original
Sourdough Batards, both sliced. On December 16, 2026, the store quoted
**$20.00** for pickup on Friday, January 8, 2027, from 3:30 to 6:30 p.m.
Eastern. The assistant stopped there. The bakery created no order, reserved
no bread and took no payment.

Rustbelt returned this quote on AgentGate 2.5.1. The browser section
covers the 2.6 integration. For a current quote, use a product and date
the bakery offers today.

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
   the returned `timeZone` to display the pickup window.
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

## What the integration took

Rustbelt chose which operations to offer, wrote the schemas and connected
each handler to the store. Installing the SDK does not scan the repository
or automatically turn application routes into tools.

| Part of the app | What Rustbelt implemented | What AgentGate provides |
|---|---|---|
| `src/lib/agents/store.ts` | Firestore reads, stock and slicing checks, discounts, pickup groups and USD totals | Calls the registered handler after input validation |
| `src/lib/agents/gateway.ts` | Nine named tools with explicit access policies, order instructions and an A2A pickup skill | `createAgentGateway`, MCP tool listing and dispatch, A2A message handling |
| `src/lib/agents/handler.ts` and `src/app/mcp/route.ts` | Next.js routes, request limits, public URLs and which documents anonymous callers can read | `nextHandlers`, `publicDocumentHandler`, catalog and connection card builders |
| `src/features/agents/StorefrontTools.tsx` | Browser registration, cart state, pickup selection and navigation to a private review | The MCP tool definitions and endpoint that the browser component uses |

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

Rustbelt checks for expired holds, then `quoteCart` reads the products,
discounts and pickup calendar from Firestore. It checks the combined
quantity for each product because sliced and unsliced loaves share stock.
The store groups items by pickup date and computes the price in cents.
Its A2A handler also calls `quoteCart` when it receives a structured basket.

With AgentGate 2.8, `quote_cart` can also accept `responseMode: "compact"`.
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

AgentGate 3 also supports [automatic field omission](efficiency.md#automatic-compact-responses).
Rustbelt retains its manual formatter because it groups basket lines by
pickup window and converts a dollar price into integer cents.

### Mount the gateway and publish discovery links

Rustbelt puts its tool array in `mcp.tools`, enables
`access.requireExplicitPolicy` and supplies the ordering steps in
`mcp.instructions`. The following is a condensed view of the SDK calls.
`gatewayOptions()` is the bakery’s configuration function.

```ts
import {
  buildAiCatalog, buildMcpConnectionCard, createAgentGateway, nextHandlers,
} from '@bdbrown4/agentgate';

const gateway = createAgentGateway(gatewayOptions());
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

In the 2.6 integration, Rustbelt uses [`loadWebMcp`](storefront.md#load-browser-tools)
to load the same `/webmcp.js` file that the AI Catalog advertises. It carries
the nine public tool descriptions and calls `/mcp` with cookies omitted.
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

With assisted checkout enabled, that makes 14 tools on shopping pages.
The product form can also expose `add_current_product` while it is visible.
Leaving the shopping pages cancels outstanding calls and removes the tools.

## Where the shopper takes over

A shopper who wants to proceed can ask for `prepare_checkout`. It creates
a private, time-limited review link. The link alone holds no inventory
and makes no charge. The shopper reviews the basket and approves payment
on Stripe, with Link where available. The assistant never needs card data.

## Verify your own integration

Run [Doctor](doctor.md) against your public URL to check discovery, the
MCP handshake and tool listing. This URL check makes no business tool calls.

```sh
npx @bdbrown4/agentgate doctor https://shop.example/ --front-door
```

Test the basket separately against fixtures you control. Rustbelt’s
storefront test starts with a homepage URL and a seeded product, follows
the catalog and card, then checks the selected product, slicing, pickup
window and total. Its browser tests cover cart changes and private review
using a Firestore emulator. Keep repeated automated runs off the live bakery.

[Return to the setup guide](../README.md#1-install-and-try-a-local-gateway)
