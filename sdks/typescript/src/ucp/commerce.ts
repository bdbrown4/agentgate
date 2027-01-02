import { isDeepStrictEqual } from 'node:util';
import { hashArguments } from '../approval.ts';
import { type JsonSchema, validateJsonSchema } from '../validate.ts';
import { https } from './authority.ts';
import { type Operation, type OperationInput, UcpError } from './operations.ts';
import { isRecord as record } from '../json-object.ts';

type Data = Record<string, unknown>;
type Result<T> = T | Promise<T>;
type Action = 'create' | 'get' | 'update' | 'complete' | 'cancel';
type Resource = 'cart' | 'checkout' | 'order';

/** Provide the host with the operation, signed bytes and resource to authorize. */
export interface UcpCommerceRequest extends Omit<OperationInput, 'paymentHandlerIds'> {
  operation: string;
}

/** Include the verified principal in each authorized merchant operation. */
export interface UcpCommerceContext extends UcpCommerceRequest {
  /** Stable, verified identity returned by the host's authorization decision. */
  principal: string;
}

/** Add the caller's idempotency key to a merchant write. */
export interface UcpCommerceMutation extends UcpCommerceContext {
  idempotencyKey: string;
}

/** The replay store gets no authorization headers, payment data or request bytes. */
export interface UcpReplayKey {
  platform: string;
  principal: string;
  operation: string;
  id?: string;
  idempotencyKey: string;
  fingerprint: string;
}

type Read = (ctx: UcpCommerceContext) => Result<Data>;
type Write = (ctx: UcpCommerceMutation) => Result<Data>;
interface Lifecycle { create: Write; get: Read; update: Write; cancel: Write }

/**
 * Trusted merchant code supplies authorization, storage and all business
 * decisions. Return public UCP records without the transport's ucp envelope.
 * Resolve items and prices from the merchant's own state on every mutation.
 */
export interface UcpCommerce {
  /**
   * Verify credentials, operation permission AND ownership of every resource,
   * including cart_id on conversion. Return a verified principal or null to
   * deny. A pinned platform name or a session ID alone is never a credential.
   */
  authorize: (ctx: UcpCommerceRequest) => Result<string | null>;
  /**
   * Required for mutations. Atomically journal the key by platform + principal,
   * persist and replay the result, and reject a different fingerprint on reuse.
   * Coordinate with the underlying write, including uncertain payment outcomes.
   */
  executeOnce?: (key: UcpReplayKey, run: () => Promise<Data>) => Promise<Data>;
  /** Either implement all four cart operations or return an HTTPS continue_url on creation. */
  cart?: Lifecycle | { create: Write; get?: never; update?: never; cancel?: never };
  checkout?: Lifecycle & {
    /** Recheck the approved snapshot and ownership atomically at the point of commit. */
    complete: (ctx: UcpCommerceMutation & { approvedCheckout: Data }) => Result<Data>;
  };
  /** Required for checkout. Verify buyer consent bound to this principal, current terms and payment. */
  approveCompletion?: (ctx: UcpCommerceMutation, current: Data) => Result<boolean>;
  order?: { get: Read };
}

