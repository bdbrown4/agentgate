import type { AgentGateway } from '../gateway.ts';
import { anonymousPrincipal } from '../middleware.ts';
import { text } from '../types.ts';

/**
 * Public agent guides: one description of what this site exposes to agents,
 * rendered as HTML (/agents), Markdown (/agents.md) and llms.txt.
 *
 * Everything here comes from data an unauthenticated caller can already see:
 * the anonymous view of the tool registry and the enabled surfaces. Scoped
 * tools are never named.
 */

export interface PublicGuideTool {
  name: string;
  title?: string;
  description?: string;
  /** Registered with in-browser agents through /webmcp.js. */
  browser: boolean;
  /** A human approval is part of the call path. */
  requiresApproval: boolean;
}

export interface PublicGuideFact {
  title: string;
  body: string;
}

export interface PublicDescription {
  name: string;
  description?: string;
  canonicalUrl: string;
  mcp?: { endpoint: string; transport: 'streamable-http' };
  a2a?: { endpoint: string };
  catalog?: string;
  /** The guide URLs that are enabled on this gateway. */
  guides: { agents?: string; agentsMarkdown?: string; llmsTxt?: string };
  tools: PublicGuideTool[];
  facts: PublicGuideFact[];
}

/** Options a host can pass instead of (or alongside) guides.facts. */
export interface PublicDescriptionOptions {
  facts?: PublicGuideFact[];
}

const ANONYMOUS = anonymousPrincipal();

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Build the shared public description from the gateway's anonymous view. */
export function buildPublicDescription(gateway: AgentGateway, options: PublicDescriptionOptions = {}): PublicDescription {
  const site = gateway.options.site;
  const surfaces = gateway.options.surfaces;
  const guides = gateway.options.guides ?? { agents: false, agentsMarkdown: false, llmsTxt: false, facts: [] };
  const facts = [...(guides.facts ?? []), ...(options.facts ?? [])].map((fact) => ({
    title: oneLine(fact.title),
    body: oneLine(fact.body),
  }));

  // Tools are only reachable through the MCP surface (MCP + WebMCP); when it
  // is off, listing them would describe something agents cannot call.
  const tools = !surfaces.mcp
    ? []
    : gateway.visibleTools(ANONYMOUS).map((tool) => ({
        name: tool.name,
        title: tool.title ?? tool.annotations?.title,
        description: tool.description,
        browser: true,
        requiresApproval: gateway.registeredPolicy(tool).requiresApproval,
      }));

  return {
    name: site.name,
    description: site.description,
    canonicalUrl: gateway.absolutePath('/'),
    ...(surfaces.mcp ? { mcp: { endpoint: gateway.absolutePath('/mcp'), transport: 'streamable-http' as const } } : {}),
    ...(surfaces.a2a ? { a2a: { endpoint: gateway.absolutePath('/a2a') } } : {}),
    ...(surfaces.aiCatalog ? { catalog: gateway.absolutePath('/.well-known/ai-catalog.json') } : {}),
    guides: {
      ...(guides.agents ? { agents: gateway.absolutePath('/agents') } : {}),
      ...(guides.agentsMarkdown ? { agentsMarkdown: gateway.absolutePath('/agents.md') } : {}),
      ...(surfaces.llmsTxt ? { llmsTxt: gateway.absolutePath('/llms.txt') } : {}),
    },
    tools,
    facts,
  };
}

function toolLine(tool: PublicGuideTool): string {
  const label = tool.title && tool.title !== tool.name ? `${tool.name} (${tool.title})` : tool.name;
  const notes = [tool.description, tool.browser ? 'browser agents' : undefined, tool.requiresApproval ? 'needs approval' : undefined]
    .filter((note): note is string => Boolean(note))
    .map(oneLine);
  return notes.length ? `${label}: ${notes.join(' - ')}` : label;
}

