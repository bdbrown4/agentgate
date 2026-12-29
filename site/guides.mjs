import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// One source for each guide's sidebar entry, search description and Markdown export.
const groups = [
  ['Getting started', [
    ['index', 'docs/', 'AgentGate documentation', 'Choose how to connect your application and check what an agent can see.'],
    ['languages', 'docs/languages/', 'Choose your language', 'Compare TypeScript, Python, C# and .NET, Go and Rust. Run your first example or use Doctor independently.'],
    ['quickstart', 'docs/quickstart/', 'Quickstart', 'Run a TypeScript gateway on Node.js, send a real MCP request and inspect the result on localhost.'],
    ['concepts', 'docs/concepts/', 'Core concepts', 'Understand the gateway, registry, tool policies, resources and prompts.'],
  ]],
  ['Protocols', [
    ['discovery', 'docs/discovery/', 'Discovery', 'Help clients find guides, cards and connection details from your own pages.'],
    ['mcp', 'docs/mcp/', 'MCP', 'Connect over HTTP, negotiate versions and call a tool with a verifiable response.'],
    ['webmcp', 'docs/webmcp/', 'WebMCP', 'Expose page-specific tools, reuse server tools and annotate a form for review.'],
    ['a2a', 'docs/a2a/', 'A2A', 'Publish a skill, accept messages and return useful replies to text and JSON clients.'],
  ]],
  ['Security', [
    ['authentication', 'docs/authentication/', 'Authentication', 'Choose API keys, JWT or OAuth and check which tools each caller can use.'],
  ]],
  ['Frameworks', [
    ['node', 'docs/node/', 'Node.js', 'Run a gateway on its own HTTP server or alongside existing routes.'],
    ['express', 'docs/express/', 'Express', 'Mount AgentGate middleware without intercepting your application routes.'],
    ['next', 'docs/next/', 'Next.js', 'Wire App Router methods to a gateway under a shared URL prefix.'],
    ['fetch', 'docs/fetch/', 'Fetch API', 'Integrate with a Request and Response handler and test it without opening a port.'],
  ]],
  ['Examples', [
    ['examples', 'examples/', 'Examples and recipes', 'Choose a working integration or follow a recipe from request to result.'],
    ['webmcp-search', 'examples/webmcp-search/', 'When does WebMCP need a gateway?', 'Compare a browser tool that ranks search results locally with an app that calls an existing MCP server through AgentGate.'],
    ['catalog', 'examples/catalog/', 'Compact catalog search', 'Keep a full result for browsing and offer a smaller answer for shortlists.'],
    ['handoff', 'examples/handoff/', 'Human approval', 'Keep a proposed change pending until an authorized person reviews the exact request.'],
    ['verification', 'examples/verification/', 'Integration tests', 'Exercise the public contract, negative cases and response budgets before deploying.'],
  ]],
];

export function guidePages(root) {
  return groups.flatMap(([group, entries]) => entries.map(([file, path, title, description]) => ({
    path, title, description, group,
    markdown: readFileSync(join(root, 'site', 'guides', file + '.md'), 'utf8').replace(/\r\n?/g, '\n'),
  })));
}
