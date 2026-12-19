// The showcase running entirely in the browser, for static hosting
// (GitHub Pages). It installs a fetch interceptor that routes the
// agentgate paths and the shop API to the real gateway and the real
// shop data, plus an EventSource shim backed by the SSE endpoint.
// The gateway runs in this tab. Its example origin has no network service.

import { subqInfer } from '../brain.ts';
import { auditEvents, chatEnabled, chatLimit, configureChat, gateway, orders, placeOrder, products, streamChat, subscribeAudit, taskStore } from '../gateway.ts';
import { createHash } from './crypto-shim.ts';

// Smart chat on the static build: there is no server to hold a key, so
// the visitor pastes their own SubQ key and it stays in their browser
// (sessionStorage by default, localStorage only if they tick remember).
// Nothing is baked into this artifact.
const KEY_STORE = 'mks-subq-key';
const MODEL = 'subq-savant-1.4';

// When the chat is proxied through the sidecar (sidecar/worker.ts), that
// proxy holds the key and the browser needs none. If it is unreachable the
// page falls back to keyword replies and the paste-a-key flow.
//
// No automatic connection to a developer machine or tunnel on GitHub Pages.
// A self-hosted showcase can list operator-controlled proxies in priority order.
const SIDECAR_URLS: string[] = [];

const sidecarInfer = (base: string): ReturnType<typeof subqInfer> => subqInfer({ apiKey: 'sidecar', baseUrl: `${base}/v1`, model: MODEL });

let sidecarBase = '';
let configuredBase = '';
let sidecarCheckedAt = 0;

/** Which sidecar endpoint answers? Cached for 30s so chat traffic does not re-probe. */
async function sidecarUp(): Promise<boolean> {
  if (!SIDECAR_URLS.length) return false;
  if (sidecarBase && Date.now() - sidecarCheckedAt < 30_000) return true;
  sidecarCheckedAt = Date.now();
  for (const url of SIDECAR_URLS) {
    const base = url.replace(/\/+$/, '');
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(4000) });
      const body = await res.json() as { ok?: boolean; configured?: boolean };
      if (res.ok && body.ok && body.configured) {
        sidecarBase = base;
        return true;
      }
    } catch {
      // try the next endpoint
    }
  }
  sidecarBase = '';
  return false;
}

/** Match the brain to the sidecar's state: smart when it is up, keyword when not. */
async function syncSidecar(): Promise<void> {
  if (!SIDECAR_URLS.length) return;
  const up = await sidecarUp();
  if (up && configuredBase !== sidecarBase) {
    configureChat(sidecarInfer(sidecarBase));
    configuredBase = sidecarBase;
  } else if (!up && chatEnabled()) {
    configureChat(null);
    configuredBase = '';
  }
}

function currentKey(): string {
  return sessionStorage.getItem(KEY_STORE) || localStorage.getItem(KEY_STORE) || '';
}

function useKey(key: string): void {
  // A pasted key always wins - it works even when the sidecar is down.
  // Without one, syncSidecar() turns the sidecar on once one answers.
  if (key.trim()) configureChat(subqInfer({ apiKey: key.trim(), model: MODEL }));
}

useKey(currentKey());

const origin = gateway.options.site.url;

// ── Small helpers ───────────────────────────────────────────────────

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const redact = (value: string) => `${value.slice(0, 8)}...${value.slice(-4)} (${value.length} chars)`;

// ── The shop API (a Fetch port of demo/showcase/server.ts) ─────────

