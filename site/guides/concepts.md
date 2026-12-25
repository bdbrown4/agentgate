# Core concepts

A gateway combines application operations with the rules for discovering and calling them. Start with one operation you can explain, test and authorize on its own.

## Follow a request

1. A client learns the MCP URL from a [discovery document](/docs/discovery/) or a connection configured by the user.
2. The gateway resolves the caller’s identity. `tools/list` returns operations visible to that caller.
3. The client sends `tools/call` with a name and arguments. AgentGate checks access before validating the input. A configured approval can pause the action here.
4. The handler checks application rules and performs the work. In the TypeScript gateway, use `ctx.principal` for ownership checks and pass `ctx.signal` to cancellable operations.
5. The gateway checks successful structured results against any declared output schema and returns the response in the negotiated format.

An [embedded gateway](/docs/languages/) passes the authenticated principal to the handler directly in TypeScript, Python, .NET, Go or Rust. See [inputs, hooks and results](/docs/native-tools/) to follow execution in the four native previews.

When you choose the [private service option](/docs/connect/), the gateway verifies the public caller and uses a separate service credential to reach a private MCP handler in [your language](/docs/languages/). That credential identifies the gateway. A private handler that needs a shopper’s identity must establish it separately before returning account data.

Create a gateway once per worker. Rebuilding it on every request loses local sessions, rate counters and other in-memory state. See [multi-instance deployments](/docs/multi-instance/) for storage choices when requests reach different workers.

## Choose the right primitive

| Need | Register | Client request |
| --- | --- | --- |
| Look up hours for a particular day | Tool with an input schema and `handler` | `tools/call` |
| Read a visitor policy | Resource with a URI and `read` | `resources/read` |
| Provide reusable visit-planning instructions | Prompt with a name and `get` | `prompts/get` |
| Delegate a conversation or task | A2A skill and message handler | [SendMessage](/docs/a2a/) |
| Read a selection in the current tab | Browser-local tool | [WebMCP](/docs/webmcp/) |

A prompt can suggest an operation. A resource supplies context. Invoking either leaves the decision to make a separate tool call to the client.

## Add a resource and a prompt

The [quickstart](/docs/quickstart/) exports `library`. In a second module, reuse its tool list and add two public pieces of context.

```ts
import { createAgentGateway } from '@bdbrown4/agentgate';
import { library } from './agentgate.config.ts';

const uri = 'library://harbor/visiting';
export const gateway = createAgentGateway({
  ...library,
  mcp: {
    ...library.mcp,
    resources: [{
      uri,
      name: 'Visiting the branch',
      mimeType: 'text/plain',
      read: () => ({
        contents: [{
          uri, mimeType: 'text/plain',
          text: 'Bring a library card to borrow books. Visitors can read on site.',
        }],
      }),
    }],
    prompts: [{
      name: 'plan_visit',
      description: 'Plan a weekend library visit.',
      get: () => ({
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: 'Ask which weekend day I prefer, then use get_hours.',
          },
        }],
      }),
    }],
  },
});
```

Use the new module’s `gateway` in the adapter. `resources/list` includes the URI and `prompts/list` includes `plan_visit`. Request `resources/read` or `prompts/get` to retrieve the content.

Both entries omit `scopes`, so anyone who can access the endpoint can read them. Since 3.4, you can restrict [resources and prompts](/docs/permissions/#resources-and-prompts) individually. For example, add `scopes: ['library:staff']` to a staff resource and configure an identity source. The gateway checks access when listing and reading that resource. For account-specific records, use a scoped tool and enforce ownership inside its handler.

## Make access explicit

Every tool needs an intentional access decision by default in 3.x. Use `public: true` for public information or `scopes: ['loans:read']` for a protected lookup with an identity source. An API key or token with the right scope might belong to a different account. Authorize the specific record before reading it.

`readOnlyHint`, `idempotentHint` and related annotations describe behavior to clients. Your handler must actually honor those claims. A read-only quote, a draft that changes state and a final purchase deserve separate names and separate checks.

## Grow the registry deliberately

Tools are keyed by name, resources by URI, prompts by name and A2A skills by ID. Registering an existing key causes a conflict. Use namespaced [plugins](/docs/extending/) to group functionality from different teams. Replace a registered tool through the registry when its policy changes. Mutating its policy in place can cause the gateway to refuse calls.

For handlers in other services, [federation](/docs/federation/) lets you import a selected set. Keep remote destinations in server configuration. A request should select a reviewed operation and its arguments.
