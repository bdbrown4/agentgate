// ── Payments: Machine Payments Protocol (MPP) ─────────────────────────
//
// One-time paid HTTP resources and MCP tools following the HTTP Payment
// Authentication draft (draft-httpauth-payment-01) and its MCP transport
// binding (draft-payment-transport-mcp-00):
//
//   HTTP  no credential  -> 402 + `WWW-Authenticate: Payment ...`
//         credential     -> resource + `Payment-Receipt`
//   MCP   no credential  -> JSON-RPC error -32042 with the challenge
//         bad credential -> JSON-RPC error -32043
//         credential     -> result with `_meta["org.paymentauth/receipt"]`
//
// The credential travels in `params._meta["org.paymentauth/credential"]`
// for MCP - never in tool arguments - and in `Authorization` (or
// `Payment-Authorization` when application Bearer auth owns
// `Authorization`) for HTTP.
//
// A challenge is short-lived, single-use and bound to the realm, method,
// intent and exact request. A replay never creates a second financial
// effect: the first outcome is returned instead. Every configured method
// labels itself simulated or real; a local receipt is never presented as
// settlement.

import { json } from '../types.ts';
import type { AgentGateway } from '../gateway.ts';
import type { StateStore } from '../state.ts';
import { money, moneyFormat, type Money } from './money.ts';
import { sandboxTestSecret } from './sandbox.ts';
import { base64url, fromBase64url, hmac, jcs, sha256b64 } from './jose.ts';

export const MPP_DRAFT = 'draft-httpauth-payment-01';
export const MPP_MCP_BINDING = 'draft-payment-transport-mcp-00';

export interface MppChallenge {
  id: string;
  realm: string;
  method: string;
  intent: string;
  /** base64url JCS of the request this challenge is bound to. */
  request: string;
  expires?: string;
  digest?: string;
  description?: string;
  opaque?: string;
  /** Set when the application owns `Authorization` and payment must use this field. */
  header?: 'Payment-Authorization';
}

export interface MppCredential {
  challenge: string;
  source?: string;
  payload: Record<string, unknown>;
}

export interface MppReceipt {
  status: 'success';
  method: string;
  timestamp: string;
  reference: string;
}

/** A payment method the host configures. It verifies evidence; it never settles. */
export interface MppMethod {
  capabilities(): { name: string; versions: string[]; simulated: boolean };
  verify(input: { challenge: MppChallenge; payload: Record<string, unknown> }): Promise<{ reference: string }> | { reference: string };
}

export class MppError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MppError';
    this.code = code;
  }
}

// ── wire format ─────────────────────────────────────────────────────

const quote = (value: string): string => `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"`;

export function serializeChallenge(challenge: MppChallenge): string {
  const params = [
    `realm=${quote(challenge.realm)}`,
    `id=${quote(challenge.id)}`,
    `method=${quote(challenge.method)}`,
    `intent=${quote(challenge.intent)}`,
    `request=${quote(challenge.request)}`,
    ...(challenge.expires ? [`expires=${quote(challenge.expires)}`] : []),
    ...(challenge.digest ? [`digest=${quote(challenge.digest)}`] : []),
    ...(challenge.description ? [`description=${quote(challenge.description)}`] : []),
    ...(challenge.opaque ? [`opaque=${quote(challenge.opaque)}`] : []),
    ...(challenge.header ? [`header=${quote(challenge.header)}`] : []),
  ];
  return `Payment ${params.join(', ')}`;
}

/** Parse an auth-param list (challenge or credential scheme parameters). */
export function parseAuthParams(value: string): { scheme: string; params: Record<string, string> } {
  const match = /^([A-Za-z][A-Za-z0-9_-]*)\s+(.*)$/s.exec(value.trim());
  if (!match) throw new MppError('malformed', 'Expected a scheme and parameters');
  const scheme = match[1];
  const params: Record<string, string> = {};
  const rest = match[2];
  const re = /([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*|$)/g;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    params[m[1].toLowerCase()] = m[2].replace(/\\(.)/g, '$1');
    consumed = m.index + m[0].length;
  }
  if (consumed !== rest.length && rest.slice(consumed).trim() !== '') throw new MppError('malformed', 'Unparsed challenge parameters');
  return { scheme, params };
}

