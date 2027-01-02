import { hashArguments } from '../approval.ts';
import type { AgentGateway } from '../gateway.ts';
import { isRecord, type JsonObject } from '../json-object.ts';
import type { StateStore } from '../state.ts';
import { parseJsonObject } from '../strict-json.ts';
import { json, type Principal } from '../types.ts';
import type {
  AcpErrorBody,
  AcpOrder,
  AcpSession,
  AcpSessionRecord,
  AcpSurface,
  AcpSurfaceOptions,
} from './acp.ts';
import { CheckoutLease } from './acp-lease.ts';
import { sha256b64 } from './jose.ts';

/** Versions this surface answers to. The snapshot is the supported one. */
export const ACP_SUPPORTED_VERSIONS: readonly string[] = ['2026-04-17', '2026-01-16'];

interface CheckoutState {
  surface: AcpSurface;
  store: StateStore;
}

interface IdempotencyRecord {
  requestHash: string;
  /** For complete: the session revision the cached result belongs to. */
  revision?: number;
  status: number;
  body: unknown;
  headers: Record<string, string>;
  createdAt: number;
}

export function report(
  stage: string,
  error: unknown,
  sessionId?: string,
  operationId?: string,
  secret?: string,
): void {
  let detail = error instanceof Error ? error.message : 'Merchant callback failed';
  if (secret) detail = detail.replaceAll(secret, '[credential]');
  console.error(
    '[agentgate] ACP',
    JSON.stringify({ stage, sessionId, operationId, detail: detail.slice(0, 512) }),
  );
}

export function acpError(
  status: number,
  type: AcpErrorBody['type'],
  code: string,
  message: string,
  param?: string,
): Response {
  const body: AcpErrorBody = { type, code, message, ...(param ? { param } : {}) };
  return json(body, status);
}

export const versionCheck = (req: Request): Response | undefined => {
  const version = req.headers.get('api-version');
  if (!version)
    return acpError(400, 'invalid_request', 'api_version_required', 'API-Version header is required');
  if (!ACP_SUPPORTED_VERSIONS.includes(version)) {
    return acpError(
      400,
      'invalid_request',
      'unsupported_api_version',
      `API-Version '${version}' is not supported; supported: ${ACP_SUPPORTED_VERSIONS.join(', ')}`,
    );
  }
  return undefined;
};

// Bind retries to the caller and the exact session. Encode client keys so
// they cannot overlap the claim suffix. JSON object order is immaterial.
const idemKey = (principalId: string, endpoint: string, idem: string, id = '') =>
  `acp:v2:idem:${hashArguments([principalId, endpoint, id])}:${encodeURIComponent(idem)}`;
// Older replies used either plain JSON or its SHA-256 digest.
function sameBody(stored: string, requestHash: string, body: JsonObject): boolean {
  if (stored === requestHash) return true;
  const legacy = JSON.stringify(body);
  return stored === sha256b64(legacy) || stored === legacy;
}
type Marker = { processing: true; requestHash: string; at: number; owner: string };
type Released = { status: 'released' };
export const busy = () =>
  json(
    {
      type: 'invalid_request',
      code: 'idempotency_in_flight',
      message: 'A request with this Idempotency-Key is currently being processed',
    },
    409,
    { 'Retry-After': '1' },
  );

/** Begin an idempotent POST: replay a cached response or claim the key. */
async function beginIdempotent(
  { surface, store }: CheckoutState,
  input: {
    principalId: string;
    endpoint: string;
    idem: string;
    body: JsonObject;
    requestHash: string;
    id: string;
  },
): Promise<{ replay: IdempotencyRecord } | { lease: CheckoutLease } | Response> {
  const { principalId, endpoint, idem, body, requestHash, id } = input;
  const key = idemKey(principalId, endpoint, idem, id);
  const read = (record: IdempotencyRecord | Marker) => {
    if ('processing' in record) return busy();
    if (!sameBody(record.requestHash, requestHash, body)) {
      return acpError(
        422,
        'invalid_request',
        'idempotency_conflict',
        'Idempotency-Key has already been used with a different request body',
      );
    }
    return { replay: record };
  };
  const available = (
    row: IdempotencyRecord | Marker | Released | undefined,
  ): row is IdempotencyRecord | Marker => !!row && !('status' in row && row.status === 'released');
  const existing = await store.get<IdempotencyRecord | Marker | Released>(key);
  if (available(existing)) return read(existing);
  // Earlier releases used a delimiter-separated key without a session.
  // Reuse a cached success only after checking its authoritative owner.
  const prior = await store.get<IdempotencyRecord | Marker>(`acp:idem:${principalId}:${endpoint}:${idem}`);
  if (prior && typeof prior === 'object') {
    if ('processing' in prior) return busy();
    const oldId = (prior.body as { id?: string } | null)?.id;
    if (
      typeof oldId === 'string' &&
      (!id || oldId === id) &&
      (await surface.load(oldId))?.principalId === principalId
    )
      return read(prior);
  }
  const lease = await CheckoutLease.acquire(store, key, {
    processing: true,
    requestHash,
    at: surface.options.now?.() ?? Date.now(),
  });
  if (lease) return { lease };
  const raced = await store.get<IdempotencyRecord | Marker | Released>(key);
  return available(raced) ? read(raced) : busy();
}

