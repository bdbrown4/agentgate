import { createHash, randomBytes } from 'node:crypto';
import type { AgentGateway } from './gateway.ts';
import { json, type OAuthOptions, type Principal } from './types.ts';
import { extractApiKey, matchApiKey, unauthorized } from './middleware.ts';
import { getPublicHttps } from './public-https.ts';
import { MemoryStore, type StateStore } from './state.ts';

// A small OAuth 2.1 authorization server (RFC 6749 + PKCE, RFC 8414,
// RFC 9728, RFC 7591). Use auth.oauth.store to share state across gateways.

/** Deadline for one client-metadata fetch. */
const CIMD_TIMEOUT_MS = 5_000;
/** Most bytes a client metadata document may be. */
const CIMD_MAX_BYTES = 64 * 1024;

/** Read at most `max` bytes of a body; undefined when it is larger (the rest is cancelled). */
const readCapped = async (res: Response, max: number): Promise<string | undefined> => {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) {
        await reader.cancel('client metadata document too large').catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
};

export interface RegisteredClient {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
}

type StoredClient = RegisteredClient & { registeredAt: number };

interface AuthorizationCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  /** Resource identifiers this code was issued for (RFC 8707). */
  audience: string[];
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  scopes: string[];
  /** Resource identifiers the token is valid for (RFC 8707). */
  audience: string[];
  expiresAt: number;
}

const random = (prefix: string) => prefix + randomBytes(32).toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest('base64url');

function oauthError(error: string, description?: string): Response {
  const body = { error, ...(description ? { error_description: description } : {}) };
  // RFC 6749 §5.2: invalid_client is a 401 and the token endpoint answers
  // must never be cached.
  if (error === 'invalid_client') {
    return json(body, 401, { 'www-authenticate': 'Basic realm="agentgate"', 'cache-control': 'no-store' });
  }
  return json(body, 400, { 'cache-control': 'no-store' });
}

export class OAuthServer {
  /** Dynamic client registration is open, so bound what it can consume. */
  private static readonly MAX_CLIENTS = 1000;
  private static readonly CLIENT_TTL_MS = 24 * 3_600_000;
  private static readonly MAX_REDIRECT_URIS = 5;
  private readonly store: StateStore;
  private readonly prefix: string;
  private readonly gateway: AgentGateway;
  private readonly options: OAuthOptions;

  constructor(gateway: AgentGateway, options: OAuthOptions) {
    this.gateway = gateway;
    this.options = options;
    this.store = options.store ?? new MemoryStore();
    if (this.store.takeIsAtomic !== true) {
      throw new TypeError('OAuth requires a state store with atomic take() (StateStore.takeIsAtomic) for code exchange and refresh rotation.');
    }
    this.prefix = `oauth:${sha256(this.issuer)}:`;
  }

  get issuer(): string {
    const root = this.gateway.options.site.url.replace(/\/+$/, '') + this.gateway.options.basePath;
    return (this.options.issuer ?? root).replace(/\/+$/, '');
  }

  /**
   * Resource identifiers this server answers for (RFC 8707). Tokens are bound
   * to them, and a `resource` parameter outside the list is invalid_target.
   * Default: the issuer URL.
   */
  get audience(): string[] {
    const configured = this.gateway.options.auth?.audience;
    const list = configured === undefined ? [this.issuer] : Array.isArray(configured) ? configured : [configured];
    return list.map((value) => value.replace(/\/+$/, ''));
  }

  /**
   * Resolve the `resource` parameters on a request against what this server
   * serves (and, at the token endpoint, what the code was already bound to).
   */
  private bindAudience(params: URLSearchParams, base?: string[]): { audience: string[] } | { error: string } {
    const allowed = this.audience;
    const requested = params.getAll('resource').map((value) => value.replace(/\/+$/, ''));
    const outside = requested.filter((value) => !allowed.includes(value) || (base && !base.includes(value)));
    if (outside.length) return { error: outside.join(' ') };
    if (requested.length) return { audience: requested };
    return { audience: base ?? allowed };
  }

