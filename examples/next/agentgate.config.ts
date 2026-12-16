import { createAgentGateway } from '@bdbrown4/agentgate';

const todos: { id: string; title: string; done: boolean }[] = [{ id: 't1', title: 'Buy tortillas', done: false }];

// basePath '/agent' because the catch-all route lives at app/agent/[...path].
export const gateway = createAgentGateway({
  site: {
    name: 'Next Todo',
    url: 'http://localhost:3100',
    description: 'A Next.js todo app with an agent gateway.',
  },
  basePath: '/agent',

  mcp: {
    tools: [
      {
        name: 'list_todos',
        public: true,
        description: 'List every todo.',
        inputSchema: { type: 'object', properties: {} },
        handler: () => ({
          content: [{ type: 'text', text: todos.map((t) => `${t.done ? '[x]' : '[ ]'} ${t.id}: ${t.title}`).join('\n') }],
        }),
      },
      {
        name: 'add_todo',
        public: true, // Local in-memory demo only. Scope writes in a real app.
        description: 'Add a todo by title.',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
        handler: ({ title }: { title: string }) => {
          const todo = { id: `t${todos.length + 1}`, title, done: false };
          todos.push(todo);
          return { content: [{ type: 'text', text: `added ${todo.id}: ${title}` }] };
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

  // Opt in to generated guides under the base path: /agent/agents,
  // /agent/agents.md and a rich /agent/llms.txt.
  guides: { agents: true, agentsMarkdown: true, llmsTxt: true },
});
