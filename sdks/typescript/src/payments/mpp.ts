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

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { parseJsonObject } from '../strict-json.ts';
import type { Principal } from '../types.ts';
import { json } from '../types.ts';
import type { AgentGateway } from '../gateway.ts';
import type { StateStore } from '../state.ts';
import { formatMoney, money, moneyFormat, type Money } from './money.ts';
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
  /** True only if verification is idempotent by challenge ID, including after a lost reply. */
  readonly idempotent?: boolean;
  capabilities(): { name: string; versions: string[]; simulated: boolean; idempotent?: boolean };
  /** Throw MppError('verification_failed', ...) only for a definite refusal. Other errors are ambiguous. */
  verify(input: { challenge: MppChallenge; payload: Record<string, unknown> }): Promise<{ reference: string }> | { reference: string };
}

export class MppError extends Error {
  readonly code: string;
  /** The receipt of an already-accepted payment, when one exists: lets a caller link the error to its payment. */
  readonly receipt?: MppReceipt;
  constructor(code: string, message: string, receipt?: MppReceipt) {
    super(message);
    this.name = 'MppError';
    this.code = code;
    this.receipt = receipt;
  }
}

// ── wire format ─────────────────────────────────────────────────────

const validField = (value: string) => typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value);
const equal = (a: string, b: string): boolean => {
  const first = Buffer.from(a), second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
};
const quote = (value: string): string => `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"`;

export function serializeChallenge(challenge: MppChallenge): string {
  if (Object.values(challenge).some((v) => v !== undefined && !validField(v)) ||
      (challenge.header !== undefined && challenge.header !== 'Payment-Authorization')) {
    throw new MppError('malformed', 'Invalid challenge fields');
  }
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
  if (typeof value !== 'string' || value.length > 65536 || /[\x00-\x08\x0a-\x1f\x7f]/.test(value)) throw new MppError('malformed', 'Invalid challenge');
  const match = /^([A-Za-z][A-Za-z0-9_-]*)\s+(.*)$/s.exec(value.trim());
  if (!match) throw new MppError('malformed', 'Expected a scheme and parameters');
  const scheme = match[1];
  const params: Record<string, string> = Object.create(null);
  const rest = match[2];
  const re = /([A-Za-z0-9_-]+)\s*=\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*(?=\S)|$)/y;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    if (!validField(m[2]) || Object.hasOwn(params, m[1].toLowerCase())) throw new MppError('malformed', 'Invalid or repeated parameter');
    params[m[1].toLowerCase()] = m[2].replace(/\\(.)/g, '$1');
    consumed = m.index + m[0].length;
  }
  if (consumed !== rest.length && rest.slice(consumed).trim() !== '') throw new MppError('malformed', 'Unparsed challenge parameters');
  return { scheme, params: { ...params } };
}

export function parseChallenge(value: string): MppChallenge {
  const { scheme, params } = parseAuthParams(value);
  if (scheme.toLowerCase() !== 'payment') throw new MppError('malformed', `Unsupported scheme '${scheme}'`);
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
  if (params.header !== undefined && params.header !== 'Payment-Authorization') throw new MppError('malformed', 'Invalid payment header');
  if (params.header === 'Payment-Authorization') challenge.header = 'Payment-Authorization';
  return challenge;
}

export function encodeCredential(credential: MppCredential): string {
  return base64url(JSON.stringify(credential));
}

