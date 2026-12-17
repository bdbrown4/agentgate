# Choose A2A reply parts

An agent that reads structured data can request just one JSON part. Put
`configuration` next to `message` in the JSON-RPC `params` object.

```json
{
  "message": {
    "kind": "message",
    "role": "user",
    "messageId": "hours-1",
    "parts": [{ "kind": "text", "text": "hours" }]
  },
  "configuration": { "acceptedOutputModes": ["application/json"] }
}
```

In AgentGate 3.3, a handler can use `a2aReplyModes` to check for a supported
format before doing any work. Pass a public, JSON-serializable object to
`a2aReplyParts` for success. Pass a safe string for an error or guidance.

```ts
import { a2aReplyModes, a2aReplyParts, createAgentGateway } from '@bdbrown4/agentgate';

const gateway = createAgentGateway({
  site: { name: 'Shop', url: 'https://shop.example' },
  a2a: {
    public: true,
    onMessage(message, { acceptedOutputModes }) {
      const reply = (value: object | string) => ({
        kind: 'message', role: 'agent', messageId: crypto.randomUUID(),
        parts: a2aReplyParts(value, acceptedOutputModes),
      });
      if (!a2aReplyModes(acceptedOutputModes).supported) {
        return reply('Please request text/plain or application/json.');
      }
      if (message.parts[0]?.text !== 'hours') return reply('Send “hours” for pickup times.');
      return reply({ hours: 'Friday, 3–5 p.m. Eastern' });
    },
  },
});
```

| Requested modes | Object result | String error or guidance |
| --- | --- | --- |
| Omitted, empty, `*/*` or both formats | JSON text first, then structured data | One text part |
| `application/json` or `application/*` | One data part | One data part containing `{ "error": "…" }` |
| `text/plain` or `text/*` | One text part containing serialized JSON | One text part |
| No supported format | Generic text guidance | The supplied text guidance |

The helper matches media types case-insensitively and ignores parameters.
`a2aReplyModes` returns three booleans, `text`, `data` and `supported`.
For a successful text message that JSON readers should also receive, use
an object such as `{ message: 'Ready' }`. The string form signals an error
to JSON-only readers.

The gateway adapts the returned parts to A2A 0.3 or 1.0. The HTTP `Accept`
header still selects the transport framing. These helpers are opt-in and
leave existing handlers and MCP responses unchanged.
