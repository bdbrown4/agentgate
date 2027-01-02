# Extending AgentGate

Start with the [public TypeScript exports](../sdks/typescript/src/index.ts)
and [package entry points](../sdks/typescript/package.json). Import them
through `@bdbrown4/agentgate` or its documented subpaths. If an extension
requires a private module or a core edit, please report it.

Run the [extension tests](../sdks/typescript/test/extensions.test.ts)
or try the [plugin and custom store example](../examples/extension/).

## Plugins

[Register, inspect and retire a named tool in all five languages](native-plugins.md).

A plugin is a plain object. `gateway.use(plugin, options?)` runs `setup` once and
every registration becomes live for the next request.

```ts
import { createAgentGateway, type GatewayPlugin } from '@bdbrown4/agentgate';

const gateway = createAgentGateway({
  site: { name: 'Kitchen', url: 'https://kitchen.example' },
});

export const myPlugin: GatewayPlugin = {
  name: 'inventory',
  namespace: 'inv',
  setup(api) {
    const uri = 'inv://skus';
    const skus = ['flour', 'yeast'];
    api.tool({
      name: 'lookup',
      public: true,
      description: 'List the catalog SKUs.',
      inputSchema: { type: 'object', additionalProperties: false },
      handler: () => ({ content: [{ type: 'text', text: skus.join(', ') }] }),
    });
    api.resource({
      uri, name: 'skus', mimeType: 'text/plain',
      read: () => ({ contents: [{ uri, text: skus.join('\n') }] }),
    });
    api.skill({ id: 'inventory', name: 'Inventory', description: 'List catalog SKUs.' });
  },
};

gateway.use(myPlugin);
```

### Registration rules

- The example registers `inv__lookup`. To disable the prefix, use
  `gateway.use(myPlugin, { namespace: false })` **instead of** the last line.
- Tools, prompts and skills get the `<namespace>__` prefix. **Resource URIs never
  do** — a URI is identity, not a name.
- Duplicate names throw `RegistryConflictError` (exported), whose `key`,
  `existingOwner` and `newOwner` say exactly who collided. Use a namespace and
  the collision disappears.
- `registry.tools.ownerOf(name)` answers who registered a tool (`config` for
  tools from `createAgentGateway({ mcp: { tools } })`).
- Registrations go through the same validator as startup config, so a plugin
  cannot sneak in a tool that would have been rejected at startup.

## Schemas