export function parseChallenge(value: string): MppChallenge {
  const { scheme, params } = parseAuthParams(value);
  if (scheme !== 'Payment') throw new MppError('malformed', `Unsupported scheme '${scheme}'`);
  if (!params.id || !params.realm || !params.method || !params.intent || !params.request) {
    throw new MppError('malformed', 'A challenge needs realm, id, method, intent and request');
  }
  const challenge: MppChallenge = {
    id: params.id,
    realm: params.realm,
    method: params.method,
    intent: params.intent,
    request: params.request,
  };
  if (params.expires) challenge.expires = params.expires;
  if (params.digest) challenge.digest = params.digest;
  if (params.description) challenge.description = params.description;
  if (params.opaque) challenge.opaque = params.opaque;
  if (params.header === 'Payment-Authorization') challenge.header = 'Payment-Authorization';
  return challenge;
}

export function encodeCredential(credential: MppCredential): string {
  return base64url(JSON.stringify(credential));
}

export function decodeCredential(value: string): MppCredential {
  const raw = value.replace(/^Payment\s+/i, '').trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64url(raw).toString('utf8'));
  } catch {
    throw new MppError('malformed', 'The payment credential is not base64url JSON');
  }
  const credential = parsed as MppCredential;
  if (!credential || typeof credential.challenge !== 'string' || typeof credential.payload !== 'object' || credential.payload === null) {
    throw new MppError('malformed', 'A credential needs a challenge and a payload object');
  }
  return credential;
}

export function encodeReceipt(receipt: MppReceipt): string {
  return base64url(JSON.stringify(receipt));
}

// ── the verifier state ────────────────────────────────────────────

export interface MppOptions {
  store: StateStore;
  realm: string;
  /** Server-held key binding challenges to their request. */
  challengeKey: string;
  /** Methods a challenge may name. */
  methods: MppMethod[];
  defaultMethod: string;
  intent?: string;
  ttlSeconds?: number;
  /**
   * How long a pending delivery is assumed to be in flight before a retry may
   * take it over (a crashed worker's delivery is recoverable after this).
   */
  leaseSeconds?: number;
  now?: () => number;
}

export interface MppVerification {
  challenge: MppChallenge;
  receipt: MppReceipt;
  /** A replay: the first outcome, returned instead of a second effect. */
  recovered?: boolean;
}

interface StoredOutcome {
  receipt: MppReceipt;
  delivered: Record<string, unknown>;
  /**
   * Durable service state, independent of fulfillment:
   * pending - accepted, delivery not finished; failed - delivery failed and a
   * retry with the same credential is safe (no second charge); delivered -
   * served; refund-review - accepted but undelivered, a human must decide on
   * a refund. Older records have no status and are treated as delivered.
   */
  status?: 'pending' | 'failed' | 'delivered' | 'refund-review';
  error?: string;
  /** When the pending delivery started - the lease that bounds a takeover. */
  at?: number;
}

