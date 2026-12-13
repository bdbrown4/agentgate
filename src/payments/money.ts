// ── Payments: shared contracts and invariants (P0) ──────────────────
//
// One optional feature: nothing here runs unless a host configures it.
// A free gateway never imports a provider, registers a payment route or
// advertises payment support.
//
// Profiles are composable and never share an invented wire format:
//   AP2  - Agent Payments Protocol: verify checkout/payment mandates,
//          report role-specific receipts (this module verifies; the
//          credential provider and processor stay independent).
//   ACP  - Agentic Commerce Protocol: the merchant checkout session
//          lifecycle (prices, inventory, handler, order stay the
//          merchant's).
//   MPP  - Machine Payments Protocol: one-time paid HTTP resources and
//          MCP tools (a configured method verifies and returns evidence).
//
// Every money-moving path reuses the gateway's existing building blocks -
// ToolPolicy, OperationJournal, authenticated principals, approval
// decisions, StateStore and audit hooks - rather than parallel ones.
//
// Money is exact: integer minor units plus an explicit currency/asset,
// precision and (for assets) network. No floats, no silent conversion.

/** A currency or asset with its scale. Two decimals is NOT assumed. */
export interface MoneyFormat {
  /** ISO 4217 code ('USD', 'JPY', 'KWD') or an asset symbol ('USDC'). */
  code: string;
  /** Digits after the decimal point: USD 2, JPY 0, KWD 3, USDC 6. */
  decimals: number;
  /** Chain or network for non-fiat assets, e.g. 'eip155:8453'. Fiat has none. */
  network?: string;
}

/** An exact amount. `minor` is in the smallest unit of `format`. */
export interface Money {
  /** Integer minor units (USD cents, JPY yen, KWD fils, USDC micro-units). */
  minor: number;
  format: MoneyFormat;
}

const FORMAT_PATTERN = /^[A-Z][A-Z0-9]{1,15}$/;

/** Throws on a malformed format: the caller configured it, so fail loudly. */
export function moneyFormat(code: string, decimals: number, network?: string): MoneyFormat {
  if (!FORMAT_PATTERN.test(code)) throw new Error(`Invalid money code '${code}': expected A-Z0-9, 2-16 chars`);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error(`Invalid decimals for ${code}: ${decimals} (expected an integer 0-18)`);
  }
  if (network !== undefined && !/^[a-z0-9][a-z0-9:._-]*$/i.test(network)) {
    throw new Error(`Invalid network '${network}' for ${code}`);
  }
  return network ? { code, decimals, network } : { code, decimals };
}

const sameFormat = (a: MoneyFormat, b: MoneyFormat): boolean =>
  a.code === b.code && a.decimals === b.decimals && (a.network ?? '') === (b.network ?? '');

/** Build an exact amount. Rejects non-integers and negatives. */
export function money(minor: number, format: MoneyFormat): Money {
  if (!Number.isSafeInteger(minor)) throw new Error(`Amount must be an integer number of minor units, got ${minor}`);
  if (minor < 0) throw new Error(`Amount must not be negative, got ${minor}`);
  return { minor, format };
}

/** Add same-currency amounts. Mixed currencies are an error, never a conversion. */
export function addMoney(a: Money, b: Money): Money {
  if (!sameFormat(a.format, b.format)) {
    throw new Error(`Cannot add ${a.format.code} and ${b.format.code}: currencies must match exactly`);
  }
  return money(a.minor + b.minor, a.format);
}

