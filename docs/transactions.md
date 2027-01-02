# One purchase, two checkout paths

A shopper approves $20 for two loaves. The payment provider accepts the request. The browser loses the reply. A second tab retries through a different route. Does the merchant issue a second charge, or find the first receipt?

TypeScript 4.3 and AgentGate Connect 1.3 give all five SDKs a **transaction journal** for the application and a **contract runner** for isolated tests. A journal admits at most one dispatch for a business effect while its shared claim is durable. A runner checks what actually happened to the order and the provider, even if both routes report success.

**The guarantee has a boundary.** All routes must participate. You own the purchase ID, identity checks, approved terms, durable storage, provider idempotency, lookup and fulfillment. A remote payment and a database write can commit independently. A crash can leave a claim with zero effects or a payment waiting for reconciliation. AgentGate never assumes a timeout means it is safe to try another payment.

For a quote that must leave inventory and payment state untouched, start with [read-only contracts](contract-testing.md). For a production example, see [how Rustbelt shares one review between two checkout paths](rustbelt-bakehouse.md#one-review-two-checkout-paths). The bakery uses the claim builder in its existing database transaction.

## Decide which requests are the same

1. Issue a unique purchase ID on the server for the shopper's approved intent. Carry it through the explicit handoff between channels. Two independent purchases of identical baskets need **different IDs**. A request ID, cart hash, protocol session or payment token cannot identify the purchase on its own.
2. Authenticate the caller and resolve the authorized subject, merchant and purchase from trusted state. Check current permission, approval and expiry even for a replay. A new protocol cannot borrow someone else's proof.
3. Freeze the terms. Include currency, minor units, quantities, options, delivery or pickup, discounts, payee, revision and any relevant approval constraints. Hash one canonical encoding shared by every adapter. Never trust a digest supplied by the caller.
4. Choose one effect name for every route that performs the same operation. Give capture and fulfillment distinct effects. Gate fulfillment on confirmed capture. Use a separately authorized effect for each intended refund or shipment.
5. Pass the returned key to the provider as its idempotency key or persist a durable mapping to a provider-supported key. Record the provider account and operation needed for lookup. Never put secrets or personal details in labels or receipts.

| Attempt | Decision |
| --- | --- |
| First authorized call | Atomically insert a `running` claim. Only the winner dispatches. |
| Same intent on a different route | Return the existing state and original route. No second dispatch. |
| Changed subject or approved terms for that effect | Refuse with `conflict`. Do not reveal another buyer's receipt. |
| Permission removed | Refuse with `forbidden` before reading the claim. |
| Worker stops or provider response is ambiguous | Leave `running` or `unknown`. Look up the original operation. |
| Lookup has no conclusive evidence | Keep the claim pending. Queue reconciliation or human review. |
| Verified success, definitive failure or confirmed cancellation | Persist `succeeded` with a receipt, `failed` or `cancelled`. Retries see the same terminal decision. |
| Conflicting terminal evidence during resolution | Refuse with `inconsistent`. Investigate the discrepancy. |

`inspect` checks authorization and reads the claim without contacting a provider. `recover` passes the **original** dispatch route and key to a lookup callback for pending claims. Keep that callback read-only. Absence from a search result, an expired local lease or a missing webhook is inconclusive. A transport cancellation is different from a confirmed business cancellation. An interrupted worker can leave a live provider request.

## Run the same lost-reply example in five languages

Each example uses an in-memory test store, a single authorized fixture buyer and the SHA-256 of the UTF-8 bytes `order=42;revision=7;quantity=2;usd_cents=2000`. The fake provider records success but loses the reply. A second adapter sees the pending claim. Lookup recovers the receipt. [CI runs the snippets](../connect/doc-snippets.py) against the packaged libraries. Replace the fixture checks and memory store before deploying.

### TypeScript

```js
import assert from 'node:assert/strict';
import { MemoryStore } from '@bdbrown4/agentgate';
import { TransactionJournal } from '@bdbrown4/agentgate/transactions';

const store = new MemoryStore();
const intent = {
  merchant: 'shop', purchaseId: 'order-42', effect: 'capture', subject: 'buyer',
  termsHash: '5e44b5f9ca52750f8379e0eb639125c990ac050522918a216eabf3e1115e63ba',
};
const provider = new Map();
let attempts = 0;
const allow = () => intent.subject === 'buyer';
function capture({ key }) {
  attempts++;
  provider.set(key, 'receipt-42');
  throw new Error('lost reply');
}
try {
  const journal = new TransactionJournal(store);
  await journal.execute(intent, 'checkout', allow, capture);
  const retry = await journal.execute(intent, 'mcp', allow, capture);
  assert.equal(retry.status, 'unknown');
  const paid = await journal.recover(intent, allow, ({ key, route }) =>
    route === 'checkout' && provider.has(key)
      ? { status: 'succeeded', reference: provider.get(key) }
      : { status: 'unknown' });
  assert.equal(paid.reference, 'receipt-42');
  assert.equal(attempts, 1);
} finally {
  store.dispose();
}
```

### Python

```python
import asyncio
from agentgate_connect.state import MemoryStore
from agentgate_connect.transactions import TransactionIntent, TransactionJournal, TransactionResolution

async def main():
    journal = TransactionJournal(MemoryStore())
    intent = TransactionIntent("shop", "order-42", "capture", "buyer",
        "5e44b5f9ca52750f8379e0eb639125c990ac050522918a216eabf3e1115e63ba")
    attempts = []
    def allow():
        return intent.subject == "buyer"
    def capture(ctx):
        attempts.append(ctx.key)
        raise TimeoutError("lost reply")
    def lookup(ctx):
        if ctx.route == "checkout" and ctx.key in attempts:
            return TransactionResolution("succeeded", "receipt-42")
        return TransactionResolution("unknown")
    await journal.execute(intent, "checkout", allow, capture)
    retry = await journal.execute(intent, "mcp", allow, capture)
    assert retry["status"] == "unknown"
    paid = await journal.recover(intent, allow, lookup)
    assert paid["reference"] == "receipt-42" and len(attempts) == 1

asyncio.run(main())
```

### .NET

```csharp
using AgentGate.Connect;

using var store = new MemoryStore();
var journal = new TransactionJournal(store);
var intent = new TransactionIntent("shop", "order-42", "capture", "buyer",
    "5e44b5f9ca52750f8379e0eb639125c990ac050522918a216eabf3e1115e63ba");
var attempts = new List<string>();
ValueTask<bool> Allow(CancellationToken _) => new(intent.Subject == "buyer");
ValueTask<TransactionResolution> Capture(TransactionContext ctx, CancellationToken _) {
    attempts.Add(ctx.Key);
    throw new IOException("lost reply");
}
ValueTask<TransactionResolution> Lookup(TransactionContext ctx, CancellationToken _) =>
    ValueTask.FromResult(ctx.Route == "checkout" && attempts.Contains(ctx.Key)
        ? new TransactionResolution("succeeded", "receipt-42")
        : new TransactionResolution("unknown"));
await journal.ExecuteAsync(intent, "checkout", Allow, Capture);
var retry = await journal.ExecuteAsync(intent, "mcp", Allow, Capture);
if (retry.Status != "unknown") throw new Exception("Expected a pending receipt");
var paid = await journal.RecoverAsync(intent, Allow, Lookup);
if (paid.Reference != "receipt-42" || attempts.Count != 1) throw new Exception("Bad recovery");
```

### Go

```go
package main

import (
    "context"
    "errors"
    "github.com/bdbrown4/agentgate/sdks/go/state"
    tx "github.com/bdbrown4/agentgate/sdks/go/transactions"
)

func main() {
    ctx := context.Background()
    store := state.NewMemoryStore()
    defer store.Dispose()
    j := tx.NewJournal(store)
    intent := tx.Intent{Merchant: "shop", PurchaseID: "order-42", Effect: "capture",
        Subject: "buyer", TermsHash: "5e44b5f9ca52750f8379e0eb639125c990ac050522918a216eabf3e1115e63ba"}
    var attempts []string
    allow := func(context.Context) (bool, error) { return intent.Subject == "buyer", nil }
    capture := func(_ context.Context, op tx.Context) (tx.Resolution, error) {
        attempts = append(attempts, op.Key)
        return tx.Resolution{}, errors.New("lost reply")
    }
    lookup := func(_ context.Context, op tx.Context) (tx.Resolution, error) {
        if op.Route == "checkout" && len(attempts) == 1 && attempts[0] == op.Key {
            return tx.Resolution{Status: "succeeded", Reference: "receipt-42"}, nil
        }
        return tx.Resolution{Status: "unknown"}, nil
    }
    if _, err := j.Execute(ctx, intent, "checkout", allow, capture); err != nil { panic(err) }
    retry, err := j.Execute(ctx, intent, "mcp", allow, capture)
    if err != nil || retry.Status != "unknown" { panic("expected a pending receipt") }
    paid, err := j.Recover(ctx, intent, allow, lookup)
    if err != nil || paid.Reference != "receipt-42" || len(attempts) != 1 { panic("bad recovery") }
}
```

### Rust

```rust
use agentgate_connect::{state::MemoryStore, transactions::*};
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), TransactionError> {
    let journal = TransactionJournal::new(Arc::new(MemoryStore::new()));
    let intent = TransactionIntent {
        merchant: "shop", purchase_id: "order-42", effect: "capture", subject: "buyer",
        terms_hash: "5e44b5f9ca52750f8379e0eb639125c990ac050522918a216eabf3e1115e63ba",
    };
    let allow = || async { Ok(intent.subject == "buyer") };
    let mut attempts = Vec::new();
    let mut capture = |ctx: TransactionContext| {
        attempts.push(ctx.key);
        async { Ok(TransactionResolution::Unknown) }
    };
    journal.execute(intent, "checkout", allow(), &mut capture).await?;
    let retry = journal.execute(intent, "mcp", allow(), &mut capture).await?;
    assert_eq!(retry.status, "unknown");
    let paid = journal.recover(intent, allow(), |ctx| async move {
        assert_eq!(ctx.route, "checkout");
        assert_eq!(attempts, [ctx.key]);
        Ok(TransactionResolution::Succeeded("receipt-42".into()))
    }).await?;
    assert_eq!(paid.reference, "receipt-42");
    Ok(())
}
```

## Test a purchase across protocols

**Only use disposable fixtures.** The runner can make writes and cannot reverse them. Block live egress, use fake credentials and record every attempt before your fake processor returns or throws. Set transport deadlines. Wait for each handler's work to finish or observe its durable queue. Count attempts as well as net balances so a double charge followed by a refund cannot pass.

The application supplies 2 to 16 distinct route labels, real adapters, an independent observer and expected state. Choose the routes that can actually perform this effect. Keep a read-only status endpoint out of a capture race. This example uses a host fixture named `shop` and an approved purchase that only the fixture can settle.

```ts
import { runTransactionContract, type TransactionContract } from '@bdbrown4/agentgate/testing';

type Shop = {
  send: TransactionContract['invoke'];
  readProcessorAndOrderTables: TransactionContract['observe'];
  restartWorkersKeepingDatabase: NonNullable<TransactionContract['restart']>;
};

export function checkRecovery(shop: Shop) {
  return runTransactionContract({
    routes: ['checkout', 'mcp'],
    scenario: 'recovery',
    reference: 'receipt-42',
    before:    { attempts: 0, capturedCents: 0, orders: 0 },
    uncertain: { attempts: 1, capturedCents: 2000, orders: 0 },
    after:     { attempts: 1, capturedCents: 2000, orders: 1 },
    invoke: (route, step) => shop.send(route, step),
    observe: () => shop.readProcessorAndOrderTables(),
    restart: () => shop.restartWorkersKeepingDatabase(),
  });
}
```

In `shop.send`, build a fresh protocol request for each step. Check the transport, envelope, request ID and response shape before returning a normalized outcome. Reject a broken adapter or timeout. Only report `forbidden` or `conflict` for those explicit application decisions. The lost reply is injected **between the fake provider and the app**. The adapter must see a valid pending business response from the app.

| Scenario | Expected behavior |
| --- | --- |
| `race` | Launch all `execute` calls concurrently. At least one succeeds with the expected receipt. Other calls may see `running` or that same receipt. Drain every call and compare the combined effects with `after`. |
| `recovery` | Execute on the first route, commit at the fake provider and lose its reply. Check `uncertain`. Restart the workers without clearing provider or database state. Retry on every alternate route and verify no change. Recover on the second route, then verify the receipt and `after`. Rotate the first route in separate tests. |
| `failed` | Inject an authoritative rejection on the first route. All retries must reproduce `failed`. Omit the reference and assert exact attempts and any cleanup. |
| `cancelled` | Drive a confirmed cancellation, check the final state and verify retries cannot reopen it. Omit the reference. |

Every scenario first sends `denied` on each route. After settlement it sends `retry`, `altered` and `denied` on each route. Retry with fresh transport IDs. Change the approved revision or subject under the same purchase for `altered`. Revoke access for `denied`. Check that neither changes the observed state. If the public API deliberately conceals why it refused a request, verify the internal decision in the isolated fixture.

Each observation is a nonempty JSON object. Use integer minor units and portable JSON values. Successful and uncertain observations must differ from the initial state. Make the expected receipt and counts independent of the first reply. Failures surface the step and stage. Keep raw payloads, tokens and provider details out of test logs.

| SDK | Journal and conditional row builder | Test API and working adapter |
| --- | --- | --- |
| TypeScript | `TransactionJournal`, `transactionClaim` | [`runTransactionContract`](../connect/clients/typescript/transaction.mjs) |
| Python | `TransactionJournal`, `transaction_claim` | [`testing.run_transaction_contract`](../connect/clients/python/fixture_transaction.py) |
| .NET | `TransactionJournal`, `TransactionJournal.Claim` | [`Testing.TransactionContract.RunAsync`](../connect/clients/dotnet/Transactions.cs) |
| Go | `transactions.NewJournal`, `transactions.Claim` | [`contract.RunTransaction`](../connect/clients/go/transaction.go) |
| Rust | `TransactionJournal`, `transaction_claim` | [`testing::run_transaction_contract` and `TransactionHost`](../connect/clients/rust/src/transaction.rs) |

## Keep protocol checks in place

- **HTTP, MCP, WebMCP and A2A** can reach the same merchant action. Keep each caller's permissions, schema, approvals and browser confirmation. The [browser fixture](../connect/transaction-browser.mjs) exercises one delivery through a registered WebMCP tool, MCP and an A2A message. Chromium uses a registration test double.
- **ACP and UCP** retain checkout identity, revision checks, merchant pricing, proof and protocol-specific retry state. Put the shared effect around the final provider or order boundary after these checks. The [sandbox merchant](../sdks/typescript/test/transaction-payments.test.ts) rotates the first adapter through HTTP, MCP, ACP and UCP, then checks one capture and one fulfillment.
- **AP2 and MPP** still require their own valid authority and proof. A receipt for one route does not make a mandate or challenge transferable. The [protocol checks](../connect/transaction-protocols.py) exercise payment recovery, ACP completion, UCP writes and MPP transport binding. [AP2 tests](../connect/ap2-conformance.py) check mandate and receipt handling separately.
- **Operations and events** can use the same pattern for shipment, provisioning or webhook fulfillment. Check the event signature and order independently, then atomically record the event and transition. [OperationJournal](operations.md) tracks an operation's lifecycle. Use a single authority for admitting each effect across all writers.

## Storage and rollout

Use a shared durable store supporting atomic insert-if-absent and compare-and-set, with consistent reads. The in-memory examples exercise one process only. Disable eviction of claims, prevent untrusted writes and separate tenants and environments. Test failover, backups and restore procedures against your actual durability requirements. A lost or rolled-back claim can admit a duplicate.

The journal stores five fields under `transactions:v1:<key>`. They are `key`, `binding`, `route`, `status` and `reference`. A pending or unsuccessful record has an empty reference. The first route is immutable. [Cross-language tests](../connect/transaction-conformance.py) verify records against an independent encoding and exercise worker handoffs on SQLite, PostgreSQL and Redis.

- Merchant, purchase ID, subject and success reference use 1 to 256 printable ASCII characters excluding spaces. Effect and route use 1 to 64 letters, digits or `._:/-`. The terms digest is 64 lowercase hexadecimal characters.
- For the key, join `agentgate/transaction/v1`, merchant, purchase ID and effect with a single LF between fields. Prefix the lowercase SHA-256 hex digest with `agt1_`.
- For the binding, join `agentgate/binding/v1`, that prefixed key, subject and terms digest with LF. Store the lowercase SHA-256 hex digest. No trailing LF is appended. These identifiers confer no permission.

When you already own a transactional database, the row builder is a pure function. Authorize the request, read and verify the original terms, then **conditionally create** the claim inside the same transaction as the local transition or outbox record. On an existing row, verify key, binding and state before serving the original decision. Do not call a provider inside a database transaction that may retry. Make event handling idempotent and store terminal outcomes conditionally. If stock and order writes share a database, commit them together.

Treat `store` and unexpected `missing` errors as unresolved until you establish what committed. Keep the same ID through restarts and avoid falling back to an unguarded writer. The journal has no automatic takeover or TTL. Retain the record or an equivalent durable tombstone through every possible retry, delayed event and recovery window. Reconcile before archival. For an existing deployment, [drain or migrate older attempts](migration.md) before relying on the shared claim.
