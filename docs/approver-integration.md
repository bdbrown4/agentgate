# Approver integration

Send a quote only after a second person reviews it. The first MCP call
creates a pending request. A human signs in and decides. The caller then
retries the same tool with the same arguments. A grant authorizes one
execution. Approving the request does not invoke the tool.

This guide uses TypeScript. For the other SDKs, see
[Identity and approvals](native-identity.md).

## Minimal setup

Supply the same stable account IDs to both identity checks. The application
verifies the tool caller, checks the reviewer's session and sends the quote.
The gateway checks scopes and coordinates the decision. Replace the example
origin with the public HTTPS origin that serves the review page.

```ts
import {
  createAgentGateway, type AuthOptions, type McpTool,
} from '@bdbrown4/agentgate';

type Reviewer = { id: string; tenant: string; canApproveQuotes: boolean };

export function quoteGateway(
  verify: NonNullable<AuthOptions['verify']>,
  readSession: (request: Request) => Promise<Reviewer | undefined>,
  sendQuote: McpTool['handler'],
) {
  return createAgentGateway({
    site: { name: 'Sales', url: 'https://sales.example' },
    auth: { required: true, verify },
    approvals: {
      require: ['send_quote'],
      separateRequester: true,
      async authenticateApprover(request) {
        const reviewer = await readSession(request);
        if (!reviewer?.canApproveQuotes) return undefined;
        return { id: reviewer.id, tenant: reviewer.tenant };
      },
    },
    mcp: {
      tools: [{
        name: 'send_quote',
        scopes: ['quotes:send'],
        inputSchema: {
          type: 'object',
          required: ['quoteId', 'revision'],
          additionalProperties: false,
          properties: {
            quoteId: { type: 'string', minLength: 1 },
            revision: { type: 'integer', minimum: 1 },
          },
        },
        handler: sendQuote,
      }],
    },
  });
}
```

In `sendQuote`, verify access to that quote and check the revision against
the current draft **when committing the send**. Show the reviewer the exact
terms of that revision. Include the revision in the arguments because the
gateway cannot detect a change to a database row behind an unchanged ID.
A new revision needs its own approval.

## What the client sees

- A pending call normally includes `structuredContent.approval` with the
  approval ID, URL and status. Open the link for human review.
- When the tool declares an `outputSchema`, inspect
  `_meta["io.github.bdbrown4.agentgate/errorData"].approval` on the error
  result. Pending and denied calls do not produce the successful output.
- With negotiated MCP elicitation, the server can return `input_required` and
  a single-use `requestState`. Answering the prompt alone cannot grant access.
  The human still decides on the signed form.

## Reviewer identity

With `authenticateApprover` set, both the page and the decision POST require
an authenticated reviewer. The optional second callback argument carries
`{ id, tool, principalId, principalName, tenant?, args }` so the host can
enforce a policy for the specific request. Without this callback, anyone
with the URL can view the page, but decisions return HTTP 401. Reserve
`allowAnonymousDecisions: true` for isolated local development.

## Hardening checklist

- `separateRequester: true` requires a different reviewer for ordinary accounts. Reserve `approvals:admin` for explicitly trusted administrators.
- `csrfSecret` - a shared signing secret so several instances can verify the
  form (otherwise a random per-process secret is used).
- `ttlMs` - short lifetimes (default 5 minutes).
- The built-in MCP path binds approval to the caller, tenant, tool and
  arguments. Direct users of `ApprovalGate.check` can also pass `revision`.
- Each approval can be decided exactly once (atomic `compareAndSet` against the
  store); a second decision on the same id loses.
- Approval audit events include the tool, an agent label, the approval ID
  and the outcome. They omit the arguments and URL.

## Statuses

`pending` → `granted` | `denied` | `superseded` | `revoked`.

- Repeating an unchanged request while pending returns the same approval.
- `superseded` means a matching request had a different tenant or explicitly
  supplied gate revision. Changing the tool arguments creates a different
  request. Revoke an obsolete pending request if appropriate.
- `revoked` means the host withdrew a pending request. It cannot grant access.

## Delivery channels

Use `onRequest` to notify a reviewer when the gateway creates a request.
For a custom tool reply, supply `channels` in the `approvals` options.
Deliver links only to an authorized destination and keep the URLs and
arguments out of logs.

```ts
import type { ApprovalChannel } from '@bdbrown4/agentgate';

export function inbox(notify: (id: string, url: string) => Promise<void>): ApprovalChannel {
  return {
    name: 'inbox',
    async deliver({ id, url }) {
      await notify(id, url);
      return { content: [{ type: 'text', text: 'Check your approval inbox.' }] };
    },
  };
}
```

Channels run in order until one returns a result. If none does, the
gateway provides the approval link. Deduplicate notifications by ID because
a client can retry a pending call.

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

## Trusted server API

The gateway exposes `gateway.approvals` when configured. Use the built-in
HTTP endpoints at `approvals.path` (default `/approvals`) for browser requests.
Direct calls to the gate bypass the page's authentication and authorization
checks. A custom decision service must enforce them itself.

| Method | Result |
| --- | --- |
| `get(id)` | The unexpired record or `undefined` |
| `decide(id, decision, approver)` | With `'approve'` or `'deny'`, the updated record on success and `undefined` if no decision was applied |
| `revoke(id)` | Whether a pending record was withdrawn |
