/**
 * A sample gateway plugin, written the way an extension author would:
 * only the public `GatewayPlugin` / `PluginApi` types from the package.
 *
 *   gateway.use(orderNotesPlugin({ notes: ['...'] }))
 *
 * The plugin gets its own namespace, so its tool is served as
 * `notes__add_note` and can never collide with another plugin's `add_note`.
 */
import type { GatewayPlugin, PluginApi } from '../../sdks/typescript/src/gateway.ts';

export interface OrderNotesOptions {
  /** Notes already on file, keyed by order id. */
  notes?: Record<string, string[]>;
  /** Scope required to read and write notes. Default 'notes:write'. */
  scope?: string;
}

export function orderNotesPlugin(options: OrderNotesOptions = {}): GatewayPlugin {
  const notes = new Map(Object.entries(options.notes ?? {}).map(([id, list]) => [id, [...list]]));
  const scope = options.scope ?? 'notes:write';

  return {
    name: 'order-notes',
    namespace: 'notes',
    setup(api: PluginApi) {
      api.tool({
        name: 'add_note',
        description: 'Attach a note to an order.',
        scopes: [scope],
        inputSchema: {
          type: 'object',
          properties: { orderId: { type: 'string' }, note: { type: 'string' } },
          required: ['orderId', 'note'],
        },
        handler: (args) => {
          const { orderId, note } = args as { orderId: string; note: string };
          if (!orderId || !note) return { content: [{ type: 'text', text: 'orderId and note are required' }], isError: true };
          notes.set(orderId, [...(notes.get(orderId) ?? []), note]);
          return { content: [{ type: 'text', text: `saved ${(notes.get(orderId) ?? []).length} note(s) on ${orderId}` }] };
        },
      });

      api.tool({
        name: 'list_notes',
        description: 'List the notes on an order.',
        scopes: [scope],
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
        handler: (args) => {
          const { orderId } = args as { orderId: string };
          const list = notes.get(orderId) ?? [];
          return { content: [{ type: 'text', text: list.length ? list.join('\n') : `no notes on ${orderId}` }] };
        },
      });

      api.skill({ id: 'order-notes', name: 'Order notes', description: 'Read and write notes on orders.' });
    },
  };
}
