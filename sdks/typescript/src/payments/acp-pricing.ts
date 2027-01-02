import { isRecord } from '../json-object.ts';
import { assertMoney, money, moneyFormat } from './money.ts';
import { minorDigits } from './iso4217.ts';
import type {
  AcpFulfillmentSelection,
  AcpItem,
  AcpLineItem,
  AcpMerchantHost,
  AcpPricedItem,
  AcpSession,
  AcpStatus,
  AcpTotal,
} from './acp.ts';

export class InvalidCheckout extends Error {}

export function checkoutFormat(merchant: AcpMerchantHost) {
  const { currency } = merchant;
  return moneyFormat(currency, minorDigits(currency));
}

function assertItems(items: unknown): asserts items is AcpItem[] {
  if (!Array.isArray(items) || items.length === 0 || items.length > 500)
    throw new InvalidCheckout('line_items must have between 1 and 500 items');
  for (const item of items) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id)
      throw new InvalidCheckout('each line item needs an id');
    if (
      typeof item.quantity !== 'number' ||
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 1000
    )
      throw new InvalidCheckout('each line item needs an integer quantity 1-1000');
  }
}

function selections(raw: unknown, offered: unknown[], items: AcpItem[]): AcpFulfillmentSelection[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > offered.length)
    throw new InvalidCheckout('Invalid fulfillment options');
  const seen = new Set<string>(),
    assigned = new Set<string>(),
    known = new Set(items.map((i) => i.id));
  return raw.map((choice) => {
    const legacy = typeof choice === 'string';
    const kind = isRecord(choice) && typeof choice.type === 'string' ? choice.type : undefined;
    const details = kind && isRecord(choice) && Object.hasOwn(choice, kind) ? choice[kind] : undefined;
    const id = legacy ? choice : isRecord(details) && details.option_id;
    if (typeof id !== 'string' || !id || seen.has(id))
      throw new InvalidCheckout('Invalid fulfillment selection');
    seen.add(id);
    const matches = offered.filter((o) => isRecord(o) && o.id === id);
    const option = matches[0];
    if (
      matches.length !== 1 ||
      !isRecord(option) ||
      typeof option.type !== 'string' ||
      (!legacy && kind !== option.type)
    ) {
      throw new InvalidCheckout('Unknown fulfillment option');
    }
    const itemIds: string[] = [];
    if (isRecord(details) && 'item_ids' in details) {
      const ids = details.item_ids;
      if (!Array.isArray(ids) || !ids.length) throw new InvalidCheckout('Expected item IDs for fulfillment');
      for (const key of ids) {
        if (typeof key !== 'string' || !known.has(key) || assigned.has(key)) {
          throw new InvalidCheckout('An item must exist and may only be assigned once');
        }
        assigned.add(key);
        itemIds.push(key);
      }
    }
    return { type: option.type, optionId: id, itemIds };
  });
}

/** Price and total from the host; validates that the totals add up. */
export async function priceCheckout(
  merchant: AcpMerchantHost,
  items: unknown,
  offered: unknown[],
  selected: unknown,
): Promise<{ lineItems: AcpLineItem[]; totals: AcpTotal[] }> {
  assertItems(items);
  const selectedOptions = selections(selected, offered, items);
  const lineItems = await merchant.lineItems(items.map(({ id, quantity }) => ({ id, quantity })));
  if (!Array.isArray(lineItems) || lineItems.length === 0)
    throw new Error('the merchant priced no line items');
  const basket = (lines: AcpItem[]) => lines.map(({ id, quantity }) => JSON.stringify([id, quantity])).sort();
  if (JSON.stringify(basket(items)) !== JSON.stringify(basket(lineItems))) {
    throw new Error('the merchant priced different line items');
  }
  for (const line of lineItems) {
    if (!Number.isSafeInteger(line.unit_amount) || line.unit_amount < 0)
      throw new Error('unit_amount must be a non-negative integer in minor units');
  }
  const totals = await merchant.totals(structuredClone(lineItems), selectedOptions);
  assertMoney(money(totals.total, moneyFormat(totals.currency, minorDigits(totals.currency))));
  for (const amount of [totals.subtotal, totals.tax ?? 0, totals.shipping ?? 0, totals.discount ?? 0]) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('invalid total component');
  }
  const subtotalOf = (line: AcpPricedItem) => line.unit_amount * line.quantity;
  const subtotal = lineItems.reduce((sum, line) => sum + subtotalOf(line), 0);
  if (totals.subtotal !== subtotal)
    throw new Error('totals.subtotal does not equal the sum of the line items');
  const expected = subtotal + (totals.tax ?? 0) + (totals.shipping ?? 0) - (totals.discount ?? 0);
  if (totals.total !== expected)
    throw new Error(`totals.total ${totals.total} is not subtotal + tax + shipping - discount (${expected})`);
  if (totals.currency !== merchant.currency)
    throw new Error(`totals currency '${totals.currency}' is not the merchant currency`);
  // The wire shape is the official schema's Total[] (not an object), and
  // every line item carries its own totals - both are required fields.
  const priced = lineItems.map((line) => ({
    id: line.id,
    item: { id: line.id },
    ...(line.name !== undefined ? { name: line.name } : {}),
    quantity: line.quantity,
    unit_amount: line.unit_amount,
    totals: [
      { type: 'items_base_amount' as const, display_text: 'Item(s) total', amount: subtotalOf(line) },
      { type: 'total' as const, display_text: 'Total', amount: subtotalOf(line) },
    ],
  }));
  const totalsLines: AcpTotal[] = [
    { type: 'items_base_amount', display_text: 'Item(s) total', amount: subtotal },
    ...(totals.discount
      ? [{ type: 'discount' as const, display_text: 'Discount', amount: -totals.discount }]
      : []),
    { type: 'subtotal', display_text: 'Subtotal', amount: subtotal - (totals.discount ?? 0) },
    ...(totals.shipping
      ? [{ type: 'fulfillment' as const, display_text: 'Fulfillment', amount: totals.shipping }]
      : []),
    ...(totals.tax ? [{ type: 'tax' as const, display_text: 'Tax', amount: totals.tax }] : []),
    { type: 'total', display_text: 'Total', amount: totals.total },
  ];
  return { lineItems: priced, totals: totalsLines };
}

/** The 'total' line of a session's totals, in minor units. */
export function totalOf(session: AcpSession): number {
  return session.totals.find((line) => line.type === 'total')?.amount ?? 0;
}

export function initialStatus(merchant: AcpMerchantHost, session: AcpSession): AcpStatus {
  if (session.line_items.length === 0) return 'incomplete';
  if (merchant.handlers().length === 0) return 'not_ready_for_payment';
  return 'ready_for_payment';
}

export async function signTerms(
  merchant: AcpMerchantHost,
  session: AcpSession,
  revision: number,
): Promise<string | undefined> {
  if (!merchant.signCheckout) return undefined;
  return merchant.signCheckout({
    id: session.id,
    merchant: merchant.name,
    currency: session.currency,
    line_items: session.line_items.map((line) => ({
      id: line.id,
      quantity: line.quantity,
      unit_amount: line.unit_amount,
      subtotal: line.unit_amount * line.quantity,
    })),
    total: totalOf(session),
    revision,
  });
}