`inputSchema` accepts plain JSON Schema or any [Standard Schema](https://standardschema.dev)
value (Zod, Valibot, ArkType, …). Standard Schemas are converted for `tools/list`
and validated before the handler runs; validation failures come back as tool
errors that quote the issue messages. Pass `mcp.jsonSchema` to control the
conversion shown to clients.

## Hooks

`hooks.beforeToolCall(ctx)` runs before the handler and may return a result to
short-circuit it (caching, fixtures). `hooks.afterToolCall(ctx, result)` runs
after and may replace the result. Order per call: before → handler → after.

## Cancellation

Every handler receives `ctx.signal`, an `AbortSignal`. A tool's `timeoutMs`
aborts it when the deadline passes; long-running work should watch the signal
and stop early. The signal is never already-aborted for a fresh call.

## Authorization

Declare `public: true` for a public tool or supply `scopes: ['x:read']` for a
restricted tool. Callers need every required scope. The default access
policy rejects a missing declaration at registration. Requiring sign-in on
the endpoint also applies to public tools.

Discovery filters tools for the caller. A direct call to a hidden tool gets
the same JSON-RPC `-32602` response as a call to an unknown name. In
particular, this response omits the tool's required scopes and input schema.

## Redaction

Handler errors are redacted by default: callers see a generic message, never
your exception text (which may hold connection strings or customer data). Set
`exposeErrors: true` only in development. Keep secrets out of event logs too:
`onEvent` receives audit metadata (tool, principal, ok), never arguments.

## Stores

Implement `get`, `set`, `delete`, `take`, `incr`, `list` and `clear` for the
base `StateStore` interface. Choose the atomic operations needed by the
[features you enable](multi-instance.md#state-inventory).

- **Approvals require all three guarantees at startup.** Implement atomic
  `take`, `add` and `compareAndSet`. Declare `takeIsAtomic: true` only if
  reading and deleting a single-use record is one atomic operation. The
  gate refuses a missing guarantee. Use `list` for the one-time upgrade
  of a legacy pending counter.
- `add` creates a value only if no live value exists. `compareAndSet` replaces
  an existing value only if it still equals the expected JSON value. A
  missing or expired key must fail the comparison. Run each operation
  inside the storage engine so a second worker can never interleave a write.
- `incr` atomically creates a counter at 1 or increments it. Apply its TTL
  in seconds on creation only. OAuth also needs atomic `take`.
- For Redis, `getDel`, `getdel` or `eval` supplies atomic consumption.
  Conditional updates also need `eval`. For a starting point see the
  [TypeScript adapter tests](../sdks/typescript/test/extensions.test.ts).

## The conformance kit

The [store checks](../examples/extension/conformance/state-store-conformance.ts)
call `clear()`. **Use a disposable, isolated namespace.** Run
`checkStore(name, store, { approvals: true, expiry: true })` to test the
approval requirements and expiry alongside the base contract. Inspect
`failures` and test races across real workers before deployment. The file
example demonstrates quotas for one process. It lacks all three approval
guarantees. Run the base checks against the samples with the following command.

```bash
node --experimental-strip-types examples/extension/conformance/run.ts
```

or import it from your own test and assert `failures` is empty.

## Identity adapters

`auth.verify(token, req)` returns a `Principal` (`{ id, name, scopes, tenant?, anonymous }`)
or `undefined`. `authenticators` is the pluggable list form for several identity
sources; the resolution order is API key → built-in OAuth → `verify` →
`authenticators` → 401.

## The consumer project

`examples/extension/` is a separate project that only uses the public surface:

```bash
npm run test:extensions
npx tsc -p examples/extension/tsconfig.json --noEmit
npx tsc -p examples/extension-library/tsconfig.json --noEmit
```

It contains a namespaced plugin with scoped tools (`order-notes-plugin.ts`), a
custom JSON-file `StateStore` (`file-store.ts`), a gateway that wires both
(`gateway.ts`) and a consumer test (`extension.test.ts`).

`examples/extension-library/` is a second, unrelated domain using the same
public surface from a different angle: a lending-library plugin
(`library-plugin.ts`, tools `loans__renew`, `loans__waive_fine`, `loans__list`),
an example card database, a desk slip for human approval and a test of the
complete round trip (`library.test.ts`). A supervisor authenticates separately
and submits the token from the approval form. Replace the test card numbers
with real account and staff-session checks before deploying an integration.

## Upgrading

The package follows semver. To upgrade:

```bash
npm install @bdbrown4/agentgate@latest
npx @bdbrown4/agentgate check        # loads your config and reports problems
npx @bdbrown4/agentgate doctor <site-url>   # checks the deployed site end to end
npm test                   # your own suite, against the new version
```

Review the [upgrade guide](migration.md) for changes to identity, approvals,
storage and payments. Check [protocol support](compatibility.md) for the
release you intend to deploy.

## Tool metadata

A tool can carry a human `title` and MCP `annotations`:

```ts
import type { AgentGateway } from '@bdbrown4/agentgate';

export function registerOrders(gateway: AgentGateway) {
  gateway.registry.tools.register({
    name: 'list_orders',
    scopes: ['orders:read'],
    title: 'List orders',
    description: 'List recent orders.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object' },
    handler: async () => ({ content: [{ type: 'text', text: '...' }] }),
  });
}
```

They are advertised verbatim in `tools/list` and the caller-specific tool card
(explicit `false` values included). Hints are **descriptive**: the gateway's
authorization, approval and scope decisions never read them, so a client that
trusts `readOnlyHint` is trusting the tool author, not a security control.