  private recordKey(kind: 'code' | 'access' | 'refresh', handle: string): string {
    return this.prefix + kind + ':' + sha256(handle);
  }

  private principal(record?: TokenRecord): Principal | undefined {
    if (!record || record.expiresAt <= Date.now()) return undefined;
    const allowed = this.audience;
    if (!record.audience.some((value) => allowed.includes(value))) return undefined;
    return { id: `oauth:${record.clientId}`, name: `oauth:${record.clientId}`, scopes: [...record.scopes], anonymous: false };
  }

  /** Synchronous compatibility API for MemoryStore. Use verifyAsync for any store. */
  verify(accessToken: string): Principal | undefined {
    if (!(this.store instanceof MemoryStore)) throw new TypeError('Use await oauth.verifyAsync(token) with a shared store.');
    return this.principal(this.store.getSync<TokenRecord>(this.recordKey('access', accessToken)));
  }

  /** Resolve an access token from the configured store, including across instances. */
  async verifyAsync(accessToken: string): Promise<Principal | undefined> {
    if (!accessToken.startsWith('agt_')) return undefined;
    return this.principal(await this.store.get<TokenRecord>(this.recordKey('access', accessToken)));
  }

  /** Scopes the server knows about: everything any API key can do. */
  supportedScopes(): string[] {
    const scopes = new Set<string>();
    for (const key of this.gateway.options.auth?.keys ?? []) {
      for (const scope of key.scopes ?? ['*']) scopes.add(scope);
    }
    if (!scopes.size) scopes.add('*');
    return [...scopes];
  }

  authorizationServerMetadata(): Record<string, unknown> {
    return {
      issuer: this.issuer,
      authorization_endpoint: this.gateway.absolutePath('/oauth/authorize'),
      token_endpoint: this.gateway.absolutePath('/oauth/token'),
      registration_endpoint: this.gateway.absolutePath('/oauth/register'),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: this.supportedScopes(),
    };
  }

