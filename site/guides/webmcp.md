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

Call `mountVisitPage` on entry with a function that reads the current selection. Keep the returned cleanup function and call it on exit. The loader removes registrations and cancels outstanding calls when aborted. For a gateway mounted under `/agent`, add `src: '/agent/webmcp.js'`. The loader requires a same-origin URL.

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

1. `window.toolManager` handles registration in the [WebMCP draft](https://webmachinelearning.github.io/webmcp/). The draft uses `document.modelContext` to discover and execute tools.
2. `document.modelContext` also supports registration in Chrome implementations that expose `registerTool` there.
3. `navigator.modelContext` is the fallback for older implementations. [Chrome deprecated it in 150.0.7861.0 and removed it in 152.0.7943.0](https://developer.chrome.com/docs/ai/webmcp/updates).

[Chrome’s early preview instructions](https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/webmcp) cover Chromium 146.0.7672.0 and later with WebMCP testing enabled. Check for the method in your target browser. A version number alone cannot tell you which API is enabled.

## Check registration and responses

1. Load the page in a compatible browser. Confirm the loader finds a registration method and fetches `/webmcp.js` once.
2. Check the anonymous tool list and the current tab’s selection. Change the selection, then read it again. A fresh value confirms the handler reads live state.
3. Inspect the actual form’s `toolname` and the input’s `toolparamdescription`. A JavaScript recorder watching only `registerTool` misses declarative forms entirely.
4. Navigate away, then return. Each active tool should appear once. Verify the form works with browser tools disabled too.

By default, calls include same-origin credentials and return the MCP result. A gateway whose browser tools all return public structured data can use `webMcp: { credentials: 'omit', result: 'structured' }`. In that mode missing structured data and tool failures throw. See [Catalogs & forms](/docs/storefront/) for transport limits and an editable form example.