export class Mpp {
  readonly options: MppOptions;
  constructor(options: MppOptions) {
    this.options = options;
    if (!options.methods.some((m) => m.capabilities().name === options.defaultMethod)) {
      throw new Error(`defaultMethod '${options.defaultMethod}' is not among the configured methods`);
    }
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private ttl(): number { return this.options.ttlSeconds ?? 300; }
  private lease(): number { return (this.options.leaseSeconds ?? 30) * 1000; }

  /** A pending delivery younger than the lease is still in flight. */
  private inFlight(prior: StoredOutcome): boolean {
    return prior.status === 'pending' && this.now() - (prior.at ?? 0) < this.lease();
  }

  method(name: string): MppMethod {
    const found = this.options.methods.find((m) => m.capabilities().name === name);
    if (!found) throw new MppError('unsupported_method', `Unsupported payment method '${name}'`);
    return found;
  }

  /** The binding id: an HMAC over every challenge field that matters. */
  private idFor(fields: { realm: string; method: string; intent: string; request: string; expires: string; digest: string; opaque: string }): string {
    const mac = hmac(['mpp1', fields.realm, fields.method, fields.intent, fields.request, fields.expires, fields.digest, fields.opaque].join('|'), this.options.challengeKey);
    return fromBase64url(mac).toString('hex').slice(0, 32);
  }

  /** Issue a challenge bound to one exact request object. */
  issue(request: Record<string, unknown>, options: { method?: string; description?: string; header?: 'Payment-Authorization'; opaque?: string } = {}): MppChallenge {
    const method = options.method ?? this.options.defaultMethod;
    this.method(method);
    const requestB64 = base64url(jcs(request));
    const intent = this.options.intent ?? 'charge';
    const expires = new Date(this.now() + this.ttl() * 1000).toISOString();
    const digest = `sha-256=${sha256b64(jcs(request))}`;
    const opaque = options.opaque ?? '';
    const id = this.idFor({ realm: this.options.realm, method, intent, request: requestB64, expires, digest, opaque });
    return {
      id, realm: this.options.realm, method, intent, request: requestB64, expires, digest,
      description: options.description,
      opaque: opaque || undefined,
      header: options.header,
    };
  }

  /**
   * Verify one credential against the exact request. Single use: the first
   * successful outcome is stored and returned on any replay.
   */
  async verify(credentialValue: string, input: { request: Record<string, unknown>; method?: string }): Promise<MppVerification> {
    const credential = decodeCredential(credentialValue);
    let challenge: MppChallenge;
    try {
      challenge = parseChallenge(credential.challenge);
    } catch {
      throw new MppError('invalid_challenge', 'The credential carries no valid challenge');
    }
    if (input.method !== undefined && challenge.method !== input.method) throw new MppError('method_mismatch', `The challenge is for method '${challenge.method}'`);
    const expectedId = this.idFor({
      realm: challenge.realm, method: challenge.method, intent: challenge.intent,
      request: challenge.request, expires: challenge.expires ?? '', digest: challenge.digest ?? '', opaque: challenge.opaque ?? '',
    });
    if (challenge.id !== expectedId) throw new MppError('invalid_challenge', 'The challenge was not issued by this gateway');
    const expectedRequest = base64url(jcs(input.request));
    if (challenge.request !== expectedRequest) throw new MppError('request_mismatch', 'The challenge was issued for a different request');
    if (challenge.realm !== this.options.realm) throw new MppError('invalid_challenge', 'The challenge is for another realm');
    if (challenge.expires && Date.parse(challenge.expires) < this.now()) throw new MppError('expired', 'The challenge expired');

    const usedKey = `mpp:used:${challenge.id}`;
    const outcomeKey = `mpp:outcome:${challenge.id}`;
    const payloadKey = `mpp:payload:${challenge.id}`;
    const payloadHash = sha256b64(jcs(credential.payload));
    const used = await this.options.store.get<boolean>(usedKey);
    if (used) {
      const presented = await this.options.store.get<string>(payloadKey);
      if (presented !== payloadHash) throw new MppError('verification_failed', 'This challenge was already used with different evidence');
      const prior = await this.options.store.get<StoredOutcome>(outcomeKey);
      if (!prior) {
        // Accepted but never recorded (the process died in between): the
        // receipt is the proof of acceptance, so retrying is safe - the
        // caller re-delivers under the same challenge, never pays again.
        throw new MppError('in_progress', 'This payment is already being processed; retry with the same credential');
      }
      if (prior.status === 'refund-review') throw new MppError('verification_failed', 'The payment was accepted but not delivered; it is under refund review');
      if (this.inFlight(prior)) throw new MppError('in_progress', 'This payment is being delivered; retry with the same credential shortly');
      return { challenge, receipt: prior.receipt, recovered: true };
    }
    const method = this.method(challenge.method);
    let reference: string;
    try {
      ({ reference } = await method.verify({ challenge, payload: credential.payload }));
    } catch (error) {
      throw new MppError('verification_failed', (error as Error).message);
    }
    // Claim before the effect: a concurrent pair can never both proceed.
    const claim = await this.options.store.incr(usedKey, this.ttl() + 60);
    if (claim > 1) {
      const presented = await this.options.store.get<string>(payloadKey);
      if (presented !== payloadHash) throw new MppError('verification_failed', 'This challenge was already used with different evidence');
      const prior = await this.options.store.get<StoredOutcome>(outcomeKey);
      if (!prior) throw new MppError('in_progress', 'This payment is already being processed; retry with the same credential');
      if (prior.status === 'refund-review') throw new MppError('verification_failed', 'The payment was accepted but not delivered; it is under refund review');
      if (this.inFlight(prior)) throw new MppError('in_progress', 'This payment is being delivered; retry with the same credential shortly');
      return { challenge, receipt: prior.receipt, recovered: true };
    }
    await this.options.store.set(payloadKey, payloadHash, this.ttl() + 60);
    const receipt: MppReceipt = { status: 'success', method: challenge.method, timestamp: new Date(this.now()).toISOString(), reference };
    // Acceptance is durable BEFORE fulfillment: a crash after the charge but
    // before the service ran leaves a pending outcome a retry can recover.
    await this.options.store.set<StoredOutcome>(outcomeKey, { receipt, delivered: {}, status: 'pending', at: this.now() }, this.ttl() + 60);
    return { challenge, receipt };
  }

  /** Persist the outcome of a delivered resource so a retry recovers it. */
  async record(verification: MppVerification, delivered: Record<string, unknown>): Promise<void> {
    await this.options.store.set<StoredOutcome>(`mpp:outcome:${verification.challenge.id}`, { receipt: verification.receipt, delivered, status: 'delivered' }, this.ttl() + 60);
  }

  /** Persist a failed delivery: the payment stands, the service did not run. */
  async fail(verification: MppVerification, error: unknown, state: 'failed' | 'refund-review' = 'failed'): Promise<void> {
    const note = error instanceof Error ? error.message : String(error);
    await this.options.store.set<StoredOutcome>(
      `mpp:outcome:${verification.challenge.id}`,
      { receipt: verification.receipt, delivered: {}, status: state, error: note },
      this.ttl() + 60,
    );
  }

  /** The stored outcome of an already-consumed challenge, when it exists. */
  async outcome(id: string): Promise<StoredOutcome | undefined> {
    return this.options.store.get<StoredOutcome>(`mpp:outcome:${id}`);
  }
}

// ── the HTTP and MCP surface ───────────────────────────────────────

export interface MppResourceOptions {
  mpp: Mpp;
  /** Route path, e.g. '/paid/weather'. */
  path: string;
  method?: 'GET' | 'POST';
  price: Money;
  description?: string;
  /** What the payment is bound to. Defaults to the request method + path + query. */
  request?(req: Request): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Produce the priced resource. Called at most once per challenge. */
  deliver(req: Request, ctx: { challenge: MppChallenge; receipt: MppReceipt }): Response | Promise<Response>;
  /** Require the gateway's application auth first. Default true. */
  auth?: boolean;
  /**
   * What a failed delivery after an accepted payment becomes: 'failed' lets
   * the caller retry with the same credential (no second charge),
   * 'refund-review' parks it for a human. Default 'failed'.
   */
  onDeliveryFailure?(error: unknown, info: { challenge: MppChallenge; receipt: MppReceipt }): 'failed' | 'refund-review';
  /** Also offer the resource as an MCP tool. */
  mcpTool?: {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    deliver(args: Record<string, unknown>, ctx: { challenge: MppChallenge; receipt: MppReceipt }): Record<string, unknown> | Promise<Record<string, unknown>>;
  };
  store: StateStore;
}

export function mountMpp(gateway: AgentGateway, options: MppResourceOptions): void {
  const { mpp } = options;
  const method = options.method ?? 'GET';
  const price = money(options.price.minor, options.price.format);

  const requestOf = async (req: Request): Promise<Record<string, unknown>> => {
    if (options.request) return options.request(req);
    const url = new URL(req.url);
    const bound: Record<string, unknown> = { method: req.method, path: url.pathname, query: url.search };
    // A priced write is bound to what it writes: the body is part of the terms.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const body = await req.clone().text();
      if (body) bound.body = body;
    }
    return bound;
  };