const text = { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' };
const resourceId = { ...text, pattern: '^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]{0,255}$' };
const number = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const quantity = { ...number, minimum: 1 };
const object = { type: 'object' };
const unit = {
  type: 'object', required: ['unit'],
  properties: { unit: { const: 'C62' }, scale: { const: 0 } },
};
const instrument = {
  type: 'object', required: ['id', 'handler_id', 'type'],
  properties: {
    id: text, handler_id: text, type: text, selected: { type: 'boolean' },
    billing_address: object, display: object,
    credential: { type: 'object', required: ['type'], properties: { type: text } },
  },
};
const metadata = { signals: object, attribution: object };
const empty: JsonSchema = { type: 'object', additionalProperties: false, properties: {} };

function inputSchema(resource: Resource, action: Action, withCart: boolean): JsonSchema | undefined {
  if (action === 'get' || action === 'cancel') return;
  const complete = action === 'complete';
  const payment = {
    type: 'object', ...(complete && { required: ['instruments'] }),
    properties: { instruments: { type: 'array', minItems: 1, maxItems: 16, items: instrument } },
  };
  if (complete) {
    return {
      type: 'object', required: ['payment'], additionalProperties: false,
      properties: { ...metadata, payment, cart_id: text },
    };
  }
  const conversion = resource === 'checkout' && action === 'create' && withCart;
  const lineItem = {
    type: 'object', required: ['item', 'quantity'], additionalProperties: false,
    properties: {
      ...(action === 'update' && { id: text, parent_id: text }),
      item: {
        type: 'object', required: ['id'], additionalProperties: false,
        properties: { id: text, quantity_unit: unit },
      },
      quantity,
    },
  };
  return {
    type: 'object', additionalProperties: false,
    ...(conversion ? { anyOf: [{ required: ['cart_id'] }, { required: ['line_items'] }] } : { required: ['line_items'] }),
    properties: {
      ...metadata, context: object, buyer: object,
      line_items: { type: 'array', maxItems: 200, items: lineItem },
      ...(resource === 'checkout' && { payment }),
      ...(conversion && { cart_id: resourceId }),
    },
  };
}

function bodyFor(schema: JsonSchema | undefined, action: Action, body: Data) {
  // Conversion uses the stored cart's contents. cart_id is transitional on
  // complete in 2026-08-25 and the business must ignore it there.
  const value = { ...body };
  if (action === 'complete') delete value.cart_id;
  if (action === 'create' && typeof value.cart_id === 'string') {
    delete value.line_items;
    delete value.context;
    delete value.buyer;
  }
  if (validateJsonSchema(schema ?? empty, value)) {
    throw new UcpError(400, 'invalid_request', 'Invalid UCP commerce request.');
  }
  return value;
}

const totals = {
  type: 'array', minItems: 1, maxItems: 100, items: {
    type: 'object', required: ['type', 'amount'],
    properties: { type: text, amount: { ...number, minimum: Number.MIN_SAFE_INTEGER } },
  },
};
const url = { type: 'string', format: 'uri', maxLength: 8192 };
const orderQuantity = {
  type: 'object', required: ['total', 'fulfilled'],
  properties: { total: number, fulfilled: number, original: number },
};
const statuses = ['incomplete', 'requires_escalation', 'ready_for_complete', 'complete_in_progress', 'completed', 'canceled'];

/** @internal Shared data contract, exported here only for the native package build check. */
export function outputSchema(resource: Resource, handoff: boolean): JsonSchema {
  const order = resource === 'order';
  const checkout = resource === 'checkout';
  const lines = {
    type: 'object', required: ['id', 'item', 'quantity', 'totals', ...(order ? ['status'] : [])],
    properties: {
      id: text, totals, quantity: order ? orderQuantity : quantity, status: text,
      item: {
        type: 'object', required: ['id', 'title', 'price'],
        properties: { id: text, title: { type: 'string', minLength: 1 }, price: number, quantity_unit: unit, image_url: url },
      },
    },
  };
  const list = { type: 'array', items: object };
  return {
    type: 'object', additionalProperties: false,
    required: [
      'id', 'currency', 'line_items', 'totals',
      ...(checkout ? ['status', 'links'] : []),
      ...(order ? ['checkout_id', 'permalink_url', 'fulfillment'] : []),
      ...(handoff ? ['continue_url'] : []),
    ],
    properties: {
      id: resourceId, currency: { type: 'string', pattern: '^[A-Z]{3}$' }, totals,
      line_items: { type: 'array', maxItems: 200, items: lines },
      messages: list, policies: list, attribution: object,
      ...(order ? {
        checkout_id: resourceId, label: text, permalink_url: url, fulfillment: object, adjustments: list,
      } : {
        buyer: object, context: object, actions: object, continue_url: url,
        expires_at: { type: 'string', format: 'date-time' },
        links: { type: 'array', items: { type: 'object', required: ['type', 'url'], properties: { type: text, url } } },
      }),
      ...(checkout && {
        status: { enum: statuses },
        payment: {
          type: 'object', additionalProperties: false,
          properties: { instruments: { type: 'array', maxItems: 16, items: instrument } },
        },
        order: { type: 'object', required: ['id', 'permalink_url'], properties: { id: resourceId, permalink_url: url } },
      }),
    },
  };
}

function invalidResponse(): never {
  throw new TypeError('Invalid merchant UCP response.');
}

/** @internal Denied field names, compared after case and separator normalization. */
export const privateFields = new Set([
  'credential', 'credentials', 'paymentcredential', 'paymentcredentials', 'signals', 'authorization',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken', 'paymenttoken',
  'paymentmethodtoken', 'cardtoken', 'networktoken', 'bankaccountnumber', 'routingnumber', 'iban',
  'secret', 'clientsecret', 'secretkey', 'apikey', 'privatekey', 'password', 'cryptogram',
  'pan', 'cardpan', 'cardnumber', 'creditcardnumber', 'accountnumber', 'primaryaccountnumber',
  'cvv', 'cvv2', 'cvc', 'cvc2', 'cardcvv', 'cardcvc',
  'securitycode', 'cardsecuritycode', 'cardverificationcode', 'cardverificationvalue', 'pin',
]);

// Reject non-public payment material and unsafe handoff/media links before
// journaling and again on replay. The merchant owns all response data.
function publicFields(value: unknown, depth = 0, card = false, origin?: string) {
  if (depth > 48) invalidResponse();
  if (Array.isArray(value)) {
    for (const item of value) publicFields(item, depth + 1, card);
  } else if (record(value)) {
    for (const [name, field] of Object.entries(value)) {
      const key = name.toLowerCase().replace(/[\s_.-]/g, '');
      if (privateFields.has(key) || (key === 'number' && (card || value.type === 'card'))) invalidResponse();
      if ((/(?:^|[_-])url$/i.test(name) || /(?:Url|URL)$/.test(name)) && !https(field)) {
        // The configured HTTP site is already restricted to loopback. Only
        // the top-level handoff link may use its exact development origin.
        if (depth || name !== 'continue_url' || typeof field !== 'string' || !origin?.startsWith('http://') ||
            !['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname) ||
            !/^http:\/\//i.test(field) || !https(field.replace(/^http:/i, 'https:')) ||
            new URL(field).origin !== origin) invalidResponse();
      }
      publicFields(field, depth + 1, key === 'card' || key === 'creditcard');
    }
  }
}

function checkResult(result: Data, schema: JsonSchema, input: UcpCommerceRequest, paymentHandlerIds: ReadonlySet<string>): Data {
  // Validate the actual wire representation, detaching it from mutable host state.
  const value: Data = JSON.parse(JSON.stringify(result));
  if (validateJsonSchema(schema, value) || (input.id !== undefined && value.id !== input.id)) invalidResponse();
  publicFields(value, 0, false, new URL(input.request.url).origin);
  if (record(value.payment) && Array.isArray(value.payment.instruments)) {
    for (const instrument of value.payment.instruments) {
      if (!paymentHandlerIds.has(instrument.handler_id)) invalidResponse();
    }
  }
  if (typeof value.continue_url === 'string' &&
      new URL(value.continue_url).origin !== new URL(input.request.url).origin) invalidResponse();
  const lines = value.line_items as Data[];
  if (new Set(lines.map(line => line.id)).size !== lines.length) invalidResponse();
  for (const line of lines) {
    if (!record(line.quantity)) continue;
    const { total, fulfilled } = line.quantity as { total: number; fulfilled: number };
    const status = !total ? 'removed' : fulfilled === total ? 'fulfilled' : fulfilled ? 'partial' : 'processing';
    if (fulfilled > total || line.status !== status) invalidResponse();
  }
  const total = (value.totals as Data[]).filter(t => t.type === 'total');
  if (total.length !== 1 || Number(total[0].amount) < 0) invalidResponse();
  if (value.status === 'requires_escalation' && !value.continue_url) invalidResponse();
  if ((value.status === 'completed') !== !!value.order) invalidResponse();
  if (input.operation === 'cancel_checkout' && value.status !== 'canceled') invalidResponse();
  if (input.operation === 'complete_checkout' &&
      !['completed', 'complete_in_progress', 'requires_escalation'].includes(String(value.status))) invalidResponse();
  if ((input.operation === 'create_checkout' || input.operation === 'update_checkout') &&
      ['completed', 'complete_in_progress', 'canceled'].includes(String(value.status))) invalidResponse();
  if (['ready_for_complete', 'completed', 'canceled'].includes(String(value.status)) &&
      record(value.actions) && Object.keys(value.actions).length) invalidResponse();
  return value;
}

function required(fn: unknown, name: string) {
  if (typeof fn !== 'function') throw new TypeError('UCP commerce requires ' + name + '.');
}

// Both inputs are bounded JSON from the wire or checkResult. Materialize
// objects and arrays in this realm even when a host-provided structuredClone
// returns another realm's prototypes. Fingerprinting and approval comparisons
// stay strict, including for keys such as "__proto__" and numeric values.
function copyWireData(value: Data): Data;
function copyWireData(value: unknown): unknown;
function copyWireData(value: unknown): unknown {
  if (Array.isArray(value)) return Array.from(value, copyWireData);
  if (!record(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copyWireData(item)]));
}

// The transport has already consumed the stream. Preserve the signed bytes,
// URL and headers independently for each phase, sharing only cancellation.
function snapshot<T extends OperationInput>(ctx: T): T {
  const { request } = ctx;
  return {
    ...ctx, body: copyWireData(ctx.body), rawBody: new Uint8Array(ctx.rawBody),
    request: new Request(request.url, { method: request.method, headers: request.headers, signal: request.signal }),
  };
}

function unchanged(original: UcpCommerceRequest, candidate: UcpCommerceRequest) {
  const { request, signal, ...fields } = original;
  const { request: other, signal: otherSignal, ...otherFields } = candidate;
  return signal === otherSignal && request.method === other.method && request.url === other.url &&
    isDeepStrictEqual([...request.headers], [...other.headers]) && isDeepStrictEqual(fields, otherFields);
}

export function commerceOperations(config: UcpCommerce): Operation[] {
  required(config.authorize, 'authorize');
  if (config.cart || config.checkout) required(config.executeOnce, 'durable executeOnce');
  if (config.checkout) required(config.approveCompletion, 'approveCompletion');
  const authorize = config.authorize.bind(config);
  const executeOnce = config.executeOnce?.bind(config);
  const approveCompletion = config.approveCompletion?.bind(config);
  const operations: Operation[] = [];

  function register(resource: Resource, action: Action, handoff = false) {
    const name = action + '_' + resource;
    const method = action === 'get' ? 'GET' : action === 'update' ? 'PUT' : 'POST';
    const path = (resource === 'checkout' ? '/checkout-sessions' : '/' + resource + 's')
      + (action === 'create' ? '' : '/{id}') + (action === 'cancel' || action === 'complete' ? '/' + action : '');
    const schema = inputSchema(resource, action, !!config.cart);
    const output = outputSchema(resource, handoff);
    const handlers = config[resource]!;
    const handler = action === 'get' ? handlers.get : resource === 'order' ? undefined :
      action === 'complete' ? config.checkout?.complete : config[resource]![action];
    required(handler, name);
    const get = handlers.get?.bind(handlers);
    const complete = action === 'complete' ? config.checkout!.complete.bind(handlers) : undefined;
    operations.push({
      name, capability: resource, path, method, mutation: method !== 'GET',
      ...(schema && resource !== 'order' && { body: resource, schema }),
      async run(input) {
        const { paymentHandlerIds, ...source } = input;
        const allowed = new Set(paymentHandlerIds);
        const request = snapshot({ ...source, operation: name, body: bodyFor(schema, action, source.body) });
        const check = (result: Data, context: UcpCommerceRequest = request) => checkResult(result, output, context, allowed);
        const decision = snapshot(request);
        const principal = await authorize(decision);
        if (typeof principal !== 'string' || !principal.trim() || !unchanged(request, decision)) {
          throw new UcpError(403, 'forbidden', 'UCP operation not authorized.');
        }
        const ctx = { ...request, principal };
        request.signal.throwIfAborted();
        if (action === 'get') return check(await get!(snapshot(ctx)));
        const { id, platform, idempotencyKey, body } = request;
        if (!idempotencyKey) throw new UcpError(400, 'invalid_request', 'Idempotency key required.');
        const mutation = { ...ctx, idempotencyKey };
        const key = { principal, platform, id, operation: name, idempotencyKey };
        const fingerprint = hashArguments({ ...key, body });
        const write = async () => {
          request.signal.throwIfAborted();
          if (action === 'complete') {
            const read = { ...ctx, operation: 'get_checkout', body: {}, idempotencyKey: undefined };
            const current = check(await get!(snapshot(read)), read);
            request.signal.throwIfAborted();
            const expires = typeof current.expires_at === 'string' ? Date.parse(current.expires_at) : Infinity;
            if (current.status !== 'ready_for_complete' || !(expires > Date.now())) {
              throw new UcpError(409, 'checkout_not_ready', 'Checkout is not ready for completion.');
            }
            const proposal = snapshot(mutation);
            const terms = copyWireData(current);
            if (await approveCompletion!(proposal, terms) !== true || !unchanged(mutation, proposal) ||
                !isDeepStrictEqual(current, terms) || expires <= Date.now()) {
              throw new UcpError(403, 'approval_required', 'Buyer approval required.');
            }
            request.signal.throwIfAborted();
            return check(await complete!({ ...snapshot(mutation), approvedCheckout: current }));
          }
          return check(await (handler as Write).call(handlers, snapshot(mutation)));
        };
        // One execution per journal invocation, even if run() is reentered.
        // A replay must not leave a deferred write available to the host.
        let pending: Promise<Data> | undefined;
        let active = true;
        const run = () => {
          if (!active) return Promise.reject(new TypeError('UCP journal invocation closed.'));
          return pending ??= Promise.resolve().then(write);
        };
        try {
          return check(await executeOnce!(Object.freeze({ ...key, fingerprint }), run));
        } finally {
          active = false;
        }
      },
    });
  }

  if (config.cart) {
    const handoff = !['get', 'update', 'cancel'].some(name => name in config.cart!);
    register('cart', 'create', handoff);
    if (!handoff) for (const action of ['get', 'update', 'cancel'] as const) register('cart', action);
  }
  if (config.checkout) {
    for (const action of ['create', 'get', 'update', 'complete', 'cancel'] as const) register('checkout', action);
  }
  if (config.order) register('order', 'get');
  if (!operations.length) throw new TypeError('Configure at least one UCP commerce resource.');
  return operations;
}