/** llms.txt rendered from the shared description (guides.llmsTxt). */
export function renderLlmsTxtGuide(description: PublicDescription): string {
  const lines: string[] = [`# ${description.name}`, ''];
  if (description.description) lines.push(`> ${description.description}`, '');

  const connect: string[] = [];
  if (description.mcp) connect.push(`- MCP server: ${description.mcp.endpoint} (${description.mcp.transport}, Streamable HTTP)`);
  if (description.a2a) connect.push(`- A2A agent: ${description.a2a.endpoint}`);
  if (description.catalog) connect.push(`- AI Catalog: ${description.catalog}`);
  if (connect.length) lines.push('## Connect', '', ...connect, '');

  lines.push('## Tools', '');
  if (description.tools.length) {
    for (const tool of description.tools) {
      const target = description.mcp ? `(${description.mcp.endpoint})` : '';
      lines.push(`- [${tool.name}]${target}: ${toolLine(tool)}`);
    }
  } else {
    lines.push('No tools are public.');
  }
  lines.push('');

  if (description.facts.length) {
    lines.push('## Host facts', '', ...description.facts.map((fact) => `- **${fact.title}**: ${fact.body}`), '');
  }

  const links = [
    description.guides.agents ? `- [Agents page](${description.guides.agents})` : undefined,
    description.guides.agentsMarkdown ? `- [Agents guide (Markdown)](${description.guides.agentsMarkdown})` : undefined,
  ].filter((line): line is string => Boolean(line));
  if (links.length) lines.push('## Guides', '', ...links, '');

  return lines.join('\n');
}

/** Markdown guide, also served at /agents.md and negotiated from /agents. */
export function renderAgentsMarkdown(description: PublicDescription): string {
  const lines: string[] = [`# ${description.name}`, ''];
  if (description.description) lines.push(`> ${description.description}`, '');
  lines.push(`Canonical URL: ${description.canonicalUrl}`, '');

  const connect: string[] = [];
  if (description.mcp) connect.push(`- MCP server: ${description.mcp.endpoint} (${description.mcp.transport}, Streamable HTTP)`);
  if (description.a2a) connect.push(`- A2A agent: ${description.a2a.endpoint}`);
  if (description.catalog) connect.push(`- AI Catalog: ${description.catalog}`);
  if (connect.length) {
    lines.push('## Connect', '', ...connect, '', 'Agents start at these endpoints; every tool is listed below.', '');
  }

  lines.push('## Tools', '');
  if (description.tools.length) {
    for (const tool of description.tools) lines.push(`- ${toolLine(tool)}`);
  } else {
    lines.push('No tools are public. Agents can still read this guide.');
  }
  lines.push('');

  if (description.facts.length) {
    lines.push('## Host facts', '');
    for (const fact of description.facts) lines.push(`- **${fact.title}**: ${fact.body}`);
    lines.push('');
  }

  const links = [
    description.guides.agents ? `- [Agents page](${description.guides.agents})` : undefined,
    description.guides.agentsMarkdown ? `- [Agents guide (Markdown)](${description.guides.agentsMarkdown})` : undefined,
    description.guides.llmsTxt ? `- [llms.txt](${description.guides.llmsTxt})` : undefined,
    description.catalog ? `- [AI Catalog](${description.catalog})` : undefined,
  ].filter((line): line is string => Boolean(line));
  if (links.length) lines.push('## Links', '', ...links, '');

  return lines.join('\n');
}