  // The exact object a payment is bound to: the request plus its price.
  const boundRequest = (request: Record<string, unknown>): Record<string, unknown> => ({
    ...request,
    amount: { minor: price.minor, currency: price.format.code, decimals: price.format.decimals },
  });

  const challengeFor = (req: Request, request: Record<string, unknown>, header?: 'Payment-Authorization'): MppChallenge =>
    mpp.issue(boundRequest(request), {
      description: options.description ?? `${method} ${new URL(req.url).pathname} for ${price.minor} ${price.format.code}`,
      header,
    });

  // The official MPP problem codes are hyphenated; our internal codes are not.
  const problemCode = (code: string): string =>
    ({
      malformed: 'malformed-credential',
      invalid_challenge: 'invalid-challenge',
      verification_failed: 'verification-failed',
      request_mismatch: 'verification-failed',
      method_mismatch: 'verification-failed',
      unsupported_method: 'method-unsupported',
      expired: 'payment-expired',
      in_progress: 'payment-required',
    })[code] ?? (code === 'payment_required' ? 'payment-required' : 'verification-failed');

  const problem = (code: string, detail?: string): Record<string, unknown> => {
    const type = problemCode(code);
    return {
      type: `https://paymentauth.org/problems/${type}`,
      title: type.split('-').map((word) => word[0].toUpperCase() + word.slice(1)).join(' '),
      status: 402,
      ...(detail ? { detail } : {}),
    };
  };