async function shopApi(request: Request, url: URL): Promise<Response | null> {
  const path = url.pathname;

  if (path === '/api/status' && request.method === 'GET') {
    const options = gateway.options;
    return json(200, {
      site: options.site,
      basePath: options.basePath || '(root)',
      surfaces: options.surfaces,
      rateLimit: options.rateLimit ?? null,
      keys: (options.auth?.keys ?? []).map((k) => ({ name: k.name, scopes: k.scopes })),
      oauth: Boolean(gateway.oauth),
      tools: (options.mcp?.tools ?? []).map((t) => ({ name: t.name, description: t.description, scopes: t.scopes ?? [] })),
      resources: (options.mcp?.resources ?? []).map((r) => ({ uri: r.uri, name: r.name })),
      prompts: (options.mcp?.prompts ?? []).map((p) => ({ name: p.name, description: p.description })),
      skills: options.a2a?.skills ?? [],
      mcpSessions: gateway.mcpRuntime?.ids().length ?? 0,
      products: products.length,
      orders: orders.size,
    });
  }

  if (path === '/api/chat-status' && request.method === 'GET') {
    await syncSidecar();
    return json(200, { smart: chatEnabled(), managed: Boolean(sidecarBase) && !currentKey(), model: MODEL, limit: chatLimit() });
  }

  // Streaming chat: SSE frames of {"token"} while the agent thinks, then
  // {"done": true, "text"}. Runs entirely in this tab; the A2A endpoint
  // remains the non-streaming path.
  if (path === '/api/chat' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as { text?: string; contextId?: string };
    const text = String(body.text ?? '').trim();
    if (!text) return json(400, { error: 'text is required' });
    if (text.length > 2000) return json(400, { error: 'text is limited to 2000 characters.' });
    // Only UUID-shaped context ids are honoured; anything else gets a fresh
    // conversation, never a shared fallback.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const contextId = typeof body.contextId === 'string' && UUID_RE.test(body.contextId) ? body.contextId : crypto.randomUUID();
    await syncSidecar();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const frame = (payload: unknown) => {
          try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)); } catch { /* closed */ }
        };
        try {
          const reply = await streamChat(contextId, text, (token) => frame({ token }));
          frame({ done: true, text: reply });
        } catch (err) {
          frame({ error: err instanceof Error ? err.message : String(err) });
        }
        controller.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' } });
  }

  if (path === '/api/chat-key' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as { key?: string; remember?: boolean };
    const key = String(body.key ?? '').trim();
    if (!key) return json(400, { error: 'Paste a SubQ API key first.' });
    sessionStorage.setItem(KEY_STORE, key);
    if (body.remember) localStorage.setItem(KEY_STORE, key);
    else localStorage.removeItem(KEY_STORE);
    useKey(key);
    return json(200, { smart: true, managed: false, model: MODEL, limit: chatLimit() });
  }

  if (path === '/api/chat-key' && request.method === 'DELETE') {
    sessionStorage.removeItem(KEY_STORE);
    localStorage.removeItem(KEY_STORE);
    useKey('');
    return json(200, { smart: false, managed: false, model: MODEL, limit: null });
  }

  if (path === '/api/products' && request.method === 'GET') return json(200, { products });

  if (path === '/api/orders' && request.method === 'GET') {
    const id = url.searchParams.get('id')?.trim() ?? '';
    const email = url.searchParams.get('email')?.trim().toLowerCase() ?? '';
    if (!id || !email) return json(400, { error: 'Both the order id and the checkout email are required.' });
    const order = [...orders.values()].find((o) => o.id.toLowerCase() === id.toLowerCase() && o.email.toLowerCase() === email);
    if (!order) return json(404, { error: 'No order matches that id and email.' });
    const { email: _omit, ...publicOrder } = order;
    return json(200, { order: publicOrder });
  }

  if (path === '/api/orders' && request.method === 'POST') {
    const body = await request.json().catch(() => ({})) as any;
    const email = String(body.email ?? '').trim();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!email.includes('@')) return json(400, { error: 'A valid email is required.' });
    if (!items.length) return json(400, { error: 'The cart is empty.' });
    const result = placeOrder(email, items);
    if ('error' in result) return json(409, result);
    return json(201, { order: result });
  }

  if (path === '/api/audit' && request.method === 'GET') return json(200, { events: auditEvents.slice(-100) });

  if (path === '/api/audit/stream' && request.method === 'GET') {
    let unsubscribe = () => {};
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const push = (text: string) => {
          try { controller.enqueue(encoder.encode(text)); } catch { /* closed */ }
        };
        push('retry: 2000\n\n');
        unsubscribe = subscribeAudit((event) => push(`data: ${JSON.stringify(event)}\n\n`));
        keepAlive = setInterval(() => push(': keep-alive\n\n'), 15_000);
      },
      cancel() {
        clearInterval(keepAlive);
        unsubscribe();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
  }

  if (path === '/api/tasks' && request.method === 'GET') {
    const id = url.searchParams.get('id') ?? '';
    const task = await taskStore.get(id);
    return json(task ? 200 : 404, task ?? { error: `No task ${id}.` });
  }

  if (path === '/api/oauth-demo' && request.method === 'POST') return json(200, await oauthDemo());

  return null;
}

// ── OAuth demo: run a real PKCE flow against the gateway ────────────

