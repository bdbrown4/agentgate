import type { AgentGateway } from '../gateway.ts';
import { text } from '../types.ts';
import { buildPublicDescription, renderLlmsTxtGuide } from './guides.ts';

/**
 * llms.txt (https://llmstxt.org): a markdown map of the site for LLMs.
 * Lines: H1 site name, blockquote summary, then H2 sections of links.
 */
export function renderLlmsTxt(options: {
  name: string;
  description?: string;
  links?: { title: string; url: string; note?: string }[];
}): string {
  const lines: string[] = [`# ${options.name}`, ''];
  if (options.description) lines.push(`> ${options.description}`, '');
  if (options.links?.length) {
    lines.push('## Links', '');
    for (const link of options.links) {
      lines.push(`- [${link.title}](${link.url})${link.note ? `: ${link.note}` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function mountLlmsTxt(gateway: AgentGateway): void {
  gateway.route('GET', gateway.path('/llms.txt'), () => {
    // guides.llmsTxt opts into the shared description (tools, facts, guide
    // links); without it the original link map is preserved exactly.
    if (gateway.options.guides?.llmsTxt) {
      return text(renderLlmsTxtGuide(buildPublicDescription(gateway)), 'text/markdown; charset=utf-8');
    }
    const links: { title: string; url: string; note?: string }[] = [];
    if (gateway.options.surfaces.mcp) {
      links.push({ title: 'MCP server', url: gateway.absolutePath('/mcp'), note: 'tools for agents, Streamable HTTP' });
      links.push({ title: 'WebMCP script', url: gateway.absolutePath('/webmcp.js'), note: 'registers our tools with in-browser agents' });
    }
    if (gateway.options.surfaces.a2a) links.push({ title: 'A2A agent', url: gateway.absolutePath('/a2a'), note: 'delegate tasks to our agent' });
    if (gateway.options.surfaces.aiCatalog) links.push({ title: 'AI Catalog', url: gateway.absolutePath('/.well-known/ai-catalog.json'), note: 'machine-readable index of everything we expose' });

    return text(
      renderLlmsTxt({
        name: gateway.options.site.name,
        description: gateway.options.site.description,
        links,
      }),
      'text/markdown; charset=utf-8',
    );
  });
}
