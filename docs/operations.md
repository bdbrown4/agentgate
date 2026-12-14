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
`operations:<id>`, sharing the namespace with locks. On first read of a
2.0.1 record the journal copies it forward to the `op:` key and leaves the
old key in place, so a mixed-version rollout keeps working and the copy is
idempotent. Locks are transient and are never migrated.

## Statuses

`pending → running → succeeded | failed | unknown → reconciled`, plus
`cancelled` from `pending`/`running`, and `succeeded` from `cancelled` when a
late outcome arrives. Records carry `attempt`, `upstreamIdempotent`, `reason`
(the last note), `resultRef`, `lateOutcome`, `restartedFrom` and timestamps.

## Where it fits

Use it around any handler that writes to a system you cannot query cheaply:
payments, order submission, sending mail. The gateway's approval gate covers
"may this run"?; the journal covers "did it run, once?".
