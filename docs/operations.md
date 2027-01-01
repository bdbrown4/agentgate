# Operations

If several routes can perform the same purchase or fulfillment, [share an effect claim and test recovery](transactions.md). Each route must still check its own authorization, terms and proof.

Long-running and side-effecting tool calls need more than "try again": an
operation needs an id, a status, a safe retry rule and a way to settle an
outcome that was lost on the wire. `OperationJournal` provides that on top of
a `StateStore` backed by memory, SQLite, Redis or PostgreSQL. For Python, .NET,
Go and Rust, [recover a lost receipt with SQLite](native-operations.md). The
TypeScript package exports `OperationJournal` from its root.

This application function accepts an authenticated principal, a durable
journal and a fulfillment callback. The host verifies access to the order
and supplies the same operation ID on every retry. Only set
`upstreamIdempotent` when the provider deduplicates on that ID.

```ts
import type { OperationJournal, Principal } from '@bdbrown4/agentgate';

type Outcome = { status: 'shipped'; reference: string } | { status: 'rejected' };

export async function shipOrder(
  journal: OperationJournal,
  principal: Principal,
  orderId: string,
  operationId: string,
  ship: (orderId: string, key: string) => Promise<Outcome>,
) {
  const { record } = await journal.begin({
    id: operationId,
    tool: 'ship_order',
    args: { orderId },
    principal,
    upstreamIdempotent: true,
  });
  if (record.status !== 'pending') return record;

  // Only the worker that wins start() may contact the provider.
  await journal.start(record.id);
  let outcome: Outcome;
  try {
    outcome = await ship(orderId, record.id);
  } catch {
    return journal.markUnknown(record.id, 'No confirmed provider response');
  }
  if (outcome.status === 'rejected') return journal.fail(record.id, 'Shipment declined');
  return journal.succeed(record.id, outcome.reference);
}
```

Construct `new OperationJournal({ store: gateway.options.state })` once in
your application. A competing worker can win `start()` after this worker
read the record. Handle `OperationTransitionError` by checking the existing
operation. If saving a receipt fails, check the journal and the provider
before taking another action. Keep storage failures outside the provider
catch block so they cannot be mistaken for a rejected shipment.

## What it guarantees

- **One operation per id.** `begin()` returns the existing record for the same
  id + tool + arguments + principal; the same id with different arguments is a
  conflict (`OperationConflictError`), never a second operation. Ids are
  generated when the caller has none. Built-in stores claim the operation
  using atomic create-if-absent (`add`). The TypeScript journal has a
  short-lived lock fallback for older custom stores without `add`.
- **One winner per transition.** `start`, `succeed`, `fail`, `cancel` and
  `retry` move the record with compare-and-set. Two concurrent `start()`s:
  exactly one wins, the other gets `OperationTransitionError`.
- **An unknown outcome is not a failure.** `markUnknown()` records that the
  upstream may or may not have committed (a timeout, a dropped connection).
  `retry()` refuses to resend an unknown operation to a non-idempotent
  upstream - that would risk a double charge - and says to reconcile instead.
  With `upstreamIdempotent: true` (same idempotency key reaches the upstream)
  the retry is allowed and bumps the attempt.
- **Reconciliation is explicit.** `reconcile(id, { status: 'succeeded', resultRef })`
  records what the upstream actually did (from its API, a ledger or a receipt)
  and closes the operation as `reconciled` with `reconciledAs`.
- **Cancellation is final** unless the caller forces a retry; a succeeded
  operation never restarts.
- **A late outcome is preserved.** If the upstream reports success after the
  operation was cancelled, `succeed()` records it as `succeeded` with
  `lateOutcome: true` instead of losing it.
- **A forced retry is never silent.** Restarting a `cancelled` or `unknown`
  operation keeps `restartedFrom` on the record and the returned reason says
  the earlier attempt may already have taken effect upstream. A forced retry
  is an explicit acceptance of that risk, not a clean slate.
- **Callers are bound to ownership.** `get`, `status`, `cancel` and `retry`
  accept the authenticated `Principal`. Another principal's operation reads as
  `undefined` (no existence leak) and cannot be cancelled or retried
  (`OperationOwnershipError`). A caller holding `adminScope` (default
  `operations:admin`, configured on the journal) may act on any operation -
  a separate, explicit administrative capability, never implied by ownership.
  Omitting the caller is the trusted internal path (workers, the payment
  engine); pass it at every caller-facing surface.

## Storage layout and upgrading from 2.0.1

Records live under `operations:op:<id>` and creation locks under
`operations:lock:<id>` - disjoint namespaces, so an operation id that starts
with `lock:` cannot be confused with a lock. 2.0.1 stored records at
`operations:<id>`, sharing the namespace with locks.

### Plan an exclusive cutover

2.0.1 readers only see `operations:<id>`; this version only sees
`operations:op:<id>`. A record copied forward once is never updated again, so
running both versions against one journal silently diverges - the old reader
keeps reporting `unknown` after a reconciliation, for success and failure
alike. Do not run both versions against the same store, and do not treat the
one-time forward copy as a migration: it is a first-read convenience only.

#### Upgrade an existing store

1. Stop (drain) every 2.0.1 instance. A number left under `operations:<id>`
   is a live creation lock - find its writer before continuing.
2. Take a backup of the store while every instance is stopped. It is the
   only supported way back to 2.0.1 (see "Rollback" below).