export function decodeCredential(value: string): MppCredential {
  if (typeof value !== 'string' || value.length > 1048576) throw new MppError('malformed', 'Invalid credential');
  const raw = value.replace(/^Payment\s+/i, '').trim();
  let parsed: unknown;
  try {
    const bytes = fromBase64url(raw);
    if (!bytes.length || base64url(bytes) !== raw) throw new Error('Invalid base64url');
    const doc = parseJsonObject(bytes);
    // Accept the draft's echoed object and AgentGate's earlier string form.
    if (doc.challenge && typeof doc.challenge === 'object' && !Array.isArray(doc.challenge)) {
      doc.challenge = serializeChallenge(doc.challenge as MppChallenge);
    }
    parsed = doc;
  } catch {
    throw new MppError('malformed', 'The payment credential is not base64url JSON');
  }
  const credential = parsed as MppCredential;
  if (!credential || typeof credential.challenge !== 'string' || Array.isArray(credential.payload) || typeof credential.payload !== 'object' || credential.payload === null) {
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
  /**
   * The fulfillment claim this verification owns. Delivery runs under it, and
   * only its owner may record completion or failure - a late worker that lost
   * the claim cannot overwrite the outcome.
   */
  claim?: string;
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
  /** When the pending delivery started - kept for records written before claims. */
  at?: number;
  /**
   * The single fulfillment claim: one worker at a time owns delivery of an
   * accepted payment. Taken atomically (compare-and-set), expired by lease.
   * `at` is frozen when the claim is taken: renewals move the separate claim
   * marker (see `mpp:claim:<id>`), never this record.
   */
  claim?: { token: string; at: number };
}

/** The renewable half of a claim: kept apart so completion never races it. */
interface ClaimMarker {
  token: string;
  at: number;
}

export class Mpp {
  readonly options: MppOptions;
  /**
   * The atomic primitives MPP requires. Acceptance is add-if-absent and
   * claims/completions are compare-and-set; a get-then-set fallback can
   * interleave across workers and double-deliver, so a store without both is
   * refused at construction rather than degraded silently.
   */
  private readonly atomic: {
    add: NonNullable<StateStore['add']>;
    compareAndSet: NonNullable<StateStore['compareAndSet']>;
  };
  constructor(options: MppOptions) {
    this.options = options;
    if (options.realm?.includes('|')) throw new Error('An MPP realm cannot contain |');
    if (!options.challengeKey || !options.realm || !validField(options.realm) ||
        ![options.ttlSeconds ?? 300, options.leaseSeconds ?? 30].every((n) => Number.isFinite(n) && n > 0)) {
      throw new Error('MPP requires a challenge key, realm and positive lifetime and lease');
    }
    if (!options.methods.some((m) => m.capabilities().name === options.defaultMethod)) {
      throw new Error(`defaultMethod '${options.defaultMethod}' is not among the configured methods`);
    }
    if (!options.store.add || !options.store.compareAndSet) {
      throw new Error(
        'MPP payments require a StateStore with atomic add() and compareAndSet(); ' +
          'this store is missing ' +
          [options.store.add ? '' : 'add()', options.store.compareAndSet ? '' : 'compareAndSet()']
            .filter(Boolean)
            .join(' and '),
      );
    }
    this.atomic = {
      add: options.store.add.bind(options.store),
      compareAndSet: options.store.compareAndSet.bind(options.store),
    };
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }
  private ttl(): number { return this.options.ttlSeconds ?? 300; }
  private retention(): number { return Math.max(this.ttl() + 60, this.lease() / 500 + 60); }
  private lease(): number { return (this.options.leaseSeconds ?? 30) * 1000; }

  /**
   * A pending delivery whose lease has not expired is in flight. The claim
   * marker (moved by the heartbeat) is the authoritative lease; the
   * outcome's frozen claim time is only a fallback for records written by
   * older versions or an interrupted accept. This is advisory: the takeover
   * itself re-validates the exact marker it observed, so a delayed read can
   * only delay a takeover, never authorize one.
   */
  private async inFlight(prior: StoredOutcome, id: string): Promise<boolean> {
    if (prior.status !== 'pending') return false;
    const marker = await this.options.store.get<ClaimMarker>(`mpp:claim:${id}`);
    const at = Math.max(marker?.at ?? 0, prior.claim?.at ?? prior.at ?? 0);
    return this.now() - at < this.lease();
  }

  /**
   * Extend the fulfillment claim while delivery is still running, so a
   * fulfillment longer than the lease is not mistaken for an abandoned one
   * and re-executed by a retry. Returns false once the claim is no longer ours.
   *
   * Renewal is a conditional transition on the marker alone - never the
   * outcome record - so it can neither starve the owner's completion nor
   * blind-overwrite another owner's lease.
   */
  async renew(verification: MppVerification): Promise<boolean> {
    if (!verification.claim) return false;
    const id = verification.challenge.id;
    const prior = await this.options.store.get<StoredOutcome>(`mpp:outcome:${id}`);
    // The outcome record is authoritative for ownership and settlement.
    if (!prior?.claim || prior.claim.token !== verification.claim || prior.status !== 'pending') return false;
    const claimKey = `mpp:claim:${id}`;
    const held = await this.options.store.get<ClaimMarker>(claimKey);
    const at = this.now();
    if (held && held.token !== verification.claim) return false;
    const marker = { token: verification.claim, at };
    const refreshed = held ? await this.atomic.compareAndSet(claimKey, held, marker, this.retention())
      : await this.atomic.add(claimKey, marker, this.retention());
    if (!refreshed || !await this.atomic.compareAndSet(`mpp:outcome:${id}`, prior, prior, this.retention())) return false;
    for (const kind of ['used', 'payload', 'accepted']) {
      const key = `mpp:${kind}:${id}`;
      const value = await this.options.store.get(key);
      if (value !== undefined) await this.atomic.compareAndSet(key, value, value, this.retention());
    }
    return true;
  }

  /** How long a fulfillment claim lasts without renewal, in milliseconds. */
  leaseMs(): number { return this.lease(); }

  /**
   * Durably record acceptance exactly once: the first writer wins, every later
   * one observes the existing outcome instead of overwriting it.
   */
  private async acceptOutcome(key: string, record: StoredOutcome): Promise<boolean> {
    return this.atomic.add(key, record, this.retention());
  }

  /**
   * Publish the claim marker for a token this worker just made authoritative.
   * Only used right after a successful outcome write (accept or rebuild):
   * it creates the marker atomically, and replaces an older leftover
   * conditionally - never blindly.
   */
  private async markClaim(id: string, token: string, at: number): Promise<void> {
    const claimKey = `mpp:claim:${id}`;
    try {
      const mine: ClaimMarker = { token, at };
      if (await this.atomic.add(claimKey, mine, this.retention())) return;
      const held = await this.options.store.get<ClaimMarker>(claimKey);
      if (held) await this.atomic.compareAndSet(claimKey, held, mine, this.retention());
    } catch {
      // Best effort: the outcome's frozen claim time is the fallback lease.
    }
  }

  /**
   * Atomically take the fulfillment claim on an existing pending or failed
   * outcome.
   *
   * The claim marker is the authoritative lease, so the ownership transition
   * is a compare-and-set on the exact marker value observed here: a renewal
   * that lands between the observation and the transition changes the value
   * and the takeover fails. Expiry is decided from that same observed value,
   * never from a read taken earlier. The outcome write then commits the new
   * ownership; if it loses - the previous owner completed meanwhile - the
   * marker is given back and the outcome is served instead of delivered.
   *
   * A failed outcome carries the claim token of the attempt that failed, and
   * a retry acting on it may proceed promptly only while the marker still
   * holds that token (or is gone). A marker held by any other token belongs
   * to a successor - or to an interrupted handoff - and counts as a live
   * lease until it expires: a stale retry must never displace it, not even
   * temporarily. Legacy failures without an owner token take the same
   * conservative path.
   */
  private async takeClaim(key: string, prior: StoredOutcome): Promise<string | undefined> {
    const id = key.slice('mpp:outcome:'.length);
    const claimKey = `mpp:claim:${id}`;
    const observed = await this.options.store.get<ClaimMarker>(claimKey);
    // Expiry of the lease: the marker is authoritative, and the outcome's
    // frozen claim time is honored too (a record whose marker write failed,
    // or an older record) - the conservative maximum. The transition below
    // still requires the exact marker observed here, so a renewal always
    // invalidates this decision.
    const leaseAt = Math.max(observed?.at ?? 0, prior.claim?.at ?? prior.at ?? 0);
    const expired = this.now() - leaseAt >= this.lease();
    const owner = prior.claim?.token;
    const retryable = observed === undefined || (owner !== undefined && observed.token === owner);
    if (!expired && (prior.status === 'pending' || !retryable)) return undefined;
    const token = randomUUID();
    const mine: ClaimMarker = { token, at: this.now() };
    try {
      if (observed) {
        if (!(await this.atomic.compareAndSet(claimKey, observed, mine, this.retention()))) return undefined;
      } else if (!(await this.atomic.add(claimKey, mine, this.retention()))) {
        return undefined;
      }
    } catch {
      // Fail safe: without the lease no delivery may start.
      return undefined;
    }
    const next: StoredOutcome = { ...prior, status: 'pending', error: undefined, at: undefined, claim: { token, at: mine.at } };
    try {
      if (await this.atomic.compareAndSet(key, prior, next, this.retention())) return token;
    } catch {
      // The outcome write failed: the marker is still ours; give it back.
    }
    if (observed) await this.atomic.compareAndSet(claimKey, mine, observed, this.retention()).catch(() => undefined);
    return undefined;
  }

  /**
   * Complete or fail an outcome, but only from the worker that currently owns
   * its claim - a late worker's write is refused rather than clobbering the
   * owner's result.
   *
   * Renewals move the claim marker, not this record, so the owner's own
   * heartbeat can no longer starve its completion: a refused write means the
   * record really changed (a takeover or another outcome). A store that keeps
   * failing is retried only until a bounded deadline - then the outcome is
   * left pending and the caller's retry with the same credential recovers it.
   */
  private async finish(verification: MppVerification, next: (prior: StoredOutcome) => StoredOutcome): Promise<boolean> {
    if (!verification.claim) return false;
    const key = `mpp:outcome:${verification.challenge.id}`;
    // Real time, not the injectable clock: the bound must hold even when a
    // caller's clock is frozen or moved.
    const deadline = Date.now() + Math.max(this.lease(), 1_000);
    let lastError: unknown;
    for (;;) {
      try {
        const prior = await this.options.store.get<StoredOutcome>(key);
        if (!prior || prior.claim?.token !== verification.claim) return false;
        if (prior.status !== 'pending') return false;
        if (await this.atomic.compareAndSet(key, prior, next(prior), this.retention())) return true;
        lastError = undefined;
      } catch (error) {
        lastError = error;
      }
      if (Date.now() >= deadline) {
        if (lastError) throw lastError;
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /**
   * A second presentation of an already-used challenge: serve the first
   * outcome, rebuild it when an interrupted write left only the receipt, or
   * claim the delivery when the previous worker failed or its claim expired.
   */
  private async recover(challenge: MppChallenge, payloadHash: string): Promise<MppVerification> {
    const payloadKey = `mpp:payload:${challenge.id}`;
    const outcomeKey = `mpp:outcome:${challenge.id}`;
    const presented = await this.options.store.get<string>(payloadKey);
    // Strict when the hash is still stored; when it has expired the challenge
    // and request binding already prove this is the same request.
    if (typeof presented !== 'string') throw new MppError('in_progress', 'Payment evidence unavailable');
    if (!equal(presented, payloadHash)) throw new MppError('verification_failed', 'This challenge was already used with different evidence');
    let prior = await this.options.store.get<StoredOutcome>(outcomeKey);
    if (!prior) {
      // Accepted, but the outcome write was interrupted (the process died in
      // between). The stored receipt proves acceptance, so the pending
      // outcome is rebuilt from it - the caller delivers under the same
      // challenge and never pays again.
      const receipt = await this.options.store.get<MppReceipt>(`mpp:accepted:${challenge.id}`);
      if (receipt) {
        const token = randomUUID();
        const at = this.now();
        const rebuilt: StoredOutcome = { receipt, delivered: {}, status: 'pending', claim: { token, at } };
        if (await this.acceptOutcome(outcomeKey, rebuilt)) {
          await this.markClaim(challenge.id, token, at);
          return { challenge, receipt, recovered: true, claim: token };
        }
        prior = await this.options.store.get<StoredOutcome>(outcomeKey);
      }
      if (!prior) throw new MppError('in_progress', 'This payment is already being processed; retry with the same credential');
    }
    if (prior.status === 'refund-review') throw new MppError('verification_failed', 'The payment was accepted but not delivered; it is under refund review', prior.receipt);
    if (prior.status === 'delivered' || prior.status === undefined) return { challenge, receipt: prior.receipt, recovered: true };
    if (await this.inFlight(prior, challenge.id).catch(() => true)) throw new MppError('in_progress', 'This payment is being delivered; retry with the same credential shortly', prior.receipt);
    const claim = await this.takeClaim(outcomeKey, prior).catch(() => undefined);
    if (!claim) throw new MppError('in_progress', 'This payment is being recovered by another worker; retry with the same credential shortly', prior.receipt);
    return { challenge, receipt: prior.receipt, recovered: true, claim };
  }

  method(name: string): MppMethod {
    const found = this.options.methods.find((m) => m.capabilities().name === name);
    if (!found) throw new MppError('unsupported_method', `Unsupported payment method '${name}'`);
    return found;
  }

  /** The binding id: an HMAC over every challenge field that matters. */
  private idFor(fields: { realm: string; method: string; intent: string; request: string; expires: string; digest: string; opaque: string; header?: string }): string {
    const slots = ['mpp1', fields.realm, fields.method, fields.intent, fields.request, fields.expires, fields.digest, fields.opaque];
    if (fields.header !== undefined) slots.push(fields.header);
    if (slots.some((s) => !validField(s) || s.includes('|'))) throw new MppError('malformed', 'Invalid challenge field');
    const mac = hmac(slots.join('|'), this.options.challengeKey);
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
    const opaque = options.opaque ?? base64url(jcs({ nonce: randomUUID() }));
    const id = this.idFor({ realm: this.options.realm, method, intent, request: requestB64, expires, digest, opaque, header: options.header });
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
      request: challenge.request, expires: challenge.expires ?? '', digest: challenge.digest ?? '', opaque: challenge.opaque ?? '', header: challenge.header,
    });
    if (!equal(challenge.id, expectedId) || challenge.intent !== (this.options.intent ?? 'charge')) throw new MppError('invalid_challenge', 'The challenge was not issued by this gateway');
    const expectedRequest = base64url(jcs(input.request));
    if (challenge.request !== expectedRequest) throw new MppError('request_mismatch', 'The challenge was issued for a different request');
    if (challenge.realm !== this.options.realm) throw new MppError('invalid_challenge', 'The challenge is for another realm');
    const expired = challenge.expires && Date.parse(challenge.expires) < this.now();
    const { store } = this.options;
    const used = `mpp:used:${challenge.id}`, payloadKey = `mpp:payload:${challenge.id}`;
    const outcomeKey = `mpp:outcome:${challenge.id}`, accepted = `mpp:accepted:${challenge.id}`;
    const retryKey = `mpp:retry:${challenge.id}`;
    const proof = sha256b64(jcs(credential.payload));
    const method = this.method(challenge.method);
    const replaySafe = method.idempotent === true || method.capabilities().idempotent === true;
    const inProgress = (receipt?: MppReceipt) =>
      new MppError('in_progress', 'Retry the same credential after processing completes', receipt);

    try {
      // Expiration ends the ability to purchase, not access to a paid receipt.
      if (await store.get(outcomeKey) || await store.get(accepted)) return await this.recover(challenge, proof);
      const prior = await store.get<unknown>(used);
      if (typeof prior === 'string') {
        if (!equal(prior, proof)) throw new MppError('verification_failed', 'This payment has different evidence');
        if (expired || !replaySafe || !await this.atomic.compareAndSet<unknown>(retryKey, proof, false, this.retention())) {
          return await this.recover(challenge, proof);
        }
        if (await store.get(payloadKey) !== proof) throw inProgress();
        if (await store.get(outcomeKey) || await store.get(accepted)) return await this.recover(challenge, proof);
      } else {
        if (expired) throw new MppError('expired', 'The challenge expired');
        if (!await this.prepare(challenge.id, prior, proof)) return await this.recover(challenge, proof);
      }
    } catch (err) {
      if (err instanceof MppError) throw err;
      throw inProgress();
    }

    let reference: string;
    try {
      ({ reference } = await method.verify({ challenge: { ...challenge }, payload: credential.payload }));
      if (typeof reference !== 'string' || !reference.trim()) throw inProgress();
    } catch (err) {
      // A definite refusal is the only safe reason to allow different proof.
      if (err instanceof MppError && err.code === 'verification_failed' && !err.receipt) {
        const tombstone = { status: 'released', owner: randomUUID() };
        if (await this.atomic.compareAndSet<unknown>(payloadKey, proof, tombstone, this.retention()).catch(() => false)) {
          await this.atomic.compareAndSet<unknown>(used, proof, { status: 'released' }, this.retention()).catch(() => undefined);
        }
        throw err;
      }
      if (replaySafe) await store.set(retryKey, proof, this.retention()).catch(() => undefined);
      throw inProgress(err instanceof MppError ? err.receipt : undefined);
    }
    const receipt: MppReceipt = { status: 'success', method: challenge.method, timestamp: new Date(this.now()).toISOString(), reference };
    const token = randomUUID(), at = this.now();
    const pending: StoredOutcome = { receipt, delivered: {}, status: 'pending', claim: { token, at } };
    // These writes can succeed even when the acknowledgement never arrives.
    // Never run the provider again merely because recording a receipt failed.
    for (const delay of [0, 10, 40, 100]) {
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        await store.set(accepted, receipt, this.retention());
        if (!await this.acceptOutcome(outcomeKey, pending)) {
          const existing = await store.get<StoredOutcome>(outcomeKey);
          if (existing?.claim?.token !== token) return await this.recover(challenge, proof);
        }
        await this.markClaim(challenge.id, token, at);
        return { challenge, receipt, claim: token };
      } catch (err) {
        if (err instanceof MppError) throw err;
      }
    }
    throw inProgress(receipt);
  }

  /** A lost pre-provider write must not hold a challenge for its whole life. */
  private async prepare(id: string, prior: unknown, proof: string): Promise<boolean> {
    const { store } = this.options;
    const used = `mpp:used:${id}`, payload = `mpp:payload:${id}`;
    const lease = { proof, owner: randomUUID(), status: 'preparing' };
    const released = (v: unknown) => !!v && typeof v === 'object' && 'status' in v && v.status === 'released';
    if (prior !== undefined && !released(prior)) return false;
    let won = false;
    try {
      const acquired = prior === undefined ? await this.atomic.add(used, lease, 10)
        : await this.atomic.compareAndSet<unknown>(used, prior, lease, 10);
      if (!acquired || await store.get(`mpp:outcome:${id}`) || await store.get(`mpp:accepted:${id}`)) return false;
      const old = await store.get(payload);
      if (old !== undefined && old !== proof && !released(old)) throw new MppError('verification_failed', 'Different payment evidence');
      if ((await store.get<{ owner?: string }>(used))?.owner !== lease.owner) return false;
      const saved = old === undefined ? await this.atomic.add(payload, proof, this.retention())
        : await this.atomic.compareAndSet<unknown>(payload, old, proof, this.retention());
      if (!saved) return false;
      won = await this.atomic.compareAndSet<unknown>(used, lease, proof, this.retention());
      return won;
    } finally {
      if (!won) await this.atomic.compareAndSet<unknown>(used, lease, { status: 'released' }, 1).catch(() => undefined);
    }
  }

  /**
   * Persist the outcome of a delivered resource so a retry recovers it.
   * Only the worker holding the fulfillment claim can complete it.
   */
  async record(verification: MppVerification, delivered: Record<string, unknown>): Promise<boolean> {
    return this.finish(verification, (prior) => ({ receipt: prior.receipt, delivered, status: 'delivered' }));
  }

  /**
   * Persist a failed delivery: the payment stands, the service did not run.
   * Only the worker holding the fulfillment claim can fail it.
   *
   * The failed record keeps that worker's claim token as the identity of the
   * attempt that failed: a retry may recover promptly only while no successor
   * owns the marker (see takeClaim), so an old failure can never displace a
   * newer owner's lease.
   *
   * Only a stable public code is persisted - never the exception text, which
   * is private and may carry provider, account or internal details. Hosts
   * that need those diagnostics take them from `onDeliveryFailure`.
   */
  async fail(verification: MppVerification, _error: unknown, state: 'failed' | 'refund-review' = 'failed'): Promise<boolean> {
    return this.finish(verification, (prior) => ({ receipt: prior.receipt, delivered: {}, status: state, error: 'delivery_failed', claim: prior.claim }));
  }

  /** The stored outcome of an already-consumed challenge, when it exists. */
  async outcome(id: string): Promise<StoredOutcome | undefined> {
    return this.options.store.get<StoredOutcome>(`mpp:outcome:${id}`);
  }
}

// ── the HTTP and MCP surface ───────────────────────────────────────

export type MppDelivery = MppVerification & {
  /**
   * Stable identifier of this fulfillment: the same value across retries,
   * recoveries and restarts. Hand it to downstream effects as an idempotency
   * key - a worker can crash after the effect ran but before it was recorded,
   * and a local claim alone cannot guarantee exactly-once external effects.
   */
  fulfillmentId: string;
};

export interface MppResourceOptions {
  mpp: Mpp;
  /** Route path, e.g. '/paid/weather'. */
  path: string;
  method?: 'GET' | 'POST';
  price: Money;
  description?: string;
  /** What the payment is bound to. Defaults to the request method + path + query. */
  request?(req: Request): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Produce the priced resource. Called at most once per challenge under the fulfillment claim. */
  deliver(req: Request, ctx: MppDelivery): Response | Promise<Response>;
  /** Require sign-in for both transports. Defaults to true when any identity source is configured. */
  auth?: boolean;
  /**
   * What a failed delivery after an accepted payment becomes: 'failed' lets
   * the caller retry with the same credential (no second charge),
   * 'refund-review' parks it for a human. Default 'failed'.
   */
  onDeliveryFailure?(error: unknown, info: { challenge: MppChallenge; receipt: MppReceipt; fulfillmentId: string }): 'failed' | 'refund-review';
  /** Also offer the resource as an MCP tool. */
  mcpTool?: {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    timeoutMs?: number;
    deliver(args: Record<string, unknown>, ctx: MppDelivery): Record<string, unknown> | Promise<Record<string, unknown>>;
  };
  store: StateStore;
}

export function mountMpp(gateway: AgentGateway, options: MppResourceOptions): void {
  const { mpp } = options;
  const auth = gateway.options.auth;
  const signIn = options.auth ?? Boolean(auth?.keys?.length || auth?.oauth || auth?.verify || auth?.authenticators?.length);
  // Fetch exposes decoded bytes. Rebuild metadata for those bytes on the
  // original request and when reading a record saved by another worker.
  const deliveryHeaders = (source: HeadersInit) => {
    const headers = new Headers(source);
    for (const name of (headers.get('connection') ?? '').split(',')) {
      if (/^[!#$%&'*+.^_|~a-z0-9-]+$/i.test(name.trim())) headers.delete(name.trim());
    }
    for (const name of ['authorization', 'payment-authorization', 'set-cookie', 'proxy-authorization',
      'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade']) {
      headers.delete(name);
    }
    return headers;
  };
  const bodyOf = (delivery: Record<string, unknown>): BodyInit | null => {
    if ([204, 205, 304].includes(Number(delivery.status))) return null;
    const body = String(delivery.body ?? '');
    return delivery.bodyEncoding === 'base64' ? new Uint8Array(Buffer.from(body, 'base64')) : body;
  };
  const method = options.method ?? 'GET';
  const price = money(options.price.minor, options.price.format);

  const requestOf = async (req: Request): Promise<Record<string, unknown>> => {
    if (options.request) return options.request(req);
    const url = new URL(req.url);
    const bound: Record<string, unknown> = { method: req.method, path: url.pathname, query: url.search };
    // A priced write is bound to what it writes: the body is part of the terms.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const body = new Uint8Array(await req.clone().arrayBuffer());
      if (body.length) bound.bodyHash = sha256b64(body);
    }
    return bound;
  };

  // Do not expose the key, account ID or raw body to the payer. A public
  // resource is a bearer capability. Bind account-specific deliveries too.
  const bind = (request: Record<string, unknown>, p?: Principal): Record<string, unknown> => {
    const value = { ...request };
    delete value.agAccount;
    if (p && !p.anonymous) value.agAccount = hmac(jcs(['subject', p.tenant ?? '', p.id]), mpp.options.challengeKey);
    return boundRequest(value);
  };
  const verifyAt = async (credential: string, request: Record<string, unknown>, alternate = false) => {
    const echo = decodeCredential(credential);
    let supplied: MppChallenge;
    try { supplied = parseChallenge(echo.challenge); }
    catch { throw new MppError('invalid_challenge', 'Invalid payment challenge'); }
    if (supplied.header !== (alternate ? 'Payment-Authorization' : undefined)) {
      throw new MppError('invalid_challenge', 'Payment credential in the wrong field');
    }
    return mpp.verify(credential, { request });
  };
  // The exact object a payment is bound to: the request plus its price.
  const boundRequest = (request: Record<string, unknown>): Record<string, unknown> => ({
    ...request,
    amount: { minor: price.minor, currency: price.format.code, decimals: price.format.decimals,
      ...(price.format.network ? { network: price.format.network } : {}) },
  });

  const challengeFor = (req: Request, request: Record<string, unknown>, header?: 'Payment-Authorization'): MppChallenge =>
    mpp.issue(request, {
      description: options.description ?? `${method} ${new URL(req.url).pathname} for ${formatMoney(price)}`,
      header,
    });

  // Renew the fulfillment claim while a delivery runs - through the handler,
  // the response body and the durable record: without it a delivery longer
  // than the lease looks abandoned and a retry re-executes it. Renewals are
  // serialized (at most one in flight, in order) and stop() waits for it, so a
  // late renewal can never overwrite the completion that follows. A renewal
  // that fails or finds the claim gone stops the heartbeat; completion still
  // runs and its compare-and-set decides who owns the outcome.
  const startHeartbeat = (verification: MppVerification) => {
    const every = Math.max(10, Math.floor(mpp.leaseMs() / 3));
    let chain: Promise<void> = Promise.resolve();
    let stopped = false;
    let lost = false;
    const tick = () => {
      chain = chain.then(async () => {
        if (stopped || lost) return;
        let held = false;
        try {
          held = await mpp.renew(verification);
        } catch {
          held = false;
        }
        if (!held) lost = true;
      });
    };
    const timer = setInterval(tick, every);
    timer.unref?.();
    return {
      /** Stop renewing, wait for the renewal in flight; true when the claim was never lost. */
      async stop(): Promise<boolean> {
        stopped = true;
        clearInterval(timer);
        await chain;
        return !lost;
      },
    };
  };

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

  // Stable, publishable explanations: what happened and the safe next step.
  // Exception text never reaches a caller - it may name providers, accounts
  // or internal causes - so these are keyed by code, not carried through.
  const publicDetail = (code: string): string =>
    ({
      payment_required: 'Payment is required for this resource. Retry with an MPP credential.',
      malformed: 'The credential is malformed. Retry with a valid MPP credential.',
      invalid_challenge: 'The challenge is not valid here. Retry with the challenge this resource issued.',
      request_mismatch: 'The credential was issued for a different request. Retry with a credential for this exact request.',
      method_mismatch: 'The credential is for another payment method. Retry with a supported method.',
      unsupported_method: 'The payment method is not supported here. Retry with a supported method.',
      expired: 'The challenge expired. Retry with a fresh challenge.',
      verification_failed: 'The payment could not be verified. Retry with a valid credential, or contact the operator with your receipt.',
      in_progress: 'The payment is already being processed. Retry with the same credential shortly - you will not be charged twice.',
    })[code] ?? 'The payment could not be processed. Retry with a valid credential.';

  const problem = (code: string): Record<string, unknown> => {
    const type = problemCode(code);
    return {
      type: `https://paymentauth.org/problems/${type}`,
      title: type.split('-').map((word) => word[0].toUpperCase() + word.slice(1)).join(' '),
      status: 402,
      detail: publicDetail(code),
    };
  };

  const unauthorizedChallenge = (req: Request, challenge: MppChallenge, error: string): Response => {
    const headers: Record<string, string> = {
      'WWW-Authenticate': serializeChallenge(challenge.description && /[^\x20-\x7e]/.test(challenge.description)
        ? { ...challenge, description: undefined } : challenge),
      'Cache-Control': 'private, no-store',
      Vary: 'Authorization, Payment-Authorization',
      'Access-Control-Expose-Headers': 'WWW-Authenticate, Payment-Receipt',
    };
    return json({ error, ...problem(error), challenge: headers['WWW-Authenticate'], amount: price,
      method: challenge.method, description: challenge.description }, 402, headers);
  };

  gateway.authRoute(method, gateway.path(options.path), async (req, resolveAuth) => {
    // Authenticate the application identity first, where required.
    let account: Principal | undefined;
    if (options.auth !== false) {
      const auth = await resolveAuth();
      if ('response' in auth) return auth.response;
      account = auth.principal;
      if (signIn && auth.principal.anonymous) {
        return json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'private, no-store' });
      }
    }
    const bearer = /^Bearer\s+/i.test(req.headers.get('authorization') ?? '');
    // Never let payment share the field the application uses.
    const paymentHeader = bearer ? 'Payment-Authorization' : 'Authorization';
    const credential = req.headers.get(paymentHeader);
    const request = bind(await requestOf(req), account);
    const challenge = challengeFor(req, request, bearer ? 'Payment-Authorization' : undefined);
    if (!credential) return unauthorizedChallenge(req, challenge, 'payment_required');
    try {
      const verification = await verifyAt(credential, request, bearer);
      const prior = verification.recovered ? await mpp.outcome(verification.challenge.id) : undefined;
      const served = (prior?.status === 'delivered' || (prior && prior.status === undefined && prior.delivered.body !== undefined));
      if (served && prior) {
        const headers = deliveryHeaders((prior.delivered.headers as Record<string, string>) ?? {});
        headers.set('Payment-Receipt', encodeReceipt(verification.receipt));
        headers.set('Cache-Control', 'private, no-store');
        return new Response(bodyOf(prior.delivered), { status: prior.receipt ? (prior.delivered.status as number) : 200, headers });
      }
      // Serve what the durable outcome holds, for a worker that lost its
      // claim before finishing: it must never return content the stored
      // outcome does not have - a replay would then disagree with it.
      const serveOutcome = async (): Promise<Response> => {
        const stored = await mpp.outcome(verification.challenge.id);
        const receiptHeaders = { 'Payment-Receipt': encodeReceipt(verification.receipt), 'Cache-Control': 'private, no-store' };
        if (stored && (stored.status === 'delivered' || (stored.status === undefined && stored.delivered.body !== undefined))) {
          const headers = deliveryHeaders((stored.delivered.headers as Record<string, string>) ?? {});
          headers.set('Payment-Receipt', encodeReceipt(verification.receipt));
          headers.set('Cache-Control', 'private, no-store');
          return new Response(bodyOf(stored.delivered), { status: (stored.delivered.status as number) ?? 200, headers });
        }
        if (stored?.status === 'refund-review') {
          return json({ error: 'refund_review', detail: 'Payment accepted but delivery failed. It is under refund review - do not pay again.', receipt: verification.receipt }, 502, receiptHeaders);
        }
        if (stored?.status === 'pending') {
          return json({ error: 'in_progress', ...problem('in_progress'), receipt: verification.receipt }, 402, { ...receiptHeaders, 'Retry-After': '1' });
        }
        return json({ error: 'delivery_failed', detail: 'Payment accepted but delivery failed. Retry with the same credential - no second charge.', receipt: verification.receipt }, 502, receiptHeaders);
      };
      // A recovered worker without a claim does not own the delivery: never
      // run the service beside the worker that does.
      if (!verification.claim) return await serveOutcome();
      // Accepted but never delivered (interrupted) or delivered failed: run
      // the service again under the SAME challenge - the payment is not repeated.
      // The claim stays renewed until the result is durably recorded: a slow
      // final write is not an abandoned delivery.
      //
      // The heartbeat is stopped in the finally that spans the whole
      // ownership lifetime: every exit - delivery, a throwing failure hook,
      // serialization, persistence, error handling - leaves no renewal
      // running after the response.
      const keeper = startHeartbeat(verification);
      // The outcome as the record tells it, for when the store cannot answer:
      // the payment was accepted, so never ask for a new one.
      const safeOutcome = async (): Promise<Response> => {
        try {
          return await serveOutcome();
        } catch {
          // Unreachable store: nothing more can be read.
        }
        return json({ error: 'in_progress', ...problem('in_progress'), receipt: verification.receipt }, 402, {
          'Payment-Receipt': encodeReceipt(verification.receipt),
          'Cache-Control': 'private, no-store',
          'Retry-After': '1',
        });
      };
      try {
        let response: Response;
        let content: { body: string; bodyEncoding?: 'base64' };
        try {
          response = await options.deliver(req, { ...verification, fulfillmentId: verification.challenge.id });
          // The claim covers the body too: a streamed response is not delivered
          // until every byte is read - and only then is the outcome recorded.
          const bytes = new Uint8Array(await response.arrayBuffer());
          try {
            content = { body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
          } catch {
            content = { body: Buffer.from(bytes).toString('base64'), bodyEncoding: 'base64' };
          }
        } catch (deliveryError) {
          // A failure hook that itself throws leaves the outcome unknown: the
          // payment is parked for refund review, never promised as retryable.
          let state: 'failed' | 'refund-review';
          try {
            state = options.onDeliveryFailure?.(deliveryError, { challenge: verification.challenge, receipt: verification.receipt, fulfillmentId: verification.challenge.id }) ?? 'failed';
          } catch {
            state = 'refund-review';
          }
          // A refused or failed write means another worker owns the outcome,
          // or the store cannot answer; the outcome is read back, not guessed.
          let failed = false;
          try {
            failed = await mpp.fail(verification, deliveryError, state);
          } catch {
            failed = false;
          }
          if (!failed) return await safeOutcome();
          // The exception text is private: the caller gets a stable outcome and
          // the receipt, which is what support needs to trace the payment.
          return json({
            error: state === 'refund-review' ? 'refund_review' : 'delivery_failed',
            detail: state === 'refund-review'
              ? 'Payment accepted but delivery failed. It is under refund review - do not pay again.'
              : 'Payment accepted but delivery failed. Retry with the same credential - no second charge.',
            receipt: verification.receipt,
          }, 502, { 'Payment-Receipt': encodeReceipt(verification.receipt), 'Cache-Control': 'private, no-store' });
        }
        const headers = deliveryHeaders(response.headers);
        headers.set('Payment-Receipt', encodeReceipt(verification.receipt));
        headers.set('Cache-Control', 'private, no-store');
        // The record is written while the claim is still renewed; its
        // compare-and-set decides whether this worker's content is the recorded one.
        let recorded = false;
        try {
          recorded = await mpp.record(verification, { status: response.status, ...content, headers: Object.fromEntries(headers) });
        } catch {
          recorded = false;
        }
        if (!recorded) return await safeOutcome();
        return new Response(bodyOf({ status: response.status, ...content }), { status: response.status, headers });
      } catch {
        // Everything else - response construction, serialization, the store -
        // is answered from the durable outcome, never with internal details.
        return await safeOutcome();
      } finally {
        await keeper.stop();
      }
    } catch (error) {
      const code = error instanceof MppError ? error.code : 'in_progress';
      const receipt = error instanceof MppError ? error.receipt : undefined;
      // A payment parked for refund review must never read as "retry with a
      // valid credential": that would invite paying again. The stored outcome
      // is the only source for the distinction.
      const detail = receipt && code === 'verification_failed'
        ? 'Payment accepted but delivery failed. It is under refund review - do not pay again.'
        : undefined;
      const describe = (value: string) => ({ ...problem(value), ...(detail ? { detail } : {}) });
      const fresh = challengeFor(req, request, bearer ? 'Payment-Authorization' : undefined);
      const receiptHeaders: Record<string, string> = receipt
        ? { 'Payment-Receipt': encodeReceipt(receipt), 'Access-Control-Expose-Headers': 'WWW-Authenticate, Payment-Receipt' }
        : {};
      if (code === 'in_progress') {
        return json({ error: code, ...describe(code), ...(receipt ? { receipt } : {}) }, 402,
          { 'Cache-Control': 'private, no-store', 'Retry-After': '1', ...receiptHeaders });
      }
      if (receipt) {
        return json({ error: code, ...describe(code), receipt }, 402, { 'Cache-Control': 'private, no-store', ...receiptHeaders });
      }
      return unauthorizedChallenge(req, fresh, code);
    }
  }, options.auth !== false);

  const tool = options.mcpTool;
  if (tool) {
    gateway.use({
      name: `mpp-${tool.name}`,
      setup(api) {
        api.tool({
          name: tool.name,
          description: tool.description ?? options.description ?? 'A one-time paid tool (MPP).',
          // The challenge is public. The handler still verifies the payment before fulfillment.
          public: true,
          inputSchema: tool.inputSchema,
          timeoutMs: tool.timeoutMs,
          async handler(args, ctx) {
            if (signIn && ctx.principal.anonymous) {
              return { content: [], error: { code: -32001, message: 'Authentication required' } };
            }
            const meta = (ctx?.meta ?? {}) as Record<string, unknown>;
            const credential = meta['org.paymentauth/credential'] as string | undefined;
            // Credentials never travel in tool arguments.
            const request = bind({ tool: tool.name, argumentsHash: sha256b64(jcs(args)) }, ctx.principal);
            const challenge = mpp.issue(request, {
              description: `One-time ${tool.name} for ${formatMoney(price)}`,
            });
            if (!credential) {
              return {
                content: [],
                error: { code: -32042, message: 'Payment Required', data: { challenge: serializeChallenge(challenge), amount: price, method: challenge.method } },
              };
            }
            try {
              const verification = await verifyAt(credential, request);
              const prior = verification.recovered ? await mpp.outcome(verification.challenge.id) : undefined;
              const served = prior?.status === 'delivered' || (prior && prior.status === undefined && Object.keys(prior.delivered).length > 0);
              // What the durable outcome holds, for a worker that lost its
              // claim: it never returns content the outcome does not have.
              const serveOutcome = async () => {
                const stored = await mpp.outcome(verification.challenge.id);
                if (stored && (stored.status === 'delivered' || (stored.status === undefined && Object.keys(stored.delivered).length > 0))) {
                  return {
                    content: [{ type: 'text', text: `Paid ${formatMoney(price)}; receipt ${verification.receipt.reference}.` }],
                    ...stored.delivered,
                    _meta: { 'org.paymentauth/receipt': verification.receipt },
                  };
                }
                if (stored?.status === 'refund-review') {
                  return {
                    content: [{ type: 'text', text: `Payment accepted (${verification.receipt.reference}) but delivery failed; it is under refund review - do not pay again.` }],
                    isError: true,
                    _meta: { 'org.paymentauth/receipt': verification.receipt },
                  };
                }
                return {
                  content: [{ type: 'text', text: `Payment accepted (${verification.receipt.reference}); delivery is still in progress elsewhere. Retry with the same credential - no second charge.` }],
                  isError: true,
                  _meta: { 'org.paymentauth/receipt': verification.receipt },
                };
              };
              // The outcome as the record tells it, or a stable "still in
              // progress" note when the store cannot answer - never a request
              // for a second payment.
              const safeOutcome = async () => {
                try {
                  return await serveOutcome();
                } catch {
                  // Unreachable store: nothing more can be read.
                }
                return {
                  content: [{ type: 'text', text: `Payment accepted (${verification.receipt.reference}); delivery is still in progress elsewhere. Retry with the same credential - no second charge.` }],
                  isError: true,
                  _meta: { 'org.paymentauth/receipt': verification.receipt },
                };
              };
              // A recovered worker without a claim does not own the delivery:
              // never run the tool beside the worker that does.
              if (!verification.claim && !served) return await safeOutcome();
              let delivered: Record<string, unknown>;
              if (served && prior) {
                delivered = prior.delivered;
              } else {
                // Accepted but not delivered (interrupted) or failed: deliver
                // again under the same challenge; the payment is not repeated.
                // The claim stays renewed until the result is durably recorded.
                //
                // The heartbeat stops in the finally spanning the whole
                // ownership lifetime: no exit leaves a renewal running.
                const keeper = startHeartbeat(verification);
                try {
                  try {
                    delivered = await tool.deliver(args, { ...verification, fulfillmentId: verification.challenge.id });
                  } catch (deliveryError) {
                    // A failure hook that itself throws leaves the outcome
                    // unknown: park the payment for refund review.
                    let state: 'failed' | 'refund-review';
                    try {
                      state = options.onDeliveryFailure?.(deliveryError, { challenge: verification.challenge, receipt: verification.receipt, fulfillmentId: verification.challenge.id }) ?? 'failed';
                    } catch {
                      state = 'refund-review';
                    }
                    // A refused or failed write means another worker owns the
                    // outcome, or the store cannot answer.
                    let failed = false;
                    try {
                      failed = await mpp.fail(verification, deliveryError, state);
                    } catch {
                      failed = false;
                    }
                    if (!failed) return await safeOutcome();
                    return {
                      content: [{ type: 'text', text: state === 'refund-review'
                        ? `Payment accepted (${verification.receipt.reference}) but delivery failed; it is under refund review - do not pay again.`
                        : `Payment accepted (${verification.receipt.reference}) but delivery failed. Retry with the same credential - no second charge.` }],
                      isError: true,
                      _meta: { 'org.paymentauth/receipt': verification.receipt },
                    };
                  }
                  let recorded = false;
                  try {
                    recorded = await mpp.record(verification, delivered);
                  } catch {
                    recorded = false;
                  }
                  if (!recorded) return await safeOutcome();
                } catch {
                  // Serialization, the store, the result shape: answer from
                  // the durable outcome, never with internal details.
                  return await safeOutcome();
                } finally {
                  await keeper.stop();
                }
              }
              return {
                content: [{ type: 'text', text: `Paid ${formatMoney(price)}; receipt ${verification.receipt.reference}.` }],
                ...delivered,
                _meta: { 'org.paymentauth/receipt': verification.receipt },
              };
            } catch (error) {
              const code = error instanceof MppError ? error.code : 'in_progress';
              const receipt = error instanceof MppError ? error.receipt : undefined;
              // Same rule as HTTP: never invite a second payment for one that
              // was already accepted - a refund-review outcome says so.
              const detail = receipt && code === 'verification_failed'
                ? 'Payment accepted but delivery failed. It is under refund review - do not pay again.'
                : publicDetail(code);
              // Same rule as HTTP: a stable public explanation, never the
              // exception text; the receipt links an accepted payment.
              return {
                content: [],
                error: {
                  code: code === 'in_progress' ? -32603 : -32043,
                  message: code === 'in_progress' ? 'Payment in progress' : 'Payment verification failed',
                  data: { error: code, detail, ...(receipt ? { receipt } : {}),
                    ...(receipt || code === 'in_progress' ? {} : { challenge: serializeChallenge(mpp.issue(request)), method: challenge.method }) },
                },
                ...(receipt ? { _meta: { 'org.paymentauth/receipt': receipt } } : {}),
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
  readonly idempotent = true;
  private readonly secret: string;
  constructor(secret?: string) { this.secret = sandboxTestSecret(secret, 'mpp-sandbox-secret', 'SandboxMppMethod'); }
  capabilities() { return { name: 'sandbox', versions: ['1'], simulated: true }; }
  /** Issue the credential payload a client would present. */
  issue(challengeId: string): Record<string, unknown> {
    return { proof: hmac(challengeId, this.secret) };
  }
  verify({ challenge, payload }: { challenge: MppChallenge; payload: Record<string, unknown> }): { reference: string } {
    const expected = hmac(challenge.id, this.secret);
    if (typeof payload.proof !== 'string' || !equal(payload.proof, expected)) throw new MppError('verification_failed', 'The sandbox proof does not match this challenge');
    return { reference: `mpp_sbx_${challenge.id.slice(0, 16)}` };
  }
}

export { moneyFormat };