/** The merchant and engine stay bound to the configured surface. */
export interface CheckoutServices {
  merchant: AcpSurfaceOptions['merchant'];
  engine: AcpSurfaceOptions['engine'];
  options: AcpSurfaceOptions;
  now(): number;
}

/** Owned by the route until both checkout leases have been released. */
export interface Mutation {
  id: string;
  record: AcpSessionRecord;
  ctx: CheckoutPost;
  expiresAt?: number;
  check(): Promise<void>;
  save(): Promise<void>;
}

/** A POST that owns an idempotency lease. Replays never reach the handler. */
export interface CheckoutPost {
  principal: Principal;
  body: JsonObject;
  idem: string;
  lease: CheckoutLease;
  finish(status: number, body: unknown, headers?: Record<string, string>, revision?: number): Promise<void>;
}

const replayOf = (record: IdempotencyRecord): Response =>
  json(record.body, record.status, { ...record.headers, 'Idempotent-Replayed': 'true' });

/** Check access before reading any cached reply. */
export async function preparePost(
  state: CheckoutState,
  req: Request,
  endpoint: 'create' | 'update' | 'complete' | 'cancel',
  resolveAuth: () => ReturnType<AgentGateway['requireAuth']>,
  id = '',
): Promise<CheckoutPost | Response> {
  const auth = await resolveAuth();
  if ('response' in auth) return auth.response;
  const versionError = versionCheck(req);
  if (versionError) return versionError;
  const idem = req.headers.get('idempotency-key');
  if (!idem)
    return acpError(400, 'invalid_request', 'idempotency_key_required', 'Idempotency-Key header is required');
  if (idem.length > 255)
    return acpError(
      400,
      'invalid_request',
      'idempotency_key_invalid',
      'Idempotency-Key is longer than 255 characters',
    );
  let body: JsonObject;
  let requestHash: string;
  try {
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length > 1_048_576)
      return acpError(400, 'invalid_request', 'invalid_checkout', 'Checkout exceeds the size limit');
    body = parseJsonObject(bytes);
    if (body.buyer !== undefined && !isRecord(body.buyer))
      return acpError(400, 'invalid_request', 'invalid_buyer', 'Expected a buyer object');
    requestHash = hashArguments(body);
  } catch {
    return acpError(400, 'invalid_request', 'invalid_json', 'Expected a JSON body');
  }
  const denied = requireScope(auth.principal, endpoint === 'complete' ? 'pay' : 'read');
  if (denied) return denied;
  const { principal } = auth;
  const begun = await beginIdempotent(state, {
    principalId: principal.id,
    endpoint,
    idem,
    body,
    requestHash,
    id,
  });
  if (begun instanceof Response) return begun;
  if ('replay' in begun) return replayOf(begun.replay);
  const { lease } = begun;
  const { options } = state.surface;
  return {
    principal,
    body,
    idem,
    lease,
    finish(status, response, headers = {}, revision) {
      const createdAt = options.now?.() ?? Date.now();
      return lease.finish(
        { requestHash, revision, status, body: response, headers, createdAt },
        options.idempotencyTtlSeconds ?? 86400,
      );
    },
  };
}

export const requireScope = (
  principal: { scopes: string[] },
  action: 'read' | 'pay',
): Response | undefined => {
  const need = action === 'pay' ? 'payments:pay' : 'payments:read';
  // Pay grants read access to this principal's own session only.
  if (principal.scopes.includes(need) || (action === 'read' && principal.scopes.includes('payments:pay')))
    return;
  return acpError(403, 'invalid_request', 'insufficient_scope', `This action needs the '${need}' scope`);
};

export const sessionResponse = (record: AcpSessionRecord): AcpSession & { order?: AcpOrder } => ({
  ...record.session,
  ...(record.checkoutJwt ? { ap2_checkout_jwt: record.checkoutJwt } : {}),
  ...(record.order ? { order: record.order } : {}),
});
