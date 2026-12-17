# Discovery

A tool is useful only after a client finds it. Give a browser, a text reader and a protocol client a route from the same public page to the same set of capabilities.

## Trace a connection

The [quickstart](/docs/quickstart/) enables public guides and an MCP tool. With the server running, open these paths under `http://127.0.0.1:3000`.

| Path | What to look for |
| --- | --- |
| `/agents` | A human-readable guide with the public library tool |
| `/agents.md` | The guide as Markdown, including instructions and names |
| `/llms.txt` | A link map by default, or the richer guide when `guides.llmsTxt` is enabled |
| `/.well-known/ai-catalog.json` | Typed links for enabled services |
| `/mcp/server-card` | Public connection details including `remotes` and supported versions |
| `/.well-known/mcp-server-card.json` | Tool schemas visible to this caller, plus resources and prompts |
| `/webmcp.js` | Browser registration script for anonymous tools |

When enabled, A2A also publishes `/.well-known/agent-card.json`. Each path is relative to the configured gateway prefix. For example, a gateway mounted at `/agent` serves its catalog at `/agent/.well-known/ai-catalog.json`.

## Publish links on your homepage

The gateway can advertise its own routes. Your host controls the homepage. Add both HTTP links and HTML tags so a reader can find services with a HEAD request or a simple HTML fetch. Keep a visible guide link for people who want connection details.

This Fetch handler uses the [quickstart config](/docs/quickstart/) and the same metadata for HTML and Markdown. Mount it at `/` for GET and HEAD. Forward gateway paths separately with the [Fetch adapter pattern](/docs/fetch/).

```ts
import { agentDiscoveryHeaders, agentHeadTags, agentNotice } from '@bdbrown4/agentgate';
import { markdownPage } from '@bdbrown4/agentgate/markdown';
import { gateway } from './agentgate.config.ts';

export async function homepage(request: Request) {
  const page = { markdownUrl: '/' };
  const options = { page, absolute: true };
  const links = agentDiscoveryHeaders(gateway, options);
  const headers = new Headers();
  if (links.link) headers.set('Link', links.link);
  if (links.vary) headers.set('Vary', links.vary);

  const md = await markdownPage(request, {
    headers, tokens: true,
    render: () => '# Harbor Library\n\n[Agent guide](' +
      gateway.absolutePath('/agents.md') + ')\n',
  });
  if (md) return md;

  const html = '<!doctype html><html lang="en"><head>' +
    '<title>Harbor Library</title>' + agentHeadTags(gateway, options) +
    '</head><body><h1>Harbor Library</h1>' +
    agentNotice(gateway, options) + '</body></html>';
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(request.method === 'HEAD' ? null : html, { headers });
}
```

A reader sending `Accept: text/markdown` gets the Markdown body. A normal visit gets HTML. `Vary: Accept` keeps a shared cache from handing the second reader the first reader’s representation. If you also serve a dedicated `/index.md`, set `markdownUrl` to that path for clients that follow links without setting headers.

When adding these links to a page that already sets `Link` and `Vary`, supply their values as `link` and `vary` to `agentDiscoveryHeaders` so the helper can merge them. [Host-page discovery](/docs/guides/) covers route overrides and preloads.

## Choose what to cache

The connection card should give everyone the same endpoint. The tool card can change with the caller’s credentials. Preserve its private, no-store policy through proxies. Keep instructions, facts, titles and provider metadata safe to publish because they can be read without signing in.

## Check the deployed route

Fetch the public hostname through the same CDN a client uses. Replace the example URL with your own.

```sh
curl -sSI https://library.example/
curl -sS -i -H 'Accept: text/markdown' https://library.example/
npx @bdbrown4/agentgate doctor https://library.example/ --front-door --disable a2a
```

The library skips A2A checks because that service is disabled in the quickstart. Remove `--disable a2a` once you publish a skill.

Look for a catalog link on HEAD, the expected content type on GET, and a connection that reaches the intended host. If Doctor finds a file only by guessing its path, publish the missing link. If discovery is correct but no calls arrive, [count actual traffic](/docs/public-documents/) separately from this check.
