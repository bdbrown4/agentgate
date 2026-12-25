// Serve the whole-corpus agent over HTTP.
//
//   CORPUS_ROOTS="/path/to/blog/content,/path/to/portfolio/src" npm run contextmax
//
// The gateway exposes /llms.txt, the AI Catalog, /mcp (ask_corpus,
// corpus_stats), /a2a and /webmcp.js exactly like any other agentgate app.
import { createServer } from 'node:http';
import { catalogLinkTag, nodeHandler } from '../../sdks/typescript/src/index.ts';
import { corpusSummary, loadCorpus, type CorpusRoot } from './corpus.ts';
import { createContextmaxGateway } from './gateway.ts';
import { createSavant } from './savant.ts';

const port = Number(process.env.PORT ?? 8792);

function rootsFromEnv(): CorpusRoot[] {
  const raw = process.env.CORPUS_ROOTS ?? '.';
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [dir, extensions] = entry.split('|');
      return { path: dir, extensions: extensions ? extensions.split(/[;:]/).map((ext) => (ext.startsWith('.') ? ext : `.${ext}`)) : undefined };
    });
}

const corpus = await loadCorpus(rootsFromEnv());
const savant = process.env.SUBQ_API_KEY ? createSavant() : null;
const gateway = createContextmaxGateway({ corpus, savant });
const handler = nodeHandler(gateway);

const home = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Whole-Corpus Agent</title>
  ${catalogLinkTag(gateway)}
  <style>
    body { font-family: system-ui, sans-serif; max-width: 680px; margin: 60px auto; padding: 0 16px; line-height: 1.55; color: #222; }
    code, pre { background: #f2f2f2; padding: 2px 5px; border-radius: 4px; }
    pre { padding: 12px; overflow-x: auto; }
    li { margin: 4px 0; }
    .dim { color: #777; }
  </style>
</head>
<body>
  <h1>Whole-Corpus Agent</h1>
  <p>Every question sends the <strong>entire corpus</strong> to ${savant ? `SubQ Savant (${savant.model})` : 'the model'} in one request. No chunking. No retrieval. No RAG.</p>
  <p class="dim">Corpus: ${corpusSummary(corpus)}</p>
  <h2>Ask it</h2>
  <pre>curl -s http://localhost:${port}/mcp \\
  -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"ask_corpus","arguments":{"question":"What spans multiple documents?"}}}'</pre>
  <h2>Agent surfaces</h2>
  <ul>
    <li><a href="/llms.txt">llms.txt</a> - markdown map for LLMs</li>
    <li><a href="/.well-known/ai-catalog.json">ai-catalog.json</a> - AI Catalog</li>
    <li><a href="/.well-known/agent-card.json">agent-card.json</a> - A2A agent card</li>
    <li><a href="/.well-known/mcp-server-card.json">mcp-server-card.json</a> - MCP server card</li>
    <li><code>POST /mcp</code> - MCP tools: ask_corpus, corpus_stats</li>
    <li><code>POST /a2a</code> - A2A JSON-RPC</li>
    <li><a href="/webmcp.js">webmcp.js</a> - WebMCP browser script</li>
  </ul>
</body>
</html>`;

createServer((req, res) => {
  if ((req.url === '/' || req.url === '/index.html') && req.method === 'GET') {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(home);
    return;
  }
  void handler(req, res);
}).listen(port, () => {
  console.log(`Whole-corpus agent on http://localhost:${port}`);
  console.log(`Corpus: ${corpusSummary(corpus)} from ${corpus.roots.join(', ')}`);
  console.log(`Model: ${savant ? savant.model : 'none (set SUBQ_API_KEY)'}`);
});
