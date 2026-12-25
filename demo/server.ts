import { createServer } from 'node:http';
import { catalogLinkTag, nodeHandler } from '../sdks/typescript/src/index.ts';
import { gateway } from './config.ts';

const port = Number(process.env.PORT ?? 8787);
const handler = nodeHandler(gateway);

const home = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mentor Kitchen Supply</title>
  ${catalogLinkTag(gateway)}
  <style>
    body { font-family: system-ui, sans-serif; max-width: 640px; margin: 60px auto; padding: 0 16px; line-height: 1.55; color: #222; }
    code { background: #f2f2f2; padding: 2px 5px; border-radius: 4px; }
    li { margin: 4px 0; }
  </style>
</head>
<body>
  <h1>Mentor Kitchen Supply</h1>
  <p>Commercial kitchen supplies for restaurants in Northeast Ohio. This page is the demo app for <strong>agentgate</strong>.</p>
  <h2>Agent surfaces</h2>
  <ul>
    <li><a href="/llms.txt">llms.txt</a> - markdown map for LLMs</li>
    <li><a href="/.well-known/ai-catalog.json">ai-catalog.json</a> - AI Catalog (agent artifacts)</li>
    <li><a href="/.well-known/agent-card.json">agent-card.json</a> - A2A agent card</li>
    <li><a href="/.well-known/mcp-server-card.json">mcp-server-card.json</a> - MCP server card</li>
    <li><code>POST /mcp</code> - MCP (Streamable HTTP)</li>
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
  console.log(`Mentor Kitchen Supply demo listening on http://localhost:${port}`);
  console.log('Agent surfaces: /llms.txt  /.well-known/ai-catalog.json  /.well-known/agent-card.json  /mcp  /a2a  /webmcp.js');
});