async function oauthDemo(): Promise<unknown> {
  const steps: { title: string; ok: boolean; detail: string }[] = [];
  const step = (title: string, ok: boolean, detail: string) => steps.push({ title, ok, detail });
  const verifier = base64url(createHash('sha256').update(String(Math.random())).digest());
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const redirectUri = `${origin}/oauth/callback`;

  const registered = await fetch(`${origin}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Showcase Console', redirect_uris: [redirectUri] }),
  });
  const client = await registered.json() as { client_id: string };
  step('Register client', registered.ok, `POST /oauth/register -> ${registered.status}, client_id ${redact(client.client_id)}`);

  const authorizeUrl = new URL(`${origin}/oauth/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'catalog:read quotes:write',
    state: 'showcase',
  }).toString();
  const authorized = await fetch(authorizeUrl, { redirect: 'manual', headers: { 'x-api-key': 'shop-operator-key' } });
  const location = authorized.headers.get('location') ?? '';
  const code = new URL(location, origin).searchParams.get('code') ?? '';
  step('Authorize (PKCE)', authorized.status === 302 && Boolean(code), `GET /oauth/authorize with x-api-key -> ${authorized.status}, code ${code ? redact(code) : 'missing'}`);

  const tokenBody = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: redirectUri, code_verifier: verifier });
  const tokenResponse = await fetch(`${origin}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: tokenBody });
  const tokens = await tokenResponse.json() as { access_token?: string; refresh_token?: string; scope?: string; error?: string };
  step('Exchange code', tokenResponse.ok, `POST /oauth/token -> ${tokenResponse.status}, scope "${tokens.scope ?? tokens.error}", access ${tokens.access_token ? redact(tokens.access_token) : 'missing'}`);

  const call = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'oauth-demo', method: 'tools/call', params: { name: 'create_quote', arguments: { items: [{ id: 'olive-oil', qty: 2 }] } } }),
  });
  const callBody = await call.json() as any;
  step('Use the token', call.ok && !callBody.error, `tools/call create_quote with the OAuth token -> ${callBody.result?.content?.[0]?.text ?? callBody.error?.message ?? 'no result'}`);

  const refresh = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '', client_id: client.client_id }),
  });
  const rotated = await refresh.json() as { refresh_token?: string };
  step('Refresh (rotation)', refresh.ok, `POST /oauth/token grant_type=refresh_token -> ${refresh.status}, new refresh ${rotated.refresh_token ? redact(rotated.refresh_token) : 'missing'}`);

  const replay = await fetch(`${origin}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token ?? '', client_id: client.client_id }),
  });
  const replayBody = await replay.json() as { error?: string };
  step('Replay old refresh', replay.status === 400, `reusing the rotated refresh token -> ${replay.status} ${replayBody.error ?? ''}`);

  return { steps };
}

// ── EventSource shim: consumes the real SSE endpoint over fetch ────

class EventSourceShim extends EventTarget {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readyState = 0;
  private readonly controller = new AbortController();

  constructor(readonly url: string) {
    super();
    void this.connect();
  }

  private async connect(): Promise<void> {
    try {
      const res = await fetch(this.url, { signal: this.controller.signal, headers: { accept: 'text/event-stream' } });
      if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
      this.readyState = 1;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split: number;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
          if (data) this.dispatch(data);
        }
      }
    } catch {
      if (this.controller.signal.aborted) return;
      this.readyState = 2;
      this.onerror?.(new Event('error'));
    }
  }

  private dispatch(data: string): void {
    const event = new MessageEvent('message', { data });
    this.onmessage?.(event);
    this.dispatchEvent(event);
  }

  close(): void {
    this.controller.abort();
    this.readyState = 2;
  }
}

// ── Install the interception ──────────────────────────────────────

const realFetch = window.fetch.bind(window);
const AGENT_PATHS = ['/llms.txt', '/.well-known', '/mcp', '/a2a', '/webmcp.js', '/health', '/oauth'];

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === location.origin || url.origin === origin) {
    if (AGENT_PATHS.some((prefix) => url.pathname === prefix || url.pathname.startsWith(prefix + '/') || url.pathname.startsWith(prefix + '.'))) {
      // Both relative storefront calls and absolute links in the sample
      // documents use the same in-memory gateway, never a Pages endpoint.
      if (url.origin === origin) return gateway.handle(request);
      return gateway.handle(new Request(origin + url.pathname + url.search, {
        method: request.method, headers: request.headers, signal: request.signal,
        body: request.body ? await request.arrayBuffer() : undefined,
      }));
    }
    const shop = await shopApi(request, url);
    if (shop) return shop;
    if (url.origin === origin) return json(404, { error: 'Unknown demo route' });
  }
  return realFetch(request);
}) as typeof fetch;

(window as any).EventSource = EventSourceShim;

// The remote catalog is opt-in. Copy its address without contacting it.
const copy = document.querySelector<HTMLButtonElement>('#copy-catalog');
const address = document.getElementById('catalog-endpoint');
const status = document.getElementById('catalog-copy-status');
if (copy && address && status) {
  copy.hidden = false;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(address.textContent ?? '');
      status.textContent = 'MCP URL copied.';
    } catch {
      window.getSelection()?.selectAllChildren(address);
      status.textContent = 'Select the URL and copy it manually.';
    }
  });
}

// Register the shop's tools with the browser agent runtime, exactly as
// the storefront does under Node - the generated script guards itself.
void fetch('/webmcp.js')
  .then((res) => res.text())
  .then((code) => new Function(code)())
  .catch(() => {});

if (new URLSearchParams(location.search).has('selftest')) {
  void import('./selftest.ts').then((m) => m.run());
}
