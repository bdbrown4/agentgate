# Native state and recovery

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

A label printer accepts a request, then the connection closes before it sends back the tracking number. Printing again could buy a second label. Here is how to save the uncertainty, stop a blind retry and attach a verified receipt once a human or a reconciliation job has found it.

Each SDK has its own state adapters and operation journal. You can run this exercise in one language, with no network, MCP client, Node process or printer. The [TypeScript operations guide](operations.md) covers the equivalent lifecycle and the on-disk upgrade.

## Pick a store

| Store | Suitable for | What to provision |
| --- | --- | --- |
| Memory | A disposable process or a unit test | One shared instance per application. Restarting loses pending work. |
| SQLite | A durable application on one host | A writable persistent volume, transactions and a recent SQLite with `RETURNING` support. Give each deployment its own table. |
| PostgreSQL | Several processes or machines | A shared database, a pool or connection per runtime and permission to create the table on first use. |
| Redis | Workers sharing short-lived state or a journal with operational persistence guarantees | A common prefix, scripting support and adequate retention. For a journal, arrange persistence, backups and a policy that prevents eviction of live entries. |

The [storage guide](multi-instance.md) covers what must be shared. All workers that can answer a retry must see the same records. Test restart, contention and a lost acknowledgement on your actual storage configuration. A process-local store cannot coordinate two replicas.

## Run the lost-receipt exercise

Use a scratch directory with a fresh `labels.db`. Each snippet creates a table named `label_state`. A second run using the same file sees the saved decision and exits early. The owner ID is an illustrative stable identity. In a service, take it from the verified caller and ensure it is unique across tenants, or isolate tenants in separate namespaces. Store an opaque result reference and a safe diagnostic. Avoid putting a shipping address, credential or raw provider response into a record.

### Python

The standard library supplies SQLite. Use the [Python setup](native-python.md) and check `sqlite3.sqlite_version` is 3.35 or newer. The async context manager closes its connection.

```python
import asyncio
from agentgate_connect import OperationJournal, Principal, SQLiteStore

async def exercise():
    owner = Principal("shop-7:user-4", "Fulfillment")
    async with SQLiteStore("labels.db", table="label_state") as store:
        journal = OperationJournal(store)
        op = "label-117"
        result = await journal.begin("print_label", {"parcel": 117}, owner, id=op)
        if not result["created"]:
            print(result["record"]["status"])
            return
        await journal.start(op)
        # Simulate the missing acknowledgement.
        await journal.mark_unknown(op, "No receipt")
        assert not (await journal.retry(op, caller=owner))["allowed"]
        # Simulate verification of a matching receipt in the provider portal.
        saved = await journal.reconcile(op, "succeeded", result_ref="receipt-117")
        assert saved["reconciledAs"] == "succeeded"
        print(saved["status"])

asyncio.run(exercise())
```

### .NET

Add `Microsoft.Data.Sqlite` to the [project](native-dotnet.md). The store asks the factory for a new connection when it needs one. The snippet disables pooling to make the temporary file easy to remove after the program exits.

```csharp
using AgentGate.Connect;
using Microsoft.Data.Sqlite;
using System.Text.Json.Nodes;

var store = SqlStateStore.SQLite(
    () => new SqliteConnection("Data Source=labels.db;Pooling=False"), "label_state");
var journal = new OperationJournal(store);
var owner = new Principal("shop-7:user-4", "Fulfillment", []);
const string id = "label-117";
var result = await journal.BeginAsync("print_label",
    new JsonObject { ["parcel"] = 117 }, owner, id);
if (!result.Created)
{
    Console.WriteLine(result.Record["status"]);
    return;
}
await journal.StartAsync(id);
await journal.MarkUnknownAsync(id, "No receipt");
if ((await journal.RetryAsync(id, owner)).Allowed)
    throw new InvalidOperationException("Unexpected retry");
var saved = await journal.ReconcileAsync(id, "succeeded", "receipt-117");
if (saved["reconciledAs"]?.GetValue<string>() != "succeeded")
    throw new InvalidOperationException("Missing receipt");
Console.WriteLine(saved["status"]);
```

