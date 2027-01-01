import { isRecord } from '../json-object.ts';
import type { PaymentMethod } from './contracts.ts';
import { assertMoney } from './money.ts';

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

export function readPaymentStatus(value: unknown): PaymentStatus {
  if (!isRecord(value)) return { state: 'unknown' };
  const { state, amount, detail } = value;
  if (state === 'failed') return { state, detail: typeof detail === 'string' ? detail : undefined };
  if (state !== 'authorized' && state !== 'captured' && state !== 'refunded') return { state: 'unknown' };
  if (amount === undefined) return { state };
  try {
    return { state, amount: assertMoney(amount, { allowZero: true }) };
  } catch {
    return { state: 'unknown' };
  }
}