/** Check a money value is well formed and within an optional cap. */
export function assertMoney(value: unknown, options: { maxMinor?: number; allowZero?: boolean } = {}): Money {
  if (!value || typeof value !== 'object') throw new Error('Expected a Money object');
  const { minor, format } = value as Partial<Money>;
  if (typeof minor !== 'number' || !Number.isSafeInteger(minor) || minor < 0) {
    throw new Error(`Invalid Money.minor: ${String(minor)} (expected a non-negative safe integer)`);
  }
  if (!options.allowZero && minor === 0) throw new Error('Amount must be greater than zero');
  if (options.maxMinor !== undefined && minor > options.maxMinor) {
    throw new Error(`Amount ${minor} exceeds the allowed maximum ${options.maxMinor}`);
  }
  if (!format || typeof format.code !== 'string' || !FORMAT_PATTERN.test(format.code)) {
    throw new Error(`Invalid Money.format.code: ${String(format?.code)}`);
  }
  if (typeof format.decimals !== 'number' || !Number.isInteger(format.decimals) || format.decimals < 0 || format.decimals > 18) {
    throw new Error(`Invalid Money.format.decimals: ${String(format?.decimals)}`);
  }
  return { minor, format: { code: format.code, decimals: format.decimals, ...(format.network ? { network: format.network } : {}) } };
}

/**
 * Parse a decimal string ('25.98') into exact minor units for a format.
 * Never goes through a float: digits are split textually.
 */
export function parseMoney(text: string, format: MoneyFormat): Money {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match) throw new Error(`Malformed amount '${text}'`);
  const [, sign, whole, fraction = ''] = match;
  if (sign) throw new Error(`Amount must not be negative: '${text}'`);
  if (fraction.length > format.decimals) {
    throw new Error(`Amount '${text}' has ${fraction.length} decimals; ${format.code} allows ${format.decimals}`);
  }
  const padded = fraction.padEnd(format.decimals, '0');
  return money(Number(`${whole}${padded}`), format);
}

/** Format minor units for display, exactly. */
export function formatMoney(value: Money): string {
  const { minor, format } = value;
  const digits = String(minor).padStart(format.decimals + 1, '0');
  const whole = format.decimals === 0 ? digits : digits.slice(0, -format.decimals);
  const fraction = format.decimals === 0 ? '' : `.${digits.slice(-format.decimals)}`;
  return `${whole}${fraction} ${format.code}${format.network ? ` (${format.network})` : ''}`;
}

/** The JSON form used inside canonical terms: no ambiguity, no floats. */
export function moneyToJSON(value: Money): { minor: number; code: string; decimals: number; network?: string } {
  return {
    minor: value.minor,
    code: value.format.code,
    decimals: value.format.decimals,
    ...(value.format.network ? { network: value.format.network } : {}),
  };
}

// ── Payment actions and permissions ─────────────────────────────────
//
// Each business action has its own permission. A read or quote grant can
// never confer spending authority: the checks below are per action and
// the "spending" actions are a closed set.

export type PaymentAction = 'read' | 'quote' | 'authorize' | 'pay' | 'capture' | 'cancel' | 'refund';

/** Actions that can move money, directly or later (authorize holds funds). */
export const SPENDING_ACTIONS: ReadonlySet<PaymentAction> = new Set(['authorize', 'pay', 'capture', 'refund']);

/** The scope name for an action, e.g. 'payments:pay'. */
export const paymentScope = (action: PaymentAction): string => `payments:${action}`;

/**
 * Which actions a set of granted scopes permits. 'read' also covers
 * 'quote' (a quote is a read of a price); nothing else is implied.
 */
export function actionsFromScopes(scopes: readonly string[]): Set<PaymentAction> {
  const granted = new Set<PaymentAction>();
  for (const scope of scopes) {
    const action = scope.startsWith('payments:') ? (scope.slice('payments:'.length) as PaymentAction) : undefined;
    if (action && ['read', 'quote', 'authorize', 'pay', 'capture', 'cancel', 'refund'].includes(action)) granted.add(action);
  }
  if (granted.has('read')) granted.add('quote');
  return granted;
}

/** Throws unless the scopes allow exactly this action. */
export function requirePaymentScope(scopes: readonly string[], action: PaymentAction): void {
  if (!actionsFromScopes(scopes).has(action)) {
    throw new Error(`Missing scope ${paymentScope(action)} (a ${action} grant does not follow from any other)`);
  }
}