### Go

Use the [Go module](native-go.md) and install a `database/sql` driver such as `modernc.org/sqlite`. Match the driver name and DSN parameters to the one you choose. Close the database when the server stops.

```go
package main

import (
    "context"
    "database/sql"
    "fmt"
    "log"

    "github.com/bdbrown4/agentgate/sdks/go/gateway"
    "github.com/bdbrown4/agentgate/sdks/go/state"
    _ "modernc.org/sqlite"
)

func exercise(ctx context.Context) error {
    db, err := sql.Open("sqlite", "labels.db?_pragma=busy_timeout(10000)")
    if err != nil { return err }
    defer db.Close()
    store, err := state.NewSQLiteStore(ctx, db, "label_state")
    if err != nil { return err }
    journal := gateway.NewOperationJournal(store)
    owner := gateway.Principal{ID: "shop-7:user-4", Name: "Fulfillment"}
    const id = "label-117"
    result, err := journal.Begin(ctx, gateway.BeginOperationInput{
        ID: id, Tool: "print_label", Args: gateway.Object{"parcel": 117}, Principal: owner,
    })
    if err != nil { return err }
    if !result.Created {
        fmt.Println(result.Record["status"])
        return nil
    }
    if _, err = journal.Start(ctx, id); err != nil { return err }
    if _, err = journal.MarkUnknown(ctx, id, "No receipt"); err != nil { return err }
    retry, err := journal.Retry(ctx, id, &owner, false)
    if err != nil { return err }
    if retry.Allowed { return fmt.Errorf("unexpected retry") }
    saved, err := journal.Reconcile(ctx, id, "succeeded", "receipt-117", "")
    if err != nil { return err }
    if saved["reconciledAs"] != "succeeded" { return fmt.Errorf("missing receipt") }
    fmt.Println(saved["status"])
    return nil
}

func main() {
    if err := exercise(context.Background()); err != nil { log.Fatal(err) }
}
```

### Rust

Enable the `state-sqlite` crate feature in the [Rust project](native-rust.md). Add `rusqlite` with the same version as the SDK (`0.44`, bundled), `serde_json` and `tokio` with `macros` and `rt-multi-thread`. The journal owns a shared reference to its store.

```rust
use std::sync::Arc;
use agentgate_connect::{
    gateway::Principal,
    operations::{BeginOperationInput, OperationJournal},
    state::{SqliteStore, StoreResult},
};
use serde_json::json;

#[tokio::main]
async fn main() -> StoreResult<()> {
    let db = rusqlite::Connection::open("labels.db")?;
    let store = SqliteStore::sqlite(db, "label_state").await?;
    let journal = OperationJournal::new(Arc::new(store));
    let id = "label-117";
    let owner = Principal {
        id: "shop-7:user-4".into(), name: "Fulfillment".into(),
        scopes: vec![], anonymous: false, tenant: None,
    };
    let result = journal.begin(BeginOperationInput {
        id: Some(id), tool: "print_label", args: &json!({"parcel":117}),
        principal: &owner, upstream_idempotent: false,
    }).await?;
    if !result.created {
        println!("{}", result.record["status"]);
        return Ok(());
    }
    journal.start(id).await?;
    journal.mark_unknown(id, Some("No receipt")).await?;
    assert!(!journal.retry(id, Some(&owner), false).await?.allowed);
    let saved = journal.reconcile(id, "succeeded", Some("receipt-117"), None).await?;
    assert_eq!(saved["reconciledAs"], "succeeded");
    println!("{}", saved["status"]);
    Ok(())
}
```

## Interpret the outcome

