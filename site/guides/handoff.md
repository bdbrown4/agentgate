# Human approval

A room booking can change availability for everyone. Let a service request a specific room and slot, require a staff member’s decision, then check the booking against current availability before committing it.

## Separate the two identities

The calling service authenticates with a scoped key. Your existing signed-in staff session identifies the reviewer. Keep a stable requester identity across the initial call and the retry. A new anonymous request can have a new principal.

The following factory takes a server-side key, an application-owned staff lookup and a reservation function. The application supplies these dependencies. It should verify the staff session on every request and enforce the reviewer’s authority for the branch.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';

type Booking = { room: string; slot: string; requestId: string };
type Staff = { id: string; canReview: boolean };

export function bookingGateway(
  key: string,
  staffSession: (request: Request) => Promise<Staff | undefined>,
  reserve: (booking: Booking, callerId: string) => Promise<string>,
) {
  if (!key) throw new Error('Missing booking service key');
  return createAgentGateway({
    site: { name: 'Harbor Library', url: 'http://127.0.0.1:3000' },
    surfaces: { a2a: false },
    auth: {
      required: true,
      keys: [{ key, name: 'room-service', scopes: ['rooms:request'] }],
    },
    approvals: {
      separateRequester: true,
      ttlMs: 5 * 60_000,
      async authenticateApprover(request) {
        const person = await staffSession(request);
        if (!person?.canReview) return undefined;
        return { id: person.id };
      },
      describe(_tool, input) {
        const { room, slot } = input as Booking;
        return `Reserve room ${room} for ${slot}.`;
      },
    },
    mcp: {
      tools: [{
        name: 'reserve_room',
        description: 'Request the named room and slot for staff review.',
        scopes: ['rooms:request'],
        requiresApproval: true,
        inputSchema: {
          type: 'object',
          required: ['room', 'slot', 'requestId'],
          additionalProperties: false,
          properties: {
            room: { type: 'string', enum: ['North', 'West'] },
            slot: { type: 'string', enum: ['2030-06-01T13:00:00-04:00'] },
            requestId: { type: 'string', minLength: 1, maxLength: 60 },
          },
        },
        async handler(booking: Booking, { principal }) {
          const receipt = await reserve(booking, principal.id);
          return { content: [{ type: 'text', text: receipt }] };
        },
      }],
    },
  });
}
```

The fixed slot is a fixture. A real scheduler must check that the slot still exists and remains available. In the same transaction, bind `requestId` to the caller and booking details and store a receipt. If the client loses a response, consult that record before repeating a reservation.

## Follow the pending request

Call `reserve_room` with the service credential and these arguments.

```json
{
  "room": "North",
  "slot": "2030-06-01T13:00:00-04:00",
  "requestId": "desk-41"
}
```

1. The first call returns a pending decision. No reservation has been made. For this tool’s ordinary link response, read `result.structuredContent.approval`. Clients supporting elicitation can instead receive `input_required` with continuation state.
2. Send the review link privately to the intended staff member. The gateway checks the reviewer when opening the page and recording the decision. A decision entered only in agent chat is insufficient.
3. After a grant, retry with the same caller, tool name and exact arguments. Preserve any required continuation state. The gateway consumes the grant before the handler calls `reserve`.
4. Confirm success from the reservation receipt. If the staff member denies the request, stop. A changed room, slot or request ID needs a separate review.

## Test the failure cases

A missing staff session should prevent approval. A changed slot must never reuse the original decision. If two workers race to consume the same grant, only one should reach the reservation handler with that grant. Test checkout or reservation behavior against a disposable store.

Use a shared atomic state store and the same `approvals.csrfSecret` across workers. The [approver integration](/docs/approver-integration/) covers channels and review state. The [operations guide](/docs/operations/) explains how to handle uncertain outcomes after an external call.