  protectedResourceMetadata(): Record<string, unknown> {
    return {
      resource: this.audience[0],
      authorization_servers: [this.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: this.supportedScopes(),
    };
  }

  // A fixed ring of registrations preserves the cap across replicas without
  // listing the backing store. A slot is only a locator. Always compare the
  // full random client ID, since the slot is reused when the ring wraps.
  private registrationKey(slot: number): string {
    return this.prefix + 'client:' + slot;
  }

  private metadataKey(id: string): string {
    // A bounded, separate cache for opt-in metadata documents. A collision
    // triggers a new fetch without evicting a dynamically registered client.
    const digest = createHash('sha256').update(id).digest('hex');
    return this.prefix + 'metadata:' + (parseInt(digest.slice(0, 8), 16) % OAuthServer.MAX_CLIENTS);
  }

  /** A client_id that could name a metadata document: https, no fragment, no credentials. */
  private looksLikeMetadataUrl(clientId: string): boolean {
    // Off unless the host opted in: fetching a client-named URL is remote
    // metadata loading, not something a default should do.
    if (this.options.allowClientMetadataDocuments !== true) return false;
    try {
      const url = new URL(clientId);
      return url.protocol === 'https:' && !url.hash && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  /**
   * Resolve a CIMD client_id: fetch the https URL and accept it only when the
   * document names itself as the client. Cached like a registered client.
   * The fetch is bounded: no redirects, a deadline, a streaming byte cap,
   * public destinations only (the default transport checks the address the
   * connection resolves to), and an optional host allowlist.
   */
  private async resolveClientMetadata(clientId: string, key: string): Promise<StoredClient | Response> {
    const url = new URL(clientId);
    const host = url.hostname.toLowerCase();
    if (this.options.clientMetadataHosts && !this.options.clientMetadataHosts.map((h) => h.toLowerCase()).includes(host)) {
      return oauthError('invalid_client', 'client metadata must be served from a trusted host');
    }
    const privateHost =
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host === '[::1]' || host === '::1' || /^127\./.test(host) || /^10\./.test(host) ||
      /^192\.168\./.test(host) || /^169\.254\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host);
    if (privateHost) {
      return oauthError('invalid_client', 'client metadata must be served from a public https host');
    }
    // Apply this instance's metadata policy even when another instance
    // populated the cache.
    const cached = await this.store.get<StoredClient>(key);
    if (cached?.client_id === clientId && cached.registeredAt + OAuthServer.CLIENT_TTL_MS > Date.now()) return cached;
    const doFetch = this.options.fetch;
    let doc: any;
    try {
      const signal = AbortSignal.timeout(CIMD_TIMEOUT_MS);
      // A host-supplied fetch is the transport: it is trusted to enforce the
      // same destination policy. Without one, getPublicHttps checks the
      // address the socket actually resolves to (no DNS rebinding window).
      const res = doFetch
        ? await doFetch(clientId, { headers: { accept: 'application/json' }, redirect: 'error', signal })
        : await getPublicHttps(clientId, signal);
      if (!res.ok) return oauthError('invalid_client', 'Could not fetch client metadata');
      // Bounded read: a metadata document is small; an endless body is not one.
      const text = await readCapped(res, CIMD_MAX_BYTES);
      if (text === undefined) return oauthError('invalid_client', 'Could not fetch client metadata');
      doc = JSON.parse(text);
    } catch {
      // One generic error: the caller learns nothing about why the fetch failed.
      return oauthError('invalid_client', 'Could not fetch client metadata');
    }
    if (doc?.client_id !== clientId) {
      return oauthError('invalid_client', 'The metadata document must name itself as client_id');
    }
    const redirectUris = Array.isArray(doc.redirect_uris)
      ? doc.redirect_uris.filter((uri: unknown): uri is string => typeof uri === 'string')
      : [];
    if (!redirectUris.length) return oauthError('invalid_redirect_uri', 'redirect_uris is required');
    if (redirectUris.length > OAuthServer.MAX_REDIRECT_URIS || redirectUris.some((uri: string) => uri.length > 2048)) {
      return oauthError('invalid_redirect_uri', `At most ${OAuthServer.MAX_REDIRECT_URIS} redirect_uris of 2048 chars each`);
    }
    for (const uri of redirectUris) {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        return oauthError('invalid_redirect_uri', `Not an absolute URL: ${uri}`);
      }
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
      if (parsed.hash) return oauthError('invalid_redirect_uri', `redirect_uri must not have a fragment: ${uri}`);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        return oauthError('invalid_redirect_uri', `redirect_uri must be https (or http on loopback): ${uri}`);
      }
    }
    const client: StoredClient = {
      client_id: clientId,
      client_name: typeof doc.client_name === 'string' ? doc.client_name : undefined,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      registeredAt: Date.now(),
    };
    await this.store.set(key, client, OAuthServer.CLIENT_TTL_MS / 1000);
    return client;
  }