1. Begin binds an ID to the tool name, principal ID and deterministic argument hash. The same logical request gets the existing record. A conflict is a reason to stop and investigate. Pass normalized values. Avoid timestamps and random fields inside the hashed arguments.
2. Start claims the pending work. Only the worker that successfully transitions to `running` should send the request. Pass the same provider idempotency key on every permitted attempt. A successful claim cannot make the provider and your database one transaction.
3. Save `succeeded` with a result reference when you have proof. Save `failed` after a definite rejection. Save `unknown` after an ambiguous transport error. A crash may leave `pending` or `running`. Monitor old records, consult the provider and use the trusted transition methods before allowing another attempt.
4. For an unknown outcome, retry is refused unless the upstream deduplicates or an operator explicitly forces a restart. A safe retry increments `attempt` and changes the state to `pending`. It does not send the request. A forced restart can produce duplicates.
5. After checking provider records, reconcile the unknown entry. Expect `status: "reconciled"`, `reconciledAs: "succeeded"` and `resultRef: "receipt-117"` in the example. Success prevents retry. A confirmed failure permits a fresh attempt.
6. Cancellation is local. An already submitted operation may still complete. A success received after cancellation carries `lateOutcome: true`. Record that result before resolving any dispute.

Pass the caller on reads, status, cancellation and retry. Omitting the caller designates trusted host code. Never translate a missing or invalid token into a trusted call. Restrict start, outcome recording, reconciliation, migrations and forced retry to approved workers or administrators. Grant `operations:admin` only to operators who need to read or control records across owners.

## Move the same journal to another backend

The following constructor arguments use existing, configured clients. Use a dedicated table such as `shop_state` or a Redis prefix such as `shop:prod:`. Keep the scope consistent across all workers and different between production and test. Configure transport security on the client. Close clients once on application shutdown.

| Runtime | Memory | PostgreSQL | Redis |
| --- | --- | --- | --- |
| Python | `MemoryStore()` | `PostgresStore(pool, table="shop_state")` with an asyncpg pool | `RedisStore(client, prefix="shop:prod:")` with redis.asyncio |
| .NET | `new MemoryStore()` | `SqlStateStore.Postgres(() => new NpgsqlConnection(connectionString), "shop_state")` | `new RedisStateStore(multiplexer.GetDatabase(), "shop:prod:")` with StackExchange.Redis |
| Go | `state.NewMemoryStore()` | `state.NewPostgresStore(ctx, db, "shop_state")` with a registered PostgreSQL driver. Handle the returned error. | `state.NewRedisStore(client, "shop:prod:")` with go-redis/v9 |
| Rust | `MemoryStore::new()` | `PostgresStore::postgres(Arc::new(client), "shop_state").await?` with a live tokio-postgres connection task | `RedisStore::new(connection, "shop:prod:")` with a multiplexed async connection |

Python offers the `storage` extra for network drivers. Rust uses `state-postgres` and `state-redis` features. In Rust, wrap the constructed store in `Arc` before sharing. The [language reference](language-reference.md) maps store types to their public modules.

**State boundaries matter.** Supply the same durable backend independently to each feature that needs it. In particular, review OAuth grants, approval records, quotas, task storage and commerce reservations separately. Load balancers still need to keep a live MCP session on its owning process. SSE connections end with their worker.

## Verify before cutover

- Reopen the same SQLite file with a second process. This example should still report `reconciled`. Check that a different owner cannot retrieve that label and altered arguments cause a conflict.
- In the repository, `connect/state-conformance.py` exercises state primitives. `connect/operations-conformance.py --external` runs cross-worker contention and handoffs with provisioned scratch services. `connect/migration-conformance.py --external` checks CLI dry runs and refusal paths. Use the [candidate test procedure](../connect/RELEASING.md) with disposable state.
- For legacy entries, follow the [operations migration procedure](operations.md). Back up, stop writers, run the matching CLI without `--apply` and inspect blockers. Preserve any downgrade fences and the original namespace. Reopen writers only after the new clients can read the expected records.
