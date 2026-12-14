# Operations

Long-running and side-effecting tool calls need more than "try again": an
operation needs an id, a status, a safe retry rule and a way to settle an
outcome that was lost on the wire. `OperationJournal` provides that on top of
any `StateStore` (memory, file, SQLite, Redis, PostgreSQL), exported from the
package root:

```ts
import { OperationJournal } from '@bdbrown4/agentgate';

const journal = new OperationJournal({ store: gateway.options.state });
const { record } = await journal.begin({
  id: request.headers.get('idempotency-key') ?? undefined, // client reuses it on retry
  tool: 'charge_card',
  args: { amount: 10 },
  principal,
  upstreamIdempotent: true, // the card processor deduplicates by key
});
if (record.status === 'succeeded') return replay(record);
await journal.start(record.id);
try {
  const receipt = await charge();
  await journal.succeed(record.id, receipt.id);
} catch (error) {
  if (isDefinitelyRejected(error)) await journal.fail(record.id, String(error));
  else await journal.markUnknown(record.id, 'socket closed after the request was sent');
  throw error;
}
```

## What it guarantees

- **One operation per id.** `begin()` returns the existing record for the same
  id + tool + arguments + principal; the same id with different arguments is a
  conflict (`OperationConflictError`), never a second operation. Ids are
  generated when the caller has none. Creation is guarded by an atomic
  `incr`, because `compareAndSet` cannot create a missing key on every store.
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

### Exclusive cutover: mixed-version operation is unsupported

2.0.1 readers only see `operations:<id>`; this version only sees
`operations:op:<id>`. A record copied forward once is never updated again, so
running both versions against one journal silently diverges - the old reader
keeps reporting `unknown` after a reconciliation, for success and failure
alike. Do not run both versions against the same store, and do not treat the
one-time forward copy as a migration: it is a first-read convenience only.

Upgrade:

1. Stop (drain) every 2.0.1 instance. A number left under `operations:<id>`
   is a live creation lock - find its writer before continuing.
2. Take a backup of the store while every instance is stopped. It is the
   only supported way back to 2.0.1 (see "Rollback" below).
3. Migrate, dry run first. The tool ships in the package:
   `npx agentgate operations-migrate --store sqlite --file operations.db --to op`
   (add `--apply` to write; Redis/Postgres via
   `--store redis|postgres --url-env DATABASE_URL` or `--url ...`). From a
   source checkout the same command is
   `node --experimental-strip-types scripts/operations-migrate.ts ...`.
   It copies only shape-valid records, keeps whichever copy has the newer
   `updatedAt`, never deletes the source, and is idempotent.
4. Start this version only.

Ids that start with `op:` or `lock:` cannot be migrated automatically in the
forward direction because the legacy namespace is ambiguous; rename them
before the cutover. Locks are transient and are never migrated.

### Rollback

Rolling the journal back to 2.0.1 is **refused** as soon as this version has
created a payment operation. `operations-migrate --to legacy` then exits with
code 3, prints `REFUSED` and the blocked records on stderr, and writes
nothing - with or without `--apply`. There is no override.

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
late outcome arrives. Records carry `attempt`, `upstreamIdempotent`, `reason`
(the last note), `resultRef`, `lateOutcome`, `restartedFrom` and timestamps.

## Where it fits

Use it around any handler that writes to a system you cannot query cheaply:
payments, order submission, sending mail. The gateway's approval gate covers
"may this run"?; the journal covers "did it run, once?".
