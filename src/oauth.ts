import { createHash, randomBytes } from 'node:crypto';
import type { AgentGateway } from './gateway.ts';
import { json, type OAuthOptions, type Principal } from './types.ts';
import { extractApiKey, matchApiKey, unauthorized } from './middleware.ts';

// A small OAuth 2.1 authorization server (RFC 6749 + PKCE, RFC 8414,
// RFC 9728, RFC 7591). In-memory state, like the rest of the gateway.

export interface RegisteredClient {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none';
  grant_types: string[];
  response_types: string[];
}

interface AuthorizationCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  scopes: string[];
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
  private clients = new Map<string, RegisteredClient & { registeredAt: number; usedAt?: number }>();
  /** Dynamic client registration is open, so bound what it can consume. */
  private static readonly MAX_CLIENTS = 1000;
  private static readonly CLIENT_TTL_MS = 24 * 3_600_000;
  private static readonly MAX_REDIRECT_URIS = 5;
  private codes = new Map<string, AuthorizationCode>();
  private accessTokens = new Map<string, TokenRecord>();
  private refreshTokens = new Map<string, TokenRecord>();
  private readonly gateway: AgentGateway;
  private readonly options: OAuthOptions;

  constructor(gateway: AgentGateway, options: OAuthOptions) {
    this.gateway = gateway;
    this.options = options;
  }

  get issuer(): string {
    const root = this.gateway.options.site.url.replace(/\/+$/, '') + this.gateway.options.basePath;
    return (this.options.issuer ?? root).replace(/\/+$/, '');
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

  /** Resolve an access token to a principal. Expired tokens are dropped. */
  verify(accessToken: string): Principal | undefined {
    const record = this.accessTokens.get(accessToken);
    if (!record) return undefined;
    if (record.expiresAt <= Date.now()) {
      this.accessTokens.delete(accessToken);
      return undefined;
    }
    return { id: `oauth:${record.clientId}`, name: `oauth:${record.clientId}`, scopes: record.scopes, anonymous: false };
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
      resource: this.issuer,
      authorization_servers: [this.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: this.supportedScopes(),
    };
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

    const client: RegisteredClient = {
      client_id: random('agc_'),
      client_name: typeof body.client_name === 'string' ? body.client_name : undefined,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
    this.clients.set(client.client_id, { ...client, registeredAt: Date.now() });
    this.pruneClients();
    return json(client, 201);
  }

  async authorize(req: Request): Promise<Response> {
    const params = new URL(req.url).searchParams;
    const clientId = params.get('client_id') ?? '';
    this.sweep();
    const client = this.clients.get(clientId);
    if (!client) {
      return oauthError('invalid_client', `Unknown client_id. Register at ${this.gateway.absolutePath('/oauth/register')}`);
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
    const errorRedirect = (extra: Record<string, string>): Response => {
      if (!client.usedAt) {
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
    this.codes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
      scopes: granted,
      expiresAt: Date.now() + (this.options.codeTtlMs ?? 300_000),
    });
    client.usedAt = Date.now();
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
      const record = this.codes.get(code);
      if (!record || record.expiresAt <= Date.now()) return oauthError('invalid_grant', 'Unknown or expired code');
      this.codes.delete(code); // single use, success or not
      if (params.get('client_id') !== record.clientId) return oauthError('invalid_grant', 'client_id mismatch');
      if (params.get('redirect_uri') !== record.redirectUri) return oauthError('invalid_grant', 'redirect_uri mismatch');
      const verifier = params.get('code_verifier') ?? '';
      if (verifier.length < 43 || verifier.length > 128) return oauthError('invalid_grant', 'code_verifier must be 43-128 characters');
      if (sha256(verifier) !== record.codeChallenge) {
        return oauthError('invalid_grant', 'PKCE verification failed');
      }
      return json(this.issue(record.clientId, record.scopes), 200, { 'cache-control': 'no-store', pragma: 'no-cache' });
    }

    if (grant === 'refresh_token') {
      const value = params.get('refresh_token') ?? '';
      const record = this.refreshTokens.get(value);
      if (!record || record.expiresAt <= Date.now()) return oauthError('invalid_grant', 'Unknown or expired refresh token');
      this.refreshTokens.delete(value); // rotation
      if (params.get('client_id') !== record.clientId) return oauthError('invalid_grant', 'client_id mismatch');
      return json(this.issue(record.clientId, record.scopes), 200, { 'cache-control': 'no-store', pragma: 'no-cache' });
    }

    return oauthError('unsupported_grant_type', `Unsupported grant_type: ${String(grant)}`);
  }

  private issue(clientId: string, scopes: string[]) {
    const accessTtl = this.options.accessTokenTtlMs ?? 3_600_000;
    const refreshTtl = this.options.refreshTokenTtlMs ?? 30 * 86_400_000;
    const access = random('agt_');
    const refresh = random('agr_');
    this.accessTokens.set(access, { clientId, scopes, expiresAt: Date.now() + accessTtl });
    this.refreshTokens.set(refresh, { clientId, scopes, expiresAt: Date.now() + refreshTtl });
    this.sweep();
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: Math.max(0, Math.floor(accessTtl / 1000)),
      refresh_token: refresh,
      scope: scopes.join(' '),
    };
  }

  private pruneClients(): void {
    const now = Date.now();
    for (const [id, client] of this.clients) {
      if (now - client.registeredAt > OAuthServer.CLIENT_TTL_MS) this.clients.delete(id);
    }
    // Oldest first (Map preserves insertion order) until under the cap.
    for (const id of this.clients.keys()) {
      if (this.clients.size <= OAuthServer.MAX_CLIENTS) break;
      this.clients.delete(id);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, record] of this.codes) if (record.expiresAt <= now) this.codes.delete(key);
    for (const [key, record] of this.accessTokens) if (record.expiresAt <= now) this.accessTokens.delete(key);
    for (const [key, record] of this.refreshTokens) if (record.expiresAt <= now) this.refreshTokens.delete(key);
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
