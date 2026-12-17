# A2A

Use Agent2Agent when another agent should send your service a message or delegate a task. Publish a skill with examples that match what your service actually understands. AgentGate handles the wire format. Your handler decides what to do with the message.

## Publish a skill

The library from the [quickstart](/docs/quickstart/) offers a deterministic hours lookup. Add a second capability that answers visitor questions about borrowing. Save this as `visitor.ts` and point your framework adapter at its exported `gateway`. The quickstart initially disabled A2A, so this module explicitly enables it.

```ts
import { createAgentGateway, a2aReplyModes, a2aReplyParts } from '@bdbrown4/agentgate';
import { library } from './agentgate.config.ts';

export const gateway = createAgentGateway({
  ...library,
  surfaces: { ...library.surfaces, a2a: true },
  a2a: {
    public: true,
    skills: [{
      id: 'visit',
      name: 'Visitor guide',
      description: 'Send “borrow” for library card requirements.',
      tags: ['visiting'],
      examples: ['borrow'],
    }],
    onMessage(message, { acceptedOutputModes }) {
      const reply = (value: object | string) => ({
        kind: 'message', role: 'agent', messageId: crypto.randomUUID(),
        parts: a2aReplyParts(value, acceptedOutputModes),
      });
      if (!a2aReplyModes(acceptedOutputModes).supported) {
        return reply('Request text/plain or application/json.');
      }
      const [part] = message.parts;
      if (message.parts.length !== 1 || part?.text?.trim().toLowerCase() !== 'borrow') {
        return reply('Send “borrow” for card requirements or use get_hours for a visit.');
      }
      return reply({ borrowingRequiresCard: true, readingOnSiteRequiresCard: false });
    },
  },
});
```

Inspect `/.well-known/agent-card.json` for the new skill. `public: true` advertises anonymous availability on an open card. For protected workflows configure `auth.required` or `a2a.scopes` and verify ownership in your business logic.

## Send a message

Post the following JSON to `/a2a` with `Content-Type: application/json` and `A2A-Version: 1.0`. The output preference goes alongside `message` in `params`.

```json
{
  "jsonrpc": "2.0",
  "id": 9,
  "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "visit-1",
      "role": "ROLE_USER",
      "parts": [{ "text": "borrow" }]
    },
    "configuration": { "acceptedOutputModes": ["application/json"] }
  }
}
```

Read `result.message.parts`. A JSON-only client gets one data part.

```json
[
  {
    "data": {
      "borrowingRequiresCard": true,
      "readingOnSiteRequiresCard": false
    }
  }
]
```

Try “Can you reserve a room?” instead. The handler gives guidance under `data.error`. It avoids implying that a reservation exists. With no output preference the helper returns successful objects as a JSON text part plus a structured part. Use an object for a successful reply and a string for help or an error. [Reply modes](/docs/a2a-reply/) lists the exact mappings.

## Support both wire versions

| Operation | A2A 1.0 | A2A 0.3 |
| --- | --- | --- |
| Select version | `A2A-Version: 1.0` | `A2A-Version: 0.3` or default |
| Send | `SendMessage` | `message/send` |
| Stream | `SendStreamingMessage` | `message/stream` |
| Read task | `GetTask` | `tasks/get` |
| Cancel | `CancelTask` | `tasks/cancel` |

For 0.3, use `role: "user"`, include `kind: "message"` and tag text parts with `kind: "text"`. The direct reply is under `result.parts`. AgentGate converts both requests to the same handler shape. The HTTP `Accept` header chooses response framing independently from the requested message parts.

## Decide when to return a task

Immediate answers fit a message. Return a task when the operation continues beyond the reply or waits for input. Keep the task ID stable, persist progress and terminal status, and pass the request signal to cancellable work. Configure `a2a.store` for shared task records and preserve the initiating caller’s identity for later reads and cancellation.

A handler that delegates further can use [federation](/docs/federation/). A handler that changes a record still needs the application’s authorization and [approval rules](/examples/handoff/). An A2A skill description alone grants no access.
