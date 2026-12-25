/**
 * A consumer project wiring a sample plugin and a custom store adapter into
 * the gateway - the whole point of X1: no private imports, no core edits.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentGateway } from '../../sdks/typescript/src/index.ts';
import { MemoryStore } from '../../sdks/typescript/src/index.ts';
import { createFileStore } from './file-store.ts';
import { orderNotesPlugin } from './order-notes-plugin.ts';

/** The JSON-file store when a path is given, otherwise the built-in memory store. */
export const createStore = (path?: string) => (path ? createFileStore(path) : new MemoryStore());

export const createShopGateway = (options: { storePath?: string } = {}) => {
  const gateway = createAgentGateway({
    site: { name: 'Notes Shop', url: 'https://notes.example' },
    state: createStore(options.storePath ?? join(tmpdir(), 'agentgate-notes-store.json')),
    auth: {
      // A stand-in for your real identity provider: the token is the principal id.
      verify: (token) => token === 'staff-token'
        ? { id: 'staff-1', name: 'Sam Staff', anonymous: false, scopes: ['notes:write'] }
        : undefined,
    },
    mcp: { tools: [{ name: 'catalog', description: 'Public catalog.', public: true, inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', text: 'kettle-01 Stainless kettle 34' }] }) }] },
  });
  gateway.use(orderNotesPlugin({ notes: { 'order-1': ['left at front desk'] } }));
  return gateway;
};