  async register(req: Request): Promise<Response> {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return oauthError('invalid_client_metadata', 'Body must be JSON');
    }
    const redirectUris = Array.isArray(body?.redirect_uris)
      ? body.redirect_uris.filter((uri: unknown): uri is string => typeof uri === 'string')
      : [];
    if (!redirectUris.length) return oauthError('invalid_redirect_uri', 'redirect_uris is required');
    if (redirectUris.length > OAuthServer.MAX_REDIRECT_URIS || redirectUris.some((uri: string) => uri.length > 2048)) {
      return oauthError('invalid_redirect_uri', `At most ${OAuthServer.MAX_REDIRECT_URIS} redirect_uris of 2048 chars each`);
    }
    // OAuth 2.1: https, or http only for loopback. No fragments.
    for (const uri of redirectUris) {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        return oauthError('invalid_redirect_uri', `Not an absolute URL: ${uri}`);
      }
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
      if (parsed.hash) return oauthError('invalid_redirect_uri', `redirect_uri must not have a fragment: ${uri}`);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
        return oauthError('invalid_redirect_uri', `redirect_uri must be https (or http on loopback): ${uri}`);
      }
    }

    const slot = (await this.store.incr(this.prefix + 'registrations')) % OAuthServer.MAX_CLIENTS;
    const client: RegisteredClient = {
      client_id: random(`agc_${slot}_`),
      client_name: typeof body.client_name === 'string' ? body.client_name : undefined,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
    await this.store.set(this.registrationKey(slot), { ...client, registeredAt: Date.now() }, OAuthServer.CLIENT_TTL_MS / 1000);
    return json(client, 201);
  }

  async authorize(req: Request): Promise<Response> {
    const params = new URL(req.url).searchParams;
    const clientId = params.get('client_id') ?? '';
    const unknownClient = () => oauthError('invalid_client', `Unknown client_id. Register at ${this.gateway.absolutePath('/oauth/register')}`);
    const match = /^agc_(\d+)_/.exec(clientId);
    const slot = match ? Number(match[1]) : undefined;
    const registered = slot !== undefined && slot < OAuthServer.MAX_CLIENTS;
    if (!registered && !this.looksLikeMetadataUrl(clientId)) return unknownClient();
    const key = registered ? this.registrationKey(slot) : this.metadataKey(clientId);
    const client = registered
      ? await this.store.get<StoredClient>(key)
      : await this.resolveClientMetadata(clientId, key);
    if (client instanceof Response) return client;
    if (!client || client.client_id !== clientId || client.registeredAt + OAuthServer.CLIENT_TTL_MS <= Date.now()) {
      return unknownClient();
    }
    const redirectUri = params.get('redirect_uri') ?? '';
    if (!client.redirect_uris.includes(redirectUri)) {
      return oauthError('invalid_request', 'redirect_uri is not registered for this client');
    }

    const state = params.get('state');
    const redirect = (extra: Record<string, string>) => {
      const location = new URL(redirectUri);
      for (const [key, value] of Object.entries(extra)) location.searchParams.set(key, value);
      if (state !== null) location.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { location: location.toString() } });
    };
    // Error redirects go to the client's redirect_uri - which a freshly
    // registered client controls. Only redirect errors for a client that has
    // completed a real flow before; a first-time client gets a plain error
    // page, so this endpoint can never bounce anyone to an attacker's site.
    // Mark success separately to avoid writing an old registration back
    // over a newer occupant of its slot after a slow consent decision.
    const used = sha256(JSON.stringify([client.client_id, client.registeredAt, client.redirect_uris]));
    const errorRedirect = async (extra: Record<string, string>): Promise<Response> => {
      if ((await this.store.get<string>(key + ':used')) !== used) {
        const detail = Object.entries(extra).map(([k, v]) => `${k}: ${v}`).join(' - ');
        return new Response(`<!doctype html><title>Authorization error</title><h1>Authorization error</h1><p>${detail.replace(/[<>&]/g, '')}</p>`, {
          status: 400,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return redirect(extra);
    };

    if (params.get('response_type') !== 'code') return errorRedirect({ error: 'unsupported_response_type' });
    const codeChallenge = params.get('code_challenge');
    if (!codeChallenge) return errorRedirect({ error: 'invalid_request', error_description: 'PKCE code_challenge is required' });
    if (params.get('code_challenge_method') !== 'S256') {
      return errorRedirect({ error: 'invalid_request', error_description: 'Only code_challenge_method=S256 is supported' });
    }
    // RFC 8707: a client must not obtain a code for a resource we don't serve.
    const binding = this.bindAudience(params);
    if ('error' in binding) {
      return errorRedirect({ error: 'invalid_target', error_description: `Unknown resource: ${binding.error}` });
    }

    // Never grant more than the server supports, and never '*' unless the
    // host opted in - a client asking for '*' must not widen every scope check.
    const supported = this.supportedScopes();
    const allowWildcard = this.options.allowWildcardScope === true;
    const narrow = (scopes: string[]) =>
      scopes.filter((scope) => (scope === '*' ? allowWildcard && supported.includes('*') : supported.includes(scope)));
    const requested = narrow((params.get('scope') ?? supported.join(' ')).split(/\s+/).filter(Boolean));
    let granted = requested;

    if (this.options.onAuthorize) {
      const decision = await this.options.onAuthorize({
        clientId,
        clientName: client.client_name,
        redirectUri,
        scopes: requested,
        request: req,
      });
      if (decision instanceof Response) return decision;
      if (!decision) return errorRedirect({ error: 'access_denied' });
      if (Array.isArray(decision)) granted = narrow(decision);
    } else {
      const keys = this.gateway.options.auth?.keys ?? [];
      if (!keys.length) {
        // No keys and no consent hook: there is nobody who could have said yes.
        return errorRedirect({ error: 'access_denied', error_description: 'OAuth is not configured to grant access: no API keys and no onAuthorize' });
      }
      const provided = extractApiKey(req);
      const match = provided ? matchApiKey(provided, keys) : undefined;
      if (!match) return unauthorized(this.gateway.absolutePath('/.well-known/oauth-protected-resource'));
      const allowed = match.scopes ?? ['*'];
      const outside = granted.filter((scope) => !allowed.includes('*') && !allowed.includes(scope));
      if (outside.length) return errorRedirect({ error: 'invalid_scope', error_description: `Not allowed: ${outside.join(' ')}` });
    }
    if (!granted.length) {
      return errorRedirect({ error: 'invalid_scope', error_description: 'No supported scope was requested' });
    }

    const code = random('agcode_');
    const ttl = this.options.codeTtlMs ?? 300_000;
    await this.store.set<AuthorizationCode>(this.recordKey('code', code), {
      clientId,
      redirectUri,
      codeChallenge,
      scopes: granted,
      audience: binding.audience,
      expiresAt: Date.now() + ttl,
    }, ttl / 1000);
    const remaining = client.registeredAt + OAuthServer.CLIENT_TTL_MS - Date.now();
    if (remaining > 0) await this.store.set(key + ':used', used, remaining / 1000);
    return redirect({ code });
  }

  async token(req: Request): Promise<Response> {
    const contentType = req.headers.get('content-type') ?? '';
    if (!contentType.includes('application/x-www-form-urlencoded')) {
      return oauthError('invalid_request', 'Use application/x-www-form-urlencoded');
    }
    const params = new URLSearchParams(await req.text());
    const grant = params.get('grant_type');

    if (grant === 'authorization_code') {
      const code = params.get('code') ?? '';
      const record = await this.store.take<AuthorizationCode>(this.recordKey('code', code));
      if (!record || record.expiresAt <= Date.now()) return oauthError('invalid_grant', 'Unknown or expired code');
      if (params.get('client_id') !== record.clientId) return oauthError('invalid_grant', 'client_id mismatch');
      if (params.get('redirect_uri') !== record.redirectUri) return oauthError('invalid_grant', 'redirect_uri mismatch');
      const verifier = params.get('code_verifier') ?? '';
      if (verifier.length < 43 || verifier.length > 128) return oauthError('invalid_grant', 'code_verifier must be 43-128 characters');
      if (sha256(verifier) !== record.codeChallenge) {
        return oauthError('invalid_grant', 'PKCE verification failed');
      }
      // A resource named here must match the one the code was bound to.
      const binding = this.bindAudience(params, record.audience);
      if ('error' in binding) return oauthError('invalid_target', `Unknown resource: ${binding.error}`);
      return json(await this.issue(record.clientId, record.scopes, binding.audience), 200, { 'cache-control': 'no-store', pragma: 'no-cache' });
    }

    if (grant === 'refresh_token') {
      const value = params.get('refresh_token') ?? '';
      const record = await this.store.take<TokenRecord>(this.recordKey('refresh', value));
      if (!record || record.expiresAt <= Date.now()) return oauthError('invalid_grant', 'Unknown or expired refresh token');
      if (params.get('client_id') !== record.clientId) return oauthError('invalid_grant', 'client_id mismatch');
      const binding = this.bindAudience(params, record.audience);
      if ('error' in binding) return oauthError('invalid_target', `Unknown resource: ${binding.error}`);
      return json(await this.issue(record.clientId, record.scopes, binding.audience), 200, { 'cache-control': 'no-store', pragma: 'no-cache' });
    }

    return oauthError('unsupported_grant_type', `Unsupported grant_type: ${String(grant)}`);
  }

  private async issue(clientId: string, scopes: string[], audience: string[]) {
    const accessTtl = this.options.accessTokenTtlMs ?? 3_600_000;
    const refreshTtl = this.options.refreshTokenTtlMs ?? 30 * 86_400_000;
    const access = random('agt_');
    const refresh = random('agr_');
    const now = Date.now();
    await Promise.all([
      this.store.set<TokenRecord>(this.recordKey('access', access), { clientId, scopes, audience, expiresAt: now + accessTtl }, accessTtl / 1000),
      this.store.set<TokenRecord>(this.recordKey('refresh', refresh), { clientId, scopes, audience, expiresAt: now + refreshTtl }, refreshTtl / 1000),
    ]);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor(accessTtl / 1000)),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }
}

