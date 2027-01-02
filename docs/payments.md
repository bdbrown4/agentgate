# Payments (experimental, opt-in)

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

This page uses TypeScript. For Python, .NET, Go and Rust start with the
[sandbox retry](native-payments.md), [checkout and signed consent](native-checkout.md)
or [paid HTTP and MCP resources](native-mpp.md). Each example uses the
language's own gateway or payment engine and runs against a simulated method.

## Upgrade an existing integration

Follow the [4.4.1 and 1.4.1 rollout steps](migration.md#typescript-441-and-connect-141)
when upgrading a shared store. AP2 users must allow time for legacy
release markers to expire.

[Stop all older writers](migration.md#upgrading-shared-journals) before switching a shared journal or payment store. Use a store with atomic create and compare-and-set for checkout mutations and MPP delivery. Require the exact approved item
IDs and quantities in the signed checkout. For paid resources, let outstanding
challenges expire before rolling out changes to account, request body, query,
payment header or asset network binding. This includes challenges priced in a
network-specific asset. Reconcile accepted payments first. A receipt or
delivery still in doubt belongs in manual recovery until you have evidence.

With `mountMpp`, setting `auth: true` requires an authenticated principal for HTTP and MCP, even on an otherwise public gateway. The default requires sign-in when an identity source is present. Use `auth: false` only for intentionally anonymous access. A payment credential alone proves no account identity.

## Evaluate a protocol

The table below lists the revisions and subsets AgentGate implements. Test each provider
against your checkout requirements and keep a human approval path. See the
[protocol adoption policy](protocol-adoption.md#commerce-and-payments) for
the Experimental classification and the [support policy](support.md) for
upgrade commitments. The payment integrations remain a separate import
in the AgentGate package and follow its release version.

AgentGate can front payment protocols, but it never custodies funds. It
orchestrates: policy, authenticated approval, budget reservation, the
operation journal and receipts. Payment capability is **absent unless
configured** - a free gateway registers no payment routes, initializes no
provider and advertises nothing.

Import from the subpath so the core stays untouched:

```ts
import { mountPayments, catalogPrice } from '@bdbrown4/agentgate/payments';
```

## Capability matrix

| Protocol | Version | AgentGate role | Transport | Methods | Evidence | Limitations |
|---|---|---|---|---|---|---|
| Shared engine | 2.0.0 | orchestration, policy, approval, journal, budget, receipts | HTTP + MCP | host adapters | `sdks/typescript/test/payments*.test.ts` | no custody, no settlement |
| AP2 | AgentGate flat profile based on v0.2 | Verify checkout and payment presentations and issue receipts | library (host calls) | ES256 / EdDSA / RS256 via `node:crypto` | `sdks/typescript/test/payments-ap2.test.ts` | [Flat delegation lists](native-checkout.md#require-ap2-consent) only. No nested `delegate_payload` or concatenated chains. |
| ACP | 2026-04-17 | merchant checkout session lifecycle | HTTP | host payment handler | `sdks/typescript/test/payments-acp.test.ts` | dated snapshot; extensions beyond the pinned OpenAPI are unsupported |
| MPP | draft-httpauth-payment-01 / draft-payment-transport-mcp-00 | paid HTTP resource + paid MCP tool | HTTP + MCP | host `MppMethod` adapters | `sdks/typescript/test/payments-mpp.test.ts` | one-time `charge` only; no subscriptions, sessions, streaming or wallets |

All sandbox providers are **simulated** and label themselves so. A local
receipt is never settlement.

## When to use which

- **AP2** - you need signed user authority (mandates) checked before money moves.
- **ACP** - you are the merchant serving a checkout session to an agent consumer.
- **MPP** - you are selling one-time access to a resource or tool.
- They compose: ACP completion can require AP2; MPP works alone.

## What each party owns

- **Merchant**: prices, inventory, payment handler, order, fulfillment.
- **Trusted user surface**: the human decision (approval page / mandate).
- **Agent**: proposes; never approves its own spending.
- **Payment provider**: verifies and settles; returns authoritative evidence.
- **AgentGate**: binds the decision to the exact terms, journals it, reserves
  the budget, dispatches once, records the receipt.

## Keeping payments off

Do not pass `payments` to `createAgentGateway` and do not call
`mountPayments` / `mountAcp` / `mountMpp`. Nothing else is required: no
credentials, no endpoints, no tools.

## Run a quote in memory

This local example grants only `payments:quote`. It uses the sandbox and
creates no external account. Give the caller a temporary test key. A
quote for one widget should return 1,299 USD cents. Attempting to pay
with that key should return HTTP 403.

```ts
import { createAgentGateway, MemoryStore, OperationJournal } from '@bdbrown4/agentgate';
import {
  catalogPrice, money, moneyFormat, mountPayments, PaymentsEngine,
  SandboxMethod, type PaymentReceipt,
} from '@bdbrown4/agentgate/payments';

export function quoteShop(testKey: string) {
  const store = new MemoryStore();
  const gateway = createAgentGateway({
    site: { name: 'Shop', url: 'https://shop.example' },
    state: store,
    auth: { required: true, keys: [{ key: testKey, scopes: ['payments:quote'] }] },
  });
  const receipts = new Map<string, PaymentReceipt>();
  const sandbox = new SandboxMethod();
  const engine = new PaymentsEngine({
    store,
    journal: new OperationJournal({ store }),
    host: {
      methods: [sandbox],
      receipts: {
        async save(receipt) { receipts.set(receipt.operationId, receipt); },
        async get(id) { return receipts.get(id); },
      },
    },
  });
  const widget = money(1299, moneyFormat('USD', 2));
  mountPayments(gateway, { engine, merchant: 'Shop', price: catalogPrice({ widget }, 'widget') });
  return { gateway, sandbox, receipts };
}

const testKey = crypto.randomUUID();
const { gateway } = quoteShop(testKey);
const request = new Request('https://shop.example/payments/quote?item=widget&quantity=1', {
  headers: { authorization: 'Bearer ' + testKey },
});
const response = await gateway.handle(request);
if (!response.ok) throw new Error('Quote failed');
const quote = await response.json();
console.log(quote.total.minor); // 1299
```

The request goes directly to `gateway.handle`. No server or network
connection is needed. Store real receipts durably, configure an appropriate
budget and approval policy, and replace simulated methods before accepting
live payments. A spending limit below the item price will block a purchase.

## Serve the same paid resource through HTTP and MCP

The HTTP adapter returns a `Response`. The MCP handler returns a data
object. Both use the same merchant function. This standalone example
uses a fresh sandbox method and challenge secret for each process.

```ts
import { createAgentGateway, MemoryStore } from '@bdbrown4/agentgate';
import {
  money, moneyFormat, mountMpp, Mpp, SandboxMppMethod,
} from '@bdbrown4/agentgate/payments';

const store = new MemoryStore();
export const gateway = createAgentGateway({
  site: { name: 'Forecast', url: 'https://weather.example' },
  state: store,
});
const mpp = new Mpp({
  store, realm: 'weather.example', challengeKey: crypto.randomUUID(),
  methods: [new SandboxMppMethod(crypto.randomUUID())], defaultMethod: 'sandbox',
});

const forecast = () => ({ forecast: 'sunny' });
mountMpp(gateway, {
  mpp, store, path: '/paid/forecast', price: money(1, moneyFormat('USD', 2)),
  deliver: () => Response.json(forecast()),
  mcpTool: {
    name: 'forecast',
    inputSchema: { type: 'object', additionalProperties: false },
    deliver: forecast,
  },
});
```

Use the [sandbox demo](../demo/payments.ts) to issue the credential and
retry the challenge. For account-bound content, configure the gateway's
identity source and set `auth: true` on the paid resource.

## Demo

```bash
node --experimental-strip-types demo/payments.ts            # all flows
node --experimental-strip-types demo/payments.ts checkout   # one flow
```

## Failure runbook

| Symptom | Meaning | Action |
|---|---|---|
| `needs-approval` (202) | a human decision is pending | after approval, resubmit the same operation with its original terms and key |
| `needs-reconcile` (409) | a worker may still be active, the claim changed, or provider evidence is incomplete | check the operation, then use `POST /payments/reconcile` with its original ID to resolve uncertainty |
| `paid` or `already-paid` (200) | first or replayed receipt | [check the receipt status](native-payments.md#decide-what-to-do-after-each-response) before fulfillment. An authorization can still require capture. |
| `failed` (502, `definitive: true`) | this attempt is terminal | correct the method and obtain fresh authorization for a new operation and key |
| Lost reply or unclassified gateway error | the provider may have processed the request | keep the original key, check the journal and reconcile before retrying |
| conflict on the same key | terms changed | new operation, fresh approval |
| MPP `in_progress` (402, Retry-After) | a concurrent use is delivering | check the outcome before paying again |
| MPP `verification_failed` | bad, changed or reused evidence | obtain a fresh challenge |

MPP `402` bodies are RFC 9457 problem details with the official codes
(`payment-required`, `invalid-challenge`, `verification-failed`,
`malformed-credential`, `method-unsupported`, `payment-expired`) under
`https://paymentauth.org/problems/`, plus the fresh `challenge`. Retryable
failures always come back as `402` with a new challenge - never a bare error.

### MPP fulfillment guarantees

What the gateway itself guarantees, per accepted payment:

- One payment acceptance per challenge: the used-key claim is taken before the
  payment method runs, and acceptance is stored once (first writer wins).
- One fulfillment at a time: a compare-and-set claim, renewed by a heartbeat
  that lives exactly as long as the request - through the handler, the
  response body and the durable outcome write - and is stopped on every exit
  path, including a throwing `onDeliveryFailure`.
- A lease marker (`mpp:claim:<id>`) is the authoritative ownership record. A
  renewal is a conditional write on that marker alone, so it can never block
  its own completion, and a takeover is a compare-and-set against the exact
  marker value the retry observed: any intervening renewal changes that value,
  so a delayed read can only delay a takeover, never authorize one. A retry
  that loses the transition serves `in_progress` and starts no second
  delivery.
- A failed delivery keeps the claim token of the attempt that failed: a retry
  may recover promptly only while the marker still holds that token (or is
  gone). A marker held by a newer owner counts as a live lease until it
  expires, so a stale retry that read the failure can never displace a
  successor - not even transiently - and legacy failures without an owner
  token take the conservative path.
- A completion is refused, not written, when the claim was legitimately taken
  over; a late worker serves the owner's recorded outcome instead of its own
  content. A completed outcome never returns to pending.
- A bounded completion: a persistently failing store is retried only until a
  deadline, then the outcome stays pending and the caller gets
  `in_progress` with the original receipt - never a request to pay again.
- Durable recovery: an interrupted outcome write is rebuilt from the stored
  receipt, and a retry with the same credential resumes under the same
  challenge.
- A payment whose delivery failed and whose failure state cannot be
  determined is parked as `refund-review` (a human decides), with the receipt
  preserved and no internal exception text published.

These guarantees hold on every `StateStore` backend (memory, SQLite, Redis,
PostgreSQL): they rest only on single-key compare-and-set (or add-if-absent),
which the store contract already provides. A takeover is only honored after
the lease has genuinely expired; a failed transition or a storage error fails
closed - the retry gets `in_progress` and no delivery starts.

What still depends on the merchant: AgentGate cannot promise exactly-once
external side effects across a process crash between the effect and its
record, or after a genuine lease loss (a worker that stalls past its lease
while its delivery is still running). `ctx.fulfillmentId` (stable across
retries, recoveries and restarts) is the idempotency key downstream
fulfillment must use. That guarantee is merchant-side, not unconditional.

## Privacy and retention

Receipts and journal entries hold operation references, the payee, totals
and a support reference. Keep bearer tokens, card data, mandates and raw
processor responses out of these records. Do not apply a blanket expiry
policy to the payment namespace. Uncertain attempts need their original
terms for reconciliation. After durable success, the engine can expire
those terms after 24 hours. A failed cleanup can leave them in place for
longer. Receipts, journal entries and AP2 consent markers have separate
lifecycles. Protect those records from eviction and accidental reuse.

The [checkout test](../sdks/typescript/test/payments-acp.test.ts) completes
a sandbox order and checks that the payment token is absent from the
completion response, a later session read and every stored value. Use the
same check when adding a payment adapter.

## Spend budget semantics

`SpendBudget` keeps a shared money cap in minor units. What it guarantees,
precisely:

- **Window boundaries.** Limits are fixed epochs of `windowSeconds` (default
  one day) anchored at the Unix epoch: window `n` starts at `n * windowSeconds`.
  There is no cumulative counter to roll over - the window total is derived
  from the live reservation records, so a record stops counting when its own
  lifetime ends: a held reservation counts until its TTL (default 15 minutes),
  a settled one until the end of the window it was settled in, a released one
  never. At a boundary the previous window's settled records expire and the
  total drops back; a hold that straddles the boundary keeps counting until it
  is resolved or expires.
- **Scope.** One cap per currency per store: every principal sharing a store
  shares the cap (`principalId` is recorded for reconciliation, not subtracted
  from the total). `perOperation` caps one reservation's amount.
- **Currency.** Limits are per currency and must carry the same decimals as
  the amounts. When any limit is configured, an amount in an unlisted currency
  is refused (`No budget is configured for ...`) unless the host sets
  `allowUnconfiguredCurrencies: true` - otherwise an unlisted currency would
  have no cap at all.
- **Amount mismatches.** A reservation id always means the same hold: reusing
  it with a different amount, currency or operation id is refused. `settle`,
  `release` and `reconcile` are exactly-once compare-and-set transitions on a
  store with `compareAndSet` (MemoryStore and the SQLite, PostgreSQL and Redis
  adapters): a settled hold can never be released, and two workers can never
  both settle one hold.
- **Upgrade behavior.** Nothing needs migrating: there is no counter, and old
  records are read as they are. Spend that was never recorded (a deployment
  without a budget, or operations from before it was enabled) cannot be
  reconstructed and is not invented - the first window after an upgrade
  starts from what the store actually holds. Settled records written by
  earlier versions kept the hold's TTL, so after an upgrade they stop
  counting when that TTL ends; records settled by this version stay for the
  whole window.

## Token validation and redemption (ACP)

Complete with `payment_data.handler_id` and `payment_data.instrument.credential.token`.
Legacy clients may send `payment_data.token` alone. When a request includes
an instrument, its credential must be complete. If both tokens are present,
they must agree. A malformed or conflicting credential fails before dispatch.

Preserve item IDs, quantities and duplicate lines when pricing. The merchant’s `totals(lines, selections)` receives the validated fulfillment selections. See [a completion body and the pricing contract](native-checkout.md#let-the-buyer-finish-or-walk-away).

An AP2 merchant configures `trustedMerchantKeys` for the signed checkout, `trustedCheckoutKeys` for the checkout mandate issuer and `trustedPaymentKeys` for the payment mandate issuer. Refuse a payment unless the signature, exact basket, amount and current revision all match. The [flat AP2 profile](native-checkout.md#require-ap2-consent) documents delegation limits.

A merchant host can split credential handling into two calls.

- `validateToken({ handlerId, token, principalId, amount, session })` is
  **side-effect free**. It runs before consent, budget and policy checks, so a
  bad token is refused early with `invalid_payment_token` and nothing is
  charged, held or approved.
- `redeemToken(...)` is the **only state change**: it burns the single-use
  token and returns a safe reference. It runs only after the payment is
  authorized - never for a declined payment, a pending approval or a budget
  refusal.

If a payment succeeds but the redemption or the order fails, the session keeps
the paid operation and the redeemed reference; retry `complete` (any
Idempotency-Key for the same checkout revision) to finish the order without a
second capture. A host that omits `validateToken` gets the same ordering, just
without the early token check.
