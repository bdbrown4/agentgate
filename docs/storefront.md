# Public menus and reviewed forms

These helpers are optional, dependency-free and safe to import in a renderer.
The host selects the public fields and computes prices, inventory, variants
and pickup eligibility. AgentGate never queries the store.

## Render the menu and its product pages

Use a single snapshot for the visible page, its Markdown version and the
[Schema.org menu](https://schema.org/Menu). The
[working fixture](../sdks/typescript/test/fixtures/storefront.ts) renders all three without
JavaScript. The [tests](../sdks/typescript/test/catalog-markup.test.ts) compare the menu
and product page and cover both an empty menu and an unavailable snapshot.

Try the [sample shop](https://bdbrown4.github.io/agentgate/demo/) and
compare its [Markdown catalog](https://bdbrown4.github.io/agentgate/demo/catalog.md)
with the initial HTML. Run [Doctor with `--storefront`](doctor.md#check-a-storefront-before-javascript-runs)
to check the same signals on your own pages. The
[renderer](../demo/showcase/shop-page.ts) uses the same product data for
the cards, offers and Markdown.

```ts
import {
  catalogMenuJsonLd, catalogProductJsonLd, serializeJsonLd,
  type CatalogProduct,
} from '@bdbrown4/agentgate/catalog-markup';

const shop = {
  name: 'Demo Bread', type: 'Bakery', url: 'https://bread.example/shop/',
  city: 'Mentor, Ohio', currency: 'USD',
};
const loaf: CatalogProduct = {
  name: 'Oat loaf', sku: 'oat', url: 'oat', price: '7.25', inventory: 4,
  properties: [
    { name: 'Slicing', value: 'Sliced or unsliced' },
    { name: 'Pickup policy', value: 'Order by noon two days before pickup.' },
  ],
  pickups: [{
    method: 'Counter', date: '2027-01-08', time: '2 to 4 PM',
    timeZone: 'America/New_York', publicLocation: 'Mentor',
  }],
};
const menu = catalogMenuJsonLd(shop, [loaf], 'Daily menu');
const product = catalogProductJsonLd(shop, loaf);
const menuScript = '<script type="application/ld+json">' +
  serializeJsonLd(menu) + '</script>';
// Use serializeJsonLd(product) on the individual product page.
```

The menu lists each product as both a MenuItem and a Product with an Offer.
Use separate products with distinct URLs and SKUs when variants have
different prices or availability. Name additional options in `properties`.
Only publish approved locations via `publicLocation`. Omit private addresses,
order details and private URLs. `serializeJsonLd` escapes less-than signs for
an inline JSON-LD script. It serializes whatever object you supply, so call it
on the public projection. Use the renderer's normal escaping for visible text.

- Use decimal major units for prices and a three-letter uppercase currency
  code. The helpers throw `TypeError` for malformed amounts, negative or
  fractional inventory and invalid HTTP(S) URLs. Resolve data problems
  before publishing. Relative product URLs use the shop URL as their base.
- Supply an empty array for a known empty menu. Pass `undefined` during
  an outage to publish only the business. Show an unavailable message in
  visible content and offer a retry.
- Zero inventory means sold out. The helper omits stale pickup windows.
  For positive inventory, `pickups: []` keeps the stock count but leaves
  availability unspecified. Use this when pickup is required but no window
  can be promised. Omit `pickups` if the product has no such constraint.
  Recheck the price, inventory and pickup date before accepting an order.

By default, each offer includes its exact stock count. If the store uses a
placeholder quantity or keeps counts private, set `hideInventoryLevel` on
that product. Both helpers omit `offers.inventoryLevel` and still validate
`inventory` and use it to determine availability and pickup eligibility.

```ts
const publicLoaf = { ...loaf, hideInventoryLevel: true };
const publicMenu = catalogMenuJsonLd(shop, [publicLoaf]);
const publicProduct = catalogProductJsonLd(shop, publicLoaf);
```

If you annotate input types explicitly, use `CatalogProduct<boolean>` for a
mixture of visible and hidden counts. Check `offers.inventoryLevel` before
reading its value. The default `CatalogProduct` keeps the count required
on the returned offer for existing callers.

Apply the same policy to the visible page, Markdown and tool responses.
The option only controls the generated JSON-LD.

## Load browser tools

For a static page, use `<script defer src="/webmcp.js"></script>`.
The gateway embeds public tool names, titles, descriptions, input schemas
and `readOnlyHint` from the anonymous manifest. Structured mode can include
the output schema. The default mode returns the MCP result envelope.
The script prefers `window.toolManager` and falls back to registration on
`document.modelContext` or `navigator.modelContext`. Check the
[browser results](compatibility.md#webmcp-browser-results) for the metadata
each tested browser actually exposes.

For an app with client navigation, use the loader once when entering an
eligible page. It inserts the script itself. The example adds a local tool
that reads the current basket, and returns a cleanup function for the page.

```ts
import { loadWebMcp } from '@bdbrown4/agentgate/webmcp';

function mountShop(readCart: () => object) {
  const controller = new AbortController();
  void loadWebMcp({
    signal: controller.signal,
    allow: ['search_products', 'quote_cart'],
    async extend({ register }) {
      await register({
        name: 'get_cart', description: 'Read the basket in this tab.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      }, readCart);
    },
  }).catch(error => console.warn('Browser tools unavailable', error));
  return () => controller.abort();
}
```

Set `src` for a gateway under a base path. The loader requires a same-origin
script and skips the request in unsupported browsers. Omit `allow` to include
all anonymous tools. In `extend`, `has(name)` checks the filtered list and
`call(name, args, signal)` invokes an allowed remote tool. The gateway still
checks authorization on every request.

The script accepts JSON and server-sent events, matches the JSON-RPC ID,
and stops at the reply. It limits each response to 16 MiB including progress
events. By default each call uses same-origin credentials and returns the
full MCP result. For public tools that always return a structured object,
set `webMcp: { credentials: 'omit', result: 'structured' }` in
`createAgentGateway`. This mode throws on tool failure or missing
`structuredContent`. Neither mode retries a call.

## Annotate an existing form

[Declarative WebMCP](https://developer.chrome.com/docs/ai/webmcp) lets a
compatible browser fill named fields ahead of a shopper's review. The helper
returns plain attribute maps. Spread them onto the actual form and controls.

```tsx
import { webMcpForm } from '@bdbrown4/agentgate/forms';

function LoafForm({ available, tools }: { available: number, tools: string[] }) {
  const { form, field } = webMcpForm({
    name: 'add_oat_loaf', description: 'Fill the basket form for review.',
    enabled: available > 0, reservedNames: tools,
  });
  return <form {...form} action="/basket/oat" method="post">
    <label>Quantity
      <input type="number" required min={1} max={available} step={1}
        {...field('quantity', { title: 'Quantity', description: 'Number of loaves.' })} />
    </label>
    <label>
      <input type="checkbox" {...field('sliced', {
        title: 'Sliced', description: 'Ask us to slice the bread.',
      })} /> Sliced
    </label>
    <button type="submit" disabled={available < 1}>Add to basket</button>
  </form>;
}
```

Supply all names already used by other forms and imperative tools on the
page. Use a unique tool name of 1–128 letters, digits, periods, underscores
or hyphens. A disabled or conflicting form keeps ordinary input names and
receives no WebMCP attributes. Rerender with `enabled: false` when hiding a
form. Unmount it when leaving the product. No script is injected and the
helper never calls `registerTool` or emits `toolautosubmit`.

Keep a visible submit button. Validate the actual submitted fields on the
server, including quantity, product identity, availability and whether the
requested option exists. Keep payment authorization separate. To opt out,
set `enabled: false` or replace the field spreads with the original `name`
attributes and remove the form spread.

### Browser verification

Chrome 159.0.8154.60 with experimental WebMCP enabled executed the native
`document.modelContext` API against the [local fixture](../sdks/typescript/test/fixtures/storefront.ts).
The form received quantity 2 and the checked slicing option. A manual edit
to 3 followed by a click produced one local POST. The tool disappeared after
navigation. Disabled and conflicting forms exposed no tools. The ordinary
form also worked with JavaScript disabled. Chrome included the descriptions
and number bounds in its schema and omitted the optional field titles.
The Node tests check the generated markup separately from this browser run.