/** A self-contained HTML guide. No scripts, so it stays safe to cache. */
export function renderAgentsPage(description: PublicDescription): string {
  const e = escapeHtml;
  const section = (title: string, body: string) => (body ? `<section>\n<h2>${e(title)}</h2>\n${body}\n</section>\n` : '');

  const connect: string[] = [];
  if (description.mcp) {
    connect.push(`<p><strong>MCP server:</strong> <code>${e(description.mcp.endpoint)}</code> (Streamable HTTP)</p>`);
  }
  if (description.a2a) connect.push(`<p><strong>A2A agent:</strong> <code>${e(description.a2a.endpoint)}</code></p>`);
  if (description.catalog) connect.push(`<p><strong>AI Catalog:</strong> <a href="${e(description.catalog)}">${e(description.catalog)}</a></p>`);
  connect.push('<p>Agents connect to the endpoints above; the tools below are what an anonymous caller can already discover.</p>');

  const tools = description.tools.length
    ? `<ul>\n${description.tools
        .map((tool) => {
          const notes = [tool.description, tool.browser ? 'browser agents' : undefined, tool.requiresApproval ? 'needs approval' : undefined]
            .filter((note): note is string => Boolean(note))
            .map((note) => e(oneLine(note!)));
          const label = e(tool.name) + (tool.title && tool.title !== tool.name ? ` <span class="title">(${e(tool.title)})</span>` : '');
          return `<li><code>${label}</code>${notes.length ? `: ${notes.join(' - ')}` : ''}</li>`;
        })
        .join('\n')}\n</ul>`
    : '<p>No tools are public. Agents can still read this guide.</p>';

  const facts = description.facts.length
    ? `<dl>\n${description.facts.map((fact) => `<dt>${e(fact.title)}</dt>\n<dd>${e(fact.body)}</dd>`).join('\n')}\n</dl>`
    : '';

  const links = [
    description.guides.agentsMarkdown ? `<a href="${e(description.guides.agentsMarkdown)}">Agents guide (Markdown)</a>` : undefined,
    description.guides.llmsTxt ? `<a href="${e(description.guides.llmsTxt)}">llms.txt</a>` : undefined,
    description.catalog ? `<a href="${e(description.catalog)}">AI Catalog</a>` : undefined,
  ].filter((link): link is string => Boolean(link));

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agents · ${e(description.name)}</title>
<meta name="description" content="${e(description.description ?? `Agent guide for ${description.name}.`)}">
<link rel="canonical" href="${e(description.canonicalUrl)}">
<style>
body { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1.25rem; color: #1b1b1f; }
h1 { font-size: 2rem; margin-bottom: 0.25rem; }
h2 { font-size: 1.15rem; margin-top: 2rem; border-bottom: 1px solid #ddd; padding-bottom: 0.25rem; }
code { background: #f3f3f5; padding: 0.1rem 0.3rem; border-radius: 4px; }
.title { color: #555; }
footer { margin-top: 3rem; font-size: 0.9rem; color: #555; }
</style>
</head>
<body>
<main>
<h1>${e(description.name)}</h1>
${description.description ? `<p>${e(description.description)}</p>` : ''}
<p>This guide describes what the site exposes to AI agents.</p>
${section('Connect', connect.join('\n'))}
${section('Tools', tools)}
${section('Host facts', facts)}
<footer>${links.join(' · ') || e(description.canonicalUrl)}</footer>
</main>
</body>
</html>
`;
}

function response(body: string, contentType: string, extra: Record<string, string> = {}): Response {
  return new Response(body, { headers: { 'content-type': contentType, ...extra } });
}

/**
 * Whether an Accept header prefers Markdown over HTML for a page that has
 * both representations. Weighted per RFC 9110 (q-values, subtype wildcard,
 * full wildcard); ties and wildcards keep HTML, the primary representation.
 */
export function prefersMarkdown(accept: string | null | undefined): boolean {
  if (!accept) return false;
  const quality = new Map<string, number>();
  for (const part of accept.split(',')) {
    const [media, ...params] = part.trim().toLowerCase().split(';');
    const type = media.trim();
    if (!type) continue;
    const q = params.map((param) => param.trim()).find((param) => param.startsWith('q='));
    const value = q === undefined ? 1 : Number.parseFloat(q.slice(2));
    quality.set(type, Number.isFinite(value) ? value : 0);
  }
  const score = (type: string): number => {
    const [main] = type.split('/');
    return quality.get(type) ?? quality.get(main + '/*') ?? quality.get('*/*') ?? 0;
  };
  const markdown = score('text/markdown');
  return markdown > 0 && markdown > score('text/html');
}

function headOnly(res: Response): Response {
  return new Response(null, { status: res.status, headers: res.headers });
}

/**
 * Mount the opt-in guide routes. Hosts that already publish /agents (or a
 * custom layout) simply leave these off and call the renderers themselves.
 */
export function mountGuides(gateway: AgentGateway): void {
  const guides = gateway.options.guides;
  if (!guides) return;
  const describe = () => buildPublicDescription(gateway);

  if (guides.agents) {
    // The HTML guide negotiates to its Markdown twin when Accept prefers it;
    // Vary: Accept on both representations keeps caches honest.
    const page = (req: Request) =>
      prefersMarkdown(req.headers.get('accept'))
        ? response(renderAgentsMarkdown(describe()), 'text/markdown; charset=utf-8', { vary: 'Accept' })
        : response(renderAgentsPage(describe()), 'text/html; charset=utf-8', { vary: 'Accept' });
    gateway.route('GET', gateway.path('/agents'), page);
    gateway.route('HEAD', gateway.path('/agents'), (req) => headOnly(page(req)));
  }
  if (guides.agentsMarkdown) {
    const md = () => text(renderAgentsMarkdown(describe()), 'text/markdown; charset=utf-8');
    gateway.route('GET', gateway.path('/agents.md'), md);
    gateway.route('HEAD', gateway.path('/agents.md'), () => headOnly(md()));
  }
}
