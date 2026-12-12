/**
 * Synthetic merchant data for the reference console. Two independent
 * connectors share one gateway so the console can show that permissions
 * stay separate: catalog (read) and calendar (read) are granted separately.
 */

export type Product = { id: string; name: string; price: number; stock: number };

export const catalog: Product[] = [
  { id: 'kettle-01', name: 'Stainless kettle', price: 34, stock: 12 },
  { id: 'pan-12', name: '12-inch skillet', price: 49, stock: 6 },
  { id: 'board-maple', name: 'Maple cutting board', price: 22, stock: 20 },
  { id: 'thermo-pro', name: 'Pro thermometer', price: 19, stock: 0 },
  { id: 'apron-wax', name: 'Waxed apron', price: 28, stock: 8 },
];

export const searchCatalog = (query: string): Product[] => {
  const q = query.trim().toLowerCase();
  if (!q) return catalog;
  return catalog.filter((p) => p.name.toLowerCase().includes(q) || p.id.includes(q));
};

export type Slot = { date: string; slots: string[] };

const availability: Slot[] = [
  { date: '2026-12-15', slots: ['09:00', '11:30', '14:00'] },
  { date: '2026-12-16', slots: ['10:00', '15:30'] },
  { date: '2026-12-17', slots: ['08:30', '12:00', '16:00'] },
];

export const slotsFor = (date: string): string[] =>
  availability.find((a) => a.date === date)?.slots ?? [];

/** The synthetic accounts a person can sign in as - no passwords in a demo. */
export const merchantUsers = [
  { id: 'user-sam', name: 'Sam Rivera', role: 'Owner' },
  { id: 'user-jo', name: 'Jo Park', role: 'Manager' },
];

export type QuoteDraft = {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  total: number;
};

export const draftQuote = (productId: string, quantity: number): QuoteDraft | undefined => {
  const product = catalog.find((p) => p.id === productId);
  if (!product || quantity < 1 || quantity > product.stock) return undefined;
  return {
    productId,
    productName: product.name,
    quantity,
    unitPrice: product.price,
    total: product.price * quantity,
  };
};
