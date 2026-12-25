/**
 * A second, unrelated domain for the extension surface: a lending library.
 *
 * Everything here is public API - `GatewayPlugin` / `PluginApi` - exactly as a
 * third-party would write it. The tools land under the `loans` namespace, so
 * `renew` is served as `loans__renew` and can never collide with another
 * plugin's `renew`.
 */
import type { GatewayPlugin, PluginApi } from '../../sdks/typescript/src/gateway.ts';

export interface Loan {
  title: string;
  due: string;
  renewals: number;
}

export interface LibraryOptions {
  /** Checked-out books, keyed by book id. */
  loans?: Record<string, Loan>;
  /** Outstanding fines in dollars, keyed by book id. */
  fines?: Record<string, number>;
  /** How many times one loan may be renewed. Default 2. */
  renewLimit?: number;
}

export function libraryPlugin(options: LibraryOptions = {}): GatewayPlugin {
  const loans = new Map(Object.entries(options.loans ?? {}));
  const fines = new Map(Object.entries(options.fines ?? {}));
  const limit = options.renewLimit ?? 2;

  return {
    name: 'library',
    namespace: 'loans',
    setup(api: PluginApi) {
      api.tool({
        name: 'renew',
        description: 'Renew a checked-out book for 14 more days.',
        scopes: ['loans:write'],
        inputSchema: { type: 'object', properties: { bookId: { type: 'string' } }, required: ['bookId'] },
        handler: (args) => {
          const { bookId } = args as { bookId: string };
          const loan = loans.get(bookId);
          if (!loan) return { content: [{ type: 'text', text: `no loan for ${bookId}` }], isError: true };
          if (loan.renewals >= limit) {
            return { content: [{ type: 'text', text: `${bookId} is out of renewals (${limit}); return it to the desk.` }], isError: true };
          }
          const due = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
          const updated = { ...loan, due, renewals: loan.renewals + 1 };
          loans.set(bookId, updated);
          return { content: [{ type: 'text', text: `renewed ${bookId} "${loan.title}" until ${due} (renewal ${updated.renewals}/${limit})` }] };
        },
      });

      api.tool({
        name: 'waive_fine',
        description: 'Waive an outstanding fine on a book (needs a librarian approval).',
        scopes: ['fines:waive'],
        requiresApproval: true,
        inputSchema: { type: 'object', properties: { bookId: { type: 'string' } }, required: ['bookId'] },
        handler: (args) => {
          const { bookId } = args as { bookId: string };
          const fine = fines.get(bookId) ?? 0;
          if (!fine) return { content: [{ type: 'text', text: `no fine on ${bookId}` }] };
          fines.set(bookId, 0);
          return { content: [{ type: 'text', text: `waived $${fine.toFixed(2)} on ${bookId}` }] };
        },
      });

      api.tool({
        name: 'list',
        description: 'List loans and fines.',
        scopes: ['loans:write'],
        inputSchema: { type: 'object' },
        handler: () => ({
          content: [{
            type: 'text',
            text: [...loans.entries()].map(([id, loan]) => `${id}: ${loan.title}, due ${loan.due}, renewals ${loan.renewals}${fines.get(id) ? `, fine $${(fines.get(id) ?? 0).toFixed(2)}` : ''}`).join('\n') || 'no loans',
          }],
        }),
      });
    },
  };
}
