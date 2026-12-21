import type { JsonSchema } from '../validate.ts';

export interface Operation {
  name: string;
  capability: 'catalog.search' | 'catalog.lookup' | 'cart' | 'checkout' | 'order';
  /** Relative to /ucp, e.g. /carts/{id}/cancel. */
  path: string;
  method: 'GET' | 'PUT' | 'POST';
  mutation: boolean;
  /** Omitted for GET and cancel operations. */
  body?: 'cart' | 'checkout' | 'catalog';
  schema?: JsonSchema;
  run: (input: OperationInput) => Promise<Record<string, unknown>>;
}

export interface OperationInput {
  platform: string;
  transport: 'rest' | 'mcp';
  request: Request;
  rawBody: Uint8Array;
  signal: AbortSignal;
  id?: string;
  idempotencyKey?: string;
  /** Merchant handlers selected for this checkout, never supplied by the caller. */
  paymentHandlerIds?: ReadonlySet<string>;
  body: Record<string, unknown>;
}

/** Deliver a safe public error code, message and status on either UCP transport. */
export class UcpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'UcpError';
    this.status = status;
    this.code = code;
  }
}
