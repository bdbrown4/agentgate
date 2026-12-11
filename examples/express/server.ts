// A tiny todo app that is also a full agent gateway, in one file.
import express from 'express';
import { createAgentGateway, expressMiddleware } from '@bdbrown4/agentgate';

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
        description: 'List every todo.',
        inputSchema: { type: 'object', properties: {} },
        handler: () => ({
          content: [{ type: 'text', text: [...todos.values()].map((t) => `${t.done ? '[x]' : '[ ]'} ${t.id}: ${t.title}`).join('\n') }],
        }),
      },
      {
        name: 'add_todo',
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
});

const app = express();
app.use(expressMiddleware(gateway));
const port = Number(process.env.PORT ?? 8788);
app.listen(port, () => console.log(`express example on http://localhost:${port}`));
