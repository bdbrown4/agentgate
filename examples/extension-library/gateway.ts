/**
 * The library example's gateway: a plugin, a custom identity adapter (library
 * card numbers instead of API keys) and a custom approval channel (a slip at
 * the desk) - three public extension points in one small project.
 */
import { createAgentGateway } from '../../sdks/typescript/src/index.ts';
import { libraryPlugin } from './library-plugin.ts';

/** Stand-in for the library's card database. */
const cards: Record<string, { name: string; scopes: string[] }> = {
  'LIB-1001': { name: 'Patron Rivera', scopes: ['loans:write'] },
  'LIB-2002': { name: 'Librarian Okafor', scopes: ['loans:write', 'fines:waive'] },
  'LIB-3003': { name: 'Desk supervisor Lee', scopes: ['fines:review'] },
};

export interface DeskSlip {
  id: string;
  url: string;
  tool: string;
}

/** Slips the approval channel wrote, newest last. */
export const deskSlips: DeskSlip[] = [];

export function createLibraryGateway() {
  const gateway = createAgentGateway({
    site: { name: 'Mentor Public Reading Room', url: 'https://library.example' },
    auth: {
      // The token is the library card number: the host owns identity.
      verify: (token) => {
        const card = Object.hasOwn(cards, token) ? cards[token] : undefined;
        return card ? { id: `card:${token}`, name: card.name, scopes: card.scopes, anonymous: false } : undefined;
      },
    },
    approvals: {
      require: ['loans__waive_fine'],
      // Replace these test cards with your signed-in staff session.
      // A slip identifies the request. Only a separate reviewer can decide it.
      separateRequester: true,
      authenticateApprover: (req) => {
        const token = req.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
        const card = token && Object.hasOwn(cards, token) ? cards[token] : undefined;
        return card?.scopes.includes('fines:review') ? { id: `card:${token}`, name: card.name } : undefined;
      },
      channels: [{
        name: 'desk-slip',
        deliver: async (request) => {
          deskSlips.push({ id: request.id, url: request.url, tool: request.tool });
          return undefined; // fall back to the default MCP notice
        },
      }],
    },
  });
  gateway.use(libraryPlugin({
    loans: { 'b-7': { title: 'The Overstory', due: '2026-12-20', renewals: 0 } },
    fines: { 'b-7': 3.5 },
  }));
  return gateway;
}