  const unauthorizedChallenge = (req: Request, challenge: MppChallenge, error: string, detail?: string): Response => {
    const headers: Record<string, string> = {
      'WWW-Authenticate': serializeChallenge(challenge),
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Payment-Authorization',
      'Access-Control-Expose-Headers': 'WWW-Authenticate, Payment-Receipt',
    };
    return json({ error, ...problem(error, detail), challenge: serializeChallenge(challenge), amount: price, method: challenge.method }, 402, headers);
  };

  gateway.route(method, gateway.path(options.path), async (req) => {
    // Authenticate the application identity first, where required.
    const authConfigured = (gateway.options.auth?.keys?.length ?? 0) > 0;
    if (options.auth !== false) {
      const auth = await gateway.requireAuth(req);
      if ('response' in auth) return auth.response;
      if (authConfigured && auth.principal.anonymous) {
        return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'private, no-store' });
      }
    }
    const bearer = (req.headers.get('authorization') ?? '').startsWith('Bearer ');
    // Never let payment share the field the application uses.
    const paymentHeader = bearer ? 'Payment-Authorization' : 'Authorization';
    const credential = req.headers.get(paymentHeader);
    const request = await requestOf(req);
    const challenge = challengeFor(req, request, bearer ? 'Payment-Authorization' : undefined);
    if (!credential) return unauthorizedChallenge(req, challenge, 'payment_required');
    try {
      const verification = await mpp.verify(credential, { request: boundRequest(request) });
      const prior = verification.recovered ? await mpp.outcome(verification.challenge.id) : undefined;
      const served = (prior?.status === 'delivered' || (prior && prior.status === undefined && prior.delivered.body !== undefined));
      if (served && prior) {
        const headers = new Headers((prior.delivered.headers as Record<string, string>) ?? {});
        headers.set('Payment-Receipt', encodeReceipt(verification.receipt));
        headers.set('Cache-Control', 'private, no-store');
        return new Response((prior.delivered.body as string) ?? '', { status: prior.receipt ? (prior.delivered.status as number) : 200, headers });
      }
      // Accepted but never delivered (interrupted) or delivered failed: run
      // the service again under the SAME challenge - the payment is not repeated.
      let response: Response;
      try {
        response = await options.deliver(req, verification);
      } catch (deliveryError) {
        const state = options.onDeliveryFailure?.(deliveryError, { challenge: verification.challenge, receipt: verification.receipt }) ?? 'failed';
        await mpp.fail(verification, deliveryError, state);
        const detail = deliveryError instanceof Error ? deliveryError.message : String(deliveryError);
        return json({
          error: state === 'refund-review' ? 'refund_review' : 'delivery_failed',
          detail: state === 'refund-review'
            ? `Payment accepted (${verification.receipt.reference}) but delivery failed: ${detail}. It is under refund review - do not pay again.`
            : `Payment accepted (${verification.receipt.reference}) but delivery failed: ${detail}. Retry with the same credential - no second charge.`,
          receipt: verification.receipt,
        }, 502, { 'Payment-Receipt': encodeReceipt(verification.receipt), 'Cache-Control': 'private, no-store' });
      }
      const body = await response.text();
      const headers = new Headers(response.headers);
      headers.set('Payment-Receipt', encodeReceipt(verification.receipt));
      headers.set('Cache-Control', 'private, no-store');
      await mpp.record(verification, { status: response.status, body, headers: Object.fromEntries(headers) });
      return new Response(body, { status: response.status, headers });
    } catch (error) {
      const code = error instanceof MppError ? error.code : 'verification_failed';
      const fresh = challengeFor(req, request, bearer ? 'Payment-Authorization' : undefined);
      if (code === 'in_progress' || code === 'expired') {
        // Official MPP keeps retryable failures on 402 with a fresh Challenge.
        return json({ error: code, ...problem(code, (error as Error).message), challenge: serializeChallenge(fresh) }, 402, {
          'WWW-Authenticate': serializeChallenge(fresh),
          'Cache-Control': 'private, no-store',
          ...(code === 'in_progress' ? { 'Retry-After': '1' } : {}),
        });
      }
      return unauthorizedChallenge(req, fresh, code, (error as Error).message);
    }
  });

  const tool = options.mcpTool;
  if (tool) {
    gateway.use({
      name: `mpp-${tool.name}`,
      setup(api) {
        api.tool({
          name: tool.name,
          description: tool.description ?? options.description ?? 'A one-time paid tool (MPP).',
          scopes: [],
          inputSchema: tool.inputSchema,
          async handler(args, ctx) {
            const meta = (ctx?.meta ?? {}) as Record<string, unknown>;
            const credential = meta['org.paymentauth/credential'] as string | undefined;
            // Credentials never travel in tool arguments.
            const request = boundRequest({ tool: tool.name, arguments: args });
            const challenge = mpp.issue(request, {
              description: `One-time ${tool.name} for ${price.minor} ${price.format.code}`,
            });
            if (!credential) {
              return {
                content: [],
                error: { code: -32042, message: 'Payment Required', data: { challenge: serializeChallenge(challenge), amount: price, method: challenge.method } },
              };
            }
            try {
              const verification = await mpp.verify(credential, { request });
              const prior = verification.recovered ? await mpp.outcome(verification.challenge.id) : undefined;
              const served = prior?.status === 'delivered' || (prior && prior.status === undefined && Object.keys(prior.delivered).length > 0);
              let delivered: Record<string, unknown>;
              if (served && prior) {
                delivered = prior.delivered;
              } else {
                // Accepted but not delivered (interrupted) or failed: deliver
                // again under the same challenge; the payment is not repeated.
                try {
                  delivered = await tool.deliver(args, verification);
                } catch (deliveryError) {
                  const state = options.onDeliveryFailure?.(deliveryError, { challenge: verification.challenge, receipt: verification.receipt }) ?? 'failed';
                  await mpp.fail(verification, deliveryError, state);
                  return {
                    content: [{ type: 'text', text: state === 'refund-review'
                      ? `Payment accepted (${verification.receipt.reference}) but delivery failed; it is under refund review - do not pay again.`
                      : `Payment accepted (${verification.receipt.reference}) but delivery failed. Retry with the same credential - no second charge.` }],
                    isError: true,
                    _meta: { 'org.paymentauth/receipt': verification.receipt },
                  };
                }
                await mpp.record(verification, delivered);
              }
              return {
                content: [{ type: 'text', text: `Paid ${price.minor} ${price.format.code}; receipt ${verification.receipt.reference}.` }],
                ...delivered,
                _meta: { 'org.paymentauth/receipt': verification.receipt },
              };
            } catch (error) {
              const code = error instanceof MppError ? error.code : 'verification_failed';
              return {
                content: [],
                error: {
                  code: -32043,
                  message: `Payment verification failed: ${(error as Error).message}`,
                  data: { error: code, challenge: serializeChallenge(mpp.issue(request)), method: challenge.method },
                },
              };
            }
          },
        });
      },
    });
  }
}

// ── deterministic local method (never a real payment) ─────────────

/**
 * A simulated method for offline development and tests. It proves possession
 * of a shared secret by HMAC over the challenge id; it is NOT a payment
 * processor and its receipts are not settlement.
 */
export class SandboxMppMethod implements MppMethod {
  private readonly secret: string;
  constructor(secret?: string) { this.secret = sandboxTestSecret(secret, 'mpp-sandbox-secret', 'SandboxMppMethod'); }
  capabilities() { return { name: 'sandbox', versions: ['1'], simulated: true }; }
  /** Issue the credential payload a client would present. */
  issue(challengeId: string): Record<string, unknown> {
    return { proof: hmac(challengeId, this.secret) };
  }
  verify({ challenge, payload }: { challenge: MppChallenge; payload: Record<string, unknown> }): { reference: string } {
    const expected = hmac(challenge.id, this.secret);
    if (typeof payload.proof !== 'string' || payload.proof !== expected) throw new Error('The sandbox proof does not match this challenge');
    return { reference: `mpp_sbx_${challenge.id.slice(0, 16)}` };
  }
}

export { moneyFormat };
