# Approver integration

Some tool calls should not run until a human says yes - sending a quote,
moving money, deleting an order. AgentGate turns those calls into a pending
approval, delivers the link, and only runs the tool after a signed decision.

## Minimal setup

```ts
createAgentGateway({
  site,
  approvals: {
    require: ['send_quote'],                    // names, ['*'], or a matcher
    authenticateApprover: async (request) => {
      const session = await mySessionFromCookie(request);
      if (!session?.canApproveQuotes) return undefined;
      return { id: session.userId, tenant: session.tenant };
    },
    onRequest: (request) => {
      // request.url  is the approval page - post it to Slack, email it, ...
      // request.tool, request.principal, request.arguments, request.expiresAt
    },
  },
  mcp: { tools: [sendQuoteTool] },
});
```

The agent's tool result says the call is pending and includes the approval
`url` (machine-readable in `structuredContent`). When a human decides, the
agent sees the outcome on its next call with the same arguments - or the
original call returns the executed result if it is still waiting.

## Identity: who the approver is

The page is navigation only. Decisions are authenticated separately:

```ts
approvals: {
  require: ['send_quote'],
  authenticateApprover: async (request, record) => {
    const session = await mySessionFromCookie(request);
    if (!session) return undefined;           // 401: the page asks them to sign in
    return { id: session.userId, name: session.userName, tenant: session.tenant };
  },
  separateRequester: true,                    // the requester may not approve their own call
  describe: (tool, args) =>                         // plain-language terms before the decision
    `Send quote ${(args as any).quoteId} for $${(args as any).total}`,
}
```

With `authenticateApprover` set, both the page and its POST require it. The
`record` argument carries `{ id, tool, principalId, principalName, tenant?, args }`
so you can enforce your own policy (only sales managers may approve refunds,
the approver must be in the same tenant, ...). Without this callback, a
visitor can view the page, but decisions return HTTP 401. Reserve
`allowAnonymousDecisions: true` for isolated local development.

## Hardening checklist

- `separateRequester: true` requires a different reviewer for ordinary accounts. Reserve `approvals:admin` for explicitly trusted administrators.
- `csrfSecret` - a shared signing secret so several instances can verify the
  form (otherwise a random per-process secret is used).
- `ttlMs` - short lifetimes (default 5 minutes).
- Approvals bind to the exact tool arguments (`argsHash`) and to an immutable
  `revision`: editing the draft invalidates the pending approval.
- Each approval can be decided exactly once (atomic `compareAndSet` against the
  store); a second decision on the same id loses.
- The audit hook receives `type: 'approval'` events carrying ids only -
  never the arguments or the URL.

## Statuses

`pending` → `granted` | `denied` | `superseded` | `revoked`.

- `superseded`: a newer approval replaced it (same tool + arguments again).
- `revoked`: the host called `gateway.approvals.revoke(id)` (or the tenant's
  authority changed) - a revoked approval can never be granted later.

## Delivery channels

`onRequest` is the simple hook; `channels` is the richer one:

```ts
channels: [{
  name: 'slack',
  deliver: async ({ id, url, tool, principal, arguments: args }) => {
    await postToSlack(`Approval needed for ${tool} from ${principal.name}: ${url}`);
    // return a tool result to control what the agent sees next;
    // return nothing to fall back to the approval link
  },
}],
```

Channels are tried in order until one returns a result. `'link'` is the
built-in fallback: the agent always gets the approval URL.

## Storage and multiple instances

Approvals live in `state`. For one process use the default `MemoryStore`.
For several instances [configure a shared store](multi-instance.md) and set
`csrfSecret` so every worker can verify the same signed form. The adapter
must implement atomic `add`, `compareAndSet` and `take` and declare
`takeIsAtomic: true`. Startup fails without these guarantees.

By default, `approvals.pendingLimit` allows ten pending requests per
principal. Set a positive integer to change this. Repeating the same
request can reuse its slot. Each pending request has its own deadline.
Use the [coordinated cutover](migration.md#upgrading-shared-approval-workers)
when upgrading shared state.

If the approval store cannot be reached, protected MCP tool calls fail closed
(the call is refused, not run).

## Tenant authority

An approval created for tenant A can only be decided by an approver in tenant
A, or by an approver carrying `approvals:admin`. For other tenants both
viewing and submitting the form return the same 404 as a missing record.
A reviewer who is also the requester sees 403 when `separateRequester` is
enabled, unless they hold the explicit `approvals:admin` override.

## API

```ts
await gateway.approvals.get(id)                     // ApprovalRecord | undefined
await gateway.approvals.decide(id, 'approve', approver) // or 'deny' - ApprovalRecord | undefined
await gateway.approvals.revoke(id)                  // true when a pending approval was revoked
```

The HTTP endpoints are mounted at `approvals.path` (default `/approvals`).
