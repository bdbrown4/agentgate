# Extending AgentGate

Everything here is the **public** surface: the exports of `@bdbrown4/agentgate`
(`src/index.ts`), the documented adapter entry points (`@bdbrown4/agentgate/state/sqlite`,
`/state/postgres`, `/state/redis`, `/importers/openapi`), and the types exported
from `gateway.ts`, `registry.ts` and `types.ts`. If an extension needs a private
module or a core edit, that is a bug in this document — report it.

The runnable fixture suite for every contract below is `test/extensions.test.ts`.
The sample plugin, custom store and consumer project are in `examples/extension/`.

## Plugins

[Register, inspect and retire a named tool in all five languages](native-plugins.md).

A plugin is a plain object. `gateway.use(plugin, options?)` runs `setup` once and
every registration becomes live for the next request.

```ts
import type { GatewayPlugin, PluginApi } from '@bdbrown4/agentgate';

export const myPlugin: GatewayPlugin = {
  name: 'inventory',        // required: shows up in conflict messages
  namespace: 'inv',         // optional: prefixes tool/prompt/skill names
  setup(api: PluginApi) {
    api.tool({ name: 'lookup', public: true, description: '…', inputSchema: {…}, handler: (args, ctx) => ({…}) });
    api.resource({ uri: 'inv://skus', name: 'skus', mimeType: 'text/plain', read: () => ({ contents: [{ uri: 'inv://skus', text: '…' }] }) });
    api.skill({ id: 'inventory', name: 'Inventory', description: '…' });
  },
};
gateway.use(myPlugin, { namespace: false }); // per-call override of the namespace
```

### Registration rules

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

A tool is one of three things:

- `public: true` — anyone, including anonymous callers.
- `scopes: ['x:read']` — only principals holding every scope.
- neither — private: hidden from every listing and refused on call.

`tools/list`, the server card and discovery all use the same decision, so what a
caller sees is exactly what it can call. Anonymous callers are refused with an
error that names the missing scope.

## Redaction

Handler errors are redacted by default: callers see a generic message, never
your exception text (which may hold connection strings or customer data). Set
`exposeErrors: true` only in development. Keep secrets out of event logs too:
`onEvent` receives audit metadata (tool, principal, ok), never arguments.

## Stores

A `StateStore` is what makes approvals, quotas, tasks and OAuth state durable
and shared. Implement `get`, `set`, `delete`, `take`, `incr`, `list`, `clear`;
`compareAndSet` is optional but production adapters should implement it
(without it, approval decisions fall back to a non-atomic get+set). `take`
backs single-use codes and approvals, so it must be one atomic operation when
the store is used for approvals; the store declares that with
`takeIsAtomic: true` and the gateway refuses to enable approvals otherwise.
The Redis adapter sets it when the client exposes `getDel` (node-redis) or
`getdel` (ioredis) or `EVAL`; with none of those it falls back to get+del and
flags itself non-atomic.
`incr` is the shared quota counter: atomic, creating at 1, TTL in **seconds**
applied only on creation. `compareAndSet` swaps only an existing key whose JSON
value equals `expected`; it never creates. The conformance tests in
`test/extensions.test.ts` run against `MemoryStore` and `createSqliteStore` and
are the contract to copy for your adapter.

## The conformance kit

`examples/extension/conformance/state-store-conformance.ts` exports
`checkStore(name, store, { expiry? })`: it runs every line of the contract
above against your adapter (round-trip, overwrite, delete, incr, single-use
take, concurrent takes, prefix list, compareAndSet including the
cannot-create rule and the one-winner race, `takeIsAtomic`, optional TTL
expiry, clear) and returns `{ passed, failures }` instead of stopping at the
first problem. Run it against the sample stores:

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
node --experimental-strip-types --test examples/extension/extension.test.ts
npx tsc -p examples/extension/tsconfig.json --noEmit
```

It contains a namespaced plugin with scoped tools (`order-notes-plugin.ts`), a
custom JSON-file `StateStore` (`file-store.ts`), a gateway that wires both
(`gateway.ts`) and a consumer test (`extension.test.ts`).

`examples/extension-library/` is a second, unrelated domain using the same
public surface from a different angle: a lending-library plugin
(`library-plugin.ts`, tools `loans__renew`, `loans__waive_fine`, `loans__list`),
a custom identity adapter (a library card number instead of an API key), a
custom approval channel (a slip at the desk) and a test that drives the whole
approval round trip (`library.test.ts`).

## Upgrading

The package follows semver. To upgrade:

```bash
npm install @bdbrown4/agentgate@latest
npx agentgate check        # loads your config and reports problems
npx agentgate doctor <site-url>   # checks the deployed site end to end
npm test                   # your own suite, against the new version
```

Behavior changes that need a migration are collected in `docs/migration.md`
(for example, per-caller `tools/list` visibility is the one deliberate change
since 0.1). Protocol support per release is in `docs/compatibility.md`, and the
2.1 adoption and rollback steps are in its "2.1 metadata corrections" section.

## Tool metadata

A tool can carry a human `title` and MCP `annotations`:

```ts
gateway.registry.tools.register({
  name: 'list_orders',
  scopes: ['orders:read'],
  title: 'List orders',
  description: 'List recent orders.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { type: 'object' },
  handler: async () => ({ content: [{ type: 'text', text: '...' }] }),
});
```

They are advertised verbatim in `tools/list` and the caller-specific tool card
(explicit `false` values included). Hints are **descriptive**: the gateway's
authorization, approval and scope decisions never read them, so a client that
trusts `readOnlyHint` is trusting the tool author, not a security control.

