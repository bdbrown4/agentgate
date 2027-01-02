import { isRecord } from '../json-object.ts';
import type { PaymentMethod } from './contracts.ts';
import { assertMoney, type Money } from './money.ts';

type DispatchResult = Awaited<ReturnType<PaymentMethod['dispatch']>>;
export type ConfirmedDispatch = Extract<DispatchResult, { ok: true }>;
type PaymentStatus = Awaited<ReturnType<PaymentMethod['status']>>;

// JavaScript adapters and external services can violate the declared union.
// An unrecognized reply can never authorize settlement or release the hold.
export function readDispatchResult(value: unknown): DispatchResult {
  if (isRecord(value)) {
    const { ok, status, providerReference, definitive, reason } = value;
    if (
      ok === true &&
      (status === 'authorized' || status === 'captured') &&
      typeof providerReference === 'string' &&
      providerReference.length > 0
    ) {
      return { ok, status, providerReference };
    }
    if (ok === false && typeof definitive === 'boolean' && typeof reason === 'string') {
      return { ok, definitive, reason };
    }
  }
  return { ok: false, definitive: false, reason: 'Unverified dispatch' };
}

// A status lookup can report less than the authorized ceiling. A different
// currency, scale or network is never evidence about this payment.
export function readPaymentStatus(value: unknown, expected: Money): PaymentStatus {
  if (!isRecord(value)) return { state: 'unknown' };
  const { state, detail } = value;
  if (state !== 'failed' && state !== 'authorized' && state !== 'captured' && state !== 'refunded') {
    return { state: 'unknown' };
  }
  let amount: Money | undefined;
  if (value.amount !== undefined) {
    try {
      amount = assertMoney(value.amount, { allowZero: state === 'failed', maxMinor: expected.minor });
    } catch {
      return { state: 'unknown' };
    }
    const { code, decimals, network } = amount.format;
    if (
      code !== expected.format.code ||
      decimals !== expected.format.decimals ||
      network !== expected.format.network
    ) {
      return { state: 'unknown' };
    }
  }
  if (state === 'failed') return { state, detail: typeof detail === 'string' ? detail : undefined };
  return amount ? { state, amount } : { state };
}
