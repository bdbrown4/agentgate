# WebMCP

A remote tool knows what is in your application. A browser tool can also see what the user has selected in this tab. Keep shared data on the server and use browser-local operations for state that belongs to the page.

> **Preview.** Browser support varies. Keep the normal controls usable and test the target browser before relying on registration.

## Load the remote tools

The gateway publishes `/webmcp.js` when MCP is enabled. An AI catalog link tells a reader the script exists. The page must still load it. For a static page that needs all public tools, include it once.

```html
<script defer src="/webmcp.js"></script>
```

For an app with client-side navigation, use the lifecycle-aware loader below instead. Choose one approach on a page to avoid duplicate registration.

## Register a page-specific tool

On a library page a visitor can select a branch before looking up hours. Read that selection locally and expose the shared `get_hours` lookup through the same loader.

```ts
import { loadWebMcp } from '@bdbrown4/agentgate/webmcp';

export function mountVisitPage(readBranch: () => string) {
  const controller = new AbortController();
  void loadWebMcp({
    signal: controller.signal,
    allow: ['get_hours'],
    async extend({ register }) {
      await register({
        name: 'selected_branch',
        description: 'Read the branch selected on this page.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
      }, () => ({ branch: readBranch() }));
    },
  }).catch(() => console.warn('Browser tools unavailable'));
  return () => controller.abort();
}
```

Call `mountVisitPage` on entry with a function that reads the current selection. Keep the returned cleanup function and call it on exit. Aborting asks the browser to remove the registrations, stops new calls through this bridge and cancels in-flight fetches. Local handlers doing asynchronous work should observe their execution signal. Cancellation cannot undo a change the server already made. For a gateway mounted under `/agent`, add `src: '/agent/webmcp.js'`. The loader requires a same-origin URL.

Omit `allow` to register the entire anonymous manifest. An empty array leaves only the tools you add locally. The allowlist controls what the page offers. Enforce actual access on the server. Never put a server API key in this script.

## Fill a form for human review

Some operations already have an appropriate interface. Use `webMcpForm` to annotate the existing form and its named controls. The following JSX assumes an application route that accepts a reviewed reading-room request.

```tsx
import { webMcpForm } from '@bdbrown4/agentgate/forms';

export function RoomForm({ open }: { open: boolean }) {
  const { form, field } = webMcpForm({
    name: 'request_room',
    description: 'Fill in the reading room request for the visitor to review.',
    enabled: open,
    reservedNames: ['get_hours', 'selected_branch'],
  });
  return (
    <form {...form} method="post" action="/rooms/request">
      <label>
        Number of readers
        <input type="number" required min={1} max={6}
          {...field('readers', { description: 'Number attending, from 1 to 6.' })} />
      </label>
      <button type="submit" disabled={!open}>Request a room</button>
    </form>
  );
}
```

The helper leaves submission to the visitor. The server must authorize the requester and validate the final values and capacity. When disabled or when a tool name conflicts, ordinary field names stay intact and the helper omits the WebMCP attributes.

## How the loader chooses a browser API

`loadWebMcp` uses the first object in this order with a callable `registerTool` method. If none qualifies, the loader skips fetching the script.

1. `window.toolManager` is the registration surface in the [WebMCP Community Group draft](https://webmachinelearning.github.io/webmcp/). It groups the description, schemas and annotations under `naturalLanguageProperties`.
2. `document.modelContext` registers tools with top-level fields in [Chrome’s experimental API](https://developer.chrome.com/docs/ai/webmcp/updates).
3. `navigator.modelContext` is a fallback for older implementations. Chrome removed this path in 152.0.7943.0.

The managed loader calls `waitForToolsUntil` when the provider offers it so that the browser can wait for asynchronous registration. Test for the methods you use. A browser version alone cannot tell you which features are enabled.

## Discover and call a registered tool

Registration is the page's job. A client that wants to inspect the page has a separate choice to make. The [December 24 draft](https://github.com/webmachinelearning/webmcp/pull/435) moved discovery to `ToolSource`. Chrome builds with the earlier API can still offer `getTools()` on `document.modelContext`.

| Browser API | Find tools in this tab | Invoke a tool |
| --- | --- | --- |
| Draft | `const source = new ToolSource(window, { signal })`, then inspect `source.tools` | `await tool.execute(input)` |
| Chrome 155.0.8052.0 and later with the earlier API | `const tools = await document.modelContext.getTools()` | `await document.modelContext.executeTool(tool, input)` |
| Earlier builds with `getTools` | `const ctx = document.modelContext ?? navigator.modelContext`, then `await ctx.getTools()` | `await ctx.executeTool(tool, JSON.stringify(input))` |

In the first Chrome preview we tested, `navigator.modelContext` could register tools but had no `getTools()` method. Chrome 146 exposed a separate `navigator.modelContextTesting` interface for test runs. Keep that interface out of application code.

With `ToolSource`, listen for `change` and check the current list immediately. The list can start empty or change after a route transition. Read the latest list when choosing a tool, bound the wait and abort the observer when done. The observer and the page's registrations have separate lifetimes.

Pass the browser's own tool object to `executeTool`. Chrome [changed its input format](https://developer.chrome.com/docs/ai/webmcp/updates) after it moved registration from `navigator` to `document`. Choose the argument format for the build under test before dispatch. Some builds return JSON text for an object result. With `ToolSource`, use the returned value directly. A rejected handler can surface as `ToolExecutionError`. Never retry an invocation through another API just because it failed. The first attempt may already have changed state.

For single-page apps, test registering the same tool name again after leaving a route. In [one Canary build](/docs/compatibility/#webmcp-browser-results), a stale name blocked a new registration until a full page reload. For a tool shared across the app, register it once and read current state on each call. For a route-specific tool, keep its lifetime scoped to that route and retain the normal UI as a fallback.

## Upgrade an existing page

TypeScript 4.3.1 and AgentGate Connect 1.3.1 keep both loading paths. Update the gateway and refresh any cached copy of `/webmcp.js`. Keep the existing `loadWebMcp` call or deferred script tag.

In structured mode, a declared output schema now reaches both `modelContext` and `window.toolManager`. In raw mode the tool still returns the full MCP envelope. For the draft API, an explicit `readOnlyHint: true` maps to `effectHint: 'none'` unless the page supplies its own effect hint. The [browser results](/docs/compatibility/#webmcp-browser-results) compare the releases.

Browser hints describe expected behavior. Keep authorization and approval checks in the application.

## Check registration and responses

1. Load the page in a compatible browser. Confirm the loader finds a registration method and fetches `/webmcp.js` once.
2. Check the anonymous tool list and the current tab’s selection. Change the selection, then read it again. A fresh value confirms the handler reads live state.
3. Inspect the actual form’s `toolname` and the input’s `toolparamdescription`. A JavaScript recorder watching only `registerTool` misses declarative forms entirely. In Chrome 159 and Canary 162 we enabled declarative WebMCP separately to test the form. Check that filling the fields waits for the visitor to submit.
4. Abort the page's registration signal. In a test fixture, confirm a retained tool can no longer issue requests or call a local handler. Check the browser list separately, then navigate back and look for duplicate registrations.
5. Verify the form works with browser tools disabled too. To test results and side effects across protocols, use [contract tests](/docs/contract-testing/).

By default, calls include same-origin credentials and return the MCP result. A gateway whose browser tools all return public structured data can use `webMcp: { credentials: 'omit', result: 'structured' }`. In that mode missing structured data and tool failures throw. See [Catalogs & forms](/docs/storefront/) for transport limits and an editable form example.
