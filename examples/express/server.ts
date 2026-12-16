// A tiny todo app that is also a full agent gateway, in one file.
import express from 'express';
import { createAgentGateway, expressMiddleware, agentDiscoveryHeaders, agentHeadTags, agentNotice } from '@bdbrown4/agentgate';

declare const process: { env: Record<string, string | undefined> };

const todos = new Map<string, { id: string; title: string; done: boolean }>([
  ['t1', { id: 't1', title: 'Buy tortillas', done: false }],
]);

const gateway = createAgentGateway({
  site: { name: 'Todo Express', url: 'http://localhost:8788', description: 'A todo list with an agent gateway.' },
  rateLimit: { max: 300 },

  mcp: {
    tools: [
      {
        name: 'list_todos',
        public: true,
        description: 'List every todo.',
        inputSchema: { type: 'object', properties: {} },
        handler: () => ({
          content: [{ type: 'text', text: [...todos.values()].map((t) => `${t.done ? '[x]' : '[ ]'} ${t.id}: ${t.title}`).join('\n') }],
        }),
      },
      {
        name: 'add_todo',
        public: true, // Local in-memory demo only. Scope writes in a real app.
        description: 'Add a todo by title.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        handler: ({ title }: { title: string }) => {
          const id = `t${todos.size + 1}`;
          todos.set(id, { id, title, done: false });
          return { content: [{ type: 'text', text: `added ${id}: ${title}` }] };
        },
      },
    ],
  },

  a2a: {
    skills: [{ id: 'todos', name: 'Todos', description: 'Manage the todo list.' }],
    onMessage: (message: { role: string; parts: { kind: string; text?: string }[] }) => ({
      kind: 'message',
      messageId: crypto.randomUUID(),
      role: 'agent',
      parts: [{ kind: 'text', text: `I heard: ${message.parts.map((part: { text?: string }) => part.text).join(' ')}` }],
    }),
  },

  // Opt in to generated guides: /agents, /agents.md and a rich /llms.txt.
  guides: { agents: true, agentsMarkdown: true, llmsTxt: true, facts: [{ title: 'Data', body: 'Todos are in memory and reset on restart.' }] },
});

const app = express();

// The host's own homepage. Discovery helpers advertise only what exists,
// merge any Link/Vary values the page already sets, and never load
// /webmcp.js (the host decides that separately, exactly once).
type HostResponse = {
  getHeader(name: string): number | string | string[] | undefined;
  setHeader(name: string, value: string): void;
  type(value: string): { send(body: string): void };
};
app.get('/', (_req: unknown, res: HostResponse) => {
  const headers = agentDiscoveryHeaders(gateway, {
    link: res.getHeader('link') as string | undefined,
    vary: res.getHeader('vary') as string | undefined,
  });
  if (headers.link) res.setHeader('link', headers.link);
  if (headers.vary) res.setHeader('vary', headers.vary);
  res
    .type('html')
    .send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Todo Express</title>
${agentHeadTags(gateway)}
</head>
<body>
<h1>Todo Express</h1>
<p>This app is also an agent gateway.</p>
${agentNotice(gateway)}
</body>
</html>`);
});

app.use(expressMiddleware(gateway));
const port = Number(process.env.PORT ?? 8788);
app.listen(port, () => console.log(`express example on http://localhost:${port}`));