export function mountOAuth(gateway: AgentGateway, oauth: OAuthServer): void {
  gateway.route('GET', gateway.path('/.well-known/oauth-authorization-server'), () => json(oauth.authorizationServerMetadata()));
  gateway.route('GET', gateway.path('/.well-known/oauth-protected-resource'), () => json(oauth.protectedResourceMetadata()));
  // RFC 8414 / RFC 9728 also define the path-INSERTED form, which is what
  // clients use when they discover from an issuer that has a path.
  const basePath = gateway.options.basePath;
  if (basePath) {
    const inserted = (name: string) => `/.well-known/${name}${basePath}`, suffixed = (name: string) => `${basePath}/.well-known/${name}`;
    gateway.route('GET', inserted('oauth-authorization-server'), () => json(oauth.authorizationServerMetadata()));
    gateway.route('GET', inserted('oauth-protected-resource'), () => json(oauth.protectedResourceMetadata()));
    gateway.route('GET', suffixed('oauth-authorization-server'), () => json(oauth.authorizationServerMetadata()));
    gateway.route('GET', suffixed('oauth-protected-resource'), () => json(oauth.protectedResourceMetadata()));
  }
  gateway.route('POST', gateway.path('/oauth/register'), (req) => oauth.register(req));
  gateway.route('GET', gateway.path('/oauth/authorize'), (req) => oauth.authorize(req));
  gateway.route('POST', gateway.path('/oauth/token'), (req) => oauth.token(req));
}

/**
 * Serve RFC 9728 protected-resource metadata for a host that brings its own
 * authorization server: agent clients discover where to get a token without
 * agentgate ever issuing one.
 */
export function mountResourceMetadata(gateway: AgentGateway): void {
  const auth = gateway.options.auth;
  const servers = auth?.authorizationServer;
  if (!servers) return;
  const list = Array.isArray(servers) ? servers : [servers];
  const audience = auth?.audience;
  const resource = (Array.isArray(audience) ? audience[0] : audience) ?? gateway.options.site.url;
  const metadata = () => json({ resource, authorization_servers: list, bearer_methods_supported: ['header'] });
  gateway.route('GET', gateway.path('/.well-known/oauth-protected-resource'), metadata);
  const basePath = gateway.options.basePath;
  if (basePath) {
    gateway.route('GET', `/.well-known/oauth-protected-resource${basePath}`, metadata);
    gateway.route('GET', `${basePath}/.well-known/oauth-protected-resource`, metadata);
  }
}