3. Run the migration in preview mode. Check the counts, then repeat with
   `--apply`. The migration selects records whose ID matches the key and
   which have a status string. It preserves the newer `updatedAt` and leaves
   source records in place. Running it again skips records already current.
4. Start this version only.

Ids that start with `op:` or `lock:` cannot be migrated automatically in the
forward direction because the legacy namespace is ambiguous; rename them
before the cutover. Locks are transient and are never migrated.

For an empty store or a journal already using `operations:op:`, skip the
key migration. **Still stop every 3.12.x worker, including 3.12.2, that shares
the journal or payment store before starting the first new worker.** The
two versions claim work differently and can both execute the same operation.
See [Upgrading shared journals](migration.md#upgrading-shared-journals).

For the older key layout, choose **one** command for the runtime installed on
the host. Each command previews the same operation. Rehearse on a fresh copy
of your backup. For SQLite, supply the path to an existing database. Review
skipped or malformed records before proceeding.

```sh
npx @bdbrown4/agentgate operations-migrate --store sqlite --file operations.db --to op
agentgate-doctor-py operations-migrate --store sqlite --file operations.db --to op
agentgate-doctor-dotnet operations-migrate --store sqlite --file operations.db --to op
agentgate-doctor-go operations-migrate --store sqlite --file operations.db --to op
agentgate-doctor-rs operations-migrate --store sqlite --file operations.db --to op
```

For PostgreSQL replace the storage arguments with `--store postgres
--url-env DATABASE_URL`. For Redis use `--store redis --url-env REDIS_URL`.
Supply the connection URL through the named environment variable to keep
credentials out of command history. Use encrypted connections for remote
databases. The SQL commands target `agentgate_state`. Redis uses the
`agentgate:` namespace. `--prefix` overrides the journal prefix within that
store. For a different SQL table or Redis namespace configure the SDK store
yourself and use the journal API.

| Runtime | Drivers | Offline application API |
| --- | --- | --- |
| TypeScript | Built-in Node SQLite or the project's `pg` or `redis` driver | `operations-migrate` CLI |
| Python | Standard SQLite, `agentgate-connect[storage]` for network stores | `await migrate_operations(store, "op", apply=False)` |
| .NET | The tool includes SQLite, Npgsql and StackExchange.Redis | `await journal.MigrateAsync("op", apply: false)` |
| Go | The CLI links SQLite, pgx and go-redis | `journal.MigrateOperations(ctx, "op", false)` |
| Rust | Build the CLI with `--features state-sqlite,state-postgres,state-redis` or the one driver you use | `journal.migrate("op", false).await?` |

Exit 0 means the command finished successfully. Check whether the output
says `dry run` or `migrated`. Exit 1 means a usage or store error. Check the
connection, driver and selected store, then run another preview. Only the
rollback refusal guarantees that a migration stopped before any record copy.
Store initialization can create a missing SQL table even in preview mode.

### Rollback

Rolling the journal back to 2.0.1 is **refused** as soon as this version has
created a payment operation. `operations-migrate --to legacy` then exits with
code 3, prints `REFUSED` and the affected payment counts on stderr, and
copies no records, with or without `--apply`. TypeScript also lists up to
20 blocked keys. The native CLIs report aggregate counts. There is no override.

There is no faithful translation for those records. This version keys a
payment by its owner (`pay2:<scope>:<client key>`) and sends that scoped key
to the provider; 2.0.1 keys a payment by the client key alone and sends the
raw key. A 2.0.1 record therefore cannot carry:

- the scoped key the provider deduplicated on - a 2.0.1 retry would send a
  different key and the provider would capture again;
- the receipt's operation id, which is the scoped id;
- an unresolved outcome (`unknown`, or reconciled without a definite answer)
  that must be reconciled rather than retried;
- two owners who used the same client key - 2.0.1 has one slot for both.

As a second line of defence, every scoped payment also writes a reserved
marker (a "downgrade fence") into the 2.0.1 key `operations:pay:<client key>`
before dispatching, so a 2.0.1 process started against this journal anyway
answers a conflict for that key instead of paying again.

Supported fallback plans:

- **Stay on this version** and fix forward. To stop spending while you do,
  pause payments with the policy (deny the payment actions) rather than
  downgrading.
- **Restore the pre-upgrade backup** (step 2 above) and start 2.0.1 on it.
  Everything this version did after the cutover is then absent from the
  journal: reconcile those payments with the provider by hand before
  accepting retries of them.

A journal that holds no payment created by this version (only 2.0.1 records
and non-payment operations) is still rolled back by `--to legacy --apply`; a
payment reconciled as failed is written back as a plain `failed`, the form
2.0.1 understands. The `op:` records are never deleted by either direction,
so upgrading again after a restore or rollback is safe.

## Statuses

`pending → running → succeeded | failed | unknown → reconciled`, plus
`cancelled` from `pending`/`running`, and `succeeded` from `cancelled` when a
late outcome arrives. Records carry `attempt`, `upstreamIdempotent`, `error`
(the last note), `resultRef`, `lateOutcome`, `restartedFrom` and timestamps.

## Where it fits

Use `OperationJournal` to track a handler’s attempts, status and evidence
for operations such as submitting an order or sending mail. Approval
determines who may act. When several routes can initiate the same effect,
use a [shared transaction claim](transactions.md) to decide which attempt
may dispatch. Confirm the external result with the provider before treating
an uncertain operation as complete.
